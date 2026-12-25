//! A loaded resource and its scripts: the native equivalent of the
//! polyfill's Hypermap together with its ScriptHost. It holds the tree,
//! carries out the client's input and use, runs an instance of each script
//! for every node that declares it, in a realm per script URL, keeps their
//! replicas in sync, and relays events and scripts' actions.
//!
//! Everything runs on one thread, in a tokio LocalSet, as the polyfill runs
//! on the page's event loop: borrows of the state never cross an await.

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::rc::{Rc, Weak};
use std::time::{Duration, Instant};

use indexmap::IndexMap;
use serde_json::{Value, json};
use tokio::sync::{oneshot, watch};
use url::Url;

use crate::error::{Error, Result};
use crate::json::is_primitive;
use crate::network::AddressSpace;
use crate::pointer;
use crate::realm::{RealmHandle, RealmHost};
use crate::resource::{Capabilities, Resource};
use crate::services::{ServiceClient, Services, scope_of};
use crate::sync::{apply_op, ops_for, resolve};
use crate::tree::{ChangeKind, Key, Kind, NodeId, Tree};

pub type Activate = Box<dyn Fn(Rc<Page>, NodeId) -> Pin<Box<dyn Future<Output = Result<()>>>>>;
type ErrorHandler = Box<dyn Fn(Error)>;
type WarningHandler = dyn Fn(String);

#[derive(Clone, Debug)]
pub struct PageOptions {
	/// How long to wait for a script to handle an event.
	pub event_timeout: Duration,
	/// How long a client's use gives scripts activation.
	pub activation_timeout: Duration,
	/// How long a realm gets to run abort handlers before it's destroyed.
	pub stop_grace: Duration,
	/// Locks, broadcast channels and storage for scripts; pages sharing them
	/// share them by scope (see scope_of).
	pub services: Rc<Services>,
}

impl Default for PageOptions {
	fn default() -> Self {
		PageOptions {
			event_timeout: Duration::from_secs(5),
			activation_timeout: Duration::from_secs(5),
			stop_grace: Duration::from_secs(1),
			services: Rc::new(Services::default()),
		}
	}
}

struct Realm {
	url: Url,
	handle: Option<RealmHandle>,
	instances: HashSet<u64>,
	stopping: HashSet<u64>,
	starting: usize,
	retired: bool,
	/// None while loading, then whether the script loaded.
	loaded: watch::Sender<Option<std::result::Result<(), Error>>>,
	/// Its locks and channels, released when it's dropped.
	services: ServiceClient,
}

#[derive(Clone, Copy, PartialEq)]
struct Activation {
	until: Instant,
	serial: u64,
}

struct Instance {
	node: NodeId,
	url: Url,
	realm: Option<u64>,
	stopped: bool,
	outbox: Vec<Value>,
	activation: Option<Activation>,
	started: Option<oneshot::Sender<()>>,
}

struct PendingEvent {
	realm: u64,
	reply: oneshot::Sender<bool>,
}

struct State {
	tree: Tree,
	capabilities: Capabilities,
	discarded: bool,
	realms: HashMap<u64, Realm>,
	realm_by_url: HashMap<Url, u64>,
	instances: HashMap<u64, Instance>,
	by_node: HashMap<NodeId, IndexMap<Url, u64>>,
	events: HashMap<u64, PendingEvent>,
	next_id: u64,
	reconcile: Reconcile,
	/// Scripts that scripts declared but weren't allowed to.
	refused: HashMap<NodeId, HashSet<Url>>,
}

pub struct Page {
	url: Url,
	host: Rc<dyn RealmHost>,
	options: PageOptions,
	state: RefCell<State>,
	activate: RefCell<Option<Rc<Activate>>>,
	on_error: RefCell<Option<Rc<ErrorHandler>>>,
	on_warning: RefCell<Option<Rc<WarningHandler>>>,
	this: Weak<Page>,
	activation_serial: Cell<u64>,
	started: watch::Sender<bool>,
	/// Where the resource came from, which limits where its scripts connect.
	address_space: Cell<AddressSpace>,
}

fn not_found(path: &str) -> Error {
	Error::not_found(format!("No node at {path:?}"))
}

fn inactive() -> Error {
	Error::invalid_state("This Hypermap has been replaced by navigation")
}

/// Whether a script may add another: only from origins it can reach, the
/// resource's and its own. Otherwise it could send data to any other, in the
/// script's URL, and through a script that can reach more than it can. An
/// opaque origin (a data: URL's) equals no other.
fn may_add(resource: &Url, script: &Url, added: &Url) -> bool {
	let origin = added.origin();
	origin == resource.origin() || origin == script.origin()
}

