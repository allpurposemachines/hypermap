//! The HyperMap tree: maps, lists and values, each with attributes. Nodes
//! live in an arena and are addressed by NodeId, which stays the same when
//! a node moves, and never refers to another node once its own is freed.

use indexmap::IndexMap;
use serde_json::{Map, Value, json};

use crate::attributes;
use crate::error::{Error, ErrorName, Result};
use crate::json::{describe, is_primitive, normalize};
use crate::pointer;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct NodeId {
	index: u32,
	generation: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
	Map,
	List,
	Value,
}

/// Where a node sits in its parent: a map key or a list index.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Key {
	Name(String),
	Index(usize),
}

impl Key {
	pub fn to_json(&self) -> Value {
		match self {
			Key::Name(name) => Value::String(name.clone()),
			Key::Index(index) => json!(index),
		}
	}

	pub fn to_token(&self) -> String {
		match self {
			Key::Name(name) => name.clone(),
			Key::Index(index) => index.to_string(),
		}
	}
}

#[derive(Clone, Debug)]
enum Content {
	Map(IndexMap<String, NodeId>),
	List(Vec<NodeId>),
	Value(Value),
}

#[derive(Clone, Debug)]
struct Node {
	content: Content,
	attributes: Map<String, Value>,
	parent: Option<NodeId>,
}

#[derive(Clone, Debug)]
struct Slot {
	generation: u32,
	node: Option<Node>,
}

/// A change to the tree under its root, recorded for replicas.
#[derive(Clone, Debug)]
pub struct Change {
	/// The changed node (for a value or attribute) or the parent (for a
	/// child added or removed), with its ancestors, from the root down.
	pub chain: Vec<NodeId>,
	/// The keys from the root down to the last node in chain.
	pub keys: Vec<Key>,
	pub kind: ChangeKind,
}

#[derive(Clone, Debug)]
pub enum ChangeKind {
	Value(Value),
	Attribute { name: String, value: Option<Value> },
	/// A child added at key, in place of the replaced one (since freed), if
	/// there was one.
	Added { key: Key, node: NodeId, encoded: Value, replaced: Option<NodeId> },
	Removed { key: Key, node: NodeId },
}

#[derive(Clone, Debug)]
pub struct Tree {
	slots: Vec<Slot>,
	free: Vec<u32>,
	root: NodeId,
	changes: Vec<Change>,
}

fn hierarchy(message: &str) -> Error {
	Error::new(ErrorName::HierarchyRequestError, message)
}

fn malformed() -> Error {
	Error::type_error("Malformed node encoding")
}

impl Tree {
	/// Builds a tree from JSON, as HypermapNode.from() does.
	pub fn from_json(json: &Value) -> Result<Tree> {
		Tree::build(json, |_, _, _| {})
	}

	/// Builds a tree, calling on_attributes with every raw attributes object
	/// and its node, which is how the user agent takes capabilities.
	pub fn build(json: &Value, mut on_attributes: impl FnMut(&Tree, NodeId, &Map<String, Value>)) -> Result<Tree> {
		let mut tree = Tree { slots: vec![], free: vec![], root: NodeId { index: u32::MAX, generation: 0 }, changes: vec![] };
		let root = tree.create_built(json, &mut on_attributes)?;
		tree.root = root;
		Ok(tree)
	}

	pub fn root(&self) -> NodeId {
		self.root
	}

	fn alloc(&mut self, content: Content) -> NodeId {
		let node = Node { content, attributes: Map::new(), parent: None };
		if let Some(index) = self.free.pop() {
			let slot = &mut self.slots[index as usize];
			slot.node = Some(node);
			NodeId { index, generation: slot.generation }
		} else {
			self.slots.push(Slot { generation: 0, node: Some(node) });
			NodeId { index: (self.slots.len() - 1) as u32, generation: 0 }
		}
	}

	fn get(&self, id: NodeId) -> Option<&Node> {
		self.slots.get(id.index as usize).filter(|slot| slot.generation == id.generation).and_then(|slot| slot.node.as_ref())
	}

