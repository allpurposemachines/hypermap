//! The user agent's side of the APIs it provides to scripts (#37): Web
//! Locks, BroadcastChannel and storage, shared by every realm of the same
//! scope (see scope_of) open in the user agent. Each realm is a client. Its
//! messages are untrusted: ids are its own, and malformed messages are
//! dropped. A port of the polyfill's services.js; see spec/realm-protocol.md.

use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt;
use std::rc::Rc;

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use url::Url;

/// What a script shares storage, locks and channels with: other scripts from
/// its origin, running for resources of one origin. So a service's own
/// scripts share, and a third party's get nothing of the service's. An opaque
/// origin (a data: URL's) is no other script's, so such a script shares only
/// with itself.
pub fn scope_of(resource: &Url, script: &Url) -> String {
	let origin = script.origin();
	let script = if origin.is_tuple() { origin.ascii_serialization() } else { script.to_string() };
	format!("{} {script}", resource.origin().ascii_serialization())
}

type Send = Box<dyn Fn(Value)>;

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
struct ClientId(u64);

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Mode {
	Exclusive,
	Shared,
}

impl Mode {
	fn as_str(self) -> &'static str {
		match self {
			Mode::Exclusive => "exclusive",
			Mode::Shared => "shared",
		}
	}
}

#[derive(Clone, PartialEq, Debug)]
struct Lock {
	client: ClientId,
	lock_id: u64,
	name: String,
	mode: Mode,
}

#[derive(Default)]
struct Queue {
	held: Vec<Lock>,
	queue: Vec<Lock>,
}

struct Client {
	scope: String,
	send: Send,
	locks: HashMap<u64, String>,
	channels: HashMap<u64, String>,
}

/// A change to a scope's storage, for a store to keep.
#[derive(Clone, Debug, PartialEq)]
pub enum Change {
	Set { area: String, key: String, value: Value },
	Delete { area: String, key: String },
	Clear { area: String },
}

/// Where storage is kept between runs. Every scope's entries are loaded
/// once, when a realm of that scope first uses storage; every change is
/// then written, in order.
pub trait Store {
	/// Every (area, key, value) the scope has.
	fn load(&self, scope: &str) -> Vec<(String, String, Value)>;
	fn write(&self, scope: &str, change: &Change);
}

/// A store that keeps nothing beyond the user agent's lifetime.
#[derive(Default, Debug)]
pub struct MemoryStore;

impl Store for MemoryStore {
	fn load(&self, _origin: &str) -> Vec<(String, String, Value)> {
		vec![]
	}

	fn write(&self, _origin: &str, _change: &Change) {}
}

/// A store on disk: a JSON file per scope in a directory, holding a list
/// of [area, key, value], rewritten whole (through a temporary file and a
/// rename) on each change.
#[derive(Debug)]
pub struct FileStore {
	dir: std::path::PathBuf,
}

impl FileStore {
	pub fn new(dir: std::path::PathBuf) -> Self {
		FileStore { dir }
	}

	fn path(&self, scope: &str) -> std::path::PathBuf {
		let name: String = scope
			.bytes()
			.map(|b| if b.is_ascii_alphanumeric() || b == b'.' || b == b'-' { (b as char).to_string() } else { format!("%{b:02X}") })
			.collect();
		// A data: script's scope holds its whole URL, which can be too long
		// for a file's name.
		let name = if name.len() > 200 { format!("{:x}", Sha256::digest(scope)) } else { name };
		self.dir.join(format!("{name}.json"))
	}
}

impl Store for FileStore {
	fn load(&self, scope: &str) -> Vec<(String, String, Value)> {
		let Ok(text) = std::fs::read_to_string(self.path(scope)) else { return vec![] };
		let entries: Vec<(String, String, Value)> = serde_json::from_str(&text).unwrap_or_default();
		entries
	}