fn declared_scripts(tree: &Tree, node: NodeId, base: &Url) -> Vec<Url> {
	let mut urls: Vec<Url> = vec![];
	for script in tree.attribute(node, "scripts").and_then(Value::as_array).into_iter().flatten() {
		if let Some(url) = script.as_str().and_then(|s| base.join(s).ok())
			&& !urls.contains(&url)
		{
			urls.push(url);
		}
	}
	urls
}

fn origin_of(url: &Url) -> String {
	url.origin().ascii_serialization()
}

impl Page {
	pub fn new(resource: Resource, url: Url, host: Rc<dyn RealmHost>, options: PageOptions) -> Rc<Page> {
		let address_space = AddressSpace::of_url(&url);
		let mut tree = resource.tree;
		tree.take_changes();
		Rc::new_cyclic(|this| Page {
			url,
			host,
			options,
			state: RefCell::new(State {
				tree,
				capabilities: resource.capabilities,
				discarded: false,
				realms: HashMap::new(),
				realm_by_url: HashMap::new(),
				instances: HashMap::new(),
				by_node: HashMap::new(),
				events: HashMap::new(),
				next_id: 0,
				reconcile: Reconcile::default(),
				refused: HashMap::new(),
			}),
			activate: RefCell::new(None),
			on_error: RefCell::new(None),
			on_warning: RefCell::new(None),
			this: this.clone(),
			activation_serial: Cell::new(0),
			started: watch::channel(false).0,
			address_space: Cell::new(address_space),
		})
	}

	fn rc(&self) -> Rc<Page> {
		self.this.upgrade().expect("a live page")
	}

	pub fn url(&self) -> &Url {
		&self.url
	}

	/// The address space the resource came from: by default what its URL
	/// says, until the user agent sets the address its response came from.
	pub fn address_space(&self) -> AddressSpace {
		self.address_space.get()
	}

	pub fn set_address_space(&self, space: AddressSpace) {
		self.address_space.set(space);
	}

	/// Refuses the scripts another page does, whose tree this one's is a copy
	/// of.
	pub(crate) fn refuse_as(&self, other: &Page) {
		self.state.borrow_mut().refused = other.state.borrow().refused.clone();
	}

	pub(crate) fn host(&self) -> Rc<dyn RealmHost> {
		self.host.clone()
	}

	pub(crate) fn options(&self) -> PageOptions {
		self.options.clone()
	}

	/// Sets an attribute as the client.
	pub fn set_attribute(&self, node: NodeId, name: &str, value: Value) -> Result<()> {
		self.edit_attribute(node, name, |tree| tree.set_attribute(node, name, value))
	}

	/// Removes an attribute as the client.
	pub fn remove_attribute(&self, node: NodeId, name: &str) -> Result<()> {
		self.edit_attribute(node, name, |tree| {
			tree.remove_attribute(node, name);
			Ok(())
		})
	}

	fn edit_attribute(&self, node: NodeId, name: &str, edit: impl FnOnce(&mut Tree) -> Result<()>) -> Result<()> {
		if self.is_discarded() {
			return Err(inactive());
		}
		{
			let mut state = self.state.borrow_mut();
			let before = if name == "scripts" { declared_scripts(&state.tree, node, &self.url) } else { vec![] };
			edit(&mut state.tree)?;
			if name == "scripts" {
				state.limit(&self.url, None, node, &before);
			}
		}
		self.after_change(None);
		Ok(())
	}

	/// Changes the tree as the client, by an operation of the realm
	/// protocol's, with paths from the root.
	pub fn edit(&self, op: &Value) -> Result<()> {
		if self.is_discarded() {
			return Err(inactive());
		}
		{
			let mut state = self.state.borrow_mut();
			let root = state.tree.root();
			state.apply(&self.url, None, root, op)?;
		}
		self.after_change(None);
		Ok(())
	}

	/// What activating a control with an href does: the frame loads it.
	pub fn set_activation(&self, activate: Activate) {
		*self.activate.borrow_mut() = Some(Rc::new(activate));
	}

	pub fn set_error_handler(&self, handler: ErrorHandler) {
		*self.on_error.borrow_mut() = Some(Rc::new(handler));
	}

	/// Where warnings go, about what works here but not in a browser user
	/// agent, such as a script browsers can't load.
	pub fn set_warning_handler(&self, handler: Box<dyn Fn(String)>) {
		*self.on_warning.borrow_mut() = Some(Rc::from(handler));
	}

	fn warn(&self, warning: String) {
		let handler = self.on_warning.borrow().clone();
		if let Some(handler) = handler {
			handler(warning);
		}
	}

	fn report(&self, error: Error) {
		let handler = self.on_error.borrow().clone();
		if let Some(handler) = handler {
			handler(error);
		}
	}