	fn node(&self, id: NodeId) -> &Node {
		self.get(id).expect("a freed node")
	}

	fn node_mut(&mut self, id: NodeId) -> &mut Node {
		self.slots
			.get_mut(id.index as usize)
			.filter(|slot| slot.generation == id.generation)
			.and_then(|slot| slot.node.as_mut())
			.expect("a freed node")
	}

	/// Whether id names a node that hasn't been freed.
	pub fn exists(&self, id: NodeId) -> bool {
		self.get(id).is_some()
	}

	/// Whether id is in the tree under its root.
	pub fn is_attached(&self, id: NodeId) -> bool {
		self.exists(id) && self.ancestors(id).last() == Some(&self.root)
	}

	/// id and its ancestors, nearest first.
	pub fn ancestors(&self, id: NodeId) -> Vec<NodeId> {
		let mut chain = vec![id];
		while let Some(parent) = self.node(*chain.last().unwrap()).parent {
			chain.push(parent);
		}
		chain
	}

	pub fn contains(&self, ancestor: NodeId, id: NodeId) -> bool {
		self.exists(id) && self.ancestors(id).contains(&ancestor)
	}

	pub fn kind(&self, id: NodeId) -> Kind {
		match self.node(id).content {
			Content::Map(_) => Kind::Map,
			Content::List(_) => Kind::List,
			Content::Value(_) => Kind::Value,
		}
	}

	pub fn parent(&self, id: NodeId) -> Option<NodeId> {
		self.node(id).parent
	}

	pub fn value(&self, id: NodeId) -> Option<&Value> {
		match &self.node(id).content {
			Content::Value(value) => Some(value),
			_ => None,
		}
	}

	pub fn attributes(&self, id: NodeId) -> &Map<String, Value> {
		&self.node(id).attributes
	}

	pub fn attribute(&self, id: NodeId, name: &str) -> Option<&Value> {
		self.node(id).attributes.get(name)
	}

	pub fn is_control(&self, id: NodeId) -> bool {
		self.kind(id) == Kind::Map && attributes::is_control(self.attributes(id))
	}

	/// A node's children, with their keys, in order.
	pub fn children(&self, id: NodeId) -> Vec<(Key, NodeId)> {
		match &self.node(id).content {
			Content::Map(entries) => entries.iter().map(|(k, v)| (Key::Name(k.clone()), *v)).collect(),
			Content::List(items) => items.iter().enumerate().map(|(i, v)| (Key::Index(i), *v)).collect(),
			Content::Value(_) => vec![],
		}
	}

	pub fn size(&self, id: NodeId) -> usize {
		match &self.node(id).content {
			Content::Map(entries) => entries.len(),
			Content::List(items) => items.len(),
			Content::Value(_) => 0,
		}
	}

	pub fn child(&self, id: NodeId, key: &Key) -> Option<NodeId> {
		match (&self.node(id).content, key) {
			(Content::Map(entries), Key::Name(name)) => entries.get(name).copied(),
			(Content::List(items), Key::Index(index)) => items.get(*index).copied(),
			_ => None,
		}
	}

	/// A node and everything under it, in document order.
	pub fn descendants(&self, id: NodeId) -> Vec<NodeId> {
		let mut order = vec![];
		let mut stack = vec![id];
		while let Some(node) = stack.pop() {
			order.push(node);
			stack.extend(self.children(node).into_iter().rev().map(|(_, child)| child));
		}
		order
	}

	pub fn key_of(&self, id: NodeId) -> Option<Key> {
		let parent = self.node(id).parent?;
		match &self.node(parent).content {
			Content::Map(entries) => entries.iter().find(|(_, child)| **child == id).map(|(k, _)| Key::Name(k.clone())),
			Content::List(items) => items.iter().position(|child| *child == id).map(Key::Index),
			Content::Value(_) => None,
		}
	}

