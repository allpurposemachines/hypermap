//! Mech's connections offer post-quantum key exchange: X25519MLKEM768 first,
//! as browsers do, for scripts' fetch() and for loading scripts themselves.

use std::net::TcpListener;
use std::rc::Rc;
use std::sync::mpsc;
use std::time::Duration;

use mech_core::page::{Page, PageOptions};
use mech_core::resource::parse_resource;
use mech_realm_v8::V8RealmHost;
use rustls::NamedGroup;
use rustls::server::Acceptor;
use serde_json::json;
use url::Url;

/// Listens for one TLS connection and reports the key exchange groups its
/// ClientHello offered, in order. The handshake goes no further.
fn offered_groups() -> (String, mpsc::Receiver<Vec<NamedGroup>>) {
	let listener = TcpListener::bind("127.0.0.1:0").unwrap();
	let origin = format!("https://{}", listener.local_addr().unwrap());
	let (send, receive) = mpsc::channel();
	std::thread::spawn(move || {
		let Ok((mut stream, _)) = listener.accept() else { return };
		let mut acceptor = Acceptor::default();
		loop {
			if acceptor.read_tls(&mut stream).unwrap_or(0) == 0 {
				return;
			}
			if let Ok(Some(accepted)) = acceptor.accept() {
				let _ = send.send(accepted.client_hello().named_groups().unwrap_or_default().to_vec());
				return;
			}
		}
	});
	(origin, receive)
}

fn local(test: impl std::future::Future<Output = ()>) {
	let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
	tokio::task::LocalSet::new().block_on(&runtime, test);
}

fn module(source: &str) -> String {
	let encoded: String = source.bytes().map(|b| if b.is_ascii_alphanumeric() { (b as char).to_string() } else { format!("%{b:02X}") }).collect();
	format!("data:text/javascript,{encoded}")
}

async fn received(groups: &mpsc::Receiver<Vec<NamedGroup>>) -> Vec<NamedGroup> {
	for _ in 0..1000 {
		if let Ok(groups) = groups.try_recv() {
			return groups;
		}
		tokio::time::sleep(Duration::from_millis(10)).await;
	}
	panic!("no ClientHello arrived");
}

#[test]
fn scripts_fetch_with_post_quantum_key_exchange() {
	let (origin, groups) = offered_groups();
	local(async move {
		let script = module(&format!("export const start = () => {{ fetch('{origin}/').catch(() => {{}}); }};"));
		let url = Url::parse(&format!("{origin}/")).unwrap();
		let resource = parse_resource(&json!({ "#": { "scripts": [script] } }).to_string(), &url).unwrap();
		let page = Page::new(resource, url, Rc::new(V8RealmHost::new()), PageOptions::default());
		page.start_scripts().await;
		assert_eq!(received(&groups).await.first(), Some(&NamedGroup::X25519MLKEM768));
	});
}

#[test]
fn scripts_load_with_post_quantum_key_exchange() {
	let (origin, groups) = offered_groups();
	local(async move {
		let url = Url::parse("https://service.example/").unwrap();
		let resource = parse_resource(&json!({ "#": { "scripts": [format!("{origin}/script.js")] } }).to_string(), &url).unwrap();
		let page = Page::new(resource, url, Rc::new(V8RealmHost::new()), PageOptions::default());
		tokio::task::spawn_local({
			let page = page.clone();
			async move { page.start_scripts().await }
		});
		assert_eq!(received(&groups).await.first(), Some(&NamedGroup::X25519MLKEM768));
	});
}

#[test]
fn the_user_agent_loads_with_post_quantum_key_exchange() {
	let (origin, groups) = offered_groups();
	local(async move {
		let client = mech_realm_v8::http_client().build().unwrap();
		tokio::task::spawn_local(async move {
			let _ = client.get(format!("{origin}/")).send().await;
		});
		assert_eq!(received(&groups).await.first(), Some(&NamedGroup::X25519MLKEM768));
	});
}
