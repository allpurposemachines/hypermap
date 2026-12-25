//! Script realms as V8 isolates, through deno_core and deno_web. Each realm
//! runs on its own thread, with its own isolate and event loop, so realms
//! can't block each other or the user agent, and isolates are never shared
//! between threads.

mod loader;
mod reach;

use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::sync::{Arc, Mutex};

use deno_core::{JsRuntime, OpState, RuntimeOptions, op2, v8};
use deno_permissions::{Permissions, PermissionsContainer, PermissionsOptions, RuntimePermissionDescriptorParser};
use mech_core::network::AddressSpace;
use mech_core::realm::{RealmChannel, RealmHost};
use mech_core::{Error, ErrorName};
use serde_json::Value;
use tokio::sync::{mpsc, oneshot};
use url::Url;

const REALM_SOURCE: &str = include_str!(concat!(env!("OUT_DIR"), "/realm_source.js"));
const BOOTSTRAP: &str = include_str!("bootstrap.js");

struct Inbox(Rc<tokio::sync::Mutex<mpsc::UnboundedReceiver<Value>>>);
struct Outbox(mpsc::UnboundedSender<Value>);
/// Whether the realm is kept to its own origins (see loader.rs).
struct Locked(Rc<Cell<bool>>);

#[op2(fast)]
fn op_realm_lock(state: &mut OpState) {
	state.borrow::<Locked>().0.set(true);
}

#[op2(fast)]
fn op_realm_post(state: &mut OpState, #[string] message: &str) {
	if let Ok(message) = serde_json::from_str(message) {
		let _ = state.borrow::<Outbox>().0.send(message);
	}
}

#[op2]
#[string]
async fn op_realm_receive(state: Rc<RefCell<OpState>>) -> Option<String> {
	let inbox = state.borrow().borrow::<Inbox>().0.clone();
	let message = inbox.lock().await.recv().await;
	message.map(|message| message.to_string())
}

// deno_fetch loads deno_net's TLS helpers, which realms never use. Its ops
// (sockets, listeners, QUIC) aren't installed either: deno_websocket needs
// only its Rust side.
deno_core::extension!(deno_net, lazy_loaded_js = [dir "src/deno_net", "02_tls.js"]);

deno_core::extension!(
	mech_realm,
	deps = [deno_webidl, deno_web, deno_net, deno_fetch, deno_crypto, deno_websocket],
	ops = [op_realm_post, op_realm_receive, op_realm_lock],
	esm_entry_point = "ext:mech_realm/globals.js",
	esm = [dir "src", "globals.js"],
);

/// What a realm's navigator.userAgent and requests say it is.
const USER_AGENT: &str = "Mech";

/// The hosts a realm may fetch from, as host:port, from its allowed origins
/// (the resource's and the script's). Opaque origins allow nothing.
fn allowed_hosts(origins: &[String]) -> Vec<String> {
	origins
		.iter()
		.filter_map(|origin| Url::parse(origin).ok())
		.filter(|url| matches!(url.scheme(), "http" | "https" | "ws" | "wss"))
		.filter_map(|url| Some(format!("{}:{}", url.host_str()?, url.port_or_known_default()?)))
		.collect()
}

/// Permissions that let fetch() and WebSocket reach only `hosts`, and not
/// the addresses in `unreachable`, whatever those hosts resolve to; and
/// nothing else of Deno's (files, environment, subprocesses) at all.
fn network(hosts: Vec<String>, unreachable: Vec<String>) -> PermissionsContainer {
	let parser = Arc::new(RuntimePermissionDescriptorParser::new(sys_traits::impls::RealSys));
	// An empty allow list would allow every host.
	let allow_net = if hosts.is_empty() { None } else { Some(hosts) };
	let deny_net = if unreachable.is_empty() { None } else { Some(unreachable) };
	let options = PermissionsOptions { allow_net, deny_net, prompt: false, ..Default::default() };
	let permissions = Permissions::from_options(parser.as_ref(), &options)
		.unwrap_or_else(|_| Permissions::from_options(parser.as_ref(), &PermissionsOptions::default()).unwrap());
	PermissionsContainer::new(parser, permissions)
}

/// Requests from a realm carry no credentials and come from an opaque
/// origin: whatever the script set, they have `Origin: null` and no
/// cookies, authorization or referrer, as from a sandboxed iframe.
fn without_credentials(request: &mut http::Request<deno_fetch::ReqBody>) -> Result<(), deno_error::JsErrorBox> {
	let headers = request.headers_mut();
	for name in [http::header::COOKIE, http::header::REFERER, http::header::AUTHORIZATION, http::header::PROXY_AUTHORIZATION] {
		headers.remove(name);
	}
	headers.insert(http::header::ORIGIN, http::HeaderValue::from_static("null"));
	Ok(())
}

/// A realm's isolate, once it exists, so another thread can stop it.
#[derive(Default)]
struct Stopper {
	handle: Option<v8::IsolateHandle>,
	stopped: bool,
}

/// Makes aws-lc-rs rustls's process-wide provider, which every connection
/// Mech makes takes (deno_fetch's, and reqwest's built here): with
/// rustls's `prefer-post-quantum`, its handshakes offer X25519MLKEM768
/// first, as browsers do.
fn install_crypto_provider() {
	static PROVIDER: std::sync::Once = std::sync::Once::new();
	PROVIDER.call_once(|| {
		let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
	});
}

