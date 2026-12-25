//! What the mech client and daemon share: varlink framing and messages,
//! targets (`tab:path`), reading values typed on the command line, and the
//! tree format `mech show` prints.
//!
//! The client talks to the daemon over a Unix socket with varlink: JSON
//! messages, each ended by a null byte (see com.hypermap.mech.varlink).

pub mod daemon;
pub mod http;

use std::collections::HashMap;
use std::fmt::Write;
use std::io;

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub fn socket_path() -> String {
	std::env::var("MECH_SOCKET_PATH").unwrap_or_else(|_| "/tmp/mech.sock".to_string())
}

pub fn pid_path() -> String {
	std::env::var("MECH_PID_PATH").unwrap_or_else(|_| "/tmp/mech.pid".to_string())
}

/// Where scripts' storage is kept: a file per scope (the resource's origin
/// with the script's).
pub fn storage_path() -> std::path::PathBuf {
	if let Ok(path) = std::env::var("MECH_STORAGE_PATH") {
		return path.into();
	}
	let data = std::env::var("XDG_DATA_HOME")
		.map(std::path::PathBuf::from)
		.unwrap_or_else(|_| std::path::PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| "/tmp".into())).join(".local/share"));
	data.join("mech/storage")
}

pub fn cleanup() {
	let _ = std::fs::remove_file(socket_path());
	let _ = std::fs::remove_file(pid_path());
}

// -- Varlink framing ------------------------------------------------------------

/// Writes a varlink message: JSON bytes followed by a null byte.
pub fn write_message(writer: &mut impl io::Write, message: &[u8]) -> io::Result<()> {
	writer.write_all(message)?;
	writer.write_all(&[0])?;
	writer.flush()
}

/// Reads a varlink message: bytes up to a null byte or the end.
pub fn read_message(reader: &mut impl io::Read) -> io::Result<Vec<u8>> {
	let mut buffer = Vec::new();
	let mut byte = [0u8; 1];
	loop {
		match reader.read(&mut byte)? {
			0 if buffer.is_empty() => return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "connection closed")),
			0 => break,
			_ if byte[0] == 0 => break,
			_ => buffer.push(byte[0]),
		}
	}
	Ok(buffer)
}

// -- Messages ---------------------------------------------------------------------

/// The daemon's methods. Serialises as `{"method": "Open", "parameters": {...}}`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "method", content = "parameters")]
pub enum DaemonCommand {
	Open { url: String, name: Option<String> },
	Show { tab: String, path: Option<String>, color: bool },
	Set { tab: String, path: String, value: String },
	Use { tab: String, path: String, data: HashMap<String, String> },
	/// Follow a navigation relation type, for next, prev, up, collection and
	/// item.
	Follow { tab: String, rel: String },
	Back { tab: String },
	Forward { tab: String },
	Fork { tab: String, name: Option<String> },
	Close { tab: String },
	Name { tab: String, name: String },
	Tabs,
	Shutdown,
}

/// The daemon's errors. Serialises as `{"error": "TabNotFound", "parameters": {...}}`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "error", content = "parameters")]
pub enum DaemonError {
	TabNotFound { tab: String },
	PathNotFound { tab: String, path: String },
	NameInUse { name: String },
	InvalidUrl { url: String, reason: String },
	PageError { message: String },
}

impl DaemonError {
	pub fn user_message(&self) -> String {
		match self {
			DaemonError::TabNotFound { tab } => format!("Tab '{tab}' not found"),
			DaemonError::PathNotFound { tab, path } => format!("Path '{path}' not found in tab '{tab}'"),
			DaemonError::NameInUse { name } => format!("Tab name '{name}' already in use"),
			DaemonError::InvalidUrl { url, reason } => format!("Invalid URL '{url}': {reason}"),
			DaemonError::PageError { message } => message.trim_end().to_string(),
		}
	}
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct DaemonOk {
	#[serde(default, skip_serializing_if = "String::is_empty")]
	pub message: String,
	/// Things to tell the user on stderr, such as script errors.
	#[serde(default, skip_serializing_if = "Vec::is_empty")]
	pub warnings: Vec<String>,
}

/// A reply: `{"parameters": {...}}`, or an error. Err is tried first: it
/// needs a top-level error member.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum DaemonReply {
	Err(DaemonError),
	Ok { parameters: DaemonOk },
}

