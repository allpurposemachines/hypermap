//! A loaded resource and its scripts: the native equivalent of the
//! polyfill's Hypermap together with its ScriptHost. It holds the tree,
//! carries out the client's input and use, runs an instance of each script
//! for every node that declares it, in a realm per script URL, keeps their
//! replicas in sync, and relays events and scripts' actions.
//!
//! Everything runs on one thread, in a tokio LocalSet, as the polyfill runs
//! on the page's event loop: borrows of the state never cross an await.

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::rc::{Rc, Weak};
use std::time::{Duration, Instant};

use indexmap::{IndexMap, IndexSet};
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
use crate::sync::{apply_op, moved_to, ops_for, resolve};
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
	/// How long a script holds up those below it before it's been called.
	pub start_timeout: Duration,
	/// How long to wait for the resource to be ready before it has loaded
	/// anyway.
	pub load_timeout: Duration,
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
			start_timeout: Duration::from_secs(5),
			load_timeout: Duration::from_secs(10),
			services: Rc::new(Services::default()),
		}
	}
}

struct Realm {
	url: Url,
	handle: Option<RealmHandle>,
	instances: HashSet<u64>,
	stopping: HashSet<u64>,
	/// Instances waiting for the script to load, in order.
	loading: Vec<u64>,
	loaded: bool,
	/// Its locks and channels, released when it's dropped.
	services: ServiceClient,
}

#[derive(Clone, Copy, PartialEq)]
struct Activation {
	until: Instant,
	serial: u64,
}

/// An instance is started once its script has loaded and the scripts on the
/// nodes above its own have been called, so that they can set up what it
/// starts with. Until then it holds up the instances below it, which wait for
/// the nearest that does.
struct Instance {
	node: NodeId,
	url: Url,
	/// Once the script has loaded.
	realm: Option<u64>,
	started: bool,
	outbox: Vec<Value>,
	activation: Option<Activation>,
	holding: bool,
	timed: bool,
	waiting_for: Option<u64>,
	waiting: IndexSet<u64>,
	/// Whether its node waits for it to settle before it's ready.
	waited_for: bool,
}

