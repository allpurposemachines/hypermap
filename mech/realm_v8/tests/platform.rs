//! The web platform a V8 realm gives scripts: the WinterTC Minimum Common Web
//! API (conformance/globals.json), with fetch() limited as the spec says.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::rc::Rc;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use mech_core::page::{Page, PageOptions};
use mech_core::resource::parse_resource;
use mech_realm_v8::V8RealmHost;
use serde_json::{Value, json};
use url::Url;

fn module(source: &str) -> String {
	let encoded: String = source.bytes().map(|b| if b.is_ascii_alphanumeric() { (b as char).to_string() } else { format!("%{b:02X}") }).collect();
	format!("data:text/javascript,{encoded}")
}

fn page(json: Value, url: &str) -> Rc<Page> {
	let url = Url::parse(url).unwrap();
	let resource = parse_resource(&json.to_string(), &url).unwrap();
	let page = Page::new(resource, url, Rc::new(V8RealmHost::new()), PageOptions::default());
	page.set_error_handler(Box::new(|error| eprintln!("script error: {}", error.message)));
	page
}

async fn until(check: impl Fn() -> bool) {
	tokio::time::timeout(Duration::from_secs(10), async {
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

/// A request a test server received: its request line and lowercased headers.
#[derive(Debug, Clone)]
struct Seen {
	line: String,
	headers: Vec<(String, String)>,
}

impl Seen {
	fn header(&self, name: &str) -> Option<&str> {
		self.headers.iter().find(|(n, _)| n == name).map(|(_, v)| v.as_str())
	}
}

/// Serves `GET /ok` with JSON and `GET /redirect?to=<url>` with a 302, and
/// records every request.
fn serve() -> (String, Arc<Mutex<Vec<Seen>>>) {
	serve_script("")
}

/// Like serve(), and also serves `script` at `/scripts/script.js`.
fn serve_script(script: &'static str) -> (String, Arc<Mutex<Vec<Seen>>>) {
	let listener = TcpListener::bind("127.0.0.1:0").unwrap();
	let origin = format!("http://{}", listener.local_addr().unwrap());
	let seen = Arc::new(Mutex::new(vec![]));
	let log = seen.clone();
	std::thread::spawn(move || {
		for stream in listener.incoming() {
			let Ok(mut stream) = stream else { continue };
			let mut reader = BufReader::new(stream.try_clone().unwrap());
			let mut line = String::new();
			if reader.read_line(&mut line).is_err() {
				continue;
			}
			let mut headers = vec![];
			let mut length = 0;
			loop {
				let mut header = String::new();
				if reader.read_line(&mut header).is_err() || header.trim().is_empty() {
					break;
				}
				if let Some((name, value)) = header.trim().split_once(':') {
					let name = name.trim().to_ascii_lowercase();
					if name == "content-length" {
						length = value.trim().parse().unwrap_or(0);
					}
					headers.push((name, value.trim().to_string()));
				}
			}
			let mut body = vec![0; length];
			let _ = reader.read_exact(&mut body);
			let path = line.split(' ').nth(1).unwrap_or("/").to_string();
			let key = headers.iter().find(|(name, _)| name == "sec-websocket-key").map(|(_, key)| key.clone());
			log.lock().unwrap().push(Seen { line: line.trim().to_string(), headers });
			if let (true, Some(key)) = (path == "/socket", key) {
				std::thread::spawn(move || echo(stream, reader, &key));
				continue;
			}
			let response = if path == "/events" {
				"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: hello\n\n".to_string()
			} else if path == "/scripts/script.js" {
				format!("HTTP/1.1 200 OK\r\nContent-Type: text/javascript\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{script}", script.len())
			} else if let Some(to) = path.strip_prefix("/redirect?to=") {
				let to = url::form_urlencoded::parse(format!("to={to}").as_bytes()).next().map(|(_, to)| to.into_owned()).unwrap_or_default();
				format!("HTTP/1.1 302 Found\r\nLocation: {to}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
			} else {
				let body = r#"{"ok":true}"#;
				format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())
			};
			let _ = stream.write_all(response.as_bytes());
		}
	});
	(origin, seen)
}

/// Answers a WebSocket handshake, then echoes text messages until the
/// connection closes.
fn echo(mut stream: std::net::TcpStream, mut reader: BufReader<std::net::TcpStream>, key: &str) {
	let accept = base64(&sha1(format!("{key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11").as_bytes()));
	let _ = write!(stream, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n");
	loop {
		let mut head = [0; 2];
		if reader.read_exact(&mut head).is_err() {
			return;
		}
		let length = match head[1] & 0x7f {
			126 => {
				let mut bytes = [0; 2];
				let _ = reader.read_exact(&mut bytes);
				u16::from_be_bytes(bytes) as usize
			}
			length => length as usize,
		};
		let mut mask = [0; 4];
		let _ = reader.read_exact(&mut mask);
		let mut payload = vec![0; length];
		let _ = reader.read_exact(&mut payload);
		payload.iter_mut().enumerate().for_each(|(i, byte)| *byte ^= mask[i % 4]);
		match head[0] & 0x0f {
			1 => {
				let _ = stream.write_all(&[0x81, payload.len() as u8]);
				let _ = stream.write_all(&payload);
			}
			8 => {
				let _ = stream.write_all(&[0x88, 0]);
				return;
			}
			_ => {}
		}
	}
}

fn sha1(data: &[u8]) -> [u8; 20] {
	let mut h: [u32; 5] = [0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0];
	let mut message = data.to_vec();
	message.push(0x80);
	while message.len() % 64 != 56 {
		message.push(0);
	}
	message.extend_from_slice(&((data.len() as u64) * 8).to_be_bytes());
	for chunk in message.chunks(64) {
		let mut w = [0u32; 80];
		for i in 0..16 {
			w[i] = u32::from_be_bytes([chunk[4 * i], chunk[4 * i + 1], chunk[4 * i + 2], chunk[4 * i + 3]]);
		}
		for i in 16..80 {
			w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
		}
		let [mut a, mut b, mut c, mut d, mut e] = h;
		for (i, word) in w.iter().enumerate() {
			let (f, k) = match i {
				0..20 => ((b & c) | (!b & d), 0x5A827999),
				20..40 => (b ^ c ^ d, 0x6ED9EBA1),
				40..60 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDC),
				_ => (b ^ c ^ d, 0xCA62C1D6),
			};
			let t = a.rotate_left(5).wrapping_add(f).wrapping_add(e).wrapping_add(k).wrapping_add(*word);
			(e, d, c, b, a) = (d, c, b.rotate_left(30), a, t);
		}
		for (value, add) in h.iter_mut().zip([a, b, c, d, e]) {
			*value = value.wrapping_add(add);
		}
	}
	let mut out = [0; 20];
	for (i, value) in h.iter().enumerate() {
		out[4 * i..4 * i + 4].copy_from_slice(&value.to_be_bytes());
	}
	out
}

fn base64(data: &[u8]) -> String {
	const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	let mut out = String::new();
	for chunk in data.chunks(3) {
		let n = (chunk[0] as u32) << 16 | (*chunk.get(1).unwrap_or(&0) as u32) << 8 | *chunk.get(2).unwrap_or(&0) as u32;
		for i in 0..4 {
			out.push(if i <= chunk.len() { ALPHABET[(n >> (18 - 6 * i) & 63) as usize] as char } else { '=' });
		}
	}
	out
}

#[test]
fn has_the_minimum_common_web_api_and_nothing_of_deno_or_node() {
	let globals: Value = serde_json::from_str(include_str!("../../../conformance/globals.json")).unwrap();
	local(async move {
		let script = module(&format!(
			r#"const globals = {globals};
			const lookup = (path) => path.split('.').reduce((object, key) => object?.[key], globalThis);
			export const start = (h) => {{
				h.root.set('missing', globals.present.filter((path) => lookup(path) === undefined));
				h.root.set('extra', globals.absent.filter((path) => lookup(path) !== undefined));
			}};"#
		));
		let page = page(json!({ "#": { "scripts": [script] } }), "https://service.example/");
		page.start_scripts().await;
		until(|| page.source("/extra").is_some()).await;
		assert_eq!(page.source("/missing").unwrap(), json!([]));
		assert_eq!(page.source("/extra").unwrap(), json!([]));
	});
}

#[test]
fn the_platform_apis_work() {
	local(async {
		let script = module(
			r#"export const start = async (h) => {
				const results = {};
				const check = async (name, fn) => { try { results[name] = await fn(); } catch (error) { results[name] = `${error.name}: ${error.message}`; } };
				await check('uuid', () => /^[0-9a-f-]{36}$/.test(crypto.randomUUID()));
				await check('digest', async () => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('abc')))].slice(0, 4));
				await check('response', () => new Response('{"a":1}').json());
				await check('compression', async () => {
					const packed = new Blob(['hello']).stream().pipeThrough(new CompressionStream('gzip'));
					return new Response(packed.pipeThrough(new DecompressionStream('gzip'))).text();
				});
				await check('base64', () => atob(btoa('hi')));
				await check('pattern', () => new URLPattern({ pathname: '/items/:id' }).exec('https://x.example/items/7').pathname.groups.id);
				await check('channel', () => new Promise((resolve) => { const { port1, port2 } = new MessageChannel(); port2.onmessage = (event) => resolve(event.data); port1.postMessage({ n: 1 }); }));
				await check('clock', () => typeof performance.now() === 'number' && performance.timeOrigin > 0);
				await check('agent', () => navigator.userAgent);
				await check('reported', () => new Promise((resolve) => { globalThis.onerror = (event) => resolve(event.message); reportError(new Error('boom')); }));
				await check('wasm', () => WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])));
				const thrown = async (fn) => { try { await fn(); return null; } catch (error) { return [error instanceof DOMException, error.name]; } };
				await check('badBase64', () => thrown(() => atob('a')));
				await check('badUsages', () => thrown(() => crypto.subtle.generateKey({ name: 'AES-CBC', length: 128 }, true, ['sign'])));
				await check('reader', () => new Promise((resolve) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.readAsText(new Blob(['read'])); }));
				h.root.set('results', results);
			};"#,
		);
		let page = page(json!({ "#": { "scripts": [script] } }), "https://service.example/");
		page.start_scripts().await;
		until(|| page.source("/results").is_some()).await;
		assert_eq!(
			page.source("/results").unwrap(),
			json!({
				"uuid": true,
				"digest": [0xba, 0x78, 0x16, 0xbf],
				"response": { "a": 1 },
				"compression": "hello",
				"base64": "hi",
				"pattern": "7",
				"channel": { "n": 1 },
				"clock": true,
				"agent": "Mech",
				"reported": "Uncaught Error: boom",
				"wasm": true,
				"badBase64": [true, "InvalidCharacterError"],
				"badUsages": [true, "SyntaxError"],
				"reader": "read",
			})
		);
	});
}

