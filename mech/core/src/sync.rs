//! Replica sync, the user agent's side (see spec/realm-protocol.md).
//! Operations from a realm are untrusted and applied relative to the
//! instance's node, so they can't reach outside its subtree.

use serde_json::{Value, json};

use crate::error::{Error, Result};
use crate::json::as_integer;
use crate::tree::{Change, ChangeKind, Key, Kind, NodeId, Tree};

fn malformed() -> Error {
	Error::type_error("Malformed sync operation")
}

/// Reads a path token strictly: map keys are strings, list indices integers.
fn token(value: &Value) -> Result<Key> {
	match value {
		Value::String(name) => Ok(Key::Name(name.clone())),
		other => match as_integer(other) {
			Some(index) if index >= 0 => Ok(Key::Index(index as usize)),
			Some(_) => Err(Error::range("Negative index")),
			None => Err(malformed()),
		},
	}
}

fn child_at(tree: &Tree, node: NodeId, key: &Key) -> Result<NodeId> {
	let matches = matches!((tree.kind(node), key), (Kind::Map, Key::Name(_)) | (Kind::List, Key::Index(_)));
	matches.then(|| tree.child(node, key)).flatten().ok_or_else(|| Error::range(format!("No child at {}", key.to_json())))
}

/// Resolves a path of tokens from `from`.
pub fn resolve(tree: &Tree, from: NodeId, tokens: &Value) -> Result<NodeId> {
	let tokens = tokens.as_array().ok_or_else(malformed)?;
	let keys = tokens.iter().map(token).collect::<Result<Vec<_>>>()?;
	keys.iter().try_fold(from, |node, key| child_at(tree, node, key))
}

fn string_key(value: &Value) -> Result<&str> {
	value.as_str().ok_or_else(malformed)
}

fn index(value: &Value) -> Result<usize> {
	match as_integer(value) {
		Some(index) if index >= 0 => Ok(index as usize),
		Some(index) => Err(Error::range(format!("Index {index} is out of range"))),
		None => Err(malformed()),
	}
}

/// Puts a detached node in place; on failure the node is left detached.
fn place(tree: &mut Tree, parent: NodeId, mode: &str, key: &Value, node: NodeId) -> Result<()> {
	match mode {
		"set" => tree.map_set(parent, string_key(key)?, node),
		"insert" => tree.list_insert(parent, index(key)?, node),
		"replace" => tree.list_replace(parent, index(key)?, node),
		_ => Err(malformed()),
	}
}

fn place_new(tree: &mut Tree, parent: NodeId, mode: &str, key: &Value, encoded: &Value) -> Result<()> {
	let node = tree.decode(encoded)?;
	place(tree, parent, mode, key, node).inspect_err(|_| tree.free(node))
}

/// Applies one operation from a replica of the subtree at `root`. Either it
/// applies completely, or the tree (and its record of changes) is unchanged
/// and it's an error.
pub fn apply_op(tree: &mut Tree, root: NodeId, op: &Value) -> Result<()> {
	let mark = tree.change_mark();
	apply(tree, root, op).inspect_err(|_| tree.truncate_changes(mark))
}

fn apply(tree: &mut Tree, root: NodeId, op: &Value) -> Result<()> {
	let field = |name: &str| op.get(name).unwrap_or(&Value::Null);
	let path = || resolve(tree, root, field("p"));
	match op.get("t").and_then(Value::as_str) {
		Some("set") => place_new(tree, path()?, "set", field("k"), field("n")),
		Some("insert") => place_new(tree, path()?, "insert", field("i"), field("n")),
		Some("replace") => place_new(tree, path()?, "replace", field("i"), field("n")),
		Some("delete") => {
			let map = path()?;
			let key = Key::Name(string_key(field("k"))?.into());
			child_at(tree, map, &key)?;
			tree.remove(map, &key)
		}
		Some("remove") => {
			let list = path()?;
			let key = Key::Index(index(field("i"))?);
			child_at(tree, list, &key)?;
			tree.remove(list, &key)
		}
		Some("value") => {
			let target = path()?;
			tree.set_value(target, field("v").clone())
		}
		Some("attr") => {
			let target = path()?;
			let name = field("name").as_str().ok_or_else(malformed)?;
			if field("remove") == &Value::Bool(true) {
				tree.remove_attribute(target, name);
				Ok(())
			} else {
				tree.set_attribute(target, name, field("v").clone())
			}
		}
		Some("move") => {
			let (from, to) = (field("from"), field("to"));
			if !from.is_object() || !to.is_object() {
				return Err(malformed());
			}
			let source = resolve(tree, root, &from["p"])?;
			let key = token(&from["k"])?;
			child_at(tree, source, &key)?;
			let (moved, position) = tree.detach(source, &key)?;
			// The destination path is taken after the removal.
			let result = resolve(tree, root, &to["p"]).and_then(|destination| {
				place(tree, destination, field("mode").as_str().unwrap_or(""), &to["k"], moved)
			});
			if result.is_err() {
				tree.restore(source, &key, position, moved);
			}
			result
		}
		_ => Err(malformed()),
	}
}

