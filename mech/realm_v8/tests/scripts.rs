//! The user agent's side of scripts (mech_core::page) with real V8 realms:
//! a port of the polyfill's test/scripts.test.js.

use std::cell::RefCell;
use std::rc::Rc;
use std::time::Duration;

use mech_core::page::{Page, PageOptions};
use mech_core::resource::parse_resource;
use mech_core::{Error, ErrorName};
use mech_realm_v8::V8RealmHost;
use serde_json::{Value, json};
use url::Url;

mod common;

const BASE: &str = "https://service.example/resource";

fn module(source: &str) -> String {
	let encoded: String = source.bytes().map(|b| if b.is_ascii_alphanumeric() { (b as char).to_string() } else { format!("%{b:02X}") }).collect();
	format!("data:text/javascript,{encoded}")
}

struct Setup {
	page: Rc<Page>,
	activated: Rc<RefCell<Vec<String>>>,
	errors: Rc<RefCell<Vec<Error>>>,
}

fn setup(json: Value, options: PageOptions) -> Setup {
	setup_at(BASE, json, options)
}

fn setup_at(url: &str, json: Value, options: PageOptions) -> Setup {
	let url = Url::parse(url).unwrap();
	let resource = parse_resource(&json.to_string(), &url).unwrap();
	let activated = Rc::new(RefCell::new(vec![]));
	let errors = Rc::new(RefCell::new(vec![]));
	let page = Page::new(resource, url, Rc::new(V8RealmHost::new()), options);
	let seen = activated.clone();
	page.set_activation(Box::new(move |page, control| {
		seen.borrow_mut().push(page.pointer(control));
		Box::pin(async { Ok(()) })
	}));
	let reported = errors.clone();
	page.set_error_handler(Box::new(move |error| reported.borrow_mut().push(error)));
	Setup { page, activated, errors }
}

async fn until(check: impl Fn() -> bool) {
	tokio::time::timeout(Duration::from_secs(5), async {
		while !check() {
			tokio::time::sleep(Duration::from_millis(5)).await;
		}
	})
	.await
	.expect("timed out");
}

fn local(test: impl std::future::Future<Output = ()>) {
	let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
	tokio::task::LocalSet::new().block_on(&runtime, test);
}

#[test]
fn starts_a_script_with_a_hypermap_scoped_to_its_node() {
	local(async {
		let script = module("export const start = (hypermap, { signal }) => { hypermap.root.set('seen', [hypermap.root.parentNode === null, hypermap.url, signal.aborted, hypermap.root.at('b').value]); };");
		let Setup { page, .. } = setup(json!({ "a": { "#": { "scripts": [script] }, "b": 1 } }), PageOptions::default());
		page.start_scripts().await;
		until(|| page.source("/a/seen").is_some()).await;
		assert_eq!(page.source("/a/seen").unwrap(), json!([true, BASE, false, 1]));
	});
}

#[test]
fn starts_scripts_from_the_root_down_with_what_those_above_set_up() {
	local(async {
		let outer = module(
			"await new Promise((resolve) => setTimeout(resolve, 300));
			export const start = (h) => { h.root.at('widget').set('setup', 'done'); };",
		);
		let inner = module("export const start = (h) => { h.root.set('seen', h.root.at('setup')?.value ?? 'nothing'); };");
		let Setup { page, .. } = setup(json!({ "#": { "scripts": [outer] }, "widget": { "#": { "scripts": [inner] } } }), PageOptions::default());
		page.start_scripts().await;
		until(|| page.source("/widget/seen").is_some()).await;
		assert_eq!(page.source("/widget/seen").unwrap(), "done");
	});
}

#[test]
fn tells_scripts_and_the_client_when_whats_below_is_ready() {
	local(async {
		let inner = module(
			"export const start = async (h) => {
				await new Promise((resolve) => setTimeout(resolve, 100));
				h.root.set('result', 42);
			};",
		);
		let outer = module(
			"export const start = async (h) => {
				const inner = h.root.at('a');
				const before = inner.ready;
				await new Promise((resolve) => inner.addEventListener('ready', resolve));
				h.root.set('seen', [before, inner.ready, inner.at('result').value, h.root.ready]);
			};",
		);
		let Setup { page, .. } = setup(json!({ "#": { "scripts": [outer] }, "a": { "#": { "scripts": [inner] } } }), PageOptions::default());
		let root = page.node("").unwrap().unwrap();
		assert!(!page.is_ready(root));
		page.start_scripts().await;
		assert!(page.is_ready(root));
		assert_eq!(page.source("/seen").unwrap(), json!([false, true, 42, false]));
	});
}

