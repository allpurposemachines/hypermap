//! Runs conformance/lifecycle.json, which the polyfill runs too: the user
//! agent's side of scripts, against realms that do only what each step says.

use std::cell::RefCell;
use std::collections::HashMap;
use std::path::PathBuf;
use std::rc::Rc;
use std::time::Duration;

use mech_core::Error;
use mech_core::network::AddressSpace;
use mech_core::page::{Page, PageOptions};
use mech_core::realm::{RealmChannel, RealmHost};
use mech_core::resource::parse_resource;
use mech_core::tree::Tree;
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};
use url::Url;

struct Realm {
	script: String,
	started: usize,
	to_ua: mpsc::UnboundedSender<Value>,
	from_ua: mpsc::UnboundedReceiver<Value>,
}

#[derive(Default)]
struct Host {
	realms: RefCell<Vec<Realm>>,
}

impl RealmHost for Host {
	fn create(&self, script: &Url, _: &[String], _: AddressSpace) -> Result<RealmChannel, Error> {
		let (to_realm, from_ua) = mpsc::unbounded_channel();
		let (to_ua, from_realm) = mpsc::unbounded_channel();
		self.realms.borrow_mut().push(Realm { script: script.to_string(), started: 0, to_ua, from_ua });
		Ok(RealmChannel::new(to_realm, from_realm, || oneshot::channel().1))
	}
}

const EXPECTED: [&str; 4] = ["loading", "started", "stopped", "errors"];

/// Lets everything that follows from a step happen. Only timers wait longer,
/// and the clock is paused.
async fn settle() {
	for _ in 0..100 {
		tokio::task::yield_now().await;
	}
}

struct Resource {
	page: Rc<Page>,
	host: Rc<Host>,
	/// Instances by name, with their script and id.
	instances: HashMap<String, (String, u64)>,
	errors: Rc<RefCell<Vec<Value>>>,
}

impl Resource {
	fn new(source: &Value, url: &Url) -> Resource {
		let host = Rc::new(Host::default());
		let page = Page::new(parse_resource(&source.to_string(), url).unwrap(), url.clone(), host.clone(), PageOptions::default());
		let errors = Rc::new(RefCell::new(vec![]));
		let reported = errors.clone();
		page.set_error_handler(Box::new(move |error| reported.borrow_mut().push(json!(error.name.as_str()))));
		Resource { page, host, instances: HashMap::new(), errors }
	}

	fn send(&self, script: &str, message: Value) {
		let realms = self.host.realms.borrow();
		let realm = realms.iter().rfind(|realm| realm.script == script).unwrap_or_else(|| panic!("no realm for {script}"));
		realm.to_ua.send(message).unwrap();
	}

	fn send_from(&self, instance: &str, mut message: Value) {
		let (script, id) = &self.instances[instance];
		message["id"] = json!(id);
		self.send(script, message);
	}

	async fn step(&mut self, action: &[Value]) -> Value {
		let target = action.get(1).and_then(Value::as_str).unwrap_or_default();
		match action[0].as_str().unwrap() {
			"open" => {
				let page = self.page.clone();
				tokio::task::spawn_local(async move { page.start_scripts().await });
			}
			"load" => self.send(target, json!({ "type": "loaded" })),
			"fail" => self.send(target, json!({ "type": "loaded", "error": { "name": "TypeError", "message": "It failed" } })),
			"called" => self.send_from(target, json!({ "type": "started" })),
			"ops" => self.send_from(target, json!({ "type": "ops", "ops": action[2] })),
			"client" => self.page.edit(&action[1]).unwrap(),
			"wait" => tokio::time::advance(Duration::from_millis(action[1].as_u64().unwrap())).await,
			other => panic!("unknown step {other}"),
		}
		settle().await;
		self.seen()
	}

	/// What the realms were sent since the last step, and the errors.
	fn seen(&mut self) -> Value {
		let (mut loading, mut started, mut stopped) = (vec![], vec![], vec![]);
		for realm in self.host.realms.borrow_mut().iter_mut() {
			while let Ok(message) = realm.from_ua.try_recv() {
				match message["type"].as_str().unwrap() {
					"load" => loading.push(message["url"].clone()),
					"start" => {
						realm.started += 1;
						let name = if realm.started == 1 { realm.script.clone() } else { format!("{} {}", realm.script, realm.started) };
						self.instances.insert(name.clone(), (realm.script.clone(), message["id"].as_u64().unwrap()));
						let mut tree = Tree::from_json(&json!(null)).unwrap();
						let node = tree.decode(&message["snapshot"]).unwrap();
						started.push(json!([name, tree.source(node)]));
					}
					"stop" => {
						let name = self.instances.iter().find(|(_, (_, id))| message["id"] == *id).unwrap().0;
						stopped.push(json!(name));
					}
					_ => {}
				}
			}
		}
		json!({ "loading": loading, "started": started, "stopped": stopped, "errors": self.errors.take() })
	}
}

#[tokio::test(flavor = "current_thread", start_paused = true)]
async fn lifecycle() {
	let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../conformance/lifecycle.json");
	let suite: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
	let url = Url::parse(suite["url"].as_str().unwrap()).unwrap();
	let mut failures = vec![];
	tokio::task::LocalSet::new()
		.run_until(async {
			'cases: for case in suite["cases"].as_array().unwrap() {
				let mut resource = Resource::new(&case["source"], &url);
				for (index, step) in case["steps"].as_array().unwrap().iter().enumerate() {
					let mut actual = resource.step(step["do"].as_array().unwrap()).await;
					let mut wanted = json!({});
					for name in EXPECTED {
						wanted[name] = step.get(name).cloned().unwrap_or(json!([]));
					}
					if let Some(source) = step.get("source") {
						wanted["source"] = source.clone();
						actual["source"] = resource.page.source("").unwrap();
					}
					// As text, since key order is significant.
					let (actual, wanted) = (actual.to_string(), wanted.to_string());
					if actual != wanted {
						failures.push(format!("{}, step {index} {}:\n  expected {wanted}\n    actual {actual}", case["name"], step["do"]));
						continue 'cases;
					}
				}
				resource.page.destroy();
			}
		})
		.await;
	assert!(failures.is_empty(), "{} case(s) failed:\n{}", failures.len(), failures.join("\n"));
}

#[tokio::test(flavor = "current_thread", start_paused = true)]
async fn a_fork_refuses_the_same_scripts() {
	let url = Url::parse("https://service.example/resource").unwrap();
	tokio::task::LocalSet::new()
		.run_until(async {
			let mut resource = Resource::new(&json!({ "#": { "scripts": ["/a.js"] } }), &url);
			let script = json!("https://service.example/a.js");
			for action in [json!(["open"]), json!(["load", script]), json!(["called", script])] {
				resource.step(action.as_array().unwrap()).await;
			}
			let add = json!(["ops", script, [{ "t": "set", "p": [], "k": "b", "n": [0, { "scripts": ["https://other.example/x.js"] }, []] }]]);
			assert_eq!(resource.step(add.as_array().unwrap()).await["errors"], json!(["NotAllowedError"]));
			let fork = resource.page.fork();
			tokio::task::spawn_local(async move { fork.start_scripts().await });
			settle().await;
			assert_eq!(resource.seen()["loading"], json!([script]));
		})
		.await;
}
