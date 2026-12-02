//! Mech's user agent, without a JavaScript engine: the HyperMap tree,
//! resources and capabilities, and the user agent's side of script realms.
//! It mirrors the browser polyfill's user agent, and both run the cases in
//! /conformance.

pub mod attributes;
pub mod error;
pub mod frame;
pub mod page;
pub mod json;
pub mod network;
pub mod pointer;
pub mod realm;
pub mod resource;
pub mod services;
pub mod sync;
pub mod tree;

pub use error::{Error, ErrorName};
