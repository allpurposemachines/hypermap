//! Runs web-platform-tests in V8 realms, as scripts in a page, and compares
//! the results with wpt/expectations/mech.json. See wpt/README.md.
//!
//! cargo run --release --example wpt -- [--update] [--server URL] [filter...]

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::time::Duration;

use mech_core::page::{Page, PageOptions};
use mech_core::resource::parse_resource;
use mech_realm_v8::V8RealmHost;
use serde_json::{Value, json};
use url::Url;

/// At most this many files at once, or one per core if there are fewer.
const PARALLEL: usize = 8;
/// How long a file gets. The slowest generate RSA keys, which takes most of a
/// minute on a small machine.
const TIMEOUT: Duration = Duration::from_secs(90);
/// How long a file gets if it isn't expected to finish.
const SHORT_TIMEOUT: Duration = Duration::from_secs(20);

fn wpt_dir() -> PathBuf {
	Path::new(env!("CARGO_MANIFEST_DIR")).join("../../wpt")
}

/// A test file's `// META: key=value` lines with the given key.
fn meta(source: &str, key: &str) -> Vec<String> {
	let mut values = vec![];
	for line in source.lines() {
		let line = line.trim();
		if let Some((name, value)) = line.strip_prefix("// META:").and_then(|meta| meta.trim().split_once('=')) {
			if name.trim() == key {
				values.push(value.trim().to_string());
			}
		} else if !line.is_empty() && !line.starts_with("//") {
			break;
		}
	}
	values
}

/// The globals a test file runs in, from its `// META: global=` lines; an
/// `.any.js` file with none runs in a window and a dedicated worker.
fn globals(source: &str) -> Vec<String> {
	let globals: Vec<String> = meta(source, "global").iter().flat_map(|value| value.split(',').map(|global| global.trim().to_string())).collect();
	if globals.is_empty() { vec!["window".into(), "dedicatedworker".into()] } else { globals }
}

/// Whether a test file runs in a worker-like global, which a realm is.
fn for_realms(source: &str) -> bool {
	globals(source).iter().any(|global| matches!(global.as_str(), "worker" | "dedicatedworker" | "shadowrealm" | "jsshell"))
}

/// The `.any.js` test files under each of the manifest's paths that run in
/// workers, as paths relative to the WPT checkout, once per variant (as a
/// query, like `?1-1000`). HTTP/2 tests are left out: WPT's HTTP/2 server
/// isn't started.
fn tests(manifest: &Value) -> Vec<(String, String)> {
	let checkout = wpt_dir().join("checkout");
	let mut tests = vec![];
	for (bucket, paths) in manifest["buckets"].as_object().unwrap() {
		for path in paths["paths"].as_array().unwrap() {
			let mut stack = vec![checkout.join(path.as_str().unwrap())];
			while let Some(path) = stack.pop() {
				if path.is_dir() {
					for entry in std::fs::read_dir(&path).unwrap().flatten() {
						stack.push(entry.path());
					}
				} else if path.to_string_lossy().ends_with(".any.js")
					&& let Ok(source) = std::fs::read_to_string(&path)
					&& for_realms(&source)
				{
					let relative = path.strip_prefix(&checkout).unwrap().to_string_lossy().into_owned();
					if manifest["skip"].get(&relative).is_some() {
						continue;
					}
					let variants = meta(&source, "variant");
					let variants = if variants.is_empty() { vec![String::new()] } else { variants };
					tests.extend(
						variants
							.iter()
							.map(|variant| format!("{relative}{variant}"))
							.filter(|test| !test.contains(".h2.") && !test.contains("wpt_flags=h2"))
							.map(|test| (bucket.clone(), test)),
					);
				}
			}
		}
	}
	tests.sort_by(|a, b| a.1.cmp(&b.1));
	tests.dedup_by(|a, b| a.1 == b.1);
	tests
}

/// Runs one test file in a fresh page, so in fresh realms.
async fn run(server: &Url, test: &str, timeout: Duration) -> Value {
	let script = server.join(&test.replacen(".any.js", ".any.hypermap.js", 1)).unwrap();
	let url = server.join(&test.replacen(".any.js", ".any.resource", 1)).unwrap();
	let resource = parse_resource(&json!({ "#": { "scripts": [script.as_str()] }, "timeout": timeout.as_millis() as u64 }).to_string(), &url).unwrap();
	// WPT's WebSocket servers listen on their own ports.
	let sockets = ["ws", "wss"].map(|scheme| format!("{scheme}://{}:{}", server.host_str().unwrap(), if scheme == "ws" { 8002 } else { 8003 })).to_vec();
	let page = Page::new(resource, url, Rc::new(V8RealmHost::new().also_reaching(sockets)), PageOptions::default());
	let errors = Rc::new(std::cell::RefCell::new(vec![]));
	let seen = errors.clone();
	page.set_error_handler(Box::new(move |error| seen.borrow_mut().push(error.message)));
	let scripts = page.clone();
	tokio::task::spawn_local(async move { scripts.start_scripts().await });
	let result = tokio::time::timeout(timeout + Duration::from_secs(10), async {
		loop {
			if let Some(result) = page.source("/result") {
				return result;
			}
			if let Some(error) = errors.borrow().first() {
				return json!({ "status": "ERROR", "message": error, "tests": [] });
			}
			tokio::time::sleep(Duration::from_millis(10)).await;
		}
	})
	.await
	.unwrap_or_else(|_| json!({ "status": "TIMEOUT", "message": "The realm gave no result", "tests": [] }));
	page.destroy();
	result
}