	// -- Reading -------------------------------------------------------------

	/// Reads the tree.
	pub fn with_tree<T>(&self, read: impl FnOnce(&Tree) -> T) -> T {
		read(&self.state.borrow().tree)
	}

	pub fn capabilities(&self) -> Capabilities {
		self.state.borrow().capabilities.clone()
	}

	pub fn node(&self, path: &str) -> Result<Option<NodeId>> {
		self.state.borrow().tree.node_at(path)
	}

	pub fn pointer(&self, node: NodeId) -> String {
		self.state.borrow().tree.pointer(node)
	}

	pub fn source(&self, path: &str) -> Option<Value> {
		let state = self.state.borrow();
		let node = state.tree.node_at(path).ok()??;
		Some(state.tree.source(node))
	}

	pub fn view(&self, path: &str) -> Option<Value> {
		let state = self.state.borrow();
		let node = state.tree.node_at(path).ok()??;
		Some(state.tree.view(node))
	}

	pub fn realm_count(&self) -> usize {
		self.state.borrow().realms.len()
	}

	pub fn instance_count(&self) -> usize {
		self.state.borrow().instances.len()
	}

	pub fn is_discarded(&self) -> bool {
		self.state.borrow().discarded
	}

	fn resolve(&self, path: &str) -> Result<NodeId> {
		self.node(path)?.ok_or_else(|| not_found(path))
	}

	// -- The client's actions ------------------------------------------------

	/// Sets a value as the client: beforeinput (cancelable), the change, then
	/// input. Resolves to whether the value was changed.
	pub async fn input(&self, path: &str, value: Value) -> Result<bool> {
		let node = self.resolve(path)?;
		self.input_node(node, value).await
	}

	async fn input_node(&self, node: NodeId, value: Value) -> Result<bool> {
		if self.is_discarded() {
			return Err(inactive());
		}
		if self.with_tree(|tree| tree.kind(node)) != Kind::Value {
			return Err(Error::type_error("input() needs a value node"));
		}
		if !is_primitive(&value) {
			return Err(Error::type_error(format!("{value} is not a JSON primitive")));
		}
		if self.relay(node, "beforeinput", value.clone(), false).await {
			return Ok(false);
		}
		if !self.with_tree(|tree| tree.is_attached(node)) {
			return Err(Error::invalid_state("The node was removed"));
		}
		self.state.borrow_mut().tree.set_value(node, value.clone())?;
		self.after_change(None);
		self.relay(node, "input", value, false).await;
		Ok(true)
	}

	/// Uses a control as the client: fills in data, fires a cancelable use
	/// event, and unless it's canceled, activates the control.
	pub async fn use_control(&self, path: &str, data: Option<Value>) -> Result<()> {
		if self.is_discarded() {
			return Err(inactive());
		}
		let control = self.resolve(path)?;
		self.use_node(control, data, None).await
	}

	// gate is None for the client, whose use gives the scripts it reaches
	// activation. For a script, it's called before navigating, and fails if
	// the script may not.
	async fn use_node(&self, control: NodeId, data: Option<Value>, gate: Option<Box<dyn Fn() -> Result<()>>>) -> Result<()> {
		if !self.with_tree(|tree| tree.is_control(control)) {
			return Err(Error::type_error("use() needs a control"));
		}
		if let Some(data) = data {
			let inputs = self.with_tree(|tree| collect_inputs(tree, control, &data))?;
			for (node, value) in inputs {
				self.input_node(node, value).await?;
			}
		}
		let canceled = self.relay(control, "use", Value::Null, gate.is_none()).await;
		let has_href = self.with_tree(|tree| tree.is_attached(control) && tree.attribute(control, "href").is_some());
		if canceled || !has_href {
			return Ok(());
		}
		if let Some(gate) = gate {
			gate()?;
		}
		let activate = self.activate.borrow().clone();
		match activate {
			Some(activate) => activate(self.rc(), control).await,
			None => Ok(()),
		}
	}

	// -- Scripts ---------------------------------------------------------------

	/// Starts the scripts in the tree; resolves once they have all started or
	/// failed.
	pub async fn start_scripts(&self) {
		let root = self.with_tree(|tree| tree.root());
		let starts = self.starts_in(root);
		for start in starts {
			let _ = start.await;
		}
		self.started.send_replace(true);
	}

	/// Resolves once start_scripts() has finished.
	pub async fn scripts_started(&self) {
		let _ = self.started.subscribe().wait_for(|started| *started).await;
	}