#[test]
fn runs_one_realm_per_script_url_with_an_instance_per_node() {
	local(async {
		let a = module("let count = 0; export const start = (h) => { globalThis.shared = 'a'; h.root.set('n', ++count); };");
		let b = module("export const start = (h) => { h.root.set('shared', String(globalThis.shared)); };");
		let Setup { page, .. } = setup(json!({ "x": { "#": { "scripts": [a] } }, "y": { "#": { "scripts": [a, b] } } }), PageOptions::default());
		page.start_scripts().await;
		until(|| page.source("/x/n").is_some() && page.source("/y/n").is_some() && page.source("/y/shared").is_some()).await;
		let mut counts = vec![page.source("/x/n").unwrap(), page.source("/y/n").unwrap()];
		counts.sort_by_key(|v| v.as_i64());
		assert_eq!(counts, vec![json!(1), json!(2)]);
		assert_eq!(page.source("/y/shared").unwrap(), "undefined");
		assert_eq!(page.realm_count(), 2);
	});
}

#[test]
fn reports_scripts_that_fail_and_runs_the_rest() {
	local(async {
		let bad = module("export default () => {};");
		let throws = module("export const start = () => { throw new Error('boom'); };");
		let good = module("export const start = (h) => { h.root.set('ran', true); };");
		let Setup { page, errors, .. } = setup(json!({ "a": { "#": { "scripts": [bad, throws, good] } } }), PageOptions::default());
		page.start_scripts().await;
		until(|| page.source("/a/ran").is_some() && errors.borrow().len() == 2).await;
		let messages = errors.borrow().iter().map(|e| e.message.clone()).collect::<Vec<_>>().join(" | ");
		assert!(messages.contains("boom") && messages.contains("start"), "{messages}");
	});
}

#[test]
fn syncs_a_scripts_writes_and_the_clients_input_both_ways() {
	local(async {
		let script = module(r#"export const start = (h) => {
			h.root.at('n').value = 2;
			h.root.at('items').append({ x: 1 });
			new HypermapMutationObserver(() => h.root.set('echo', h.root.at('input').value)).observe(h.root.at('input'), { values: true });
		};"#);
		let Setup { page, .. } = setup(json!({ "a": { "#": { "scripts": [script] }, "n": 1, "items": [], "input": "" } }), PageOptions::default());
		page.start_scripts().await;
		until(|| page.source("/a/items/0").is_some()).await;
		assert_eq!(page.source("/a/n").unwrap(), 2);
		assert!(page.input("/a/input", json!("typed")).await.unwrap());
		until(|| page.source("/a/echo").is_some()).await;
		assert_eq!(page.source("/a/echo").unwrap(), "typed");
	});
}

#[test]
fn starts_scripts_on_nodes_added_later_and_stops_them_when_removed() {
	local(async {
		// Served, since a script may only add scripts from an origin, and a
		// data: URL has none. It adds itself.
		let (origin, _) = common::serve_script(r#"export const start = (h) => {
			if (!h.root.has('go')) {
				h.root.set('started', true);
				return;
			}
			h.root.at('go').addEventListener('use', () => h.root.set('child', { '#': { scripts: [import.meta.url] } }));
			h.root.at('stop').addEventListener('use', () => h.root.delete('child'));
		};"#);
		let resource = json!({ "#": { "scripts": ["/scripts/script.js"] }, "go": { "#": { "control": true } }, "stop": { "#": { "control": true } } });
		let Setup { page, .. } = setup_at(&format!("{origin}/resource"), resource, PageOptions::default());
		page.start_scripts().await;
		page.use_control("/go", None).await.unwrap();
		until(|| page.source("/child/started").is_some()).await;
		assert_eq!(page.instance_count(), 2);
		page.use_control("/stop", None).await.unwrap();
		until(|| page.instance_count() == 1).await;
	});
}