/// What's expected of a file: `true` if every test passes, otherwise the
/// names of the tests that don't, or `false` if the file itself fails.
fn expectation(result: &Value) -> Value {
	if result["status"] != "OK" {
		return json!(false);
	}
	let failing: Vec<Value> = result["tests"].as_array().unwrap().iter().filter(|test| test["status"] != "PASS").map(|test| test["name"].clone()).collect();
	if failing.is_empty() { json!(true) } else { Value::Array(failing) }
}

fn main() {
	let mut args = std::env::args().skip(1);
	let mut update = false;
	let mut server = Url::parse("http://localhost:8000/").unwrap();
	let mut filters = vec![];
	while let Some(arg) = args.next() {
		match arg.as_str() {
			"--update" => update = true,
			"--server" => server = Url::parse(&args.next().expect("--server URL")).unwrap(),
			_ => filters.push(arg),
		}
	}
	let manifest: Value = serde_json::from_str(&std::fs::read_to_string(wpt_dir().join("tests.json")).unwrap()).unwrap();
	let expectations_path = wpt_dir().join("expectations/mech.json");
	let mut expectations: BTreeMap<String, Value> =
		std::fs::read_to_string(&expectations_path).ok().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default();
	let tests: Vec<(String, String)> = tests(&manifest).into_iter().filter(|(_, test)| filters.is_empty() || filters.iter().any(|filter| test.starts_with(filter.as_str()))).collect();
	eprintln!("Running {} test files against {server}", tests.len());

	let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
	let results: Vec<(String, String, Value)> = tokio::task::LocalSet::new().block_on(&runtime, async {
		let semaphore = Rc::new(tokio::sync::Semaphore::new(std::thread::available_parallelism().map_or(PARALLEL, |cores| cores.get().min(PARALLEL))));
		let mut handles = vec![];
		for (bucket, test) in tests {
			let semaphore = semaphore.clone();
			let server = server.clone();
			let timeout = if expectations.get(&test) == Some(&json!(false)) { SHORT_TIMEOUT } else { TIMEOUT };
			handles.push(tokio::task::spawn_local(async move {
				let _permit = semaphore.acquire().await.unwrap();
				let result = run(&server, &test, timeout).await;
				(bucket, test, result)
			}));
		}
		let mut results = vec![];
		for handle in handles {
			results.push(handle.await.unwrap());
		}
		results
	});

	let mut summary: BTreeMap<String, (usize, usize, usize, usize)> = BTreeMap::new();
	let mut unexpected = vec![];
	for (bucket, test, result) in &results {
		let tests = result["tests"].as_array().unwrap();
		let passed = tests.iter().filter(|test| test["status"] == "PASS").count();
		let entry = summary.entry(bucket.clone()).or_default();
		entry.0 += passed;
		entry.1 += tests.len();
		entry.2 += 1;
		if result["status"] == "OK" {
			entry.3 += 1;
		}
		let actual = expectation(result);
		let expected = expectations.get(test).cloned().unwrap_or(json!(true));
		if actual != expected {
			unexpected.push((test.clone(), expected, actual.clone(), result["message"].clone()));
		}
		if update {
			if actual == json!(true) {
				expectations.remove(test);
			} else {
				expectations.insert(test.clone(), actual);
			}
		}
	}
	let report: BTreeMap<&String, Value> = summary
		.iter()
		.map(|(bucket, (passed, total, files, ok))| (bucket, json!({ "passed": passed, "tests": total, "files": files, "filesRan": ok })))
		.collect();
	let results_dir = wpt_dir().join("results");
	std::fs::create_dir_all(&results_dir).unwrap();
	let full: Vec<Value> = results.iter().map(|(bucket, test, result)| json!({ "bucket": bucket, "test": test, "result": result })).collect();
	std::fs::write(results_dir.join("mech.json"), serde_json::to_string_pretty(&json!({ "summary": report, "files": full })).unwrap()).unwrap();
	for (bucket, (passed, total, files, ok)) in &summary {
		println!("{bucket:<20} {passed:>6}/{total:<6} tests passed   {ok:>4}/{files:<4} files ran");
	}
	if update {
		std::fs::create_dir_all(expectations_path.parent().unwrap()).unwrap();
		std::fs::write(&expectations_path, serde_json::to_string_pretty(&expectations).unwrap() + "\n").unwrap();
		println!("Updated {}", expectations_path.display());
	} else if !unexpected.is_empty() {
		for (test, expected, actual, message) in &unexpected {
			println!("\nUNEXPECTED {test}\n  expected: {expected}\n  actual:   {actual}\n  message:  {message}");
		}
		println!("\n{} files didn't match expectations (rerun with --update to accept)", unexpected.len());
		std::process::exit(1);
	}
}
