//! Runs the language-neutral cases in /conformance, which the polyfill runs
//! too. Key order is significant, so results are compared as JSON text.

use std::path::PathBuf;

use mech_core::pointer;
use mech_core::resource::{activation_request, parse_resource};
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