	/// Starts instances for every script declared in a subtree that isn't
	/// running yet, returning when each has started.
	fn starts_in(&self, root: NodeId) -> Vec<oneshot::Receiver<()>> {
		let wanted: Vec<(NodeId, Url)> = {
			let state = self.state.borrow();
			state
				.tree
				.descendants(root)
				.into_iter()
				.flat_map(|node| declared_scripts(&state.tree, node, &self.url).into_iter().map(move |url| (node, url)))
				.filter(|(node, url)| !state.by_node.get(node).is_some_and(|urls| urls.contains_key(url)))
				.filter(|(node, url)| !state.refused.get(node).is_some_and(|urls| urls.contains(url)))
				.collect()
		};
		wanted.into_iter().map(|(node, url)| self.start_instance(node, url)).collect()
	}

	fn start_instance(&self, node: NodeId, url: Url) -> oneshot::Receiver<()> {
		let (started, done) = oneshot::channel();
		let id = {
			let mut state = self.state.borrow_mut();
			let id = state.next_id;
			state.next_id += 1;
			state.instances.insert(id, Instance { node, url: url.clone(), realm: None, stopped: false, outbox: vec![], activation: None, started: Some(started) });
			state.by_node.entry(node).or_default().insert(url.clone(), id);
			id
		};
		let page = self.rc();
		tokio::task::spawn_local(async move {
			// On success, the realm's started message resolves it.
			if let Err(error) = page.run_instance(id, url).await {
				page.report(error);
				page.stop(id);
			}
		});
		done
	}

	async fn run_instance(&self, id: u64, url: Url) -> Result<()> {
		let realm = self.realm(&url)?;
		if let Some(r) = self.state.borrow_mut().realms.get_mut(&realm) {
			r.starting += 1;
		}
		let mut loaded = self.state.borrow().realms[&realm].loaded.subscribe();
		let outcome = loaded.wait_for(Option::is_some).await.map(|value| value.clone().unwrap()).unwrap_or_else(|_| Err(inactive()));
		if let Some(r) = self.state.borrow_mut().realms.get_mut(&realm) {
			r.starting -= 1;
		}
		outcome?;
		let stopped = self.state.borrow().instances.get(&id).is_none_or(|i| i.stopped);
		if stopped {
			// Stopped while the realm was loading: it may now be unused.
			self.retire(realm, None);
			return Ok(());
		}
		let message = {
			let mut state = self.state.borrow_mut();
			let state = &mut *state;
			let instance = state.instances.get_mut(&id).unwrap();
			instance.realm = Some(realm);
			let snapshot = state.tree.encode(instance.node);
			state.realms.get_mut(&realm).unwrap().instances.insert(id);
			json!({ "type": "start", "id": id, "snapshot": snapshot, "url": self.url.as_str() })
		};
		self.send(realm, message);
		Ok(())
	}

	/// The realm for a script URL, creating it if there's none.
	fn realm(&self, url: &Url) -> Result<u64> {
		if let Some(id) = self.state.borrow().realm_by_url.get(url) {
			return Ok(*id);
		}
		let mut origins = vec![origin_of(&self.url)];
		if !origins.contains(&origin_of(url)) {
			origins.push(origin_of(url));
		}
		let channel = self.host.create(url, &origins, self.address_space())?;
		let sender = channel.sender();
		let services = self.options.services.connect(scope_of(&self.url, url), Box::new(move |message| {
			let _ = sender.send(message);
		}));
		let (handle, mut from_realm) = channel.split();
		handle.send(json!({ "type": "load", "url": url.as_str() }));
		let id = {
			let mut state = self.state.borrow_mut();
			let id = state.next_id;
			state.next_id += 1;
			let (loaded, _) = watch::channel(None);
			state.realms.insert(
				id,
				Realm { url: url.clone(), handle: Some(handle), instances: HashSet::new(), stopping: HashSet::new(), starting: 0, retired: false, loaded, services },
			);
			state.realm_by_url.insert(url.clone(), id);
			id
		};
		let page = self.this.clone();
		tokio::task::spawn_local(async move {
			while let Some(message) = from_realm.recv().await {
				let Some(page) = page.upgrade() else { return };
				page.receive(id, message);
			}
			// The realm ended. If it never loaded, its scripts fail, rather
			// than wait for it forever.
			let Some(page) = page.upgrade() else { return };
			let loading = page.state.borrow().realms.get(&id).is_some_and(|r| r.loaded.borrow().is_none());
			if loading {
				page.receive(id, json!({ "type": "loaded", "error": { "name": "Error", "message": "The script's realm ended before it loaded" } }));
			}
		});
		Ok(id)
	}

	fn send(&self, realm: u64, message: Value) {
		if let Some(handle) = self.state.borrow().realms.get(&realm).and_then(|r| r.handle.as_ref()) {
			handle.send(message);
		}
	}

