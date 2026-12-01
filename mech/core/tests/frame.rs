//! Frames: loading resources, navigation and history, and what activating
//! a control sends. A port of the polyfill's user-agent tests that don't
//! need a browser, with an in-memory network.

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

use mech_core::frame::{Fetch, Frame, HttpResponse};
use mech_core::page::PageOptions;
use mech_core::realm::{RealmChannel, RealmHost};
use mech_core::resource::Request;
use mech_core::{Error, ErrorName};
use serde_json::{Value, json};
use url::Url;

const HYPERMAP: &str = "application/vnd.hypermap+json";

#[derive(Default)]
struct Network {
	routes: RefCell<HashMap<(String, String), HttpResponse>>,
	requests: RefCell<Vec<Request>>,
}

impl Network {
	fn route(&self, method: &str, url: &str, status: u16, content_type: &str, body: Value) {
		let response = HttpResponse { status, url: Url::parse(url).unwrap(), content_type: Some(content_type.into()), body: body.to_string() };
		self.routes.borrow_mut().insert((method.into(), url.into()), response);
	}

	fn resource(&self, url: &str, body: Value) {
		self.route("GET", url, 200, HYPERMAP, body);
	}
}

impl Fetch for Network {
	fn fetch(&self, request: Request) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<HttpResponse, Error>>>> {
		self.requests.borrow_mut().push(request.clone());
		let response = self.routes.borrow().get(&(request.method.clone(), request.url.to_string())).cloned();
		Box::pin(async move { response.ok_or_else(|| Error::new(ErrorName::NetworkError, format!("No route for {}", request.url))) })
	}
}

struct NoScripts;

impl RealmHost for NoScripts {
	fn create(&self, _: &Url, _: &[String]) -> Result<RealmChannel, Error> {
		Err(Error::invalid_state("No scripts in these tests"))
	}
}

fn local(test: impl std::future::Future<Output = ()>) {
	let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
	tokio::task::LocalSet::new().block_on(&runtime, test);
}

fn frame(network: &Rc<Network>) -> Rc<Frame> {
	Frame::new(network.clone(), Rc::new(NoScripts), PageOptions::default())
}

#[test]
fn opens_a_resource_and_asks_for_hypermap() {
	local(async {
		let network = Rc::new(Network::default());
		network.resource("https://a.example/r/", json!({ "a": 1, "go": { "#": { "href": "next/" } } }));
		let frame = frame(&network);
		frame.navigate("https://a.example/r/").await.unwrap();
		assert_eq!(frame.url().unwrap().as_str(), "https://a.example/r/");
		assert_eq!(frame.status(), 200);
		assert_eq!(frame.page().unwrap().view("").unwrap(), json!({ "a": 1, "go": { "#": { "type": "control" } } }));
		let request = network.requests.borrow()[0].clone();
		assert_eq!(request.headers.get("Accept").map(String::as_str), Some(HYPERMAP));
	});
}

#[test]
fn refuses_what_isnt_hypermap_and_keeps_the_current_page() {
	local(async {
		let network = Rc::new(Network::default());
		network.resource("https://a.example/", json!({ "a": 1 }));
		network.route("GET", "https://a.example/html", 200, "text/html", json!("<p>"));
		network.route("GET", "https://a.example/array", 200, HYPERMAP, json!([1]));
		let frame = frame(&network);
		frame.navigate("https://a.example/").await.unwrap();
		assert_eq!(frame.navigate("html").await.unwrap_err().name, ErrorName::TypeError);
		assert_eq!(frame.navigate("array").await.unwrap_err().name, ErrorName::TypeError);
		assert_eq!(frame.url().unwrap().as_str(), "https://a.example/");
		assert_eq!(frame.page().unwrap().source("/a").unwrap(), 1);
	});
}

#[test]
fn uses_the_final_url_after_redirects() {
	local(async {
		let network = Rc::new(Network::default());
		let mut response = HttpResponse { status: 200, url: Url::parse("https://a.example/final/").unwrap(), content_type: Some(HYPERMAP.into()), body: json!({ "go": { "#": { "href": "x" } } }).to_string() };
		network.routes.borrow_mut().insert(("GET".into(), "https://a.example/start".into()), response.clone());
		response.url = Url::parse("https://a.example/final/x").unwrap();
		network.routes.borrow_mut().insert(("GET".into(), "https://a.example/final/x".into()), response);
		let frame = frame(&network);
		frame.navigate("https://a.example/start").await.unwrap();
		assert_eq!(frame.url().unwrap().as_str(), "https://a.example/final/");
		frame.page().unwrap().use_control("/go", None).await.unwrap();
		assert_eq!(frame.url().unwrap().as_str(), "https://a.example/final/x");
	});
}

