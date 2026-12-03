//! Frames: loading resources, navigation and history, and what activating
//! a control sends. A port of the polyfill's user-agent tests that don't
//! need a browser, with an in-memory network.

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

use mech_core::frame::{Fetch, Frame, HttpResponse};
use mech_core::network::AddressSpace;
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
		let response = HttpResponse { status, url: Url::parse(url).unwrap(), content_type: Some(content_type.into()), body: body.to_string(), address: None, allow_origin: Some("*".into()) };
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
	fn create(&self, _: &Url, _: &[String], _: mech_core::network::AddressSpace) -> Result<RealmChannel, Error> {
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
		let mut response = HttpResponse { status: 200, url: Url::parse("https://a.example/final/").unwrap(), content_type: Some(HYPERMAP.into()), body: json!({ "go": { "#": { "href": "x" } } }).to_string(), address: None, allow_origin: Some("*".into()) };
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

#[test]
fn scripts_are_limited_by_where_the_resource_came_from() {
	local(async {
		let network = Rc::new(Network::default());
		let body = json!({ "page": 1 }).to_string();
		let from = |url: &str, address: Option<&str>| HttpResponse { status: 200, url: Url::parse(url).unwrap(), content_type: Some(HYPERMAP.into()), body: body.clone(), address: address.map(|a| a.parse().unwrap()), allow_origin: Some("*".into()) };
		// A name that now points at this machine, but whose response came
		// from a public address.
		network.routes.borrow_mut().insert(("GET".into(), "http://localhost/".into()), from("http://localhost/", Some("203.0.113.7")));
		network.routes.borrow_mut().insert(("GET".into(), "https://nas.example/".into()), from("https://nas.example/", Some("192.168.1.20")));
		network.routes.borrow_mut().insert(("GET".into(), "http://127.0.0.1/".into()), from("http://127.0.0.1/", None));
		let frame = frame(&network);
		frame.navigate("http://localhost/").await.unwrap();
		assert_eq!(frame.page().unwrap().address_space(), AddressSpace::Public);
		frame.navigate("https://nas.example/").await.unwrap();
		assert_eq!(frame.page().unwrap().address_space(), AddressSpace::Local);
		frame.navigate("http://127.0.0.1/").await.unwrap();
		assert_eq!(frame.page().unwrap().address_space(), AddressSpace::Loopback);
		let fork = frame.fork().await.unwrap();
		assert_eq!(fork.page().unwrap().address_space(), AddressSpace::Loopback);
	});
}

#[test]
fn warns_about_resources_browsers_cant_read() {
	local(async {
		let network = Rc::new(Network::default());
		network.resource("https://a.example/", json!({ "a": 1 }));
		network.resource("https://b.example/", json!({ "b": 1 }));
		network.routes.borrow_mut().get_mut(&("GET".into(), "https://b.example/".into())).unwrap().allow_origin = None;
		network.resource("https://c.example/", json!({ "c": 1 }));
		network.routes.borrow_mut().get_mut(&("GET".into(), "https://c.example/".into())).unwrap().allow_origin = Some("https://app.example".into());
		let frame = frame(&network);
		frame.navigate("https://a.example/").await.unwrap();
		assert_eq!(frame.take_warnings(), Vec::<String>::new());
		frame.navigate("https://b.example/").await.unwrap();
		frame.navigate("https://c.example/").await.unwrap();
		assert_eq!(
			frame.take_warnings(),
			[
				"https://b.example/ has no Access-Control-Allow-Origin: *, so user agents in browsers can't load it",
				"https://c.example/ has no Access-Control-Allow-Origin: *, so user agents in browsers can't load it",
			]
		);
		assert_eq!(frame.take_warnings(), Vec::<String>::new());
	});
}

#[test]
fn follows_navigation_relation_types() {
	local(async {
		let network = Rc::new(Network::default());
		network.resource("https://a.example/", json!({ "nav": { "older": { "#": { "href": "/2", "rels": ["next"] } } }, "more": { "#": { "href": "/nowhere", "rels": ["next"] } }, "hint": { "#": { "href": "/x", "rels": ["prefetch"] } } }));
		network.resource("https://a.example/2", json!({ "page": 2 }));
		let frame = frame(&network);
		frame.navigate("https://a.example/").await.unwrap();
		assert_eq!(frame.follow("prev").await.unwrap_err().name, ErrorName::NotFoundError);
		assert_eq!(frame.follow("prefetch").await.unwrap_err().name, ErrorName::TypeError);
		frame.follow("next").await.unwrap();
		assert_eq!(frame.url().unwrap().as_str(), "https://a.example/2");
		frame.close();
		assert_eq!(frame.follow("next").await.unwrap_err().name, ErrorName::InvalidStateError);
	});
}