/// An HTTP client builder for the user agent's own requests, with the same
/// TLS as realms' connections.
pub fn http_client() -> reqwest::ClientBuilder {
	install_crypto_provider();
	reqwest::Client::builder()
}

#[derive(Clone)]
pub struct V8RealmHost {
	/// Clients for loading modules, for realms from each address space, from
	/// the most private.
	loaders: [reqwest::Client; 3],
	also_reachable: Vec<String>,
	local_networks: bool,
}

impl V8RealmHost {
	pub fn new() -> Self {
		let loaders = [AddressSpace::Loopback, AddressSpace::Local, AddressSpace::Public].map(reach::client);
		V8RealmHost { loaders, also_reachable: vec![], local_networks: false }
	}

	/// Lets every realm's connections also reach `origins`, beyond the
	/// resource's and script's. Only for test harnesses, like WPT's, whose
	/// servers listen on several origins: the spec allows no more.
	pub fn also_reaching(mut self, origins: Vec<String>) -> Self {
		self.also_reachable = origins;
		self
	}

	/// Lets realms reach addresses more private than their resource's, as
	/// when the user allows local network access.
	pub fn reaching_local_networks(mut self) -> Self {
		self.local_networks = true;
		self
	}
}

impl Default for V8RealmHost {
	fn default() -> Self {
		V8RealmHost::new()
	}
}

impl RealmHost for V8RealmHost {
	fn create(&self, script: &Url, origins: &[String], space: AddressSpace) -> Result<RealmChannel, Error> {
		let origins = [origins, &self.also_reachable].concat();
		let hosts = allowed_hosts(&origins);
		let space = if self.local_networks { AddressSpace::Loopback } else { space };
		let network = (hosts, space.unreachable());
		let (to_realm, inbox) = mpsc::unbounded_channel();
		let (outbox, from_realm) = mpsc::unbounded_channel();
		let (shutdown, shutdown_signal) = oneshot::channel::<()>();
		let (done, finished) = oneshot::channel();
		let stopper = Arc::new(Mutex::new(Stopper::default()));
		let thread_stopper = stopper.clone();
		let http = self.loaders[space as usize].clone();
		let base = script.to_string();
		std::thread::Builder::new()
			.name(format!("realm {script}"))
			.spawn(move || {
				let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
				let loader = loader::Loader::new(http, space, &origins, outbox.clone());
				runtime.block_on(run(loader, base, network, inbox, outbox, shutdown_signal, thread_stopper));
				let _ = done.send(());
			})
			.map_err(|error| Error::new(ErrorName::InvalidStateError, format!("Couldn't start a realm: {error}")))?;
		Ok(RealmChannel::new(to_realm, from_realm, move || {
			let mut stopper = stopper.lock().unwrap();
			stopper.stopped = true;
			if let Some(handle) = &stopper.handle {
				handle.terminate_execution();
			}
			let _ = shutdown.send(());
			finished
		}))
	}
}

async fn run(
	loader: loader::Loader,
	base: String,
	(hosts, unreachable): (Vec<String>, Vec<String>),
	inbox: mpsc::UnboundedReceiver<Value>,
	outbox: mpsc::UnboundedSender<Value>,
	shutdown: oneshot::Receiver<()>,
	stopper: Arc<Mutex<Stopper>>,
) {
	// A realm that can't start says why, as a failed load.
	let failed = |outbox: &mpsc::UnboundedSender<Value>, error: String| {
		let _ = outbox.send(serde_json::json!({ "type": "loaded", "error": { "name": "Error", "message": format!("The script's realm couldn't start: {error}") } }));
	};
	let locked = Locked(loader.locked());
	let runtime = JsRuntime::try_new(RuntimeOptions {
		module_loader: Some(Rc::new(loader)),
		extensions: vec![
			deno_webidl::deno_webidl::init(),
			deno_web::deno_web::init(Arc::new(deno_web::BlobStore::default()), None, false, Default::default()),
			deno_net::init(),
			deno_fetch::deno_fetch::init(deno_fetch::Options {
				user_agent: USER_AGENT.into(),
				request_builder_hook: Some(without_credentials),
				..Default::default()
			}),
			deno_crypto::deno_crypto::init(None),
			deno_websocket::deno_websocket::init(),
			mech_realm::init(),
		],
		..Default::default()
	});
	let mut runtime = match runtime {
		Ok(runtime) => runtime,
		Err(error) => return failed(&outbox, error.to_string()),
	};
	let errors = outbox.clone();
	{
		let state = runtime.op_state();
		let mut state = state.borrow_mut();
		state.put(Inbox(Rc::new(tokio::sync::Mutex::new(inbox))));
		state.put(Outbox(outbox));
		state.put(locked);
		state.put(network(hosts, unreachable));
	}
	{
		let mut stopper = stopper.lock().unwrap();
		if stopper.stopped {
			return;
		}
		stopper.handle = Some(runtime.v8_isolate().thread_safe_handle());
	}
	let source = format!("((realm, base) => {{\n{BOOTSTRAP}\n}})({REALM_SOURCE}, {});", Value::String(base));
	if let Err(error) = runtime.execute_script("<mech realm>", source) {
		return failed(&errors, error.to_string());
	}
	tokio::select! {
		_ = runtime.run_event_loop(Default::default()) => {}
		_ = shutdown => {}
	}
}