	// Everything from a realm is untrusted: a script can patch its realm's
	// port and send anything. A realm may only speak for its own instances
	// and answer its own events.
	fn receive(&self, realm: u64, message: Value) {
		if self.state.borrow().realms.get(&realm).is_some_and(|r| r.services.receive(&message)) {
			return;
		}
		let Some(kind) = message.get("type").and_then(Value::as_str) else { return };
		let id = message.get("id").and_then(Value::as_u64);
		let instance = id.filter(|id| self.state.borrow().instances.get(id).is_some_and(|i| i.realm == Some(realm) && !i.stopped));
		match kind {
			"loaded" => {
				let error = message.get("error").filter(|e| !e.is_null()).map(|e| self.error_from(realm, e));
				let state = self.state.borrow();
				if let Some(r) = state.realms.get(&realm) {
					let failed = error.is_some();
					r.loaded.send_replace(Some(error.map_or(Ok(()), Err)));
					drop(state);
					if failed {
						// A script that can't load leaves nothing to keep.
						let mut state = self.state.borrow_mut();
						if let Some(r) = state.realms.get_mut(&realm) {
							r.retired = true;
							let url = r.url.clone();
							if let Some(handle) = r.handle.take() {
								handle.destroy();
							}
							state.realms.remove(&realm);
							if state.realm_by_url.get(&url) == Some(&realm) {
								state.realm_by_url.remove(&url);
							}
						}
					}
				}
			}
			"started" => {
				if let Some(id) = instance
					&& let Some(started) = self.state.borrow_mut().instances.get_mut(&id).and_then(|i| i.started.take())
				{
					let _ = started.send(());
				}
			}
			"stopped" => self.retire(realm, id),
			"error" => {
				if let Some(error) = message.get("error") {
					let error = self.error_from(realm, error);
					self.report(error);
				}
			}
			// From the realm host, not the script: see realm-protocol.md.
			"warning" => {
				if let Some(warning) = message.get("message").and_then(Value::as_str) {
					self.warn(warning.to_string());
				}
			}
			"ops" => {
				if let (Some(id), Some(ops)) = (instance, message.get("ops").and_then(Value::as_array)) {
					self.receive_ops(id, ops);
				}
			}
			"act" => {
				if let Some(id) = instance {
					let page = self.rc();
					tokio::task::spawn_local(async move { page.act(realm, id, message).await });
				}
			}
			"event-result" => {
				let event = message.get("eventId").and_then(Value::as_u64);
				let mut state = self.state.borrow_mut();
				if let Some(event) = event
					&& state.events.get(&event).is_some_and(|pending| pending.realm == realm)
				{
					let pending = state.events.remove(&event).unwrap();
					let _ = pending.reply.send(message.get("canceled") == Some(&Value::Bool(true)));
				}
			}
			_ => {}
		}
	}

	fn error_from(&self, realm: u64, error: &Value) -> Error {
		let url = self.state.borrow().realms.get(&realm).map(|r| r.url.to_string()).unwrap_or_default();
		let name = error.get("name").and_then(Value::as_str).unwrap_or("Error");
		let message = error.get("message").and_then(Value::as_str).unwrap_or("");
		let message = if message.contains(&url) { message.to_string() } else { format!("{url}: {message}") };
		Error::type_error(format!("{name}: {message}"))
	}

	/// Applies a batch of a replica's operations, answering each in order.
	fn receive_ops(&self, id: u64, ops: &[Value]) {
		for op in ops {
			let ok = {
				let mut state = self.state.borrow_mut();
				let state = &mut *state;
				let Some(instance) = state.instances.get(&id) else { return };
				let (node, script) = (instance.node, instance.url.clone());
				state.tree.is_attached(node) && state.apply(&self.url, Some(&script), node, op).is_ok()
			};
			self.forward_changes(Some(id));
			if let Some(instance) = self.state.borrow_mut().instances.get_mut(&id) {
				instance.outbox.push(json!({ "t": if ok { "ack" } else { "nack" } }));
			}
		}
		self.reconcile();
		self.flush_all();
	}

	/// After the client or the user agent changes the tree.
	fn after_change(&self, origin: Option<u64>) {
		self.forward_changes(origin);
		self.reconcile();
		self.flush_all();
	}

	/// Sends recorded changes to every running instance whose subtree they
	/// touch, except the one that made them.
	fn forward_changes(&self, origin: Option<u64>) {
		let mut state = self.state.borrow_mut();
		let state = &mut *state;
		let changes = state.tree.take_changes();
		if changes.is_empty() {
			return;
		}
		for (id, instance) in state.instances.iter_mut() {
			if Some(*id) == origin || instance.stopped || instance.realm.is_none() {
				continue;
			}
			for op in ops_for(&state.tree, &changes, instance.node) {
				instance.outbox.push(json!({ "t": "op", "op": op }));
			}
		}
		state.pending_reconcile(&changes);
	}

