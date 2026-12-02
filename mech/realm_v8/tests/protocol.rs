//! A V8 realm speaks the realm protocol (spec/realm-protocol.md), running
//! the same sandbox bundle as the browser.

use std::time::Duration;

use mech_core::realm::{RealmChannel, RealmHost};
use mech_realm_v8::V8RealmHost;
use serde_json::{Value, json};
use url::Url;

fn data_url(source: &str) -> String {
	let mut url = Url::parse("data:text/javascript,").unwrap();
	url.set_path(&format!("text/javascript,{}", urlencode(source)));
	url.to_string()
}

fn urlencode(source: &str) -> String {
	source.bytes().map(|b| if b.is_ascii_alphanumeric() { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}

async fn next(channel: &mut RealmChannel, kind: &str) -> Value {
	tokio::time::timeout(Duration::from_secs(5), async {
		loop {
			let message = channel.from_realm.recv().await.expect("the realm closed");
			if message["type"] == kind {
				return message;
			}
		}
	})
	.await
	.unwrap_or_else(|_| panic!("no {kind} message"))
}

fn realm(script: &str, origins: &[&str]) -> RealmChannel {
	let url = Url::parse(&data_url(script)).unwrap();
	let origins = origins.iter().map(|o| o.to_string()).collect::<Vec<_>>();
	V8RealmHost::new().create(&url, &origins, mech_core::network::AddressSpace::Public).unwrap()
}

#[tokio::test]
async fn loads_starts_and_syncs_a_script() {
	let script = "export const start = (hypermap) => { hypermap.root.at('n').value = hypermap.root.at('n').value + 1; hypermap.root.set('url', hypermap.url); };";
	let mut channel = realm(script, &[]);
	let url = data_url(script);
	channel.send(json!({ "type": "load", "url": url }));
	assert_eq!(next(&mut channel, "loaded").await.get("error"), None);
	channel.send(json!({ "type": "start", "id": 0, "snapshot": [0, null, [["n", [2, null, 1]]]], "url": "https://example.com/r/" }));
	let ops = next(&mut channel, "ops").await;
	assert_eq!(ops["id"], 0);
	assert_eq!(ops["ops"], json!([
		{ "t": "value", "p": ["n"], "v": 2 },
		{ "t": "set", "p": [], "k": "url", "n": [2, null, "https://example.com/r/"] },
	]));
	channel.destroy();
}

#[tokio::test]
async fn reports_a_script_without_a_start_function() {
	let script = "export default () => {};";
	let mut channel = realm(script, &[]);
	channel.send(json!({ "type": "load", "url": data_url(script) }));
	let loaded = next(&mut channel, "loaded").await;
	assert!(loaded["error"]["message"].as_str().unwrap().contains("start"), "{loaded}");
	channel.destroy();
}

#[tokio::test]
async fn gives_scripts_the_hypermap_interface_web_apis_and_provided_apis_but_no_deno_or_location() {
	let script = r#"export const start = (hypermap) => {
		const names = ['HypermapMap', 'HypermapMutationObserver', 'URL', 'TextEncoder', 'AbortController', 'setTimeout', 'structuredClone', 'queueMicrotask', 'MessageEvent', 'BroadcastChannel', 'LockManager', 'Deno', 'location', 'HypermapFrame'];
		hypermap.root.set('globals', names.filter((name) => typeof globalThis[name] !== 'undefined').join() + ' ' + Object.keys(navigator).join());
	};"#;
	let mut channel = realm(script, &[]);
	channel.send(json!({ "type": "load", "url": data_url(script) }));
	next(&mut channel, "loaded").await;
	channel.send(json!({ "type": "start", "id": 0, "snapshot": [0, null, []], "url": "https://example.com/r/" }));
	let ops = next(&mut channel, "ops").await;
	assert_eq!(ops["ops"][0]["n"][2], "HypermapMap,HypermapMutationObserver,URL,TextEncoder,AbortController,setTimeout,structuredClone,queueMicrotask,MessageEvent,BroadcastChannel,LockManager userAgent,locks");
	channel.destroy();
}

#[tokio::test]
async fn runs_timers_and_aborts_on_stop() {
	let script = r#"export const start = (hypermap, { signal }) => {
		const timer = setInterval(() => { hypermap.root.at('ticks').value += 1; }, 10);
		signal.addEventListener('abort', () => { clearInterval(timer); hypermap.root.set('aborted', true); });
	};"#;
	let mut channel = realm(script, &[]);
	channel.send(json!({ "type": "load", "url": data_url(script) }));
	next(&mut channel, "loaded").await;
	channel.send(json!({ "type": "start", "id": 0, "snapshot": [0, null, [["ticks", [2, null, 0]]]], "url": "https://example.com/r/" }));
	next(&mut channel, "ops").await;
	channel.send(json!({ "type": "stop", "id": 0 }));
	assert_eq!(next(&mut channel, "stopped").await["id"], 0);
	channel.destroy();
}

#[tokio::test]
async fn can_be_destroyed_while_a_script_spins() {
	let script = "export const start = () => { for (;;) {} };";
	let mut channel = realm(script, &[]);
	channel.send(json!({ "type": "load", "url": data_url(script) }));
	next(&mut channel, "loaded").await;
	channel.send(json!({ "type": "start", "id": 0, "snapshot": [0, null, []], "url": "https://example.com/r/" }));
	tokio::time::sleep(Duration::from_millis(50)).await;
	let done = channel.destroy_and_wait();
	tokio::time::timeout(Duration::from_secs(5), done).await.expect("the realm didn't stop").ok();
}

#[tokio::test]
async fn survives_uncaught_errors_in_timers_and_promises() {
	let script = r#"export const start = (hypermap) => {
		setTimeout(() => { throw new Error('in a timer'); }, 0);
		Promise.reject(new Error('unhandled'));
		setTimeout(() => hypermap.root.set('alive', true), 30);
	};"#;
	let mut channel = realm(script, &[]);
	channel.send(json!({ "type": "load", "url": data_url(script) }));
	next(&mut channel, "loaded").await;
	channel.send(json!({ "type": "start", "id": 0, "snapshot": [0, null, []], "url": "https://example.com/r/" }));
	let ops = next(&mut channel, "ops").await;
	assert_eq!(ops["ops"][0]["k"], "alive");
	channel.destroy();
}
