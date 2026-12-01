//! JSON as JavaScript sees it. Numbers are doubles there, so `1e2` and
//! `1.0` are the integer 100 and 1; normalising them here keeps Mech's
//! output byte-for-byte the same as the polyfill's.

use serde_json::{Map, Number, Value};

// Integers JavaScript prints without an exponent, and that fit an i64.
const LARGEST_PLAIN: f64 = 9_007_199_254_740_992.0;

pub fn normalize_number(number: &Number) -> Number {
	if number.is_f64() {
		let float = number.as_f64().unwrap_or(0.0);
		if float.fract() == 0.0 && float.abs() <= LARGEST_PLAIN {
			return Number::from(float as i64);
		}
	}
	number.clone()
}

pub fn normalize(value: &Value) -> Value {
	match value {
		Value::Number(number) => Value::Number(normalize_number(number)),
		Value::Array(items) => Value::Array(items.iter().map(normalize).collect()),
		Value::Object(map) => Value::Object(map.iter().map(|(k, v)| (k.clone(), normalize(v))).collect::<Map<_, _>>()),
		other => other.clone(),
	}
}

pub fn is_primitive(value: &Value) -> bool {
	!matches!(value, Value::Array(_) | Value::Object(_))
}

/// A short description of a value for error messages.
pub fn describe(value: &Value) -> String {
	match value {
		Value::Array(_) => "an array".into(),
		Value::Object(_) => "an object".into(),
		other => other.to_string(),
	}
}

/// Reads an integer, as JavaScript's Number.isInteger() would accept it.
pub fn as_integer(value: &Value) -> Option<i64> {
	let number = value.as_number()?;
	if let Some(integer) = number.as_i64() {
		return Some(integer);
	}
	let float = number.as_f64()?;
	(float.fract() == 0.0 && float.abs() <= LARGEST_PLAIN).then_some(float as i64)
}