#[test]
fn lets_a_script_cancel_beforeinput_and_handle_or_cancel_use() {
	local(async {
		let script = module(r#"export const start = (h) => {
			h.addEventListener('beforeinput', (event) => { if (event.value < 0) event.preventDefault(); });
			h.root.at('save').addEventListener('use', (event) => event.preventDefault());
			h.root.at('clear').addEventListener('use', () => h.root.set('cleared', true));
		};"#);
		let Setup { page, activated, .. } = setup(
			json!({ "#": { "scripts": [script] }, "age": 0, "save": { "#": { "href": "/save", "method": "POST" } }, "clear": { "#": { "control": true } } }),
			PageOptions::default(),
		);
		page.start_scripts().await;
		assert!(!page.input("/age", json!(-1)).await.unwrap());
		assert_eq!(page.source("/age").unwrap(), 0);
		assert!(page.input("/age", json!(30)).await.unwrap());
		page.use_control("/save", None).await.unwrap();
		assert!(activated.borrow().is_empty());
		page.use_control("/clear", None).await.unwrap();
		until(|| page.source("/cleared").is_some()).await;
	});
}

#[test]
fn lets_scripts_act_only_in_their_subtree_and_navigate_only_with_activation() {
	local(async {
		let script = module(r#"export const start = (h) => {
			globalThis.h = h;
			h.use('/go').then(() => h.root.set('early', 'ok'), (e) => h.root.set('early', e.name));
			h.use('outer').then(() => {}, (e) => h.root.set('outside', e.name));
			h.root.at('tap').addEventListener('use', () => {
				h.use('/go').then(() => h.use('/go').then(() => {}, (e) => h.root.set('second', e.name)));
			});
		};"#);
		let Setup { page, activated, .. } = setup(
			json!({ "outer": 1, "a": { "#": { "scripts": [script] }, "go": { "#": { "href": "/go" } }, "tap": { "#": { "control": true } } } }),
			PageOptions::default(),
		);
		page.start_scripts().await;
		until(|| page.source("/a/early").is_some() && page.source("/a/outside").is_some()).await;
		assert_eq!(page.source("/a/early").unwrap(), "NotAllowedError");
		assert_eq!(page.source("/a/outside").unwrap(), "SyntaxError");
		page.use_control("/a/tap", None).await.unwrap();
		until(|| page.source("/a/second").is_some()).await;
		assert_eq!(*activated.borrow(), vec!["/a/go".to_string()]);
		assert_eq!(page.source("/a/second").unwrap(), "NotAllowedError");
	});
}

#[test]
fn activation_expires() {
	local(async {
		let script = module("export const start = (h) => { h.root.at('tap').addEventListener('use', () => setTimeout(() => h.use('/go').then(() => h.root.set('went', true), (e) => h.root.set('went', e.name)), 80)); };");
		let Setup { page, activated, .. } = setup(
			json!({ "#": { "scripts": [script] }, "go": { "#": { "href": "/go" } }, "tap": { "#": { "control": true } } }),
			PageOptions { activation_timeout: Duration::from_millis(30), ..Default::default() },
		);
		page.start_scripts().await;
		page.use_control("/tap", None).await.unwrap();
		until(|| page.source("/went").is_some()).await;
		assert_eq!(page.source("/went").unwrap(), "NotAllowedError");
		assert!(activated.borrow().is_empty());
	});
}

#[test]
fn fills_in_form_data_before_use() {
	local(async {
		let Setup { page, activated, .. } = setup(json!({ "form": { "#": { "href": "/f" }, "q": "", "n": 0 } }), PageOptions::default());
		page.use_control("/form", Some(json!({ "q": "cats", "n": 2 }))).await.unwrap();
		assert_eq!(page.source("/form").unwrap(), json!({ "#": { "href": "/f" }, "q": "cats", "n": 2 }));
		assert_eq!(*activated.borrow(), vec!["/form".to_string()]);
		let error = page.use_control("/form", Some(json!({ "missing": 1 }))).await.unwrap_err();
		assert_eq!(error.name, ErrorName::NotFoundError);
		assert_eq!(page.use_control("/form/q", None).await.unwrap_err().name, ErrorName::TypeError);
	});
}

