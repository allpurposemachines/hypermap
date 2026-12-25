//! Runs the language-neutral cases in /conformance, which the polyfill runs
//! too. Key order is significant, so results are compared as JSON text.

use std::path::PathBuf;

use mech_core::pointer;
use mech_core::resource::{activation_request, control_for, parse_resource};
use mech_core::sync::apply_op;
use mech_core::tree::Tree;
use serde_json::{Map, Value, json};
use url::Url;

fn suite(file: &str) -> Value {
	let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../conformance").join(file);
	let text = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
	serde_json::from_str(&text).unwrap()
}

fn cases(file: &str) -> Vec<Value> {
	suite(file)["cases"].as_array().unwrap().clone()
}

fn text(value: &Value) -> String {
	serde_json::to_string(value).unwrap()
}

// Collects failures, so one run reports every case that disagrees.
struct Report(Vec<String>);

impl Report {
	fn check(&mut self, name: &str, actual: &Value, expected: &Value) {
		if text(actual) != text(expected) {
			self.0.push(format!("{name}:\n  expected {}\n    actual {}", text(expected), text(actual)));
		}
	}

	fn finish(self, suite: &str) {
		assert!(self.0.is_empty(), "{} {suite} case(s) failed:\n{}", self.0.len(), self.0.join("\n"));
	}
}

#[test]
fn pointers() {
	let mut report = Report(vec![]);
	for case in cases("pointer.json") {
		let input = case["pointer"].as_str().unwrap();
		let actual = match pointer::parse(input) {
			Ok(tokens) => json!({ "tokens": tokens }),
			Err(error) => json!({ "error": error.name.as_str() }),
		};
		let expected = match case.get("error") {
			Some(error) => json!({ "error": error }),
			None => json!({ "tokens": case["tokens"] }),
		};
		report.check(input, &actual, &expected);
	}
	report.finish("pointer");
}

#[test]
fn resolving() {
	let suite = suite("resolve.json");
	let tree = Tree::from_json(&suite["source"]).unwrap();
	let mut report = Report(vec![]);
	for case in suite["cases"].as_array().unwrap() {
		let input = case["pointer"].as_str().unwrap();
		let actual = tree.node_at(input).unwrap().map_or(Value::Null, |node| tree.source(node));
		report.check(input, &actual, &case["found"]);
	}
	report.finish("resolve");
}

#[test]
fn parsing() {
	let mut report = Report(vec![]);
	for case in cases("parse.json") {
		let name = case["name"].as_str().unwrap();
		let base = Url::parse(case["url"].as_str().unwrap()).unwrap();
		let actual = match parse_resource(case["text"].as_str().unwrap(), &base) {
			Err(error) => json!({ "error": error.name.as_str() }),
			Ok(resource) => {
				let tree = &resource.tree;
				let root = tree.root();
				let mut held = Map::new();
				for node in tree.descendants(root) {
					if let Some(capability) = resource.capabilities.capability_for(tree, node, &base) {
						held.insert(tree.pointer(node), capability);
					}
				}
				json!({
					"source": tree.source(root),
					"view": tree.view(root),
					"encoding": tree.encode(root),
					"capabilities": held,
				})
			}
		};
		let expected = match case.get("error") {
			Some(error) => json!({ "error": error }),
			None => json!({
				"source": case["source"],
				"view": case["view"],
				"encoding": case["encoding"],
				"capabilities": case["capabilities"],
			}),
		};
		report.check(name, &actual, &expected);
	}
	report.finish("parse");
}

#[test]
fn operations() {
	let mut report = Report(vec![]);
	for case in cases("operations.json") {
		let name = case["name"].as_str().unwrap();
		let mut tree = Tree::from_json(&case["source"]).unwrap();
		let root = tree.root();
		let outcome = apply_op(&mut tree, root, &case["op"]);
		let actual = json!({ "ok": outcome.is_ok(), "source": tree.source(root) });
		let expected = match case.get("error") {
			Some(_) => json!({ "ok": false, "source": case["source"] }),
			None => json!({ "ok": true, "source": case["result"] }),
		};
		report.check(name, &actual, &expected);
	}
	report.finish("operations");
}