	fn flush(&self, id: u64) {
		let message = {
			let mut state = self.state.borrow_mut();
			let Some(instance) = state.instances.get_mut(&id) else { return };
			let (Some(realm), false) = (instance.realm, instance.outbox.is_empty()) else { return };
			let items = std::mem::take(&mut instance.outbox);
			(realm, json!({ "type": "sync", "id": id, "items": items }))
		};
		self.send(message.0, message.1);
	}

	fn flush_all(&self) {
		let ids: Vec<u64> = self.state.borrow().instances.keys().copied().collect();
		for id in ids {
			self.flush(id);
		}
	}

	/// Stops instances whose nodes are gone or no longer declare them, and
	/// starts scripts on nodes added or newly declaring them.
	fn reconcile(&self) {
		let (gone, check) = {
			let mut state = self.state.borrow_mut();
			let state = &mut *state;
			let check = std::mem::take(&mut state.reconcile);
			state.refused.retain(|node, _| state.tree.is_attached(*node));
			let gone: Vec<u64> = state
				.instances
				.iter()
				.filter(|(_, instance)| !instance.stopped && !state.tree.is_attached(instance.node))
				.map(|(id, _)| *id)
				.collect();
			(gone, check)
		};
		for id in gone {
			self.stop(id);
		}
		for node in check.scripts {
			if !self.with_tree(|tree| tree.is_attached(node)) {
				continue;
			}
			let wanted = self.with_tree(|tree| declared_scripts(tree, node, &self.url));
			let running: Vec<(Url, u64)> = self.state.borrow().by_node.get(&node).map(|m| m.iter().map(|(u, i)| (u.clone(), *i)).collect()).unwrap_or_default();
			for (url, id) in running {
				if !wanted.contains(&url) {
					self.stop(id);
				}
			}
			drop(self.starts_in(node));
		}
		for node in check.added {
			if self.with_tree(|tree| tree.is_attached(node)) {
				drop(self.starts_in(node));
			}
		}
		for error in check.errors {
			self.report(error);
		}
	}

	fn stop(&self, id: u64) {
		let realm = {
			let mut state = self.state.borrow_mut();
			let Some(instance) = state.instances.get_mut(&id) else { return };
			if instance.stopped {
				return;
			}
			instance.stopped = true;
			let (node, url, realm) = (instance.node, instance.url.clone(), instance.realm);
			if let Some(started) = instance.started.take() {
				let _ = started.send(());
			}
			state.instances.remove(&id);
			if let Some(urls) = state.by_node.get_mut(&node) {
				urls.shift_remove(&url);
				if urls.is_empty() {
					state.by_node.remove(&node);
				}
			}
			if let Some(realm) = realm.and_then(|r| state.realms.get_mut(&r)) {
				realm.instances.remove(&id);
				realm.stopping.insert(id);
			}
			realm
		};
		if let Some(realm) = realm {
			self.send(realm, json!({ "type": "stop", "id": id }));
			let page = self.this.clone();
			let grace = self.options.stop_grace;
			tokio::task::spawn_local(async move {
				tokio::time::sleep(grace).await;
				if let Some(page) = page.upgrade() {
					page.retire(realm, Some(id));
				}
			});
		}
	}

	// Once a realm has no instances left, and they've all had their abort
	// handlers run (or the grace period is over), it's removed.
	fn retire(&self, realm: u64, id: Option<u64>) {
		let mut state = self.state.borrow_mut();
		let Some(r) = state.realms.get_mut(&realm) else { return };
		if let Some(id) = id {
			r.stopping.remove(&id);
		}
		if !r.instances.is_empty() || !r.stopping.is_empty() || r.starting > 0 || r.retired || r.loaded.borrow().is_none() {
			return;
		}
		r.retired = true;
		let url = r.url.clone();
		if let Some(handle) = r.handle.take() {
			handle.destroy();
		}
		state.realms.remove(&realm);
		if state.realm_by_url.get(&url) == Some(&realm) {
			state.realm_by_url.remove(&url);
		}
	}

	/// Stops every script and discards the page, as navigation does.
	pub fn destroy(&self) {
		let mut state = self.state.borrow_mut();
		state.discarded = true;
		state.instances.clear();
		state.by_node.clear();
		for (_, mut realm) in state.realms.drain() {
			if let Some(handle) = realm.handle.take() {
				handle.destroy();
			}
		}
		state.realm_by_url.clear();
		for (_, pending) in state.events.drain() {
			let _ = pending.reply.send(false);
		}
	}

	// -- Events and actions ------------------------------------------------------

