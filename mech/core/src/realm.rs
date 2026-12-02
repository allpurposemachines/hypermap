//! Script realms, as the user agent sees them: a host creates a realm for a
//! script URL, and the two exchange the realm protocol's JSON messages (see
//! spec/realm-protocol.md). The realm side is always the sandbox bundle;
//! hosts differ only in the engine that runs it.

use serde_json::Value;
use tokio::sync::{mpsc, oneshot};
use url::Url;

use crate::error::Result;
use crate::network::AddressSpace;

pub trait RealmHost {
	/// Creates a realm for script, which may only connect to origins, and
	/// not to addresses more private than space, the resource's. It returns
	/// at once; the realm starts in the background, and messages sent before
	/// it's ready wait for it.
	fn create(&self, script: &Url, origins: &[String], space: AddressSpace) -> Result<RealmChannel>;
}

type Destroy = Box<dyn FnOnce() -> oneshot::Receiver<()> + Send>;

/// The user agent's end of a realm's port.
pub struct RealmChannel {
	to_realm: mpsc::UnboundedSender<Value>,
	pub from_realm: mpsc::UnboundedReceiver<Value>,
	destroy: Option<Destroy>,
}

impl RealmChannel {
	pub fn new(
		to_realm: mpsc::UnboundedSender<Value>,
		from_realm: mpsc::UnboundedReceiver<Value>,
		destroy: impl FnOnce() -> oneshot::Receiver<()> + Send + 'static,
	) -> Self {
		RealmChannel { to_realm, from_realm, destroy: Some(Box::new(destroy)) }
	}

	pub fn send(&self, message: Value) {
		let _ = self.to_realm.send(message);
	}

	pub fn sender(&self) -> mpsc::UnboundedSender<Value> {
		self.to_realm.clone()
	}

	/// Ends the realm, stopping any script that's running.
	pub fn destroy(self) {
		drop(self.destroy_and_wait());
	}

	/// Ends the realm, resolving once it has.
	pub fn destroy_and_wait(mut self) -> oneshot::Receiver<()> {
		self.destroy.take().map(|destroy| destroy()).unwrap_or_else(|| oneshot::channel().1)
	}

	/// Splits off the receiving end, keeping a handle that sends and
	/// destroys.
	pub fn split(mut self) -> (RealmHandle, mpsc::UnboundedReceiver<Value>) {
		let (_, empty) = mpsc::unbounded_channel();
		let from_realm = std::mem::replace(&mut self.from_realm, empty);
		(RealmHandle(self), from_realm)
	}
}

impl Drop for RealmChannel {
	fn drop(&mut self) {
		if let Some(destroy) = self.destroy.take() {
			drop(destroy());
		}
	}
}

/// A realm's sending end and its lifetime, once its messages are being
/// read elsewhere.
pub struct RealmHandle(RealmChannel);

impl RealmHandle {
	pub fn send(&self, message: Value) {
		self.0.send(message);
	}

	pub fn destroy(self) {
		self.0.destroy();
	}
}