impl DaemonReply {
	pub fn ok() -> Self {
		DaemonReply::Ok { parameters: DaemonOk::default() }
	}

	pub fn ok_message(message: impl Into<String>) -> Self {
		DaemonReply::Ok { parameters: DaemonOk { message: message.into(), warnings: vec![] } }
	}
}

// -- Targets and values -------------------------------------------------------

/// Splits "tab" or "tab:path".
pub fn parse_target(target: &str) -> (String, Option<String>) {
	match target.split_once(':') {
		Some((tab, path)) => (tab.to_string(), Some(path.to_string())),
		None => (target.to_string(), None),
	}
}

/// A path as typed (`market/ibm` or `/market/ibm`) as a JSON Pointer.
pub fn pointer(path: &str) -> String {
	if path.is_empty() || path.starts_with('/') { path.to_string() } else { format!("/{path}") }
}

/// Reads a value typed on the command line, as the kind of value it
/// replaces: a number for a number, a boolean for a boolean, and otherwise
/// a string. For null, it's read as JSON if it's a JSON primitive.
pub fn read_value(typed: &str, current: Option<&Value>) -> Value {
	let parsed = || serde_json::from_str::<Value>(typed).ok().filter(|v| !v.is_object() && !v.is_array());
	match current {
		Some(Value::Number(_)) => parsed().filter(Value::is_number).unwrap_or_else(|| Value::String(typed.into())),
		Some(Value::Bool(_)) => parsed().filter(Value::is_boolean).unwrap_or_else(|| Value::String(typed.into())),
		Some(Value::Null) => parsed().unwrap_or_else(|| Value::String(typed.into())),
		_ => Value::String(typed.into()),
	}
}

// -- The tree format --------------------------------------------------------------

fn is_control(value: &Value) -> bool {
	value.get("#").and_then(|a| a.get("type")).and_then(Value::as_str) == Some("control")
}

fn has_children(value: &Value) -> bool {
	match value {
		Value::Object(members) => members.keys().any(|k| k != "#"),
		Value::Array(items) => !items.is_empty(),
		_ => false,
	}
}

fn scalar(value: &Value) -> String {
	match value {
		Value::String(text) => text.clone(),
		other => other.to_string(),
	}
}

fn entry(output: &mut String, indent: usize, label: &str, value: &Value, color: bool) {
	let pad = "  ".repeat(indent);
	let control = is_control(value);
	let suffix = match (control, value.is_object() || value.is_array(), has_children(value)) {
		(true, _, true) => "@/",
		(true, _, false) => "@",
		(false, true, _) => "/",
		_ => "",
	};
	let label = if control && color { format!("\x1b[1m{label}{suffix}\x1b[0m") } else { format!("{label}{suffix}") };
	if value.is_object() || value.is_array() {
		writeln!(output, "{pad}{label}").unwrap();
		children(output, indent + 1, value, color);
	} else {
		writeln!(output, "{pad}{label}: {}", scalar(value)).unwrap();
	}
}

fn children(output: &mut String, indent: usize, value: &Value, color: bool) {
	match value {
		Value::Object(members) => {
			for (key, child) in members.iter().filter(|(k, _)| *k != "#") {
				entry(output, indent, key, child, color);
			}
		}
		Value::Array(items) => {
			for (index, child) in items.iter().enumerate() {
				entry(output, indent, &format!("[{index}]"), child, color);
			}
		}
		_ => {}
	}
}

/// Renders a view (see the spec's toJSON()) as an indented tree.
pub fn format_view(view: &Value, color: bool) -> String {
	let mut output = String::new();
	match view {
		Value::Object(_) | Value::Array(_) => children(&mut output, 0, view, color),
		scalar_value => writeln!(output, "{}", scalar(scalar_value)).unwrap(),
	}
	output
}

