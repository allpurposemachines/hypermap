//! Helpers shared by the realm tests: data: modules, pages on a V8 realm
//! host, and a small HTTP and WebSocket server that records requests.
#![allow(dead_code)]

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::rc::Rc;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use mech_core::page::{Page, PageOptions};
use mech_core::resource::parse_resource;
use mech_realm_v8::V8RealmHost;
use serde_json::Value;
use url::Url;

pub fn module(source: &str) -> String {
	let encoded: String = source.bytes().map(|b| if b.is_ascii_alphanumeric() { (b as char).to_string() } else { format!("%{b:02X}") }).collect();
	format!("data:text/javascript,{encoded}")
}

pub fn page(json: Value, url: &str) -> Rc<Page> {
	page_on(V8RealmHost::new(), json, url)
}

pub fn page_on(host: V8RealmHost, json: Value, url: &str) -> Rc<Page> {
	let url = Url::parse(url).unwrap();
	let resource = parse_resource(&json.to_string(), &url).unwrap();
	let page = Page::new(resource, url, Rc::new(host), PageOptions::default());
	page.set_error_handler(Box::new(|error| eprintln!("script error: {}", error.message)));
	page
}

pub async fn until(check: impl Fn() -> bool) {
	tokio::time::timeout(Duration::from_secs(10), async {
		while !check() {
			tokio::time::sleep(Duration::from_millis(5)).await;
		}
	})
	.await
	.expect("timed out");
}

pub fn local(test: impl std::future::Future<Output = ()>) {
	let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
	tokio::task::LocalSet::new().block_on(&runtime, test);
}

/// A request a test server received: its request line and lowercased headers.
#[derive(Debug, Clone)]
pub struct Seen {
	pub line: String,
	pub headers: Vec<(String, String)>,
}

impl Seen {
	pub fn header(&self, name: &str) -> Option<&str> {
		self.headers.iter().find(|(n, _)| n == name).map(|(_, v)| v.as_str())
	}
}

/// Serves `GET /ok` with JSON and `GET /redirect?to=<url>` with a 302, and
/// records every request.
pub fn serve() -> (String, Arc<Mutex<Vec<Seen>>>) {
	serve_script("")
}

/// Like serve(), and also serves `script` at `/scripts/script.js`, and an
/// empty module at any other path under `/scripts/`.
pub fn serve_script(script: impl Into<String>) -> (String, Arc<Mutex<Vec<Seen>>>) {
	let script = script.into();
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
			} else if path.starts_with("/scripts/") {
				let script = if path == "/scripts/script.js" { script.as_str() } else { "export {};" };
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