	/// The keys from `from` (an ancestor) down to id, or None if `from`
	/// isn't one.
	pub fn path_from(&self, from: NodeId, id: NodeId) -> Option<Vec<Key>> {
		let mut keys = vec![];
		let mut node = id;
		while node != from {
			keys.push(self.key_of(node)?);
			node = self.parent(node)?;
		}
		keys.reverse();
		Some(keys)
	}

	/// A node's JSON Pointer from the root ("" for the root itself).
	pub fn pointer(&self, id: NodeId) -> String {
		let keys = self.path_from(self.root, id).unwrap_or_default();
		pointer::format(&keys.iter().map(Key::to_token).collect::<Vec<_>>())
	}

	/// Resolves a JSON Pointer from the root, as Hypermap.node() does.
	pub fn node_at(&self, target: &str) -> Result<Option<NodeId>> {
		self.node_at_from(self.root, target)
	}

	pub fn node_at_from(&self, start: NodeId, target: &str) -> Result<Option<NodeId>> {
		let mut node = start;
		for token in pointer::parse(target)? {
			let key = match self.kind(node) {
				Kind::Map => Key::Name(token),
				Kind::List => match pointer::array_index(&token) {
					Some(index) => Key::Index(index),
					None => return Ok(None),
				},
				Kind::Value => return Ok(None),
			};
			match self.child(node, &key) {
				Some(child) => node = child,
				None => return Ok(None),
			}
		}
		Ok(Some(node))
	}

	// -- Creating and freeing ------------------------------------------------

	/// Builds a detached node from JSON.
	pub fn create(&mut self, json: &Value) -> Result<NodeId> {
		self.create_built(json, &mut |_, _, _| {})
	}

	fn create_built(&mut self, json: &Value, on_attributes: &mut impl FnMut(&Tree, NodeId, &Map<String, Value>)) -> Result<NodeId> {
		let node = match json {
			Value::Array(items) => {
				let list = self.alloc(Content::List(vec![]));
				for item in items {
					let child = self.create_built(item, on_attributes).inspect_err(|_| self.free(list))?;
					self.attach_list(list, None, child);
				}
				list
			}
			Value::Object(members) => {
				let map = self.alloc(Content::Map(IndexMap::new()));
				let mut raw = None;
				for (key, item) in members {
					if key == "#" {
						match item {
							Value::Object(attributes) => raw = Some(attributes),
							other => {
								self.free(map);
								return Err(Error::type_error(format!("# must be an object, not {}", describe(other))));
							}
						}
						continue;
					}
					let child = self.create_built(item, on_attributes).inspect_err(|_| self.free(map))?;
					self.attach_map(map, key.clone(), None, child);
				}
				if let Some(raw) = raw {
					self.node_mut(map).attributes = attributes::read(raw);
					on_attributes(self, map, raw);
					if let Some(Value::Object(children)) = raw.get("children") {
						self.describe_children(map, children, on_attributes);
					}
				}
				map
			}
			primitive => self.alloc(Content::Value(normalize(primitive))),
		};
		Ok(node)
	}

	/// Gives a parent's lists and values their attributes from its children
	/// member: by key for a map, by canonical index for a list.
	fn describe_children(&mut self, parent: NodeId, children: &Map<String, Value>, on_attributes: &mut impl FnMut(&Tree, NodeId, &Map<String, Value>)) {
		let list = self.kind(parent) == Kind::List;
		for (key, entry) in children {
			let key = if list {
				match pointer::array_index(key) {
					Some(index) => Key::Index(index),
					None => continue,
				}
			} else {
				Key::Name(key.clone())
			};
			let (Some(child), Value::Object(entry)) = (self.child(parent, &key), entry) else {
				continue;
			};
			if self.kind(child) == Kind::Map {
				continue;
			}
			self.node_mut(child).attributes = attributes::read(entry);
			on_attributes(self, child, entry);
			if let Some(Value::Object(grandchildren)) = entry.get("children")
				&& self.kind(child) == Kind::List
			{
				self.describe_children(child, grandchildren, on_attributes);
			}
		}
	}

