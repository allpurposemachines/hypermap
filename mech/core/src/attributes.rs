//! Attributes: the members of a node's attributes object (the `#` key).
//! Members with invalid values are treated as absent; unknown members are
//! kept as they are.

use serde_json::{Map, Value};

use crate::error::{Error, Result};
use crate::json::normalize;

// An HTTP token (RFC 9110), which is what a method must be.
fn is_token(value: &str) -> bool {
	!value.is_empty() && value.bytes().all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
}

fn is_string_array(value: &Value) -> bool {
	value.as_array().is_some_and(|items| items.iter().all(Value::is_string))
}

/// Whether value is valid for a member the spec defines, or None for any
/// other member.
fn defined_valid(name: &str, value: &Value) -> Option<bool> {
	Some(match name {
		"href" => value.is_string(),
		"method" => value.as_str().is_some_and(is_token),
		"scripts" | "rels" => is_string_array(value),
		"control" => value == &Value::Bool(true),
		_ => return None,
	})
}

// Members that aren't attributes of the node: children holds other nodes'
// attributes, and capability is taken by the user agent.
fn is_structural(name: &str) -> bool {
	name == "children" || name == "capability"
}

/// Reads an attributes object from a resource. Invalid members are dropped,
/// and structural ones left for the caller.
pub fn read(raw: &Map<String, Value>) -> Map<String, Value> {
	raw.iter()
		.filter(|(name, value)| !is_structural(name) && defined_valid(name, value) != Some(false))
		.map(|(name, value)| (name.clone(), normalize(value)))
		.collect()
}

/// Checks a single attribute being set by a client or script.
pub fn check(name: &str, value: &Value) -> Result<()> {
	if is_structural(name) {
		return Err(Error::type_error(format!("\"{name}\" can't be set as an attribute")));
	}
	if defined_valid(name, value) == Some(false) {
		return Err(Error::type_error(format!("{value} isn't a valid value for \"{name}\"")));
	}
	Ok(())
}

pub fn is_control(attributes: &Map<String, Value>) -> bool {
	attributes.get("href").is_some_and(Value::is_string) || attributes.get("control") == Some(&Value::Bool(true))
}
