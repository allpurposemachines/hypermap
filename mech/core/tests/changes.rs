//! The tree records its changes, and they're turned into operations for a
//! replica of any subtree, with paths relative to its root, as the
//! polyfill's Upstream does.

use mech_core::sync::{apply_op, ops_for};
use mech_core::tree::Tree;
use serde_json::{Value, json};

fn after(source: Value, op: Value, at: &str) -> Vec<Value> {
	let mut tree = Tree::from_json(&source).unwrap();
	let root = tree.root();
	let node = tree.node_at(at).unwrap().unwrap();
	tree.take_changes();
	apply_op(&mut tree, root, &op).unwrap();
	let changes = tree.take_changes();
	ops_for(&changes, node).into_iter().map(|(op, _)| op).collect()
}

#[test]
fn a_value_inside_the_subtree() {
	assert_eq!(after(json!({ "a": { "b": 1 } }), json!({ "t": "value", "p": ["a", "b"], "v": 2 }), "/a"), vec![json!({ "t": "value", "p": ["b"], "v": 2 })]);
}

#[test]
fn nothing_outside_it() {
	assert_eq!(after(json!({ "a": {}, "b": 1 }), json!({ "t": "value", "p": ["b"], "v": 2 }), "/a"), Vec::<Value>::new());
}

#[test]
fn attributes() {
	assert_eq!(
		after(json!({ "a": {} }), json!({ "t": "attr", "p": ["a"], "name": "href", "v": "/x" }), "/a"),
		vec![json!({ "t": "attr", "p": [], "name": "href", "v": "/x" })],
	);
	assert_eq!(
		after(json!({ "a": { "#": { "href": "/x" } } }), json!({ "t": "attr", "p": ["a"], "name": "href", "remove": true }), ""),
		vec![json!({ "t": "attr", "p": ["a"], "name": "href", "remove": true })],
	);
}

#[test]
fn structure() {
	assert_eq!(
		after(json!({ "l": [1] }), json!({ "t": "insert", "p": ["l"], "i": 0, "n": [2, null, 0] }), "/l"),
		vec![json!({ "t": "insert", "p": [], "i": 0, "n": [2, null, 0] })],
	);
	assert_eq!(
		after(json!({ "l": [1] }), json!({ "t": "replace", "p": ["l"], "i": 0, "n": [2, null, 0] }), ""),
		vec![json!({ "t": "replace", "p": ["l"], "i": 0, "n": [2, null, 0] })],
	);
	assert_eq!(
		after(json!({ "m": { "a": 1 } }), json!({ "t": "set", "p": ["m"], "k": "a", "n": [1, null, []] }), "/m"),
		vec![json!({ "t": "set", "p": [], "k": "a", "n": [1, null, []] })],
	);
	assert_eq!(after(json!({ "m": { "a": 1 } }), json!({ "t": "delete", "p": ["m"], "k": "a" }), "/m"), vec![json!({ "t": "delete", "p": [], "k": "a" })]);
	assert_eq!(after(json!({ "l": [1, 2] }), json!({ "t": "remove", "p": ["l"], "i": 1 }), ""), vec![json!({ "t": "remove", "p": ["l"], "i": 1 })]);
}

#[test]
fn a_move_within_the_subtree_stays_a_move() {
	let op = json!({ "t": "move", "from": { "p": ["s", "a"], "k": "x" }, "to": { "p": ["s", "b"], "k": "y" }, "mode": "set" });
	assert_eq!(
		after(json!({ "s": { "a": { "x": 1 }, "b": {} } }), op, "/s"),
		vec![json!({ "t": "move", "from": { "p": ["a"], "k": "x" }, "to": { "p": ["b"], "k": "y" }, "mode": "set" })],
	);
}

#[test]
fn a_move_out_of_the_subtree_is_a_removal_and_into_it_an_addition() {
	let op = json!({ "t": "move", "from": { "p": ["in"], "k": "x" }, "to": { "p": [], "k": "out" }, "mode": "set" });
	assert_eq!(after(json!({ "in": { "x": { "n": 1 } } }), op, "/in"), vec![json!({ "t": "delete", "p": [], "k": "x" })]);
	let op = json!({ "t": "move", "from": { "p": ["l"], "k": 0 }, "to": { "p": ["in"], "k": "x" }, "mode": "set" });
	assert_eq!(
		after(json!({ "l": [{ "n": 1 }], "in": {} }), op, "/in"),
		vec![json!({ "t": "set", "p": [], "k": "x", "n": [0, null, [["n", [2, null, 1]]]] })],
	);
}

#[test]
fn a_failed_operation_records_nothing() {
	let mut tree = Tree::from_json(&json!({ "a": 1, "b": 2 })).unwrap();
	let root = tree.root();
	tree.take_changes();
	let op = json!({ "t": "move", "from": { "p": [], "k": "a" }, "to": { "p": ["b"], "k": "c" }, "mode": "set" });
	assert!(apply_op(&mut tree, root, &op).is_err());
	assert!(tree.take_changes().is_empty());
}
