//! Local network access: a realm whose resource came from a public address
//! can't reach this machine or the private network, whatever names resolve
//! to (spec: "Private Networks"), unless the user allowed it.

mod common;

use common::{local, module, page, page_on, serve, serve_script, until};
use mech_core::network::AddressSpace;
use mech_realm_v8::V8RealmHost;
use serde_json::json;

const CONNECT: &str = r#"export const start = async (h) => {
	const result = (open) => new Promise((resolve) => { const s = open(); s.onopen = () => { s.close(); resolve('open'); }; s.onerror = () => { s.close(); resolve('error'); }; });
	const results = {};
	results.fetch = await fetch(new URL('/ok', base)).then((r) => r.json()).then((j) => j.ok, (e) => e.name);
	results.socket = await result(() => new WebSocket(new URL('/socket', base.href.replace('http', 'ws'))));
	results.events = await result(() => new EventSource(new URL('/events', base)));
	h.root.set('results', results);
};"#;

fn connect(origin: &str) -> String {
	module(&format!("const base = new URL('/', '{origin}');\n{CONNECT}"))
}

#[test]
fn a_public_resource_cant_reach_this_machine() {
	let (origin, seen) = serve();
	local(async move {
		// The resource's name points at this machine now, but its response came
		// from a public address: as with DNS rebinding.
		let page = page(json!({ "#": { "scripts": [connect(&origin)] } }), &format!("{origin}/"));
		page.set_address_space(AddressSpace::Public);
		page.start_scripts().await;
		until(|| page.source("/results").is_some()).await;
		assert_eq!(page.source("/results").unwrap(), json!({ "fetch": "TypeError", "socket": "error", "events": "error" }));
		assert!(seen.lock().unwrap().is_empty(), "{:?}", seen.lock().unwrap());
	});
}

#[test]
fn a_public_resource_cant_load_scripts_from_this_machine() {
	let (origin, seen) = serve_script("export const start = (h) => h.root.set('ran', true);");
	local(async move {
		let page = page(json!({ "#": { "scripts": [format!("{origin}/scripts/script.js")] } }), "https://service.example/");
		let errors = std::rc::Rc::new(std::cell::RefCell::new(vec![]));
		let log = errors.clone();
		page.set_error_handler(Box::new(move |error| log.borrow_mut().push(error.message)));
		page.start_scripts().await;
		until(|| !errors.borrow().is_empty()).await;
		assert!(page.source("/ran").is_none());
		assert!(seen.lock().unwrap().is_empty(), "{:?}", seen.lock().unwrap());
	});
}

#[test]
fn a_resource_on_this_machine_reaches_it() {
	let (origin, _) = serve();
	local(async move {
		let page = page(json!({ "#": { "scripts": [connect(&origin)] } }), &format!("{origin}/"));
		page.start_scripts().await;
		until(|| page.source("/results").is_some()).await;
		assert_eq!(page.source("/results").unwrap(), json!({ "fetch": true, "socket": "open", "events": "open" }));
	});
}

#[test]
fn the_user_can_let_public_resources_reach_local_networks() {
	let (origin, _) = serve();
	local(async move {
		let host = V8RealmHost::new().reaching_local_networks();
		let page = page_on(host, json!({ "#": { "scripts": [connect(&origin)] } }), &format!("{origin}/"));
		page.set_address_space(AddressSpace::Public);
		page.start_scripts().await;
		until(|| page.source("/results").is_some()).await;
		assert_eq!(page.source("/results").unwrap(), json!({ "fetch": true, "socket": "open", "events": "open" }));
	});
}