	/// Decodes a node encoding, which may come from an untrusted realm, so
	/// every part is checked, and attributes are read as from a resource.
	pub fn decode(&mut self, encoded: &Value) -> Result<NodeId> {
		let Some([kind, attributes, contents]) = encoded.as_array().map(Vec::as_slice).and_then(|a| <&[Value; 3]>::try_from(a).ok()) else {
			return Err(malformed());
		};
		let node = match (kind.as_i64(), contents) {
			(Some(0), Value::Array(_)) => self.alloc(Content::Map(IndexMap::new())),
			(Some(1), Value::Array(_)) => self.alloc(Content::List(vec![])),
			(Some(2), value) if is_primitive(value) => self.alloc(Content::Value(normalize(value))),
			_ => return Err(malformed()),
		};
		match attributes {
			Value::Null => {}
			Value::Object(raw) => self.node_mut(node).attributes = attributes::read(raw),
			_ => {
				self.free(node);
				return Err(malformed());
			}
		}
		let result = (|| {
			match self.kind(node) {
				Kind::Map => {
					for entry in contents.as_array().unwrap() {
						let Some([Value::String(key), child]) = entry.as_array().map(Vec::as_slice).and_then(|a| <&[Value; 2]>::try_from(a).ok()) else {
							return Err(malformed());
						};
						if key == "#" || self.child(node, &Key::Name(key.clone())).is_some() {
							return Err(malformed());
						}
						let child = self.decode(child)?;
						self.attach_map(node, key.clone(), None, child);
					}
				}
				Kind::List => {
					for item in contents.as_array().unwrap() {
						let child = self.decode(item)?;
						self.attach_list(node, None, child);
					}
				}
				Kind::Value => {}
			}
			Ok(())
		})();
		result.inspect_err(|_| self.free(node))?;
		Ok(node)
	}

	/// Frees a detached node and everything under it.
	pub fn free(&mut self, id: NodeId) {
		if !self.exists(id) {
			return;
		}
		for node in self.descendants(id) {
			let slot = &mut self.slots[node.index as usize];
			slot.node = None;
			slot.generation = slot.generation.wrapping_add(1);
			self.free.push(node.index);
		}
	}

	// -- Reading out -----------------------------------------------------------

	/// The lossless form, which round-trips through from_json().
	pub fn source(&self, id: NodeId) -> Value {
		match &self.node(id).content {
			Content::Value(value) => value.clone(),
			Content::List(items) => Value::Array(items.iter().map(|child| self.source(*child)).collect()),
			Content::Map(entries) => {
				let mut object = Map::new();
				if let Some(attributes) = self.source_attributes(id) {
					object.insert("#".into(), Value::Object(attributes));
				}
				for (key, child) in entries {
					object.insert(key.clone(), self.source(*child));
				}
				Value::Object(object)
			}
		}
	}

	fn source_attributes(&self, map: NodeId) -> Option<Map<String, Value>> {
		let mut attributes = self.attributes(map).clone();
		if let Some(children) = self.children_entries(map) {
			attributes.insert("children".into(), Value::Object(children));
		}
		(!attributes.is_empty()).then_some(attributes)
	}

	// A parent's children member: the entries of its lists and values, by key
	// or index. Maps carry their own #.
	fn children_entries(&self, parent: NodeId) -> Option<Map<String, Value>> {
		let children: Map<String, Value> = self
			.children(parent)
			.into_iter()
			.filter(|(_, child)| self.kind(*child) != Kind::Map)
			.filter_map(|(key, child)| {
				let mut entry = self.attributes(child).clone();
				if self.kind(child) == Kind::List
					&& let Some(grandchildren) = self.children_entries(child)
				{
					entry.insert("children".into(), Value::Object(grandchildren));
				}
				(!entry.is_empty()).then(|| (key.to_token(), Value::Object(entry)))
			})
			.collect();
		(!children.is_empty()).then_some(children)
	}