#[test]
fn fetch_reaches_only_the_resource_and_script_origins_without_credentials() {
	let (allowed, allowed_seen) = serve();
	let (other, other_seen) = serve();
	local(async move {
		let script = module(
			r#"export const start = async (h) => {
				const results = {};
				const attempt = async (name, url, init) => {
					try {
						const response = await fetch(url, init);
						results[name] = [response.status, await response.json()];
					} catch (error) {
						results[name] = error.name;
					}
				};
				const allowed = h.root.at('allowed').value;
				const other = h.root.at('other').value;
				await attempt('allowed', `${allowed}/ok`, { headers: { Origin: 'https://forged.example', Cookie: 'a=b', Referer: allowed, 'X-Mine': 'yes' } });
				await attempt('relative', 'ok');
				await attempt('other', `${other}/ok`);
				await attempt('redirected', `${allowed}/redirect?to=${encodeURIComponent(`${other}/ok`)}`);
				await attempt('file', 'file:///etc/hostname');
				await attempt('data', 'data:application/json,{"data":true}');
				h.root.set('results', results);
			};"#,
		);
		let page = page(json!({ "#": { "scripts": [script] }, "allowed": allowed, "other": other }), &format!("{allowed}/resource"));
		page.start_scripts().await;
		until(|| page.source("/results").is_some()).await;
		assert_eq!(
			page.source("/results").unwrap(),
			json!({
				"allowed": [200, { "ok": true }],
				// A data: script's base URL is opaque, so relative URLs don't resolve.
				"relative": "TypeError",
				"other": "TypeError",
				"redirected": "TypeError",
				"file": "TypeError",
				"data": [200, { "data": true }],
			})
		);
		assert!(other_seen.lock().unwrap().is_empty(), "{:?}", other_seen.lock().unwrap());
		let seen = allowed_seen.lock().unwrap().clone();
		let request = seen.iter().find(|seen| seen.line.starts_with("GET /ok")).expect("the allowed request");
		assert_eq!(request.header("origin"), Some("null"));
		assert_eq!(request.header("cookie"), None);
		assert_eq!(request.header("referer"), None);
		assert_eq!(request.header("x-mine"), Some("yes"));
		assert_eq!(request.header("user-agent"), Some("Mech"));
	});
}

