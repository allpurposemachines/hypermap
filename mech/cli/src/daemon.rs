//! The daemon: holds tabs (frames) and answers the client's varlink
//! messages on a Unix socket. It runs on one thread, as a page's event loop
//! does; script realms run on threads of their own.

use std::cell::RefCell;
use std::rc::Rc;
use std::time::Duration;

use mech_core::frame::Frame;
use mech_core::page::PageOptions;
use mech_core::resource::Relation;
use mech_core::services::{FileStore, Services};
use mech_realm_v8::V8RealmHost;
use serde_json::{Map, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::Notify;

use crate::http::Http;
use crate::{DaemonCommand, DaemonError, DaemonOk, DaemonReply, cleanup, format_view, pid_path, pointer, read_value, socket_path, storage_path};

/// How long open and use wait for a new resource's scripts to start.
const LOAD_WAIT: Duration = Duration::from_secs(3);

struct Tab {
	frame: Rc<Frame>,
	name: Option<String>,
}

struct Daemon {
	tabs: RefCell<Vec<Tab>>,
	http: Rc<Http>,
	realms: Rc<V8RealmHost>,
	// Shared by every tab, so scripts share locks and channels across them.
	options: PageOptions,
	shutdown: Notify,
}

pub fn run() -> std::io::Result<()> {
	let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
	tokio::task::LocalSet::new().block_on(&runtime, serve())
}

async fn serve() -> std::io::Result<()> {
	let path = socket_path();
	let _ = std::fs::remove_file(&path);
	let listener = UnixListener::bind(&path)?;
	std::fs::write(pid_path(), std::process::id().to_string())?;
	let daemon = Rc::new(Daemon {
		tabs: RefCell::new(vec![]),
		http: Rc::new(Http::new()),
		realms: Rc::new(V8RealmHost::new()),
		options: PageOptions {
			services: Rc::new(Services::with_storage(1000, 5_000_000, Rc::new(FileStore::new(storage_path())))),
			..PageOptions::default()
		},
		shutdown: Notify::new(),
	});
	loop {
		tokio::select! {
			accepted = listener.accept() => {
				if let Ok((stream, _)) = accepted {
					let daemon = daemon.clone();
					tokio::task::spawn_local(async move { daemon.connection(stream).await });
				}
			}
			_ = daemon.shutdown.notified() => break,
		}
	}
	for tab in daemon.tabs.borrow_mut().drain(..) {
		tab.frame.close();
	}
	cleanup();
	Ok(())
}

fn page_error(message: impl Into<String>) -> DaemonReply {
	DaemonReply::Err(DaemonError::PageError { message: message.into() })
}

impl Daemon {
	async fn connection(&self, mut stream: UnixStream) {
		let mut buffer = vec![];
		loop {
			match stream.read_u8().await {
				Ok(0) | Err(_) => break,
				Ok(byte) => buffer.push(byte),
			}
		}
		let reply = match serde_json::from_slice::<DaemonCommand>(&buffer) {
			Ok(command) => self.execute(command).await,
			Err(error) => page_error(format!("Protocol error: {error}. Is the daemon up to date? Try: mech stop && mech start")),
		};
		let mut bytes = serde_json::to_vec(&reply).unwrap();
		bytes.push(0);
		let _ = stream.write_all(&bytes).await;
		let _ = stream.shutdown().await;
	}

	fn resolve(&self, tab: &str) -> Result<(usize, Rc<Frame>), DaemonReply> {
		let tabs = self.tabs.borrow();
		let index = tab
			.parse::<usize>()
			.ok()
			.filter(|index| (1..=tabs.len()).contains(index))
			.map(|index| index - 1)
			.or_else(|| tabs.iter().position(|t| t.name.as_deref() == Some(tab)));
		index.map(|index| (index, tabs[index].frame.clone())).ok_or_else(|| DaemonReply::Err(DaemonError::TabNotFound { tab: tab.into() }))
	}

	fn name_taken(&self, name: &Option<String>) -> Option<DaemonReply> {
		let name = name.as_ref()?;
		self.tabs.borrow().iter().any(|t| t.name.as_ref() == Some(name)).then(|| DaemonReply::Err(DaemonError::NameInUse { name: name.clone() }))
	}

	fn label(&self, index: usize) -> String {
		match &self.tabs.borrow()[index].name {
			Some(name) => format!("{} ({name})", index + 1),
			None => (index + 1).to_string(),
		}
	}

	fn add(&self, frame: Rc<Frame>, name: Option<String>) -> usize {
		let mut tabs = self.tabs.borrow_mut();
		tabs.push(Tab { frame, name });
		tabs.len() - 1
	}

	fn frame(&self) -> Rc<Frame> {
		Frame::new(self.http.clone(), self.realms.clone(), self.options.clone())
	}

	async fn execute(&self, command: DaemonCommand) -> DaemonReply {
		match self.run(command).await {
			Ok(reply) | Err(reply) => reply,
		}
	}

	async fn run(&self, command: DaemonCommand) -> Result<DaemonReply, DaemonReply> {
		Ok(match command {
			DaemonCommand::Open { url, name } => {
				if let Some(taken) = self.name_taken(&name) {
					return Err(taken);
				}
				let full = if url.contains("://") { url.clone() } else { format!("https://{url}") };
				if let Err(error) = url::Url::parse(&full) {
					return Err(DaemonReply::Err(DaemonError::InvalidUrl { url, reason: error.to_string() }));
				}
				let frame = self.frame();
				frame.navigate(&full).await.map_err(|e| page_error(e.to_string()))?;
				let _ = tokio::time::timeout(LOAD_WAIT, frame.loaded()).await;
				let opened = frame.url().map(String::from).unwrap_or(full);
				let index = self.add(frame, name);
				DaemonReply::ok_message(format!("Opened tab {} at {opened}\n", self.label(index)))
			}
			DaemonCommand::Show { tab, path, color } => {
				let (_, frame) = self.resolve(&tab)?;
				let page = frame.page().ok_or_else(|| page_error("This tab has nothing loaded"))?;
				let target = pointer(path.as_deref().unwrap_or(""));
				let view = page.view(&target).ok_or_else(|| DaemonReply::Err(DaemonError::PathNotFound { tab, path: path.unwrap_or_default() }))?;
				let errors = frame.take_errors().into_iter().map(|e| format!("Script error: {}", e.message));
				let warnings = frame.take_warnings().into_iter().map(|w| format!("Warning: {w}"));
				let warnings = warnings.chain(errors).collect();
				DaemonReply::Ok { parameters: DaemonOk { message: format_view(&view, color), warnings } }
			}
			DaemonCommand::Set { tab, path, value } => {
				let (_, frame) = self.resolve(&tab)?;
				let page = frame.page().ok_or_else(|| page_error("This tab has nothing loaded"))?;
				let target = pointer(&path);
				let current = page.source(&target).ok_or(DaemonReply::Err(DaemonError::PathNotFound { tab, path }))?;
				let changed = page.input(&target, read_value(&value, Some(&current))).await.map_err(|e| page_error(e.to_string()))?;
				if changed { DaemonReply::ok() } else { DaemonReply::ok_message("A script declined the value\n") }
			}
			DaemonCommand::Use { tab, path, data } => {
				let (_, frame) = self.resolve(&tab)?;
				let page = frame.page().ok_or_else(|| page_error("This tab has nothing loaded"))?;
				let target = pointer(&path);
				if page.node(&target).ok().flatten().is_none() {
					return Err(DaemonReply::Err(DaemonError::PathNotFound { tab, path }));
				}
				let data = (!data.is_empty()).then(|| {
					let fields: Map<String, Value> = data
						.iter()
						.map(|(key, typed)| {
							let current = page.source(&format!("{target}/{}", key.replace('~', "~0").replace('/', "~1")));
							(key.clone(), read_value(typed, current.as_ref()))
						})
						.collect();
					Value::Object(fields)
				});
				page.use_control(&target, data).await.map_err(|e| page_error(e.to_string()))?;
				let _ = tokio::time::timeout(LOAD_WAIT, frame.loaded()).await;
				DaemonReply::ok()
			}
			DaemonCommand::Follow { tab, rel } => {
				let (_, frame) = self.resolve(&tab)?;
				let rel = Relation::ALL.into_iter().find(|r| r.name() == rel).ok_or_else(|| page_error(format!("No command follows {rel}")))?;
				frame.follow(rel).await.map_err(|e| page_error(e.to_string()))?;
				let _ = tokio::time::timeout(LOAD_WAIT, frame.loaded()).await;
				DaemonReply::ok()
			}
			DaemonCommand::Back { tab } => {
				let (_, frame) = self.resolve(&tab)?;
				frame.back().await.map_err(|e| page_error(e.to_string()))?;
				let _ = tokio::time::timeout(LOAD_WAIT, frame.loaded()).await;
				DaemonReply::ok()
			}
			DaemonCommand::Forward { tab } => {
				let (_, frame) = self.resolve(&tab)?;
				frame.forward().await.map_err(|e| page_error(e.to_string()))?;
				let _ = tokio::time::timeout(LOAD_WAIT, frame.loaded()).await;
				DaemonReply::ok()
			}
			DaemonCommand::Fork { tab, name } => {
				if let Some(taken) = self.name_taken(&name) {
					return Err(taken);
				}
				let (_, frame) = self.resolve(&tab)?;
				let fork = frame.fork().await.map_err(|e| page_error(e.to_string()))?;
				let index = self.add(fork, name);
				DaemonReply::ok_message(format!("Forked tab {tab} as tab {}\n", self.label(index)))
			}
			DaemonCommand::Close { tab } => {
				let (index, frame) = self.resolve(&tab)?;
				frame.close();
				self.tabs.borrow_mut().remove(index);
				DaemonReply::ok_message(format!("Closed tab '{tab}'\n"))
			}
			DaemonCommand::Name { tab, name } => {
				if let Some(taken) = self.name_taken(&Some(name.clone())) {
					return Err(taken);
				}
				let (index, _) = self.resolve(&tab)?;
				self.tabs.borrow_mut()[index].name = Some(name.clone());
				DaemonReply::ok_message(format!("Tab {} renamed to '{name}'\n", index + 1))
			}
			DaemonCommand::Tabs => {
				let tabs = self.tabs.borrow();
				if tabs.is_empty() {
					return Ok(DaemonReply::ok_message("No open tabs\n"));
				}
				let mut output = String::new();
				for (index, tab) in tabs.iter().enumerate() {
					let name = tab.name.as_ref().map(|n| format!(" ({n})")).unwrap_or_default();
					let url = tab.frame.url().map(String::from).unwrap_or_default();
					output.push_str(&format!("{}{name}  {url}\n", index + 1));
				}
				DaemonReply::ok_message(output)
			}
			DaemonCommand::Shutdown => {
				self.shutdown.notify_one();
				DaemonReply::ok()
			}
		})
	}
}
