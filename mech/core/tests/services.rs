//! The user agent's side of the provided APIs, with fake realms: every
//! message from a realm is untrusted. A port of the polyfill's
//! services.test.js.

use std::cell::RefCell;
use std::rc::Rc;

use mech_core::services::{ServiceClient, Services};
use serde_json::{Value, json};

struct Realm {
	client: ServiceClient,
	received: Rc<RefCell<Vec<Value>>>,
}

fn realm(services: &Rc<Services>, origin: &str) -> Realm {
	let received = Rc::new(RefCell::new(vec![]));
	let sink = received.clone();
	let client = services.connect(origin.into(), Box::new(move |message| sink.borrow_mut().push(message)));
	Realm { client, received }
}

impl Realm {
	fn send(&self, message: Value) -> bool {
		self.client.receive(&message)
	}

	fn types(&self) -> Vec<String> {
		self.received.borrow().iter().map(|m| m["type"].as_str().unwrap().to_string()).collect()
	}
}

#[test]
fn only_lets_a_realm_release_abort_or_post_on_its_own_ids() {
	let services = Rc::new(Services::default());
	let good = realm(&services, "https://a.example");
	let evil = realm(&services, "https://a.example");
	good.send(json!({ "type": "lock-request", "lockId": 1, "name": "r", "mode": "exclusive" }));
	assert_eq!(*good.received.borrow(), vec![json!({ "type": "lock-granted", "lockId": 1 })]);
	evil.send(json!({ "type": "lock-release", "lockId": 1 }));
	evil.send(json!({ "type": "lock-request", "lockId": 1, "name": "r", "mode": "exclusive", "ifAvailable": true }));
	assert_eq!(*evil.received.borrow(), vec![json!({ "type": "lock-unavailable", "lockId": 1 })]);
	good.send(json!({ "type": "channel-open", "channelId": 1, "name": "c" }));
	evil.send(json!({ "type": "channel-open", "channelId": 7, "name": "c" }));
	evil.send(json!({ "type": "channel-post", "channelId": 1, "data": "forged" }));
	assert_eq!(good.types(), vec!["lock-granted"]);
}

#[test]
fn ignores_malformed_messages() {
	let services = Rc::new(Services::default());
	let r = realm(&services, "https://a.example");
	for message in [
		json!({ "type": "lock-request" }),
		json!({ "type": "lock-request", "lockId": -1, "name": "r", "mode": "exclusive" }),
		json!({ "type": "lock-request", "lockId": 1.5, "name": "r", "mode": "exclusive" }),
		json!({ "type": "lock-request", "lockId": 1, "name": 5, "mode": "exclusive" }),
		json!({ "type": "lock-request", "lockId": 1, "name": "r", "mode": "weird" }),
		json!({ "type": "lock-request", "lockId": 1, "name": "-r", "mode": "exclusive" }),
		json!({ "type": "lock-request", "lockId": 1, "name": "r", "mode": "exclusive", "steal": "yes" }),
		json!({ "type": "channel-open", "channelId": "x", "name": "c" }),
		json!({ "type": "channel-open", "channelId": 1, "name": {} }),
		json!({ "type": "lock-query" }),
	] {
		assert!(r.send(message));
	}
	assert!(r.received.borrow().is_empty());
	assert!(!r.send(json!({ "type": "something-else" })));
}

#[test]
fn queues_in_order_shares_shared_locks_and_steals() {
	let services = Rc::new(Services::default());
	let a = realm(&services, "https://a.example");
	let b = realm(&services, "https://a.example");
	a.send(json!({ "type": "lock-request", "lockId": 1, "name": "r", "mode": "shared" }));
	b.send(json!({ "type": "lock-request", "lockId": 1, "name": "r", "mode": "shared" }));
	a.send(json!({ "type": "lock-request", "lockId": 2, "name": "r", "mode": "exclusive" }));
	b.send(json!({ "type": "lock-request", "lockId": 2, "name": "r", "mode": "shared" }));
	assert_eq!(a.types(), vec!["lock-granted"]);
	assert_eq!(b.types(), vec!["lock-granted"]);
	a.send(json!({ "type": "lock-release", "lockId": 1 }));
	b.send(json!({ "type": "lock-release", "lockId": 1 }));
	assert_eq!(a.types(), vec!["lock-granted", "lock-granted"]);
	b.send(json!({ "type": "lock-request", "lockId": 3, "name": "r", "mode": "exclusive", "steal": true }));
	assert_eq!(a.types(), vec!["lock-granted", "lock-granted", "lock-stolen"]);
	assert_eq!(b.types(), vec!["lock-granted", "lock-granted"]);
	b.send(json!({ "type": "lock-query", "queryId": 9 }));
	let snapshot = b.received.borrow().last().unwrap().clone();
	assert_eq!(snapshot["held"].as_array().unwrap().len(), 1);
	assert_eq!(snapshot["pending"].as_array().unwrap().len(), 1);
}