	/// Sends a client event to every script whose subtree holds the node, and
	/// resolves to whether any of them canceled it. A client's use gives them
	/// activation.
	async fn relay(&self, node: NodeId, kind: &str, value: Value, activation: bool) -> bool {
		let targets: Vec<(u64, Vec<Value>)> = {
			let mut state = self.state.borrow_mut();
			let state = &mut *state;
			let mut targets = vec![];
			let mut tokens: Vec<Value> = vec![];
			let mut current = Some(node);
			let serial = self.activation_serial.get() + 1;
			self.activation_serial.set(serial);
			while let Some(at) = current {
				for id in state.by_node.get(&at).map(|m| m.values().copied().collect::<Vec<_>>()).unwrap_or_default() {
					let instance = state.instances.get_mut(&id).unwrap();
					if instance.realm.is_some() && !instance.stopped {
						if activation {
							instance.activation = Some(Activation { until: Instant::now() + self.options.activation_timeout, serial });
						}
						targets.push((id, tokens.iter().rev().cloned().collect()));
					}
				}
				if let Some(key) = state.tree.key_of(at) {
					tokens.push(key.to_json());
				}
				current = state.tree.parent(at);
			}
			targets
		};
		let mut replies = vec![];
		for (id, path) in targets {
			replies.push(self.send_event(id, path, kind, value.clone()));
		}
		let mut canceled = false;
		for reply in replies {
			canceled |= reply.await;
		}
		canceled
	}

	fn send_event(&self, id: u64, path: Vec<Value>, kind: &str, value: Value) -> Pin<Box<dyn Future<Output = bool>>> {
		self.flush(id);
		let (reply, answer) = oneshot::channel();
		let (realm, event) = {
			let mut state = self.state.borrow_mut();
			let Some(realm) = state.instances.get(&id).and_then(|i| i.realm) else { return Box::pin(async { false }) };
			let event = state.next_id;
			state.next_id += 1;
			state.events.insert(event, PendingEvent { realm, reply });
			(realm, event)
		};
		self.send(realm, json!({ "type": "event", "id": id, "eventId": event, "path": path, "kind": kind, "value": value }));
		let timeout = self.options.event_timeout;
		let page = self.this.clone();
		Box::pin(async move {
			match tokio::time::timeout(timeout, answer).await {
				Ok(Ok(canceled)) => canceled,
				_ => {
					if let Some(page) = page.upgrade() {
						page.state.borrow_mut().events.remove(&event);
					}
					false
				}
			}
		})
	}

	fn activation_of(&self, id: u64) -> Option<Activation> {
		let activation = self.state.borrow().instances.get(&id)?.activation?;
		(activation.until > Instant::now()).then_some(activation)
	}

	// A script may navigate the frame only with activation: given by a
	// client's use of a control in its subtree, lasting a while, and used up
	// by one navigation. That's the activation it had when it asked, or a
	// fresh one since.
	fn consume_activation(&self, id: u64, granted: Option<Activation>) -> Result<()> {
		let unused = granted.is_some() && self.state.borrow().instances.get(&id).and_then(|i| i.activation) == granted;
		if !unused && self.activation_of(id).is_none() {
			return Err(Error::not_allowed("A script can only navigate while handling a client's use"));
		}
		if let Some(instance) = self.state.borrow_mut().instances.get_mut(&id) {
			instance.activation = None;
		}
		Ok(())
	}

	async fn act(&self, realm: u64, id: u64, message: Value) {
		let act_id = message.get("actId").cloned().unwrap_or(Value::Null);
		let result = self.act_result(id, &message).await;
		self.flush(id);
		let reply = match result {
			Ok(value) => json!({ "type": "act-result", "actId": act_id, "ok": true, "value": value }),
			Err(error) => json!({ "type": "act-result", "actId": act_id, "ok": false, "error": error.to_json() }),
		};
		self.send(realm, reply);
	}

	async fn act_result(&self, id: u64, message: &Value) -> Result<Value> {
		let node = {
			let state = self.state.borrow();
			let instance = state.instances.get(&id).filter(|i| !i.stopped && state.tree.is_attached(i.node));
			instance.map(|i| i.node).ok_or_else(|| Error::invalid_state("This script has stopped"))?
		};
		// Paths are relative to the script's node, and must be valid JSON
		// Pointers (empty or starting with /), so they can't reach out.
		let path = message.get("path").and_then(Value::as_str).ok_or_else(|| Error::type_error("A path must be a JSON Pointer string"))?;
		pointer::parse(path)?;
		let target = self.with_tree(|tree| tree.node_at_from(node, path))?.ok_or_else(|| not_found(path))?;
		match message.get("action").and_then(Value::as_str) {
			Some("input") => Ok(Value::Bool(self.input_node(target, message.get("value").cloned().unwrap_or(Value::Null)).await?)),
			Some("use") => {
				let granted = self.activation_of(id);
				let page = self.rc();
				let gate: Box<dyn Fn() -> Result<()>> = Box::new(move || page.consume_activation(id, granted));
				let data = message.get("data").filter(|d| !d.is_null()).cloned();
				self.use_node(target, data, Some(gate)).await?;
				Ok(Value::Null)
			}
			_ => Err(Error::type_error("Unknown action")),
		}
	}
}