fn keys_json(keys: &[Key]) -> Value {
	Value::Array(keys.iter().map(Key::to_json).collect())
}

/// The path of a change relative to node, if node is the change's node or
/// one of its ancestors.
fn relative(change: &Change, node: NodeId) -> Option<Value> {
	let at = change.chain.iter().position(|id| *id == node)?;
	Some(keys_json(&change.keys[at..]))
}

fn addition(path: Value, key: &Key, encoded: &Value, replaced: bool) -> Value {
	match key {
		Key::Name(name) => json!({ "t": "set", "p": path, "k": name, "n": encoded }),
		Key::Index(index) if replaced => json!({ "t": "replace", "p": path, "i": index, "n": encoded }),
		Key::Index(index) => json!({ "t": "insert", "p": path, "i": index, "n": encoded }),
	}
}

fn removal(path: Value, key: &Key) -> Value {
	match key {
		Key::Name(name) => json!({ "t": "delete", "p": path, "k": name }),
		Key::Index(index) => json!({ "t": "remove", "p": path, "i": index }),
	}
}

fn mode(key: &Key, replaced: bool) -> &'static str {
	match key {
		Key::Name(_) => "set",
		Key::Index(_) if replaced => "replace",
		Key::Index(_) => "insert",
	}
}

/// If the change at index removes a node that the next one adds, which is a
/// move, the next one.
pub fn moved_to(changes: &[Change], index: usize) -> Option<&Change> {
	let ChangeKind::Removed { node: moved, .. } = &changes[index].kind else { return None };
	changes.get(index + 1).filter(|next| matches!(&next.kind, ChangeKind::Added { node: added, .. } if added == moved))
}

/// Turns recorded changes into operations for a replica of the subtree at
/// node, with paths relative to it, each with the node it brings into the
/// subtree, if it does. A removal followed at once by the addition of the
/// same node is a move, if both are in the subtree.
pub fn ops_for(changes: &[Change], node: NodeId) -> Vec<(Value, Option<NodeId>)> {
	let mut ops = vec![];
	let mut i = 0;
	while i < changes.len() {
		let change = &changes[i];
		i += 1;
		match &change.kind {
			ChangeKind::Value(value) => {
				if let Some(p) = relative(change, node) {
					ops.push((json!({ "t": "value", "p": p, "v": value }), None));
				}
			}
			ChangeKind::Attribute { name, value } => {
				if let Some(p) = relative(change, node) {
					let op = match value {
						Some(value) => json!({ "t": "attr", "p": p, "name": name, "v": value }),
						None => json!({ "t": "attr", "p": p, "name": name, "remove": true }),
					};
					ops.push((op, None));
				}
			}
			ChangeKind::Added { key, node: added, encoded, replaced } => {
				if let Some(p) = relative(change, node) {
					ops.push((addition(p, key, encoded, replaced.is_some()), Some(*added)));
				}
			}
			ChangeKind::Removed { key, node: moved } => {
				let from = relative(change, node);
				let next = moved_to(changes, i - 1);
				let Some(next) = next else {
					if let Some(p) = from {
						ops.push((removal(p, key), None));
					}
					continue;
				};
				i += 1;
				let ChangeKind::Added { key: to_key, encoded, replaced, .. } = &next.kind else { unreachable!() };
				match (from, relative(next, node)) {
					(Some(from), Some(to)) => {
						let op = json!({
							"t": "move",
							"from": { "p": from, "k": key.to_json() },
							"to": { "p": to, "k": to_key.to_json() },
							"mode": mode(to_key, replaced.is_some()),
						});
						ops.push((op, None));
					}
					(Some(from), None) => ops.push((removal(from, key), None)),
					(None, Some(to)) => ops.push((addition(to, to_key, encoded, replaced.is_some()), Some(*moved))),
					(None, None) => {}
				}
			}
		}
	}
	ops
}
