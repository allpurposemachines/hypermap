//! JSON Pointer (RFC 6901): the path syntax for addressing nodes.

use crate::error::{Error, Result};

pub fn parse(pointer: &str) -> Result<Vec<String>> {
	if pointer.is_empty() {
		return Ok(vec![]);
	}
	if !pointer.starts_with('/') {
		return Err(Error::syntax(format!("Invalid JSON Pointer {pointer:?}: it must be empty or start with \"/\"")));
	}
	let bytes = pointer.as_bytes();
	for (i, byte) in bytes.iter().enumerate() {
		if *byte == b'~' && !matches!(bytes.get(i + 1), Some(b'0' | b'1')) {
			return Err(Error::syntax(format!("Invalid JSON Pointer {pointer:?}: \"~\" must be followed by \"0\" or \"1\"")));
		}
	}
	// ~1 is unescaped before ~0, so that "~01" becomes "~1" and not "/".
	Ok(pointer[1..].split('/').map(|token| token.replace("~1", "/").replace("~0", "~")).collect())
}

pub fn format<S: AsRef<str>>(tokens: &[S]) -> String {
	tokens.iter().map(|token| format!("/{}", token.as_ref().replace('~', "~0").replace('/', "~1"))).collect()
}

/// A canonical array index, as JSON Pointer writes them.
pub fn array_index(token: &str) -> Option<usize> {
	let canonical = token == "0" || (!token.starts_with('0') && !token.is_empty() && token.bytes().all(|b| b.is_ascii_digit()));
	if canonical { token.parse().ok() } else { None }
}