#[test]
fn activation() {
	let mut report = Report(vec![]);
	for case in cases("activation.json") {
		let name = case["name"].as_str().unwrap();
		let base = Url::parse(case["url"].as_str().unwrap()).unwrap();
		let mut resource = parse_resource(case["text"].as_str().unwrap(), &base).unwrap();
		let tree = &mut resource.tree;
		for edit in case.get("edits").and_then(Value::as_array).into_iter().flatten() {
			let node = tree.node_at(edit["path"].as_str().unwrap()).unwrap().unwrap();
			let attribute = edit["name"].as_str().unwrap();
			if edit.get("remove") == Some(&Value::Bool(true)) {
				tree.remove_attribute(node, attribute);
			} else {
				tree.set_attribute(node, attribute, edit["value"].clone()).unwrap();
			}
		}
		for input in case.get("inputs").and_then(Value::as_array).into_iter().flatten() {
			let node = tree.node_at(input["path"].as_str().unwrap()).unwrap().unwrap();
			tree.set_value(node, input["value"].clone()).unwrap();
		}
		let control = tree.node_at(case["control"].as_str().unwrap()).unwrap().unwrap();
		let actual = activation_request(tree, control, &base, &resource.capabilities)
			.map_or(Value::Null, |request| request.to_json());
		report.check(name, &actual, &case["request"]);
	}
	report.finish("activation");
}

#[test]
fn following() {
	let mut report = Report(vec![]);
	for case in cases("follow.json") {
		let name = case["name"].as_str().unwrap();
		let base = Url::parse(case["url"].as_str().unwrap()).unwrap();
		let resource = parse_resource(case["text"].as_str().unwrap(), &base).unwrap();
		let actual = control_for(&resource.tree, case["rel"].as_str().unwrap()).map_or(Value::Null, |node| json!(resource.tree.pointer(node)));
		report.check(name, &actual, &case["control"]);
	}
	report.finish("follow");
}

#[test]
fn sharing() {
	use mech_core::services::scope_of;

	let mut report = Report(vec![]);
	for case in cases("scope.json") {
		let mut groups: indexmap::IndexMap<String, Vec<usize>> = indexmap::IndexMap::new();
		for (index, realm) in case["realms"].as_array().unwrap().iter().enumerate() {
			let url = |key: &str| Url::parse(realm[key].as_str().unwrap()).unwrap();
			groups.entry(scope_of(&url("resource"), &url("script"))).or_default().push(index);
		}
		report.check(case["name"].as_str().unwrap(), &json!(groups.into_values().collect::<Vec<_>>()), &case["shared"]);
	}
	report.finish("scope");
}

#[test]
fn storage() {
	use std::cell::RefCell;
	use std::collections::HashMap;
	use std::rc::Rc;

	use mech_core::services::{MemoryStore, ServiceClient, Services};

	let suite = suite("storage.json");
	let quota = suite["quota"].as_u64().unwrap() as usize;
	let mut report = Report(vec![]);
	for case in suite["cases"].as_array().unwrap() {
		let name = case["name"].as_str().unwrap();
		let services = Rc::new(Services::with_storage(1000, quota, Rc::new(MemoryStore)));
		type Answers = Rc<RefCell<Vec<Value>>>;
		let mut realms: HashMap<String, (ServiceClient, Answers)> = HashMap::new();
		for (index, step) in case["steps"].as_array().unwrap().iter().enumerate() {
			let origin = step.get("scope").and_then(Value::as_str).unwrap_or("https://a.example").to_string();
			let (client, answers) = realms.entry(origin.clone()).or_insert_with(|| {
				let answers = Rc::new(RefCell::new(vec![]));
				let sink = answers.clone();
				(services.connect(origin, Box::new(move |message| sink.borrow_mut().push(message))), answers)
			});
			let mut request = Map::new();
			request.insert("type".into(), json!("storage"));
			request.insert("requestId".into(), json!(index));
			request.extend(step["request"].as_object().unwrap().clone());
			let before = answers.borrow().len();
			assert!(client.receive(&Value::Object(request)), "{name}: step {index} not taken");
			let label = format!("{name}, step {index}");
			let new: Vec<Value> = answers.borrow()[before..].to_vec();
			if step["ignored"] == json!(true) {
				report.check(&label, &json!(new), &json!([]));
				continue;
			}
			let [answer] = new.as_slice() else {
				report.check(&label, &json!(new), &json!("one answer"));
				continue;
			};
			report.check(&format!("{label} type"), &answer["type"], &json!("storage-result"));
			report.check(&format!("{label} id"), &answer["requestId"], &json!(index));
			if let Some(error) = step.get("error") {
				report.check(&label, &answer["error"]["name"], error);
			} else {
				report.check(&format!("{label} error"), answer.get("error").unwrap_or(&Value::Null), &Value::Null);
				report.check(&label, answer.get("value").unwrap_or(&json!({ "absent": true })), step.get("value").unwrap_or(&json!({ "absent": true })));
			}
		}
	}
	report.finish("storage");
}