#[test]
fn relative_urls_resolve_against_the_script_as_in_a_worker() {
	let (origin, _) = serve_script(
		r#"export const start = async (h) => {
			const response = await fetch('../ok');
			h.root.set('results', { url: response.url, body: await response.json(), located: typeof location });
		};"#,
	);
	local(async move {
		let page = page(json!({ "#": { "scripts": ["/scripts/script.js"] } }), &format!("{origin}/resource"));
		page.start_scripts().await;
		until(|| page.source("/results").is_some()).await;
		assert_eq!(
			page.source("/results").unwrap(),
			json!({ "url": format!("{origin}/ok"), "body": { "ok": true }, "located": "undefined" })
		);
	});
}

#[test]
fn websockets_and_event_sources_reach_only_the_allowed_origins_without_credentials() {
	let (allowed, allowed_seen) = serve();
	let (other, other_seen) = serve();
	local(async move {
		let script = module(
			r#"export const start = async (h) => {
				const allowed = h.root.at('allowed').value;
				const other = h.root.at('other').value;
				const socket = (url) => new Promise((resolve) => {
					const ws = new WebSocket(url);
					ws.onopen = () => ws.send('ping');
					ws.onmessage = (event) => { resolve(event.data); ws.close(); };
					ws.onerror = () => resolve('error');
				});
				const events = (url) => new Promise((resolve) => {
					const source = new EventSource(url);
					source.onmessage = (event) => { resolve(event.data); source.close(); };
					source.onerror = () => { resolve('error'); source.close(); };
				});
				const thrown = (fn) => { try { fn(); return null; } catch (error) { return error.name; } };
				h.root.set('results', {
					socket: await socket(`${allowed.replace('http', 'ws')}/socket`),
					otherSocket: await socket(`${other.replace('http', 'ws')}/socket`),
					events: await events(`${allowed}/events`),
					otherEvents: await events(`${other}/events`),
					// WebSocketInit has protocols; Deno's headers aren't the web's.
					options: await new Promise((resolve) => {
						const ws = new WebSocket(`${allowed.replace('http', 'ws')}/socket`, { protocols: [], headers: { cookie: 'a=b' } });
						ws.onopen = () => { resolve('open'); ws.close(); };
						ws.onerror = () => resolve('error');
					}),
					notIterable: thrown(() => new WebSocket(`${allowed.replace('http', 'ws')}/socket`, { protocols: {} })),
				});
			};"#,
		);
		let page = page(json!({ "#": { "scripts": [script] }, "allowed": allowed, "other": other }), &format!("{allowed}/resource"));
		page.start_scripts().await;
		until(|| page.source("/results").is_some()).await;
		assert_eq!(
			page.source("/results").unwrap(),
			json!({ "socket": "ping", "otherSocket": "error", "events": "hello", "otherEvents": "error", "options": "open", "notIterable": "TypeError" })
		);
		assert!(other_seen.lock().unwrap().is_empty(), "{:?}", other_seen.lock().unwrap());
		let seen = allowed_seen.lock().unwrap().clone();
		let requests: Vec<_> = seen.iter().filter(|seen| seen.line.starts_with("GET /socket ") || seen.line.starts_with("GET /events ")).collect();
		assert_eq!(requests.len(), 3, "{requests:?}");
		for request in requests {
			assert_eq!(request.header("origin"), Some("null"), "{request:?}");
			assert_eq!(request.header("cookie"), None, "{request:?}");
			assert_eq!(request.header("user-agent"), Some("Mech"), "{request:?}");
		}
	});
}