/// What a node that isn't ready is waiting for: how many of its own
/// instances to settle, and how many of its children, which are waiting
/// within it.
#[derive(Default)]
struct Wait {
	instances: usize,
	children: usize,
	within: Option<NodeId>,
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
	/// Instances to look at again, which may now be able to start.
	queue: VecDeque<u64>,
	/// The nodes that aren't ready: those with scripts on or below them that
	/// haven't settled.
	waits: HashMap<NodeId, Wait>,
	/// Those whose counts have gone down, and may be ready.
	checks: VecDeque<NodeId>,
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
	loaded: watch::Sender<bool>,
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
		let page = Rc::new_cyclic(|this| Page {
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
				queue: VecDeque::new(),
				waits: HashMap::new(),
				checks: VecDeque::new(),
			}),
			activate: RefCell::new(None),
			on_error: RefCell::new(None),
			on_warning: RefCell::new(None),
			this: this.clone(),
			activation_serial: Cell::new(0),
			loaded: watch::channel(false).0,
			address_space: Cell::new(address_space),
		});
		{
			let mut state = page.state.borrow_mut();
			let root = state.tree.root();
			state.await_branch(root);
		}
		page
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

	/// Starts the scripts in the tree; resolves once the resource has loaded:
	/// once its root is ready, or that has taken too long.
	pub async fn start_scripts(&self) {
		let root = self.with_tree(|tree| tree.root());
		if self.is_ready(root) {
			self.loaded.send_replace(true);
		}
		self.start_in(root);
		self.proceed();
		if tokio::time::timeout(self.options.load_timeout, self.loaded()).await.is_err() {
			self.loaded.send_replace(true);
		}
	}

	/// Resolves once the resource has loaded.
	pub async fn loaded(&self) {
		let _ = self.loaded.subscribe().wait_for(|loaded| *loaded).await;
	}

	/// Whether the scripts on a node and below it have all settled.
	pub fn is_ready(&self, node: NodeId) -> bool {
		!self.state.borrow().waits.contains_key(&node)
	}

	/// Makes an instance of every script declared in a subtree that has none,
	/// and queues it, with any there whose place in the tree may have
	/// changed.
	fn start_in(&self, root: NodeId) {
		let wanted: Vec<(NodeId, Url)> = {
			let mut state = self.state.borrow_mut();
			let state = &mut *state;
			let mut wanted = vec![];
			for node in state.tree.descendants(root) {
				let existing = state.by_node.get(&node);
				for id in existing.into_iter().flat_map(IndexMap::values) {
					state.queue.push_back(*id);
					state.queue.extend(&state.instances[id].waiting);
				}
				wanted.extend(
					declared_scripts(&state.tree, node, &self.url)
						.into_iter()
						.filter(|url| !existing.is_some_and(|urls| urls.contains_key(url)))
						.filter(|url| !state.refused.get(&node).is_some_and(|urls| urls.contains(url)))
						.map(|url| (node, url)),
				);
			}
			wanted
		};
		for (node, url) in wanted {
			self.create_instance(node, url);
		}
	}

	fn create_instance(&self, node: NodeId, url: Url) {
		let id = {
			let mut state = self.state.borrow_mut();
			let wait = state.waits.get_mut(&node);
			let waited_for = wait.is_some();
			if let Some(wait) = wait {
				wait.instances += 1;
			}
			let id = state.next_id;
			state.next_id += 1;
			let instance = Instance {
				node,
				url: url.clone(),
				realm: None,
				started: false,
				outbox: vec![],
				activation: None,
				holding: true,
				timed: false,
				waiting_for: None,
				waiting: IndexSet::new(),
				waited_for,
			};
			state.instances.insert(id, instance);
			state.by_node.entry(node).or_default().insert(url.clone(), id);
			state.queue.push_back(id);
			id
		};
		match self.realm(&url) {
			Ok(realm) => {
				let mut state = self.state.borrow_mut();
				let state = &mut *state;
				let r = state.realms.get_mut(&realm).unwrap();
				if r.loaded {
					r.instances.insert(id);
					state.instances.get_mut(&id).unwrap().realm = Some(realm);
				} else {
					r.loading.push(id);
				}
			}
			Err(error) => self.fail(id, error),
		}
	}

	/// Stops an instance whose script couldn't load.
	fn fail(&self, id: u64, error: Error) {
		if self.state.borrow().instances.contains_key(&id) {
			self.stop(id);
			self.report(error);
		}
	}

	/// Starts what can now start, and says what is now ready. The tree's
	/// changes have to have been reconciled.
	fn proceed(&self) {
		loop {
			let Some(id) = self.state.borrow_mut().queue.pop_front() else { break };
			self.advance(id);
		}
		loop {
			let Some(node) = self.state.borrow_mut().checks.pop_front() else { break };
			self.check(node);
		}
	}

	/// If a node has nothing left to wait for, it's ready, and so may those
	/// above it be. Scripts hear of it, children first.
	fn check(&self, node: NodeId) {
		let (mut told, mut loaded) = (IndexSet::new(), false);
		{
			let mut state = self.state.borrow_mut();
			let state = &mut *state;
			let mut next = Some(node).filter(|node| state.tree.is_attached(*node));
			while let Some(node) = next
				&& state.waits.get(&node).is_some_and(|wait| wait.instances == 0 && wait.children == 0)
			{
				next = state.waits.remove(&node).unwrap().within;
				if let Some(wait) = next.and_then(|above| state.waits.get_mut(&above)) {
					wait.children -= 1;
				}
				for (id, path) in state.instances_above(node) {
					state.instances.get_mut(&id).unwrap().outbox.push(json!({ "t": "ready", "p": path }));
					told.insert(id);
				}
				loaded |= node == state.tree.root();
			}
		}
		for id in told {
			self.flush(id);
		}
		if loaded {
			self.loaded.send_replace(true);
		}
	}

	/// An instance's start() has settled.
	fn settle(&self, id: u64) {
		let mut state = self.state.borrow_mut();
		let state = &mut *state;
		if let Some(instance) = state.instances.get_mut(&id)
			&& std::mem::take(&mut instance.waited_for)
			&& let Some(wait) = state.waits.get_mut(&instance.node)
		{
			wait.instances -= 1;
			state.checks.push_back(instance.node);
		}
	}

	/// Starts an instance if it can be, or finds what it's waiting for.
	fn advance(&self, id: u64) {
		let mut state = self.state.borrow_mut();
		let state = &mut *state;
		let Some(instance) = state.instances.get(&id).filter(|instance| !instance.started) else { return };
		if let Some(before) = instance.waiting_for {
			state.instances.get_mut(&before).map(|before| before.waiting.shift_remove(&id));
		}
		let node = state.instances[&id].node;
		let holding = state.holding(node);
		if let Some(above) = holding {
			state.instances.get_mut(&above).unwrap().waiting.insert(id);
		}
		let instance = state.instances.get_mut(&id).unwrap();
		instance.waiting_for = holding;
		if holding.is_some() {
			return;
		}
		if instance.holding && !instance.timed {
			instance.timed = true;
			let page = self.this.clone();
			let timeout = self.options.start_timeout;
			tokio::task::spawn_local(async move {
				tokio::time::sleep(timeout).await;
				if let Some(page) = page.upgrade() {
					page.release(id);
					page.proceed();
				}
			});
		}
		if let Some(handle) = instance.realm.and_then(|realm| state.realms.get(&realm)).and_then(|realm| realm.handle.as_ref()) {
			instance.started = true;
			let unready = unready_paths(&state.tree, &state.waits, node);
			handle.send(json!({ "type": "start", "id": id, "snapshot": state.tree.encode(node), "unready": unready, "url": self.url.as_str() }));
		}
	}

	/// Lets the instances below this one go ahead: it has been called or
	/// stopped, or has taken too long.
	fn release(&self, id: u64) {
		let mut state = self.state.borrow_mut();
		let state = &mut *state;
		if let Some(instance) = state.instances.get_mut(&id)
			&& std::mem::take(&mut instance.holding)
		{
			state.queue.extend(&instance.waiting);
		}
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
			state.realms.insert(
				id,
				Realm { url: url.clone(), handle: Some(handle), instances: HashSet::new(), stopping: HashSet::new(), loading: vec![], loaded: false, services },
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
			page.receive(id, json!({ "type": "loaded", "error": { "name": "Error", "message": "The script's realm ended before it loaded" } }));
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
		let instance = id.filter(|id| self.state.borrow().instances.get(id).is_some_and(|i| i.realm == Some(realm) && i.started));
		match kind {
			"loaded" => {
				let error = message.get("error").filter(|e| !e.is_null()).map(|e| self.error_from(realm, e));
				self.realm_loaded(realm, error);
			}
			"started" => {
				if let Some(id) = instance {
					self.release(id);
					self.proceed();
				}
			}
			"settled" => {
				if let Some(id) = instance {
					self.release(id);
					self.settle(id);
					self.proceed();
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

	/// A realm's script has loaded, or failed to: it's only told once.
	fn realm_loaded(&self, realm: u64, error: Option<Error>) {
		let loading = {
			let mut state = self.state.borrow_mut();
			let state = &mut *state;
			let Some(r) = state.realms.get_mut(&realm).filter(|r| !r.loaded) else { return };
			r.loaded = true;
			let loading = std::mem::take(&mut r.loading);
			if error.is_none() {
				for id in &loading {
					if let Some(instance) = state.instances.get_mut(id) {
						instance.realm = Some(realm);
						r.instances.insert(*id);
						state.queue.push_back(*id);
					}
				}
			}
			loading
		};
		// If it failed, or they've all stopped since, it's not needed.
		self.retire(realm, None);
		if let Some(error) = error {
			for id in loading {
				self.fail(id, error.clone());
			}
		}
		self.proceed();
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
		state.track(&changes);
		for (id, instance) in state.instances.iter_mut() {
			if Some(*id) == origin || !instance.started {
				continue;
			}
			for (op, added) in ops_for(&changes, instance.node) {
				let unready = added.map(|node| unready_paths(&state.tree, &state.waits, node)).unwrap_or_default();
				instance.outbox.push(if unready.is_empty() { json!({ "t": "op", "op": op }) } else { json!({ "t": "op", "op": op, "unready": unready }) });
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
			let mut gone: Vec<u64> =
				state.instances.iter().filter(|(_, instance)| !state.tree.is_attached(instance.node)).map(|(id, _)| *id).collect();
			gone.sort_unstable();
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
			self.start_in(node);
		}
		for node in check.added {
			if self.with_tree(|tree| tree.is_attached(node)) {
				self.start_in(node);
			}
		}
		self.proceed();
		for error in check.errors {
			self.report(error);
		}
	}

	/// Stops an instance, whether or not it has started. Those waiting for it
	/// are queued.
	fn stop(&self, id: u64) {
		self.release(id);
		self.settle(id);
		let (realm, started) = {
			let mut state = self.state.borrow_mut();
			let state = &mut *state;
			let Some(instance) = state.instances.remove(&id) else { return };
			if let Some(above) = instance.waiting_for.and_then(|above| state.instances.get_mut(&above)) {
				above.waiting.shift_remove(&id);
			}
			if let Some(urls) = state.by_node.get_mut(&instance.node) {
				urls.shift_remove(&instance.url);
				if urls.is_empty() {
					state.by_node.remove(&instance.node);
				}
			}
			if let Some(realm) = instance.realm.and_then(|r| state.realms.get_mut(&r)) {
				realm.instances.remove(&id);
				if instance.started {
					realm.stopping.insert(id);
				}
			}
			(instance.realm, instance.started)
		};
		if let Some(realm) = realm.filter(|_| !started) {
			self.retire(realm, None);
		} else if let Some(realm) = realm {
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
		if !r.loaded || !r.instances.is_empty() || !r.stopping.is_empty() {
			return;
		}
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
		state.queue.clear();
		self.loaded.send_replace(true);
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
			let targets = state.instances_above(node);
			let serial = self.activation_serial.get() + 1;
			self.activation_serial.set(serial);
			if activation {
				for (id, _) in &targets {
					state.instances.get_mut(id).unwrap().activation = Some(Activation { until: Instant::now() + self.options.activation_timeout, serial });
				}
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
			let instance = state.instances.get(&id).filter(|i| state.tree.is_attached(i.node));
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

/// The paths, from a node, of those on and below it that aren't ready.
fn unready_paths(tree: &Tree, waits: &HashMap<NodeId, Wait>, root: NodeId) -> Vec<Value> {
	let mut paths = vec![];
	if waits.is_empty() {
		return paths;
	}
	let mut path: Vec<Value> = vec![];
	let mut stack = vec![(0, None, root)];
	while let Some((depth, key, node)) = stack.pop() {
		path.truncate(depth);
		path.extend(key);
		if waits.contains_key(&node) {
			paths.push(Value::Array(path.clone()));
		}
		let below = path.len();
		stack.extend(tree.children(node).into_iter().rev().map(|(key, child)| (below, Some(key.to_json()), child)));
	}
	paths
}

#[derive(Default)]
struct Reconcile {
	added: Vec<NodeId>,
	scripts: Vec<NodeId>,
	/// Scripts refused, to report.
	errors: Vec<Error>,
}

impl State {
	/// The nearest instance above a node that holds up those below it.
	fn holding(&self, node: NodeId) -> Option<u64> {
		let mut above = self.tree.parent(node);
		while let Some(node) = above {
			let holding = self.by_node.get(&node).into_iter().flat_map(IndexMap::values).find(|id| self.instances[*id].holding);
			if holding.is_some() {
				return holding.copied();
			}
			above = self.tree.parent(node);
		}
		None
	}

	/// The running instances whose subtree holds a node, with its path in
	/// each, nearest first.
	fn instances_above(&self, node: NodeId) -> Vec<(u64, Vec<Value>)> {
		let mut found = vec![];
		let mut tokens: Vec<Value> = vec![];
		let mut current = Some(node);
		while let Some(at) = current {
			for id in self.by_node.get(&at).into_iter().flat_map(IndexMap::values) {
				if self.instances[id].started {
					found.push((*id, tokens.iter().rev().cloned().collect()));
				}
			}
			if let Some(key) = self.tree.key_of(at) {
				tokens.push(key.to_json());
			}
			current = self.tree.parent(at);
		}
		found
	}

	/// A branch is new to the tree: every node with scripts on or below it
	/// isn't ready until they've settled.
	fn await_branch(&mut self, root: NodeId) {
		let nodes = self.tree.descendants(root);
		for node in &nodes {
			if self.tree.attribute(*node, "scripts").and_then(Value::as_array).is_none_or(Vec::is_empty) {
				continue;
			}
			let mut at = *node;
			while self.waits.insert(at, Wait::default()).is_none() && at != root {
				at = self.tree.parent(at).unwrap();
			}
		}
		for node in nodes {
			if self.waits.contains_key(&node) {
				self.checks.push_back(node);
				self.wait_within(node);
			}
		}
	}

	/// A node that isn't ready was added to its parent, which waits for it
	/// unless it's ready already: what's ready stays ready.
	fn wait_within(&mut self, node: NodeId) {
		let above = self.tree.parent(node);
		if self.waits.contains_key(&node)
			&& let Some(above) = above
			&& let Some(wait) = self.waits.get_mut(&above)
		{
			wait.children += 1;
			self.waits.get_mut(&node).unwrap().within = Some(above);
		}
	}

	fn stop_waiting_within(&mut self, node: NodeId) {
		if let Some(above) = self.waits.get_mut(&node).and_then(|wait| wait.within.take())
			&& let Some(wait) = self.waits.get_mut(&above)
		{
			wait.children -= 1;
			self.checks.push_back(above);
		}
	}

	/// Follows changes to the tree in what isn't ready.
	fn track(&mut self, changes: &[crate::tree::Change]) {
		let mut removed = false;
		for (index, change) in changes.iter().enumerate() {
			match &change.kind {
				ChangeKind::Removed { node, .. } => {
					self.stop_waiting_within(*node);
					removed = true;
				}
				ChangeKind::Added { node, replaced, .. } => {
					if let Some(old) = replaced {
						self.stop_waiting_within(*old);
						removed = true;
					}
					if index > 0 && moved_to(changes, index - 1).is_some() {
						self.wait_within(*node);
					} else {
						self.await_branch(*node);
					}
				}
				_ => {}
			}
		}
		if removed && !self.waits.is_empty() {
			self.waits.retain(|node, _| self.tree.exists(*node));
		}
	}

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
