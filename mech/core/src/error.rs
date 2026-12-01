//! Errors, named as the spec names them, so they cross the realm protocol
//! and match the polyfill's.

use std::fmt;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ErrorName {
	TypeError,
	SyntaxError,
	RangeError,
	NotFoundError,
	InvalidStateError,
	NotAllowedError,
	HierarchyRequestError,
	AbortError,
	NetworkError,
}

impl ErrorName {
	pub fn as_str(self) -> &'static str {
		match self {
			ErrorName::TypeError => "TypeError",
			ErrorName::SyntaxError => "SyntaxError",
			ErrorName::RangeError => "RangeError",
			ErrorName::NotFoundError => "NotFoundError",
			ErrorName::InvalidStateError => "InvalidStateError",
			ErrorName::NotAllowedError => "NotAllowedError",
			ErrorName::HierarchyRequestError => "HierarchyRequestError",
			ErrorName::AbortError => "AbortError",
			ErrorName::NetworkError => "NetworkError",
		}
	}
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Error {
	pub name: ErrorName,
	pub message: String,
}

impl Error {
	pub fn new(name: ErrorName, message: impl Into<String>) -> Self {
		Error { name, message: message.into() }
	}

	pub fn type_error(message: impl Into<String>) -> Self {
		Error::new(ErrorName::TypeError, message)
	}

	pub fn syntax(message: impl Into<String>) -> Self {
		Error::new(ErrorName::SyntaxError, message)
	}

	pub fn range(message: impl Into<String>) -> Self {
		Error::new(ErrorName::RangeError, message)
	}

	pub fn not_found(message: impl Into<String>) -> Self {
		Error::new(ErrorName::NotFoundError, message)
	}

	pub fn invalid_state(message: impl Into<String>) -> Self {
		Error::new(ErrorName::InvalidStateError, message)
	}

	pub fn not_allowed(message: impl Into<String>) -> Self {
		Error::new(ErrorName::NotAllowedError, message)
	}

	/// The `{ name, message }` form the realm protocol carries.
	pub fn to_json(&self) -> serde_json::Value {
		serde_json::json!({ "name": self.name.as_str(), "message": self.message })
	}
}

impl fmt::Display for Error {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		write!(f, "{}: {}", self.name.as_str(), self.message)
	}
}

impl std::error::Error for Error {}

pub type Result<T> = std::result::Result<T, Error>;