#[test]
fn follows_controls_and_keeps_history() {
	local(async {
		let network = Rc::new(Network::default());
		network.resource("https://a.example/", json!({ "next": { "#": { "href": "/2" } } }));
		network.resource("https://a.example/2", json!({ "page": 2 }));
		let frame = frame(&network);
		frame.navigate("https://a.example/").await.unwrap();
		assert!(!frame.can_go_back());
		let first = frame.page().unwrap();
		first.use_control("/next", None).await.unwrap();
		assert_eq!(frame.page().unwrap().source("/page").unwrap(), 2);
		assert!(first.is_discarded());
		assert_eq!(first.use_control("/next", None).await.unwrap_err().name, ErrorName::InvalidStateError);
		frame.back().await.unwrap();
		assert_eq!(frame.url().unwrap().as_str(), "https://a.example/");
		assert!(frame.can_go_forward());
		frame.forward().await.unwrap();
		assert_eq!(frame.url().unwrap().as_str(), "https://a.example/2");
		assert_eq!(frame.forward().await.unwrap_err().name, ErrorName::InvalidStateError);
	});
}

#[test]
fn submits_forms_with_capabilities_only_where_they_were_issued() {
	local(async {
		let network = Rc::new(Network::default());
		network.resource("https://a.example/", json!({
			"add": { "#": { "href": "/todos/", "method": "POST", "capability": "tok" }, "title": "" },
			"moved": { "#": { "href": "/todos/", "method": "POST", "capability": "tok" } },
		}));
		network.route("POST", "https://a.example/todos/", 200, HYPERMAP, json!({ "added": true }));
		network.route("POST", "https://evil.example/", 200, HYPERMAP, json!({}));
		let frame = frame(&network);
		frame.navigate("https://a.example/").await.unwrap();
		frame.page().unwrap().use_control("/add", Some(json!({ "title": "Milk" }))).await.unwrap();
		let post = network.requests.borrow().last().unwrap().clone();
		assert_eq!(post.body.as_deref(), Some(r#"{"title":"Milk"}"#));
		assert_eq!(post.headers.get("Authorization").map(String::as_str), Some("Biscuit tok"));
		assert_eq!(post.headers.get("Content-Type").map(String::as_str), Some("application/json"));
		frame.back().await.unwrap();
		let page = frame.page().unwrap();
		let moved = page.node("/moved").unwrap().unwrap();
		page.set_attribute(moved, "href", json!("https://evil.example/")).unwrap();
		page.use_control("/moved", None).await.unwrap();
		let stolen = network.requests.borrow().last().unwrap().clone();
		assert_eq!(stolen.url.as_str(), "https://evil.example/");
		assert_eq!(stolen.headers.get("Authorization"), None);
	});
}

#[test]
fn leaves_the_page_for_204_and_205() {
	local(async {
		let network = Rc::new(Network::default());
		network.resource("https://a.example/", json!({ "ping": { "#": { "href": "/ping", "method": "POST" } } }));
		network.route("POST", "https://a.example/ping", 204, "text/plain", json!(""));
		let frame = frame(&network);
		frame.navigate("https://a.example/").await.unwrap();
		let page = frame.page().unwrap();
		page.use_control("/ping", None).await.unwrap();
		assert!(Rc::ptr_eq(&page, &frame.page().unwrap()));
		assert!(!frame.can_go_back());
	});
}

#[test]
fn closes() {
	local(async {
		let network = Rc::new(Network::default());
		network.resource("https://a.example/", json!({ "go": { "#": { "href": "/" } } }));
		let frame = frame(&network);
		frame.navigate("https://a.example/").await.unwrap();
		let page = frame.page().unwrap();
		frame.close();
		assert!(frame.closed());
		assert!(frame.page().is_none());
		assert!(page.is_discarded());
		assert_eq!(frame.navigate("/").await.unwrap_err().name, ErrorName::InvalidStateError);
	});
}

#[test]
fn forks_with_the_same_tree_capabilities_and_history() {
	local(async {
		let network = Rc::new(Network::default());
		network.resource("https://a.example/", json!({ "next": { "#": { "href": "/2" } } }));
		network.resource("https://a.example/2", json!({ "c": { "#": { "href": "/x", "capability": "tok" } }, "v": 1 }));
		network.resource("https://a.example/x", json!({}));
		let frame = frame(&network);
		frame.navigate("https://a.example/").await.unwrap();
		frame.page().unwrap().use_control("/next", None).await.unwrap();
		frame.page().unwrap().input("/v", json!(2)).await.unwrap();
		let fork = frame.fork().await.unwrap();
		assert_eq!(fork.page().unwrap().source("").unwrap(), frame.page().unwrap().source("").unwrap());
		assert!(fork.can_go_back());
		fork.page().unwrap().use_control("/c", None).await.unwrap();
		assert_eq!(network.requests.borrow().last().unwrap().headers.get("Authorization").map(String::as_str), Some("Biscuit tok"));
		assert_eq!(frame.page().unwrap().source("/v").unwrap(), 2);
	});
}