#[cfg(test)]
mod tests {
	use super::*;
	use serde_json::json;

	#[test]
	fn messages_round_trip_in_varlink_form() {
		let command = DaemonCommand::Use { tab: "1".into(), path: "submit".into(), data: HashMap::from([("q".into(), "5".into())]) };
		let json = serde_json::to_value(&command).unwrap();
		assert_eq!(json, json!({ "method": "Use", "parameters": { "tab": "1", "path": "submit", "data": { "q": "5" } } }));
		assert_eq!(serde_json::from_value::<DaemonCommand>(json).unwrap(), command);
		assert_eq!(serde_json::to_value(DaemonCommand::Tabs).unwrap(), json!({ "method": "Tabs" }));
		let error = DaemonReply::Err(DaemonError::TabNotFound { tab: "9".into() });
		assert_eq!(serde_json::to_value(&error).unwrap(), json!({ "error": "TabNotFound", "parameters": { "tab": "9" } }));
		assert_eq!(serde_json::from_value::<DaemonReply>(json!({ "parameters": {} })).unwrap(), DaemonReply::ok());
	}

	#[test]
	fn frames_messages_with_null_bytes() {
		let mut buffer = vec![];
		write_message(&mut buffer, b"{}").unwrap();
		write_message(&mut buffer, b"[]").unwrap();
		let mut reader = io::Cursor::new(buffer);
		assert_eq!(read_message(&mut reader).unwrap(), b"{}");
		assert_eq!(read_message(&mut reader).unwrap(), b"[]");
		assert!(read_message(&mut reader).is_err());
	}

	#[test]
	fn reads_targets_and_paths() {
		assert_eq!(parse_target("1"), ("1".into(), None));
		assert_eq!(parse_target("stocks:nav/home"), ("stocks".into(), Some("nav/home".into())));
		assert_eq!(parse_target("1:"), ("1".into(), Some("".into())));
		assert_eq!(pointer("nav/home"), "/nav/home");
		assert_eq!(pointer("/nav/home"), "/nav/home");
		assert_eq!(pointer(""), "");
		assert_eq!(pointer("a~1b"), "/a~1b");
	}

	#[test]
	fn reads_values_as_the_kind_they_replace() {
		assert_eq!(read_value("100", Some(&json!(0))), json!(100));
		assert_eq!(read_value("1.5", Some(&json!(0))), json!(1.5));
		assert_eq!(read_value("lots", Some(&json!(0))), json!("lots"));
		assert_eq!(read_value("true", Some(&json!(false))), json!(true));
		assert_eq!(read_value("100", Some(&json!(""))), json!("100"));
		assert_eq!(read_value("null", Some(&json!(null))), json!(null));
		assert_eq!(read_value("7", Some(&json!(null))), json!(7));
		assert_eq!(read_value("{}", Some(&json!(null))), json!("{}"));
		assert_eq!(read_value("x", None), json!("x"));
	}

	#[test]
	fn formats_the_view_as_a_tree() {
		let view = json!({
			"nav": { "home": { "#": { "type": "control" } } },
			"todos": [{ "#": { "type": "control" }, "title": "Milk", "done": false }, "plain", []],
			"form": { "#": { "type": "control" }, "title": "" },
			"empty": {},
			"n": 42,
			"nothing": null,
		});
		assert_eq!(
			format_view(&view, false),
			"nav/\n  home@\ntodos/\n  [0]@/\n    title: Milk\n    done: false\n  [1]: plain\n  [2]/\nform@/\n  title: \nempty/\nn: 42\nnothing: null\n",
		);
		assert_eq!(format_view(&json!("text"), false), "text\n");
		assert_eq!(format_view(&json!({ "go": { "#": { "type": "control" } } }), true), "\x1b[1mgo@\x1b[0m\n");
	}
}