	fn write(&self, scope: &str, change: &Change) {
		let mut entries = self.load(scope);
		match change {
			Change::Set { area, key, value } => match entries.iter_mut().find(|(a, k, _)| a == area && k == key) {
				Some(entry) => entry.2 = value.clone(),
				None => entries.push((area.clone(), key.clone(), value.clone())),
			},
			Change::Delete { area, key } => entries.retain(|(a, k, _)| a != area || k != key),
			Change::Clear { area } => entries.retain(|(a, _, _)| a != area),
		}
		let path = self.path(scope);
		let temporary = path.with_extension("json.tmp");
		let written = std::fs::create_dir_all(&self.dir)
			.and_then(|()| std::fs::write(&temporary, serde_json::to_string(&entries).unwrap_or_default()))
			.and_then(|()| std::fs::rename(&temporary, &path));
		if let Err(error) = written {
			eprintln!("mech: couldn't keep storage for {scope}: {error}");
		}
	}
}

/// Keys order by UTF-16 code units, as IndexedDB's and JavaScript's do.
#[derive(Clone, PartialEq, Eq, Debug)]
struct Key(String);

impl Ord for Key {
	fn cmp(&self, other: &Self) -> std::cmp::Ordering {
		self.0.encode_utf16().cmp(other.0.encode_utf16())
	}
}

impl PartialOrd for Key {
	fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
		Some(self.cmp(other))
	}
}

/// What an entry counts against its scope's quota: its key and its
/// value's JSON text, in UTF-16 code units.
fn size_of(key: &str, value: &Value) -> usize {
	key.encode_utf16().count() + value.to_string().encode_utf16().count()
}

#[derive(Default)]
struct Storage {
	areas: HashMap<String, BTreeMap<Key, Value>>,
	used: usize,
}

impl Storage {
	fn put(&mut self, area: String, key: String, value: Value) {
		self.used += size_of(&key, &value);
		if let Some(old) = self.areas.entry(area).or_default().insert(Key(key.clone()), value) {
			self.used -= size_of(&key, &old);
		}
	}
}

#[derive(Default)]
struct State {
	storage: HashMap<String, Storage>,
	clients: HashMap<ClientId, Client>,
	locks: HashMap<(String, String), Queue>,
	// (scope, name) -> open channels, as (client, channel id)
	channels: HashMap<(String, String), HashSet<(ClientId, u64)>>,
	next_client: u64,
}

pub struct Services {
	limit: usize,
	quota: usize,
	store: Rc<dyn Store>,
	state: RefCell<State>,
}

impl fmt::Debug for Services {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		f.debug_struct("Services").field("clients", &self.state.borrow().clients.len()).finish()
	}
}

impl Default for Services {
	fn default() -> Self {
		Services::new(1000)
	}
}

/// A realm's handle on the services.
pub struct ServiceClient {
	services: Rc<Services>,
	id: ClientId,
}

fn id(value: Option<&Value>) -> Option<u64> {
	value?.as_u64()
}

fn free(queue: &Queue, mode: Mode) -> bool {
	queue.held.is_empty() || (mode == Mode::Shared && queue.held.iter().all(|lock| lock.mode == Mode::Shared))
}

impl Services {
	/// limit caps each realm's locks (held or queued) and open channels.
	/// Storage is kept in memory, with a quota of 5,000,000 per scope.
	pub fn new(limit: usize) -> Self {
		Services::with_storage(limit, 5_000_000, Rc::new(MemoryStore))
	}

	/// quota caps each scope's storage, kept in store.
	pub fn with_storage(limit: usize, quota: usize, store: Rc<dyn Store>) -> Self {
		Services { limit, quota, store, state: RefCell::new(State::default()) }
	}

	pub fn connect(self: &Rc<Self>, scope: String, send: Send) -> ServiceClient {
		let mut state = self.state.borrow_mut();
		let id = ClientId(state.next_client);
		state.next_client += 1;
		state.clients.insert(id, Client { scope, send, locks: HashMap::new(), channels: HashMap::new() });
		ServiceClient { services: self.clone(), id }
	}

	fn send(&self, client: ClientId, message: Value) {
		// Sending only queues the message for the realm, so it's safe to do
		// with the state borrowed.
		if let Some(client) = self.state.borrow().clients.get(&client) {
			(client.send)(message);
		}
	}

