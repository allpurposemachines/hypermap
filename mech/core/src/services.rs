//! The user agent's side of the APIs it provides to scripts (#37): Web
//! Locks and BroadcastChannel, scoped to the resource's origin and shared by
//! every page of that origin open in the user agent. Each realm is a
//! client. Its messages are untrusted: ids are its own, and malformed
//! messages are dropped. A port of the polyfill's services.js; see
//! spec/realm-protocol.md.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::rc::Rc;

use serde_json::{Value, json};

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
	origin: String,
	send: Send,
	locks: HashMap<u64, String>,
	channels: HashMap<u64, String>,
}

#[derive(Default)]
struct State {
	clients: HashMap<ClientId, Client>,
	locks: HashMap<(String, String), Queue>,
	// (origin, name) -> open channels, as (client, channel id)
	channels: HashMap<(String, String), HashSet<(ClientId, u64)>>,
	next_client: u64,
}

pub struct Services {
	limit: usize,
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
	pub fn new(limit: usize) -> Self {
		Services { limit, state: RefCell::new(State::default()) }
	}

	pub fn connect(self: &Rc<Self>, origin: String, send: Send) -> ServiceClient {
		let mut state = self.state.borrow_mut();
		let id = ClientId(state.next_client);
		state.next_client += 1;
		state.clients.insert(id, Client { origin, send, locks: HashMap::new(), channels: HashMap::new() });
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
		if !kind.starts_with("lock-") && !kind.starts_with("channel-") {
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
		let origin = {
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
			owner.origin.clone()
		};
		let lock = Lock { client, lock_id, name: name.to_string(), mode };
		let key = (origin, name.to_string());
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
			let key = (owner.origin.clone(), name);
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
			state.locks.get(&(owner.origin.clone(), name.clone())).is_some_and(|queue| queue.queue.iter().any(|l| l.client == client && l.lock_id == lock_id))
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
		let origin = &state.clients[&client].origin;
		let describe = |lock: &Lock| json!({ "name": lock.name, "mode": lock.mode.as_str(), "clientId": format!("client-{}", lock.client.0) });
		let (mut held, mut pending) = (vec![], vec![]);
		let mut keys: Vec<&(String, String)> = state.locks.keys().filter(|(o, _)| o == origin).collect();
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
		let key = (owner.origin.clone(), name.to_string());
		state.channels.entry(key).or_default().insert((client, channel_id));
	}

	// Delivers to every other open channel of the same name and origin, in
	// any realm, as BroadcastChannel does.
	fn post(&self, client: ClientId, message: &Value) {
		let Some(channel_id) = id(message.get("channelId")) else { return };
		let Some(data) = message.get("data") else { return };
		let targets: Vec<(ClientId, u64)> = {
			let state = self.state.borrow();
			let owner = &state.clients[&client];
			let Some(name) = owner.channels.get(&channel_id) else { return };
			let mut ends: Vec<(ClientId, u64)> = state.channels.get(&(owner.origin.clone(), name.clone())).into_iter().flatten().copied().collect();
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
		let key = (owner.origin.clone(), name);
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
