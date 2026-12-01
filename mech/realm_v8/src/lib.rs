//! Script realms as V8 isolates, through deno_core and deno_web. Each realm
//! runs on its own thread, with its own isolate and event loop, so realms
//! can't block each other or the user agent, and isolates are never shared
//! between threads.

mod loader;

use std::cell::RefCell;
use std::rc::Rc;
use std::sync::{Arc, Mutex};

use deno_core::{JsRuntime, OpState, RuntimeOptions, op2, v8};
use mech_core::realm::{RealmChannel, RealmHost};
use mech_core::{Error, ErrorName};
use serde_json::Value;
use tokio::sync::{mpsc, oneshot};
use url::Url;

const REALM_SOURCE: &str = include_str!(concat!(env!("OUT_DIR"), "/realm_source.js"));
const BOOTSTRAP: &str = include_str!("bootstrap.js");

struct Inbox(Rc<tokio::sync::Mutex<mpsc::UnboundedReceiver<Value>>>);
struct Outbox(mpsc::UnboundedSender<Value>);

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

deno_core::extension!(
	mech_realm,
	deps = [deno_webidl, deno_web],
	ops = [op_realm_post, op_realm_receive],
	esm_entry_point = "ext:mech_realm/globals.js",
	esm = [dir "src", "globals.js"],
);

/// A realm's isolate, once it exists, so another thread can stop it.
#[derive(Default)]
struct Stopper {
	handle: Option<v8::IsolateHandle>,
	stopped: bool,
}

#[derive(Clone, Default)]
pub struct V8RealmHost {
	http: reqwest::Client,
}

impl V8RealmHost {
	pub fn new() -> Self {
		V8RealmHost::default()
	}
}

impl RealmHost for V8RealmHost {
	fn create(&self, script: &Url, _origins: &[String]) -> Result<RealmChannel, Error> {
		let (to_realm, inbox) = mpsc::unbounded_channel();
		let (outbox, from_realm) = mpsc::unbounded_channel();
		let (shutdown, shutdown_signal) = oneshot::channel::<()>();
		let (done, finished) = oneshot::channel();
		let stopper = Arc::new(Mutex::new(Stopper::default()));
		let thread_stopper = stopper.clone();
		let http = self.http.clone();
		std::thread::Builder::new()
			.name(format!("realm {script}"))
			.spawn(move || {
				let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
				runtime.block_on(run(http, inbox, outbox, shutdown_signal, thread_stopper));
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
	http: reqwest::Client,
	inbox: mpsc::UnboundedReceiver<Value>,
	outbox: mpsc::UnboundedSender<Value>,
	shutdown: oneshot::Receiver<()>,
	stopper: Arc<Mutex<Stopper>>,
) {
	let mut runtime = JsRuntime::new(RuntimeOptions {
		module_loader: Some(Rc::new(loader::Loader::new(http))),
		extensions: vec![
			deno_webidl::deno_webidl::init(),
			deno_web::deno_web::init(Arc::new(deno_web::BlobStore::default()), None, false, Default::default()),
			mech_realm::init(),
		],
		..Default::default()
	});
	{
		let state = runtime.op_state();
		let mut state = state.borrow_mut();
		state.put(Inbox(Rc::new(tokio::sync::Mutex::new(inbox))));
		state.put(Outbox(outbox));
	}
	{
		let mut stopper = stopper.lock().unwrap();
		if stopper.stopped {
			return;
		}
		stopper.handle = Some(runtime.v8_isolate().thread_safe_handle());
	}
	let source = format!("((realm) => {{\n{BOOTSTRAP}\n}})({REALM_SOURCE});");
	if runtime.execute_script("<mech realm>", source).is_err() {
		return;
	}
	tokio::select! {
		_ = runtime.run_event_loop(Default::default()) => {}
		_ = shutdown => {}
	}
}