#[derive(Default)]
struct Reconcile {
	added: Vec<NodeId>,
	scripts: Vec<NodeId>,
	/// Scripts refused, to report.
	errors: Vec<Error>,
}

impl State {
	/// Applies an operation for a script, or for the client if it's None, and
	/// decides which of the scripts it adds may run.
	fn apply(&mut self, resource: &Url, script: Option<&Url>, root: NodeId, op: &Value) -> Result<()> {
		// The node whose scripts it changes, with what they were.
		let changed = (op["t"] == "attr" && op["name"] == "scripts").then(|| resolve(&self.tree, root, &op["p"]).ok()).flatten();
		let before = changed.map(|node| declared_scripts(&self.tree, node, resource)).unwrap_or_default();
		let mark = self.tree.change_mark();
		apply_op(&mut self.tree, root, op)?;
		if let Some(node) = changed {
			self.limit(resource, script, node, &before);
		}
		// Operations add only new nodes, except when they move one, which
		// brings its scripts with it.
		if script.is_some() && op["t"] != "move" {
			let added: Vec<NodeId> = self
				.tree
				.changes_since(mark)
				.iter()
				.filter_map(|change| match change.kind {
					ChangeKind::Added { node, .. } => Some(node),
					_ => None,
				})
				.collect();
			for node in added.into_iter().flat_map(|node| self.tree.descendants(node)).collect::<Vec<_>>() {
				self.limit(resource, script, node, &[]);
			}
		}
		Ok(())
	}

	/// Records which of a node's scripts are refused, after a script (or the
	/// client, if None) changed them. before is what it declared already,
	/// which stays as it was.
	fn limit(&mut self, resource: &Url, script: Option<&Url>, node: NodeId, before: &[Url]) {
		let was = self.refused.remove(&node).unwrap_or_default();
		if script.is_none() && was.is_empty() {
			return;
		}
		let mut refused = HashSet::new();
		for url in declared_scripts(&self.tree, node, resource) {
			if before.contains(&url) {
				if was.contains(&url) {
					refused.insert(url);
				}
			} else if let Some(script) = script
				&& !may_add(resource, script, &url)
			{
				self.reconcile.errors.push(Error::not_allowed(format!("{script}: A script can't add {url}, from an origin it can't reach")));
				refused.insert(url);
			}
		}
		if !refused.is_empty() {
			self.refused.insert(node, refused);
		}
	}

	fn pending_reconcile(&mut self, changes: &[crate::tree::Change]) {
		for change in changes {
			match &change.kind {
				ChangeKind::Added { node, .. } => self.reconcile.added.push(*node),
				ChangeKind::Attribute { name, .. } if name == "scripts" => {
					if let Some(node) = change.chain.last() {
						self.reconcile.scripts.push(*node);
					}
				}
				_ => {}
			}
		}
	}
}

/// Matches form data against a control's fields, checking all of it before
/// anything changes.
fn collect_inputs(tree: &Tree, control: NodeId, data: &Value) -> Result<Vec<(NodeId, Value)>> {
	let mut inputs = vec![];
	let mut stack = vec![(control, data.clone(), tree.pointer(control))];
	while let Some((node, value, path)) = stack.pop() {
		if is_primitive(&value) {
			if tree.kind(node) != Kind::Value {
				return Err(Error::type_error(format!("Can't put a value into {path}, which isn't a value node")));
			}
			inputs.push((node, value));
			continue;
		}
		let entries: Vec<(Key, Value)> = match (&value, tree.kind(node)) {
			(Value::Array(items), Kind::List) => items.iter().enumerate().map(|(i, v)| (Key::Index(i), v.clone())).collect(),
			(Value::Object(members), Kind::Map) => members.iter().map(|(k, v)| (Key::Name(k.clone()), v.clone())).collect(),
			_ => return Err(Error::type_error(format!("The data for {} doesn't match its shape", if path.is_empty() { "the control" } else { &path }))),
		};
		for (key, item) in entries.into_iter().rev() {
			let child_path = format!("{path}/{}", key.to_token());
			let child = tree.child(node, &key).ok_or_else(|| not_found(&child_path))?;
			stack.push((child, item, child_path));
		}
	}
	Ok(inputs)
}