	fn receive(&self, client: ClientId, message: &Value) -> bool {
		let Some(kind) = message.get("type").and_then(Value::as_str) else { return false };
		if !kind.starts_with("lock-") && !kind.starts_with("channel-") && kind != "storage" {
			return false;
		}
		if !self.state.borrow().clients.contains_key(&client) {
			return true;
		}
		match kind {
			"lock-request" => self.request(client, message),
			"lock-release" => {
				if let Some(lock_id) = id(message.get("lockId")) {
					self.release(client, lock_id);
				}
			}
			"lock-abort" => {
				if let Some(lock_id) = id(message.get("lockId")) {
					self.abort(client, lock_id);
				}
			}
			"lock-query" => {
				if let Some(query_id) = id(message.get("queryId")) {
					let (held, pending) = self.snapshot(client);
					self.send(client, json!({ "type": "lock-snapshot", "queryId": query_id, "held": held, "pending": pending }));
				}
			}
			"storage" => {
				if let Some(request_id) = id(message.get("requestId")) {
					let answer = self.storage(client, message);
					let mut result = json!({ "type": "storage-result", "requestId": request_id });
					match answer {
						Ok(Some(value)) => result["value"] = value,
						Ok(None) => {}
						Err((name, message)) => result["error"] = json!({ "name": name, "message": message }),
					}
					self.send(client, result);
				}
			}
			"channel-open" => self.open(client, message),
			"channel-post" => self.post(client, message),
			"channel-close" => {
				if let Some(channel_id) = id(message.get("channelId")) {
					self.close_channel(client, channel_id);
				}
			}
			_ => {}
		}
		true
	}

	// -- Storage -----------------------------------------------------------------

	fn storage(&self, client: ClientId, message: &Value) -> Result<Option<Value>, (&'static str, String)> {
		let method = message.get("method").and_then(Value::as_str).unwrap_or_default();
		if !matches!(method, "get" | "set" | "delete" | "clear" | "keys" | "entries") {
			return Err(("NotSupportedError", format!("Unknown storage method {method}")));
		}
		let Some(area) = message.get("area").and_then(Value::as_str) else {
			return Err(("DataError", "A storage area's name must be a string".into()));
		};
		let key = message.get("key").and_then(Value::as_str);
		if matches!(method, "get" | "set" | "delete") && key.is_none() {
			return Err(("DataError", "A storage key must be a string".into()));
		}
		let value = message.get("value");
		// Anything that arrives as JSON is a JSON value; only a missing one is wrong.
		if method == "set" && value.is_none() {
			return Err(("DataError", "A stored value must be a JSON value".into()));
		}
		let scope = self.state.borrow().clients[&client].scope.clone();
		self.load(&scope);
		let mut state = self.state.borrow_mut();
		let storage = state.storage.get_mut(&scope).unwrap();
		let entries = storage.areas.get(area);
		let change = match method {
			"get" => return Ok(entries.and_then(|entries| entries.get(&Key(key.unwrap().into())).cloned())),
			"keys" => return Ok(Some(Value::Array(entries.map(|entries| entries.keys().map(|k| json!(k.0)).collect()).unwrap_or_default()))),
			"entries" => return Ok(Some(Value::Array(entries.map(|entries| entries.iter().map(|(k, v)| json!([k.0, v])).collect()).unwrap_or_default()))),
			"set" => {
				let (key, value) = (key.unwrap(), value.unwrap());
				let before = entries.and_then(|entries| entries.get(&Key(key.into()))).map_or(0, |old| size_of(key, old));
				if storage.used - before + size_of(key, value) > self.quota {
					return Err(("QuotaExceededError", "The scope's storage quota is used up".into()));
				}
				storage.put(area.into(), key.into(), value.clone());
				Change::Set { area: area.into(), key: key.into(), value: value.clone() }
			}
			"delete" => {
				let key = key.unwrap();
				let Some(old) = storage.areas.get_mut(area).and_then(|entries| entries.remove(&Key(key.into()))) else { return Ok(None) };
				storage.used -= size_of(key, &old);
				Change::Delete { area: area.into(), key: key.into() }
			}
			_ => {
				if let Some(entries) = storage.areas.remove(area) {
					storage.used -= entries.iter().map(|(k, v)| size_of(&k.0, v)).sum::<usize>();
				}
				Change::Clear { area: area.into() }
			}
		};
		drop(state);
		self.store.write(&scope, &change);
		Ok(None)
	}

	fn load(&self, scope: &str) {
		if self.state.borrow().storage.contains_key(scope) {
			return;
		}
		let mut storage = Storage::default();
		for (area, key, value) in self.store.load(scope) {
			storage.put(area, key, value);
		}
		self.state.borrow_mut().storage.insert(scope.into(), storage);
	}