	/// The view: data, with controls marked.
	pub fn view(&self, id: NodeId) -> Value {
		match &self.node(id).content {
			Content::Value(value) => value.clone(),
			Content::List(items) => Value::Array(items.iter().map(|child| self.view(*child)).collect()),
			Content::Map(entries) => {
				let mut object = Map::new();
				if self.is_control(id) {
					object.insert("#".into(), json!({ "type": "control" }));
				}
				for (key, child) in entries {
					object.insert(key.clone(), self.view(*child));
				}
				Value::Object(object)
			}
		}
	}

	/// The realm protocol's encoding: [kind, attributes, contents].
	pub fn encode(&self, id: NodeId) -> Value {
		let node = self.node(id);
		let attributes = if node.attributes.is_empty() { Value::Null } else { Value::Object(node.attributes.clone()) };
		match &node.content {
			Content::Map(entries) => json!([0, attributes, entries.iter().map(|(k, c)| json!([k, self.encode(*c)])).collect::<Vec<_>>()]),
			Content::List(items) => json!([1, attributes, items.iter().map(|c| self.encode(*c)).collect::<Vec<_>>()]),
			Content::Value(value) => json!([2, attributes, value]),
		}
	}

	// -- Recording changes -------------------------------------------------------

	fn record(&mut self, target: NodeId, kind: ChangeKind) {
		if !self.is_attached(target) {
			return;
		}
		let mut chain = self.ancestors(target);
		chain.reverse();
		let keys = self.path_from(self.root, target).unwrap_or_default();
		self.changes.push(Change { chain, keys, kind });
	}

	fn record_added(&mut self, parent: NodeId, key: Key, node: NodeId, replaced: Option<NodeId>) {
		if self.is_attached(parent) {
			let encoded = self.encode(node);
			self.record(parent, ChangeKind::Added { key, node, encoded, replaced });
		}
	}

	/// Takes the changes recorded since the last call.
	pub fn take_changes(&mut self) -> Vec<Change> {
		std::mem::take(&mut self.changes)
	}

	/// How many changes are recorded, to undo the record of a failed step.
	pub fn change_mark(&self) -> usize {
		self.changes.len()
	}

	pub fn changes_since(&self, mark: usize) -> &[Change] {
		&self.changes[mark..]
	}

	pub fn truncate_changes(&mut self, mark: usize) {
		self.changes.truncate(mark);
	}

	// -- Changing --------------------------------------------------------------

	pub fn set_value(&mut self, id: NodeId, value: Value) -> Result<()> {
		if !is_primitive(&value) {
			return Err(Error::type_error(format!("{} is not a JSON primitive", describe(&value))));
		}
		match &mut self.node_mut(id).content {
			Content::Value(current) => {
				*current = normalize(&value);
				self.record(id, ChangeKind::Value(normalize(&value)));
				Ok(())
			}
			_ => Err(Error::type_error("Only a value node has a value")),
		}
	}

	pub fn set_attribute(&mut self, id: NodeId, name: &str, value: Value) -> Result<()> {
		attributes::check(name, &value)?;
		self.node_mut(id).attributes.insert(name.into(), normalize(&value));
		self.record(id, ChangeKind::Attribute { name: name.into(), value: Some(normalize(&value)) });
		Ok(())
	}

	/// Removes an attribute, returning whether there was one.
	pub fn remove_attribute(&mut self, id: NodeId, name: &str) -> bool {
		let removed = self.node_mut(id).attributes.shift_remove(name).is_some();
		if removed {
			self.record(id, ChangeKind::Attribute { name: name.into(), value: None });
		}
		removed
	}

	fn check_insertable(&self, parent: NodeId, child: NodeId) -> Result<()> {
		if self.node(child).parent.is_some() || child == self.root {
			return Err(hierarchy("Only a detached node can be inserted"));
		}
		if self.ancestors(parent).contains(&child) {
			return Err(hierarchy("A node can't be inserted into itself or its descendants"));
		}
		Ok(())
	}

	fn attach_map(&mut self, map: NodeId, key: String, position: Option<usize>, child: NodeId) {
		if let Content::Map(entries) = &mut self.node_mut(map).content {
			match position {
				Some(position) => {
					entries.shift_insert(position, key, child);
				}
				None => {
					entries.insert(key, child);
				}
			}
		}
		self.node_mut(child).parent = Some(map);
	}

