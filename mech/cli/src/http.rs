//! The network, for the user agent's own requests: no cookies, no
//! referrer, redirects followed. HyperMap has no ambient authority.

use std::future::Future;
use std::pin::Pin;

use mech_core::frame::{Fetch, HttpResponse};
use mech_core::resource::Request;
use mech_core::{Error, ErrorName};

#[derive(Clone)]
pub struct Http {
	client: reqwest::Client,
}

impl Http {
	pub fn new() -> Self {
		let client = mech_realm_v8::http_client()
			.referer(false)
			.redirect(reqwest::redirect::Policy::limited(20))
			.user_agent(concat!("mech/", env!("CARGO_PKG_VERSION")))
			.build()
			.expect("an HTTP client");
		Http { client }
	}
}

impl Default for Http {
	fn default() -> Self {
		Http::new()
	}
}

fn network(error: impl std::fmt::Display) -> Error {
	Error::new(ErrorName::NetworkError, error.to_string())
}

impl Fetch for Http {
	fn fetch(&self, request: Request) -> Pin<Box<dyn Future<Output = Result<HttpResponse, Error>>>> {
		let client = self.client.clone();
		Box::pin(async move {
			let method = reqwest::Method::from_bytes(request.method.as_bytes()).map_err(|_| Error::type_error(format!("Invalid method {}", request.method)))?;
			let mut builder = client.request(method, request.url.clone());
			for (name, value) in &request.headers {
				builder = builder.header(name, value);
			}
			if let Some(body) = request.body {
				builder = builder.body(body);
			}
			let response = builder.send().await.map_err(network)?;
			let status = response.status().as_u16();
			let url = response.url().clone();
			let content_type = response.headers().get("content-type").and_then(|v| v.to_str().ok()).map(String::from);
			let address = response.remote_addr().map(|addr| addr.ip());
			let allow_origin = response.headers().get("access-control-allow-origin").and_then(|v| v.to_str().ok()).map(String::from);
			let body = response.text().await.map_err(network)?;
			Ok(HttpResponse { status, url, content_type, body, address, allow_origin })
		})
	}
}