	// -- Locks -------------------------------------------------------------------

	fn request(&self, client: ClientId, message: &Value) {
		let (Some(lock_id), Some(name)) = (id(message.get("lockId")), message.get("name").and_then(Value::as_str)) else { return };
		let mode = match message.get("mode").and_then(Value::as_str) {
			Some("exclusive") => Mode::Exclusive,
			Some("shared") => Mode::Shared,
			_ => return,
		};
		let flag = |key: &str| match message.get(key) {
			None => Some(false),
			Some(Value::Bool(value)) => Some(*value),
			Some(_) => None,
		};
		let (Some(if_available), Some(steal)) = (flag("ifAvailable"), flag("steal")) else { return };
		if name.starts_with('-') {
			return;
		}
		let scope = {
			let state = self.state.borrow();
			let owner = &state.clients[&client];
			if owner.locks.contains_key(&lock_id) {
				return;
			}
			if owner.locks.len() >= self.limit {
				drop(state);
				self.send(client, json!({ "type": "lock-unavailable", "lockId": lock_id }));
				return;
			}
			owner.scope.clone()
		};
		let lock = Lock { client, lock_id, name: name.to_string(), mode };
		let key = (scope, name.to_string());
		if steal {
			let stolen = std::mem::take(&mut self.state.borrow_mut().locks.entry(key.clone()).or_default().held);
			for held in stolen {
				if let Some(holder) = self.state.borrow_mut().clients.get_mut(&held.client) {
					holder.locks.remove(&held.lock_id);
				}
				self.send(held.client, json!({ "type": "lock-stolen", "lockId": held.lock_id }));
			}
			self.grant(&key, lock);
			return;
		}
		let grantable = {
			let state = self.state.borrow();
			state.locks.get(&key).is_none_or(|queue| queue.queue.is_empty() && free(queue, mode))
		};
		if grantable {
			self.grant(&key, lock);
		} else if if_available {
			self.send(client, json!({ "type": "lock-unavailable", "lockId": lock_id }));
		} else {
			let mut state = self.state.borrow_mut();
			state.clients.get_mut(&client).unwrap().locks.insert(lock_id, name.to_string());
			state.locks.entry(key).or_default().queue.push(lock);
		}
	}

	fn grant(&self, key: &(String, String), lock: Lock) {
		let (client, lock_id) = (lock.client, lock.lock_id);
		{
			let mut state = self.state.borrow_mut();
			if let Some(owner) = state.clients.get_mut(&client) {
				owner.locks.insert(lock_id, lock.name.clone());
			}
			state.locks.entry(key.clone()).or_default().held.push(lock);
		}
		self.send(client, json!({ "type": "lock-granted", "lockId": lock_id }));
	}

	fn release(&self, client: ClientId, lock_id: u64) {
		let key = {
			let mut state = self.state.borrow_mut();
			let Some(owner) = state.clients.get_mut(&client) else { return };
			let Some(name) = owner.locks.remove(&lock_id) else { return };
			let key = (owner.scope.clone(), name);
			if let Some(queue) = state.locks.get_mut(&key) {
				queue.held.retain(|lock| !(lock.client == client && lock.lock_id == lock_id));
				queue.queue.retain(|lock| !(lock.client == client && lock.lock_id == lock_id));
			}
			key
		};
		self.process(&key);
	}

	// Only a request still waiting can be aborted; a granted one is released.
	fn abort(&self, client: ClientId, lock_id: u64) {
		let queued = {
			let state = self.state.borrow();
			let Some(owner) = state.clients.get(&client) else { return };
			let Some(name) = owner.locks.get(&lock_id) else { return };
			state.locks.get(&(owner.scope.clone(), name.clone())).is_some_and(|queue| queue.queue.iter().any(|l| l.client == client && l.lock_id == lock_id))
		};
		if queued {
			self.release(client, lock_id);
		}
	}

