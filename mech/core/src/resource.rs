//! Resources as the user agent handles them, apart from the network:
//! parsing a resource's text, holding its capabilities, and the request
//! that activating a control makes.

use std::collections::HashMap;

use indexmap::IndexMap;
use serde_json::{Map, Value, json};
use url::Url;

use crate::error::{Error, Result};
use crate::json::normalize;
use crate::tree::{Kind, NodeId, Tree};

/// A capability, bound to the URL and method its control had when the
/// resource was parsed.
#[derive(Clone, Debug)]
struct Held {
	capability: Value,
	url: Option<String>,
	method: String,
}

#[derive(Clone, Debug, Default)]
pub struct Capabilities(HashMap<NodeId, Held>);

pub struct Resource {
	pub tree: Tree,
	pub capabilities: Capabilities,
}

fn method_of(tree: &Tree, control: NodeId) -> String {
	tree.attribute(control, "method").and_then(Value::as_str).unwrap_or("GET").to_string()
}

fn target_of(tree: &Tree, control: NodeId, base: &Url) -> Option<String> {
	let href = tree.attribute(control, "href")?.as_str()?;
	base.join(href).ok().map(String::from)
}

// A capability is a string (the default profile) or { profile, token }.
fn read_capability(value: &Value) -> Option<Value> {
	match value {
		Value::String(_) => Some(value.clone()),
		Value::Object(object) if object.get("profile").is_some_and(Value::is_string) && object.get("token").is_some_and(Value::is_string) => {
			Some(value.clone())
		}
		_ => None,
	}
}

/// Parses a resource fetched from url. A SyntaxError for invalid JSON, and
/// a TypeError for anything else that isn't a HyperMap resource.
pub fn parse_resource(text: &str, url: &Url) -> Result<Resource> {
	let json: Value = serde_json::from_str(text).map_err(|error| Error::syntax(error.to_string()))?;
	if !json.is_object() {
		return Err(Error::type_error("The top level of a HyperMap resource must be an object"));
	}
	let json = normalize(&json);
	let mut found = vec![];
	let tree = Tree::build(&json, |tree, node, raw: &Map<String, Value>| {
		if tree.kind(node) == Kind::Map
			&& let Some(capability) = raw.get("capability").and_then(read_capability)
		{
			found.push((node, capability));
		}
	})?;
	let capabilities = found
		.into_iter()
		.map(|(node, capability)| (node, Held { capability, url: target_of(&tree, node, url), method: method_of(&tree, node) }))
		.collect();
	Ok(Resource { tree, capabilities: Capabilities(capabilities) })
}

impl Capabilities {
	/// The capability to present for control, or None: only while its href
	/// and method are the ones it was issued with, whoever changed them.
	pub fn capability_for(&self, tree: &Tree, control: NodeId, base: &Url) -> Option<Value> {
		let held = self.0.get(&control)?;
		(tree.exists(control) && held.url == target_of(tree, control, base) && held.method == method_of(tree, control))
			.then(|| held.capability.clone())
	}
}

#[derive(Clone, Debug, PartialEq)]
pub struct Request {
	pub method: String,
	pub url: Url,
	pub headers: IndexMap<String, String>,
	pub body: Option<String>,
}

impl Request {
	pub fn to_json(&self) -> Value {
		json!({ "method": self.method, "url": self.url.as_str(), "headers": self.headers, "body": self.body })
	}
}

// A control's form data: its contents, without # at any depth.
fn without_attributes(value: Value) -> Value {
	match value {
		Value::Array(items) => Value::Array(items.into_iter().map(without_attributes).collect()),
		Value::Object(members) => Value::Object(members.into_iter().filter(|(k, _)| k != "#").map(|(k, v)| (k, without_attributes(v))).collect()),
		other => other,
	}
}

fn query_value(value: &Value) -> String {
	match value {
		Value::Null => String::new(),
		Value::String(text) => text.clone(),
		other => other.to_string(),
	}
}

/// The navigation relation types, which user agents offer commands for
/// following. Clients name the command, never the relation type.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Relation {
	Next,
	Prev,
	First,
	Last,
	Up,
	Collection,
}

impl Relation {
	pub const ALL: [Relation; 6] = [Relation::Next, Relation::Prev, Relation::First, Relation::Last, Relation::Up, Relation::Collection];

	/// Its name in a control's rels.
	pub fn name(self) -> &'static str {
		match self {
			Relation::Next => "next",
			Relation::Prev => "prev",
			Relation::First => "first",
			Relation::Last => "last",
			Relation::Up => "up",
			Relation::Collection => "collection",
		}
	}
}

/// The control following `rel` uses: the first in tree order whose rels
/// include it.
pub fn control_for(tree: &Tree, rel: &str) -> Option<NodeId> {
	let mut stack = vec![tree.root()];
	while let Some(node) = stack.pop() {
		if tree.is_control(node) && tree.attribute(node, "rels").and_then(Value::as_array).is_some_and(|rels| rels.iter().any(|r| r == rel)) {
			return Some(node);
		}
		stack.extend(tree.children(node).into_iter().rev().map(|(_, child)| child));
	}
	None
}

/// The request that activating control makes, or None if it has no href.
pub fn activation_request(tree: &Tree, control: NodeId, base: &Url, capabilities: &Capabilities) -> Option<Request> {
	let href = tree.attribute(control, "href")?.as_str()?;
	let mut url = base.join(href).ok()?;
	let method = method_of(tree, control);
	let data = without_attributes(tree.source(control));
	let fields = data.as_object().cloned().unwrap_or_default();
	let mut headers = IndexMap::new();
	let mut body = None;
	if method == "GET" {
		if !fields.is_empty() {
			// As URLSearchParams.set(): replace the first of a name, drop the rest.
			let mut pairs: Vec<(String, String)> = url.query_pairs().into_owned().collect();
			for (name, value) in &fields {
				let value = query_value(value);
				match pairs.iter().position(|(n, _)| n == name) {
					Some(first) => {
						pairs[first].1 = value;
						let mut seen = 0;
						pairs.retain(|(n, _)| n != name || { seen += 1; seen == 1 });
					}
					None => pairs.push((name.clone(), value)),
				}
			}
			let query = url::form_urlencoded::Serializer::new(String::new()).extend_pairs(pairs).finish();
			url.set_query(Some(&query));
		}
	} else {
		body = Some(serde_json::to_string(&Value::Object(fields)).unwrap());
		headers.insert("Content-Type".into(), "application/json".into());
	}
	if let Some(authorization) = capabilities.capability_for(tree, control, base).as_ref().and_then(presentation) {
		headers.insert("Authorization".into(), authorization);
	}
	Some(Request { method, url, headers, body })
}

/// The Authorization header presenting a capability, or none for a profile
/// the user agent doesn't know or a token that profile can't carry.
fn presentation(capability: &Value) -> Option<String> {
	match capability {
		Value::String(token) => Some(format!("Biscuit {token}")),
		Value::Object(object) if object.get("profile") == Some(&json!("bearer")) => {
			let token = object.get("token")?.as_str()?;
			b64token(token).then(|| format!("Bearer {token}"))
		}
		_ => None,
	}
}

/// RFC 6750's b64token, all a Bearer credential may be.
fn b64token(token: &str) -> bool {
	let body = token.trim_end_matches('=');
	!body.is_empty() && body.bytes().all(|b| b.is_ascii_alphanumeric() || b"-._~+/".contains(&b))
}
