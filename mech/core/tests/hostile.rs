//! A hostile realm can send anything on its port. The user agent must
//! confine each realm to its own instances, subtrees and events: a port of
//! the polyfill's "a hostile sandbox" tests, with realms the test speaks for.

use std::cell::RefCell;
use std::rc::Rc;
use std::time::Duration;

use mech_core::page::{Page, PageOptions};
use mech_core::realm::{RealmChannel, RealmHost};
use mech_core::resource::parse_resource;
use mech_core::Error;
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};
use url::Url;

/// The realm side of a fake realm: what the user agent sent, and a way to
/// send anything back.
struct FakeRealm {
	url: Url,
	to_ua: mpsc::UnboundedSender<Value>,
	from_ua: mpsc::UnboundedReceiver<Value>,
}

#[derive(Default)]
struct FakeHost {
	realms: RefCell<Vec<Rc<RefCell<FakeRealm>>>>,
}

impl RealmHost for FakeHost {
	fn create(&self, script: &Url, _origins: &[String], _space: mech_core::network::AddressSpace) -> Result<RealmChannel, Error> {
		let (to_realm, from_ua) = mpsc::unbounded_channel();
		let (to_ua, from_realm) = mpsc::unbounded_channel();
		self.realms.borrow_mut().push(Rc::new(RefCell::new(FakeRealm { url: script.clone(), to_ua, from_ua })));
		Ok(RealmChannel::new(to_realm, from_realm, || oneshot::channel().1))
	}
}

impl FakeRealm {
	/// Answers load and start as an honest realm would, and events as not
	/// canceled if answer is set, returning the other messages and the
	/// instance ids started.
	fn pump_with(&mut self, answer: bool) -> (Vec<Value>, Vec<u64>) {
		let (mut others, mut started) = (vec![], vec![]);
		while let Ok(message) = self.from_ua.try_recv() {
			match message["type"].as_str() {
				Some("load") => self.send(json!({ "type": "loaded" })),
				Some("start") => {
					let id = message["id"].as_u64().unwrap();
					started.push(id);
					self.send(json!({ "type": "started", "id": id }));
					self.send(json!({ "type": "settled", "id": id }));
				}
				Some("event") if answer => {
					self.send(json!({ "type": "event-result", "eventId": message["eventId"], "canceled": false }));
					others.push(message);
				}
				_ => others.push(message),
			}
		}
		(others, started)
	}

	fn pump(&mut self) -> (Vec<Value>, Vec<u64>) {
		self.pump_with(true)
	}

	fn send(&self, message: Value) {
		let _ = self.to_ua.send(message);
	}
}

async fn settle() {
	tokio::time::sleep(Duration::from_millis(20)).await;
}

fn local(test: impl std::future::Future<Output = ()>) {
	let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
	tokio::task::LocalSet::new().block_on(&runtime, test);
}

struct Hostile {
	page: Rc<Page>,
	good: Rc<RefCell<FakeRealm>>,
	evil: Rc<RefCell<FakeRealm>>,
	good_id: u64,
	evil_id: u64,
}

async fn hostile(json: Value, options: PageOptions) -> Hostile {
	let url = Url::parse("https://service.example/resource").unwrap();
	let host = Rc::new(FakeHost::default());
	let page = Page::new(parse_resource(&json.to_string(), &url).unwrap(), url, host.clone(), options);
	let start = page.start_scripts();
	let pump = async {
		let mut ids = std::collections::HashMap::new();
		while ids.len() < 2 {
			settle().await;
			for realm in host.realms.borrow().iter() {
				let (_, started) = realm.borrow_mut().pump();
				for id in started {
					ids.insert(realm.borrow().url.path().to_string(), id);
				}
			}
		}
		ids
	};
	let (_, ids) = tokio::join!(start, pump);
	let find = |name: &str| host.realms.borrow().iter().find(|r| r.borrow().url.path() == name).unwrap().clone();
	Hostile { page, good: find("/good.js"), evil: find("/evil.js"), good_id: ids["/good.js"], evil_id: ids["/evil.js"] }
}

fn resource() -> Value {
	json!({ "good": { "#": { "scripts": ["/good.js"] }, "secret": 1 }, "a": { "#": { "scripts": ["/evil.js"] }, "go": { "#": { "href": "/go" } } }, "ab": { "kept": true } })
}

#[test]
fn cannot_sync_or_act_on_another_realms_instances() {
	local(async {
		let Hostile { page, evil, good_id, .. } = hostile(resource(), PageOptions::default()).await;
		evil.borrow().send(json!({ "type": "ops", "id": good_id, "ops": [{ "t": "value", "p": ["secret"], "v": 666 }] }));
		evil.borrow().send(json!({ "type": "act", "id": good_id, "actId": 0, "action": "input", "path": "/secret", "value": 666 }));
		settle().await;
		assert_eq!(page.source("/good/secret").unwrap(), 1);
	});
}