	fn attach_list(&mut self, list: NodeId, index: Option<usize>, child: NodeId) {
		if let Content::List(items) = &mut self.node_mut(list).content {
			match index {
				Some(index) => items.insert(index, child),
				None => items.push(child),
			}
		}
		self.node_mut(child).parent = Some(list);
	}

	/// Sets a map's key to a detached node, replacing (and freeing) any node
	/// there, in the same place.
	pub fn map_set(&mut self, map: NodeId, key: &str, child: NodeId) -> Result<()> {
		if self.kind(map) != Kind::Map {
			return Err(Error::type_error("Expected a map"));
		}
		if key == "#" {
			return Err(Error::type_error("\"#\" is reserved for attributes"));
		}
		self.check_insertable(map, child)?;
		let old = self.child(map, &Key::Name(key.into()));
		if let Content::Map(entries) = &mut self.node_mut(map).content {
			entries.insert(key.into(), child);
		}
		self.node_mut(child).parent = Some(map);
		if let Some(old) = old {
			self.node_mut(old).parent = None;
			self.free(old);
		}
		self.record_added(map, Key::Name(key.into()), child, old);
		Ok(())
	}

	pub fn list_insert(&mut self, list: NodeId, index: usize, child: NodeId) -> Result<()> {
		if self.kind(list) != Kind::List {
			return Err(Error::type_error("Expected a list"));
		}
		if index > self.size(list) {
			return Err(Error::range(format!("Index {index} is out of range")));
		}
		self.check_insertable(list, child)?;
		self.attach_list(list, Some(index), child);
		self.record_added(list, Key::Index(index), child, None);
		Ok(())
	}

	/// Replaces (and frees) the list item at index.
	pub fn list_replace(&mut self, list: NodeId, index: usize, child: NodeId) -> Result<()> {
		if self.kind(list) != Kind::List {
			return Err(Error::type_error("Expected a list"));
		}
		let Some(old) = self.child(list, &Key::Index(index)) else {
			return Err(Error::range(format!("Index {index} is out of range")));
		};
		self.check_insertable(list, child)?;
		if let Content::List(items) = &mut self.node_mut(list).content {
			items[index] = child;
		}
		self.node_mut(child).parent = Some(list);
		self.node_mut(old).parent = None;
		self.free(old);
		self.record_added(list, Key::Index(index), child, Some(old));
		Ok(())
	}

	/// Removes a child, keeping it: returns it, detached, with its position.
	pub fn detach(&mut self, parent: NodeId, key: &Key) -> Result<(NodeId, usize)> {
		let child = self.child(parent, key).ok_or_else(|| Error::range(format!("No child at {}", key.to_json())))?;
		self.record(parent, ChangeKind::Removed { key: key.clone(), node: child });
		let position = match &mut self.node_mut(parent).content {
			Content::Map(entries) => {
				let Key::Name(name) = key else { unreachable!() };
				let (position, _, _) = entries.shift_remove_full(name).unwrap();
				position
			}
			Content::List(items) => {
				let Key::Index(index) = key else { unreachable!() };
				items.remove(*index);
				*index
			}
			Content::Value(_) => unreachable!(),
		};
		self.node_mut(child).parent = None;
		Ok((child, position))
	}

	/// Puts back a node detach() took. It isn't recorded: undo the record
	/// with truncate_changes().
	pub fn restore(&mut self, parent: NodeId, key: &Key, position: usize, child: NodeId) {
		match key {
			Key::Name(name) => self.attach_map(parent, name.clone(), Some(position), child),
			Key::Index(index) => self.attach_list(parent, Some(*index), child),
		}
	}

	/// Removes and frees a child.
	pub fn remove(&mut self, parent: NodeId, key: &Key) -> Result<()> {
		let (child, _) = self.detach(parent, key)?;
		self.free(child);
		Ok(())
	}
}