	// Grants queued requests, in order, while they can be.
	fn process(&self, key: &(String, String)) {
		loop {
			let next = {
				let mut state = self.state.borrow_mut();
				let Some(queue) = state.locks.get_mut(key) else { return };
				match queue.queue.first() {
					Some(next) if free(queue, next.mode) => Some(queue.queue.remove(0)),
					_ => {
						if queue.held.is_empty() && queue.queue.is_empty() {
							state.locks.remove(key);
						}
						None
					}
				}
			};
			match next {
				Some(lock) => {
					// Already recorded as the client's when it was queued.
					let (client, lock_id) = (lock.client, lock.lock_id);
					self.state.borrow_mut().locks.entry(key.clone()).or_default().held.push(lock);
					self.send(client, json!({ "type": "lock-granted", "lockId": lock_id }));
				}
				None => return,
			}
		}
	}

	fn snapshot(&self, client: ClientId) -> (Vec<Value>, Vec<Value>) {
		let state = self.state.borrow();
		let scope = &state.clients[&client].scope;
		let describe = |lock: &Lock| json!({ "name": lock.name, "mode": lock.mode.as_str(), "clientId": format!("client-{}", lock.client.0) });
		let (mut held, mut pending) = (vec![], vec![]);
		let mut keys: Vec<&(String, String)> = state.locks.keys().filter(|(o, _)| o == scope).collect();
		keys.sort();
		for key in keys {
			let queue = &state.locks[key];
			held.extend(queue.held.iter().map(describe));
			pending.extend(queue.queue.iter().map(describe));
		}
		(held, pending)
	}

	// -- Channels ----------------------------------------------------------------

	fn open(&self, client: ClientId, message: &Value) {
		let (Some(channel_id), Some(name)) = (id(message.get("channelId")), message.get("name").and_then(Value::as_str)) else { return };
		let mut state = self.state.borrow_mut();
		let owner = state.clients.get_mut(&client).unwrap();
		if owner.channels.contains_key(&channel_id) || owner.channels.len() >= self.limit {
			return;
		}
		owner.channels.insert(channel_id, name.to_string());
		let key = (owner.scope.clone(), name.to_string());
		state.channels.entry(key).or_default().insert((client, channel_id));
	}

	// Delivers to every other open channel of the same name and scope, in
	// any realm, as BroadcastChannel does.
	fn post(&self, client: ClientId, message: &Value) {
		let Some(channel_id) = id(message.get("channelId")) else { return };
		let Some(data) = message.get("data") else { return };
		let targets: Vec<(ClientId, u64)> = {
			let state = self.state.borrow();
			let owner = &state.clients[&client];
			let Some(name) = owner.channels.get(&channel_id) else { return };
			let mut ends: Vec<(ClientId, u64)> = state.channels.get(&(owner.scope.clone(), name.clone())).into_iter().flatten().copied().collect();
			ends.sort_by_key(|(c, i)| (c.0, *i));
			ends.into_iter().filter(|end| *end != (client, channel_id)).collect()
		};
		for (target, channel) in targets {
			self.send(target, json!({ "type": "channel-message", "channelId": channel, "data": data }));
		}
	}

	fn close_channel(&self, client: ClientId, channel_id: u64) {
		let mut state = self.state.borrow_mut();
		let Some(owner) = state.clients.get_mut(&client) else { return };
		let Some(name) = owner.channels.remove(&channel_id) else { return };
		let key = (owner.scope.clone(), name);
		if let Some(ends) = state.channels.get_mut(&key) {
			ends.remove(&(client, channel_id));
			if ends.is_empty() {
				state.channels.remove(&key);
			}
		}
	}

	fn close(&self, client: ClientId) {
		let (channels, locks) = {
			let state = self.state.borrow();
			let Some(owner) = state.clients.get(&client) else { return };
			(owner.channels.keys().copied().collect::<Vec<_>>(), owner.locks.keys().copied().collect::<Vec<_>>())
		};
		for channel in channels {
			self.close_channel(client, channel);
		}
		for lock in locks {
			self.release(client, lock);
		}
		self.state.borrow_mut().clients.remove(&client);
	}
}

impl ServiceClient {
	/// Takes a message from the realm, returning whether it was for the
	/// services.
	pub fn receive(&self, message: &Value) -> bool {
		self.services.receive(self.id, message)
	}

	/// Releases everything the realm holds.
	pub fn close(&self) {
		self.services.close(self.id);
	}
}

impl Drop for ServiceClient {
	fn drop(&mut self) {
		self.close();
	}
}
