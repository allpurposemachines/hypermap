//! Frames: what clients use to open resources and navigate, the native
//! equivalent of the polyfill's HypermapFrame. A frame loads a resource into
//! a Page, follows controls the page activates, and keeps a history.

use std::cell::RefCell;
use std::future::Future;
use std::pin::Pin;
use std::rc::{Rc, Weak};

use indexmap::IndexMap;
use url::Url;

use crate::error::{Error, ErrorName, Result};
use crate::page::{Page, PageOptions};
use crate::network::AddressSpace;
use crate::realm::RealmHost;
use crate::resource::{NAVIGATION_RELATIONS, Request, Resource, activation_request, control_for, parse_resource};
use crate::tree::NodeId;

pub const MEDIA_TYPE: &str = "application/vnd.hypermap+json";

#[derive(Clone, Debug)]
pub struct HttpResponse {
	pub status: u16,
	/// The final URL, after redirects.
	pub url: Url,
	pub content_type: Option<String>,
	pub body: String,
	/// The address the response came from, if known.
	pub address: Option<std::net::IpAddr>,
	/// Its `Access-Control-Allow-Origin` header, which browsers need.
	pub allow_origin: Option<String>,
}

/// The network. It must send no credentials and no referrer, and follow
/// redirects: HyperMap has no ambient authority.
pub trait Fetch {
	fn fetch(&self, request: Request) -> Pin<Box<dyn Future<Output = Result<HttpResponse>>>>;
}

fn is_hypermap(response: &HttpResponse) -> bool {
	let content_type = response.content_type.as_deref().unwrap_or("");
	content_type.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case(MEDIA_TYPE)
}

/// The warning for a resource or script without
/// `Access-Control-Allow-Origin: *`, which works in Mech, which doesn't
/// apply CORS, but not in a browser.
pub fn cors_warning(url: &Url) -> String {
	format!("{url} has no Access-Control-Allow-Origin: *, so user agents in browsers can't load it")
}

fn invalid_state(message: &str) -> Error {
	Error::invalid_state(message)
}

enum Record {
	Push,
	At(usize),
}

#[derive(Default)]
struct State {
	page: Option<Rc<Page>>,
	status: u16,
	entries: Vec<Url>,
	index: Option<usize>,
	closed: bool,
	serial: u64,
	errors: Vec<Error>,
	warnings: Vec<String>,
}

pub struct Frame {
	fetch: Rc<dyn Fetch>,
	host: Rc<dyn RealmHost>,
	options: PageOptions,
	state: RefCell<State>,
	this: Weak<Frame>,
}

impl Frame {
	pub fn new(fetch: Rc<dyn Fetch>, host: Rc<dyn RealmHost>, options: PageOptions) -> Rc<Frame> {
		Rc::new_cyclic(|this| Frame { fetch, host, options, state: RefCell::new(State::default()), this: this.clone() })
	}

	pub fn page(&self) -> Option<Rc<Page>> {
		self.state.borrow().page.clone()
	}

	pub fn url(&self) -> Option<Url> {
		self.page().map(|page| page.url().clone())
	}

	pub fn status(&self) -> u16 {
		self.state.borrow().status
	}

	pub fn closed(&self) -> bool {
		self.state.borrow().closed
	}

	pub fn can_go_back(&self) -> bool {
		self.state.borrow().index.is_some_and(|index| index > 0)
	}

	pub fn can_go_forward(&self) -> bool {
		let state = self.state.borrow();
		state.index.is_some_and(|index| index + 1 < state.entries.len())
	}

	/// Resolves once the current resource's scripts have started, as the
	/// polyfill's load event.
	pub async fn loaded(&self) {
		if let Some(page) = self.page() {
			page.scripts_started().await;
		}
	}

	/// Script errors since the last call.
	pub fn take_errors(&self) -> Vec<Error> {
		std::mem::take(&mut self.state.borrow_mut().errors)
	}

	/// Warnings since the last call, about what works here but not in a
	/// browser user agent.
	pub fn take_warnings(&self) -> Vec<String> {
		std::mem::take(&mut self.state.borrow_mut().warnings)
	}

	fn warn(&self, warning: String) {
		let mut state = self.state.borrow_mut();
		state.warnings.push(warning);
		let excess = state.warnings.len().saturating_sub(50);
		state.warnings.drain(..excess);
	}

	fn check_open(&self) -> Result<()> {
		if self.closed() { Err(invalid_state("This frame has been closed")) } else { Ok(()) }
	}

	/// Loads url, resolved against the current resource.
	pub async fn navigate(&self, url: &str) -> Result<()> {
		self.check_open()?;
		let url = match self.url() {
			Some(base) => base.join(url),
			None => Url::parse(url),
		}
		.map_err(|error| Error::syntax(format!("Invalid URL {url:?}: {error}")))?;
		self.load(Request { method: "GET".into(), url, headers: IndexMap::new(), body: None }, Record::Push).await
	}

	pub async fn back(&self) -> Result<()> {
		self.check_open()?;
		if !self.can_go_back() {
			return Err(invalid_state("There is no earlier entry in this frame's history"));
		}
		let index = self.state.borrow().index.unwrap() - 1;
		self.traverse(index).await
	}

	pub async fn forward(&self) -> Result<()> {
		self.check_open()?;
		if !self.can_go_forward() {
			return Err(invalid_state("There is no later entry in this frame's history"));
		}
		let index = self.state.borrow().index.unwrap() + 1;
		self.traverse(index).await
	}