#[test]
fn stops_every_realm_when_destroyed() {
	local(async {
		let script = module("export const start = (h, { signal }) => { setInterval(() => {}, 5); };");
		let Setup { page, .. } = setup(json!({ "a": { "#": { "scripts": [script] } }, "b": { "#": { "scripts": [script] } } }), PageOptions::default());
		page.start_scripts().await;
		assert_eq!(page.realm_count(), 1);
		page.destroy();
		assert_eq!(page.realm_count(), 0);
		assert!(page.use_control("/a", None).await.is_err());
	});
}

#[test]
fn shares_locks_and_broadcast_channels_across_pages_of_an_origin() {
	local(async {
		let options = PageOptions::default();
		let script = module(r#"export const start = (h) => {
			const channel = new BroadcastChannel('news');
			channel.onmessage = (event) => h.root.set('heard', event.data);
			h.root.at('say').addEventListener('use', () => channel.postMessage({ from: h.root.at('who').value }));
			h.root.at('hold').addEventListener('use', () => {
				navigator.locks.request('r', () => { h.root.set('holding', true); return new Promise(() => {}); });
			});
			h.root.at('try').addEventListener('use', () => {
				navigator.locks.request('r', { ifAvailable: true }, (lock) => h.root.set('got', lock !== null));
			});
		};"#);
		let body = |who: &str| json!({ "#": { "scripts": [script] }, "who": who, "say": { "#": { "control": true } }, "hold": { "#": { "control": true } }, "try": { "#": { "control": true } } });
		let one = setup(body("one"), options.clone()).page;
		let two = setup(body("two"), options.clone()).page;
		let elsewhere = {
			let url = Url::parse("https://other.example/").unwrap();
			Page::new(parse_resource(&body("elsewhere").to_string(), &url).unwrap(), url, Rc::new(V8RealmHost::new()), options.clone())
		};
		one.start_scripts().await;
		two.start_scripts().await;
		elsewhere.start_scripts().await;
		one.use_control("/say", None).await.unwrap();
		until(|| two.source("/heard").is_some()).await;
		assert_eq!(two.source("/heard").unwrap(), json!({ "from": "one" }));
		tokio::time::sleep(Duration::from_millis(50)).await;
		assert!(elsewhere.source("/heard").is_none());
		assert!(one.source("/heard").is_none());

		one.use_control("/hold", None).await.unwrap();
		until(|| one.source("/holding").is_some()).await;
		two.use_control("/try", None).await.unwrap();
		until(|| two.source("/got").is_some()).await;
		assert_eq!(two.source("/got").unwrap(), false);
		elsewhere.use_control("/try", None).await.unwrap();
		until(|| elsewhere.source("/got").is_some()).await;
		assert_eq!(elsewhere.source("/got").unwrap(), true);
		one.destroy();
		two.use_control("/try", None).await.unwrap();
		until(|| two.source("/got") == Some(json!(true))).await;
	});
}

#[test]
fn gives_scripts_storage_shared_by_pages_of_an_origin() {
	local(async {
		let options = PageOptions::default();
		let script = module(r#"export const start = async (h) => {
			if (h.root.at('write').value) {
				await storage.set('k', { from: 'one' });
				await new StorageArea('other').set('k', 2);
			}
			h.root.set('read', [await storage.get('k') ?? null, await new StorageArea('other').get('k') ?? null, await storage.get(1).catch((e) => e.name)]);
		};"#);
		let one = setup(json!({ "#": { "scripts": [script] }, "write": true }), options.clone()).page;
		one.start_scripts().await;
		until(|| one.source("/read").is_some()).await;
		let two = setup(json!({ "#": { "scripts": [script] }, "write": false }), options.clone()).page;
		two.start_scripts().await;
		until(|| two.source("/read").is_some()).await;
		assert_eq!(two.source("/read").unwrap(), json!([{ "from": "one" }, 2, "DataError"]));
		let elsewhere = {
			let url = Url::parse("https://other.example/").unwrap();
			Page::new(parse_resource(&json!({ "#": { "scripts": [script] }, "write": false }).to_string(), &url).unwrap(), url, Rc::new(V8RealmHost::new()), options.clone())
		};
		elsewhere.start_scripts().await;
		until(|| elsewhere.source("/read").is_some()).await;
		assert_eq!(elsewhere.source("/read").unwrap(), json!([null, null, "DataError"]));
	});
}