#[test]
fn cannot_reach_outside_its_subtree() {
	local(async {
		let Hostile { page, evil, evil_id, .. } = hostile(resource(), PageOptions::default()).await;
		evil.borrow().send(json!({ "type": "act", "id": evil_id, "actId": 0, "action": "input", "path": "b/kept", "value": false }));
		evil.borrow().send(json!({ "type": "ops", "id": evil_id, "ops": [{ "t": "set", "p": [], "k": "x", "n": [2, null, 1] }, { "t": "value", "p": ["..", "ab", "kept"], "v": false }] }));
		settle().await;
		assert_eq!(page.source("/ab/kept").unwrap(), true);
		assert_eq!(page.source("/a/x").unwrap(), 1);
		let (messages, _) = evil.borrow_mut().pump();
		let sync: Vec<&Value> = messages.iter().filter(|m| m["type"] == "sync").flat_map(|m| m["items"].as_array().unwrap()).filter(|item| item["t"] != "ready").collect();
		assert_eq!(sync, vec![&json!({ "t": "ack" }), &json!({ "t": "nack" })]);
		let act = messages.iter().find(|m| m["type"] == "act-result").unwrap();
		assert_eq!(act["error"]["name"], "SyntaxError");
	});
}

#[test]
fn cannot_navigate_without_activation() {
	local(async {
		let Hostile { page, evil, evil_id, .. } = hostile(resource(), PageOptions::default()).await;
		let activated = Rc::new(RefCell::new(0));
		let count = activated.clone();
		page.set_activation(Box::new(move |_, _| {
			*count.borrow_mut() += 1;
			Box::pin(async { Ok(()) })
		}));
		evil.borrow().send(json!({ "type": "act", "id": evil_id, "actId": 0, "action": "use", "path": "/go" }));
		settle().await;
		evil.borrow_mut().pump();
		settle().await;
		let (messages, _) = evil.borrow_mut().pump();
		assert_eq!(messages.iter().find(|m| m["type"] == "act-result").unwrap()["error"]["name"], "NotAllowedError");
		assert_eq!(*activated.borrow(), 0);
	});
}

#[test]
fn cannot_answer_another_realms_events() {
	local(async {
		let Hostile { page, good, evil, .. } = hostile(
			json!({ "good": { "#": { "scripts": ["/good.js"] }, "v": 0 }, "a": { "#": { "scripts": ["/evil.js"] } } }),
			PageOptions { event_timeout: Duration::from_millis(200), ..Default::default() },
		)
		.await;
		let input = page.input("/good/v", json!(1));
		let forge = async {
			settle().await;
			let (messages, _) = good.borrow_mut().pump_with(false);
			let event = messages.iter().find(|m| m["type"] == "event").expect("an event for the honest realm");
			evil.borrow().send(json!({ "type": "event-result", "eventId": event["eventId"], "canceled": true }));
		};
		let (changed, _) = tokio::join!(input, forge);
		assert!(changed.unwrap());
		assert_eq!(page.source("/good/v").unwrap(), 1);
	});
}

#[test]
fn ignores_malformed_messages() {
	local(async {
		let Hostile { page, evil, evil_id, .. } = hostile(resource(), PageOptions::default()).await;
		for message in [
			json!(null), json!(1), json!("x"), json!([]), json!({ "type": "ops" }), json!({ "type": "ops", "id": evil_id, "ops": "x" }),
			json!({ "type": "ops", "id": evil_id, "ops": [null, 1, { "t": "set" }, { "t": "set", "p": [], "k": "#", "n": [2, null, 1] }] }),
			json!({ "type": "act", "id": evil_id, "path": 1 }), json!({ "type": "act", "id": evil_id, "actId": 1, "action": "nope", "path": "" }),
			json!({ "type": "nope" }), json!({ "type": "event-result", "eventId": "x" }),
		] {
			evil.borrow().send(message);
		}
		settle().await;
		assert_eq!(page.source("/good/secret").unwrap(), 1);
		assert_eq!(page.source("/a").unwrap(), json!({ "#": { "scripts": ["/evil.js"] }, "go": { "#": { "href": "/go" } } }));
	});
}

#[test]
fn a_realm_that_dies_before_loading_fails_its_scripts() {
	local(async {
		let url = Url::parse("https://service.example/resource").unwrap();
		let host = Rc::new(FakeHost::default());
		let page = Page::new(parse_resource(&json!({ "a": { "#": { "scripts": ["/dies.js"] } } }).to_string(), &url).unwrap(), url, host.clone(), PageOptions::default());
		let errors = Rc::new(RefCell::new(vec![]));
		let reported = errors.clone();
		page.set_error_handler(Box::new(move |error| reported.borrow_mut().push(error)));
		let start = page.start_scripts();
		let die = async {
			while host.realms.borrow().is_empty() {
				settle().await;
			}
			// The realm's thread ends: its end of the channel goes away.
			host.realms.borrow_mut().clear();
		};
		tokio::time::timeout(Duration::from_secs(5), async { tokio::join!(start, die) }).await.expect("start_scripts never finished");
		assert_eq!(errors.borrow().len(), 1);
		assert!(errors.borrow()[0].message.contains("/dies.js"), "{:?}", errors.borrow());
	});
}
