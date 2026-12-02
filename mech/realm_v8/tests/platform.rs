//! The web platform a V8 realm gives scripts: the WinterTC Minimum Common Web
//! API (conformance/globals.json), with fetch() limited as the spec says.

mod common;

use common::{local, module, page, serve, serve_script, until};
use serde_json::{Value, json};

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
				await check('mlkem', async () => {
					const { publicKey, privateKey } = await crypto.subtle.generateKey({ name: 'ML-KEM-768' }, false, ['encapsulateBits', 'decapsulateBits']);
					const { sharedKey, ciphertext } = await crypto.subtle.encapsulateBits({ name: 'ML-KEM-768' }, publicKey);
					const decapsulated = await crypto.subtle.decapsulateBits({ name: 'ML-KEM-768' }, privateKey, ciphertext);
					return sharedKey.byteLength === 32 && new Uint8Array(sharedKey).every((byte, i) => byte === new Uint8Array(decapsulated)[i]);
				});
				await check('mldsa', async () => {
					const { publicKey, privateKey } = await crypto.subtle.generateKey({ name: 'ML-DSA-65' }, false, ['sign', 'verify']);
					const data = new TextEncoder().encode('signed');
					const signature = await crypto.subtle.sign({ name: 'ML-DSA-65' }, privateKey, data);
					return crypto.subtle.verify({ name: 'ML-DSA-65' }, publicKey, signature, data);
				});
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
				"mlkem": true,
				"mldsa": true,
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

#[test]
fn warns_about_scripts_browsers_cant_load() {
	// The test server sends no Access-Control-Allow-Origin.
	let (origin, _) = serve_script("export const start = (h) => h.root.set('ran', true);");
	local(async move {
		let page = page(json!({ "#": { "scripts": [format!("{origin}/scripts/script.js")] } }), &format!("{origin}/"));
		let warnings = std::rc::Rc::new(std::cell::RefCell::new(vec![]));
		let log = warnings.clone();
		page.set_warning_handler(Box::new(move |warning| log.borrow_mut().push(warning)));
		page.start_scripts().await;
		until(|| page.source("/ran").is_some() && !warnings.borrow().is_empty()).await;
		assert_eq!(*warnings.borrow(), [format!("{origin}/scripts/script.js has no Access-Control-Allow-Origin: *, so user agents in browsers can't load it")]);
	});
}