#[test]
fn keeps_origins_apart_and_releases_everything_on_close() {
	let services = Rc::new(Services::default());
	let a = realm(&services, "https://a.example");
	let other = realm(&services, "https://other.example");
	let b = realm(&services, "https://a.example");
	a.send(json!({ "type": "lock-request", "lockId": 1, "name": "r", "mode": "exclusive" }));
	other.send(json!({ "type": "lock-request", "lockId": 1, "name": "r", "mode": "exclusive" }));
	b.send(json!({ "type": "lock-request", "lockId": 1, "name": "r", "mode": "exclusive" }));
	assert_eq!(other.types(), vec!["lock-granted"]);
	assert!(b.types().is_empty());
	for r in [&a, &other, &b] {
		r.send(json!({ "type": "channel-open", "channelId": 1, "name": "c" }));
	}
	a.send(json!({ "type": "channel-post", "channelId": 1, "data": { "x": 1 } }));
	assert_eq!(b.received.borrow().last().unwrap(), &json!({ "type": "channel-message", "channelId": 1, "data": { "x": 1 } }));
	assert_eq!(other.types(), vec!["lock-granted"]);
	drop(a);
	assert_eq!(b.types(), vec!["channel-message", "lock-granted"]);
}

#[test]
fn caps_how_many_locks_and_channels_a_realm_can_have() {
	let services = Rc::new(Services::new(2));
	let r = realm(&services, "https://a.example");
	for lock_id in [1, 2, 3] {
		r.send(json!({ "type": "lock-request", "lockId": lock_id, "name": format!("r{lock_id}"), "mode": "exclusive" }));
	}
	assert_eq!(r.types(), vec!["lock-granted", "lock-granted", "lock-unavailable"]);
	let other = realm(&services, "https://a.example");
	for channel_id in [1, 2, 3] {
		r.send(json!({ "type": "channel-open", "channelId": channel_id, "name": "c" }));
	}
	other.send(json!({ "type": "channel-open", "channelId": 1, "name": "c" }));
	other.send(json!({ "type": "channel-post", "channelId": 1, "data": "x" }));
	assert_eq!(r.types().iter().filter(|t| *t == "channel-message").count(), 2);
}

#[test]
fn a_file_store_takes_scopes_too_long_for_a_file_name() {
	use mech_core::services::{Change, FileStore, Store};
	let dir = std::env::temp_dir().join(format!("mech-storage-long-{}", std::process::id()));
	let _ = std::fs::remove_dir_all(&dir);
	let store = FileStore::new(dir.clone());
	let scopes = ["1", "2"].map(|end| format!("https://a.example data:text/javascript,{}{end}", "x".repeat(5000)));
	for scope in &scopes {
		store.write(scope, &Change::Set { area: "default".into(), key: "k".into(), value: json!(scope) });
	}
	for scope in &scopes {
		assert_eq!(store.load(scope), vec![("default".to_string(), "k".to_string(), json!(scope))]);
	}
	let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_file_store_keeps_storage_across_user_agents_one_file_per_scope() {
	use mech_core::services::FileStore;
	let dir = std::env::temp_dir().join(format!("mech-storage-{}", std::process::id()));
	let _ = std::fs::remove_dir_all(&dir);
	{
		let services = Rc::new(Services::with_storage(1000, 1000, Rc::new(FileStore::new(dir.clone()))));
		let a = realm(&services, "https://a.example");
		a.send(json!({ "type": "storage", "requestId": 1, "method": "set", "area": "default", "key": "k", "value": { "kept": [1, 2] } }));
		a.send(json!({ "type": "storage", "requestId": 2, "method": "set", "area": "default", "key": "gone", "value": 1 }));
		a.send(json!({ "type": "storage", "requestId": 3, "method": "delete", "area": "default", "key": "gone" }));
		a.send(json!({ "type": "storage", "requestId": 4, "method": "set", "area": "cleared", "key": "x", "value": 1 }));
		a.send(json!({ "type": "storage", "requestId": 5, "method": "clear", "area": "cleared" }));
		let b = realm(&services, "http://b.example:8080");
		b.send(json!({ "type": "storage", "requestId": 1, "method": "set", "area": "default", "key": "k", "value": "b" }));
	}
	let mut files: Vec<String> = std::fs::read_dir(&dir).unwrap().map(|entry| entry.unwrap().file_name().into_string().unwrap()).collect();
	files.sort();
	assert_eq!(files, vec!["http%3A%2F%2Fb.example%3A8080.json", "https%3A%2F%2Fa.example.json"]);
	let services = Rc::new(Services::with_storage(1000, 1000, Rc::new(FileStore::new(dir.clone()))));
	let a = realm(&services, "https://a.example");
	a.send(json!({ "type": "storage", "requestId": 1, "method": "entries", "area": "default" }));
	a.send(json!({ "type": "storage", "requestId": 2, "method": "keys", "area": "cleared" }));
	assert_eq!(*a.received.borrow(), vec![
		json!({ "type": "storage-result", "requestId": 1, "value": [["k", { "kept": [1, 2] }]] }),
		json!({ "type": "storage-result", "requestId": 2, "value": [] }),
	]);
	let _ = std::fs::remove_dir_all(&dir);
}