	/// Uses the first control in tree order with a navigation relation type,
	/// as a person following "next page" or "up" would.
	pub async fn follow(&self, rel: &str) -> Result<()> {
		self.check_open()?;
		if !NAVIGATION_RELATIONS.contains(&rel) {
			return Err(Error::type_error(format!("{rel} isn't a navigation relation type: follow takes one of {}", NAVIGATION_RELATIONS.join(", "))));
		}
		let page = self.page().ok_or_else(|| Error::not_found(format!("There is no control with the relation type {rel}")))?;
		let control = page.with_tree(|tree| control_for(tree, rel).map(|node| tree.pointer(node)));
		let control = control.ok_or_else(|| Error::not_found(format!("There is no control with the relation type {rel}")))?;
		page.use_control(&control, None).await
	}

	async fn traverse(&self, index: usize) -> Result<()> {
		let url = self.state.borrow().entries[index].clone();
		self.load(Request { method: "GET".into(), url, headers: IndexMap::new(), body: None }, Record::At(index)).await
	}

	pub fn close(&self) {
		let page = {
			let mut state = self.state.borrow_mut();
			if state.closed {
				return;
			}
			state.closed = true;
			state.serial += 1;
			state.page.take()
		};
		if let Some(page) = page {
			page.destroy();
		}
	}

	/// A new frame with this one's history and a copy of its current tree
	/// and capabilities, with its scripts started afresh.
	pub async fn fork(&self) -> Result<Rc<Frame>> {
		self.check_open()?;
		let fork = Frame::new(self.fetch.clone(), self.host.clone(), self.options.clone());
		let page = self.page().ok_or_else(|| invalid_state("This frame has nothing loaded"))?;
		let copy = page.fork();
		{
			let state = self.state.borrow();
			let mut forked = fork.state.borrow_mut();
			forked.entries = state.entries.clone();
			forked.index = state.index;
			forked.status = state.status;
		}
		fork.commit(copy);
		Ok(fork)
	}

	// Fetches a resource and, if it's a HyperMap, commits it to the frame.
	async fn load(&self, mut request: Request, record: Record) -> Result<()> {
		let serial = {
			let mut state = self.state.borrow_mut();
			state.serial += 1;
			state.serial
		};
		request.headers.insert("Accept".into(), MEDIA_TYPE.into());
		let response = self.fetch.fetch(request).await?;
		if self.state.borrow().serial != serial || self.closed() {
			return Err(Error::new(ErrorName::AbortError, "Superseded by another navigation"));
		}
		if response.status == 204 || response.status == 205 {
			return Ok(());
		}
		if !is_hypermap(&response) {
			return Err(Error::type_error(format!("{} responded with {} and isn't a HyperMap resource", response.url, response.status)));
		}
		if response.allow_origin.as_deref() != Some("*") {
			self.warn(cors_warning(&response.url));
		}
		let resource = parse_resource(&response.body, &response.url)?;
		let page = Page::new(resource, response.url.clone(), self.host.clone(), self.options.clone());
		if let Some(address) = response.address {
			page.set_address_space(AddressSpace::of(address));
		}
		{
			let mut state = self.state.borrow_mut();
			state.status = response.status;
			match record {
				Record::Push => {
					let keep = state.index.map_or(0, |index| index + 1);
					state.entries.truncate(keep);
					state.entries.push(response.url.clone());
					state.index = Some(state.entries.len() - 1);
				}
				Record::At(index) => {
					state.entries[index] = response.url.clone();
					state.index = Some(index);
				}
			}
		}
		self.commit(page);
		Ok(())
	}

	fn commit(&self, page: Rc<Page>) {
		let frame = self.this.clone();
		page.set_activation(Box::new(move |page, control| {
			let frame = frame.clone();
			Box::pin(async move {
				match frame.upgrade() {
					Some(frame) => frame.activate(page, control).await,
					None => Err(invalid_state("This frame has been closed")),
				}
			})
		}));
		let frame = self.this.clone();
		page.set_error_handler(Box::new(move |error| {
			if let Some(frame) = frame.upgrade() {
				let mut state = frame.state.borrow_mut();
				state.errors.push(error);
				let excess = state.errors.len().saturating_sub(50);
				state.errors.drain(..excess);
			}
		}));
		let frame = self.this.clone();
		page.set_warning_handler(Box::new(move |warning| {
			if let Some(frame) = frame.upgrade() {
				frame.warn(warning);
			}
		}));
		let old = self.state.borrow_mut().page.replace(page.clone());
		if let Some(old) = old {
			old.destroy();
		}
		tokio::task::spawn_local(async move { page.start_scripts().await });
	}

	async fn activate(&self, page: Rc<Page>, control: NodeId) -> Result<()> {
		let current = self.page().is_some_and(|current| Rc::ptr_eq(&current, &page));
		if !current || page.is_discarded() {
			return Err(invalid_state("This Hypermap has been replaced by navigation"));
		}
		let capabilities = page.capabilities();
		let request = page.with_tree(|tree| activation_request(tree, control, page.url(), &capabilities));
		match request {
			Some(request) => self.load(request, Record::Push).await,
			None => Ok(()),
		}
	}
}

impl Page {
	/// A copy of this page's tree and capabilities, with its scripts not yet
	/// started.
	pub fn fork(&self) -> Rc<Page> {
		let resource = self.with_tree(|tree| Resource { tree: tree.clone(), capabilities: self.capabilities() });
		let page = Page::new(resource, self.url().clone(), self.host(), self.options());
		page.set_address_space(self.address_space());
		page
	}
}
