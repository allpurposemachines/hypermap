//! Loads script modules: http(s) and data: URLs. Imports aren't limited to
//! the realm's origins (the spec allows any), but must be JavaScript, and
//! can't come from a more private network than the resource (see reach.rs).

use deno_core::error::ModuleLoaderError;
use deno_core::{
	ModuleLoadOptions, ModuleLoadReferrer, ModuleLoadResponse, ModuleLoader, ModuleResolveResponse, ModuleSource, ModuleSourceCode,
	ModuleSpecifier, ModuleType, ResolutionKind, resolve_import,
};
use deno_error::JsErrorBox;
use mech_core::frame::cors_warning;
use mech_core::network::AddressSpace;
use serde_json::{Value, json};
use tokio::sync::mpsc;

pub struct Loader {
	http: reqwest::Client,
	space: AddressSpace,
	/// The realm's channel to the user agent, for warnings.
	to_agent: mpsc::UnboundedSender<Value>,
}

impl Loader {
	pub fn new(http: reqwest::Client, space: AddressSpace, to_agent: mpsc::UnboundedSender<Value>) -> Self {
		Loader { http, space, to_agent }
	}
}

fn error(message: String) -> ModuleLoaderError {
	JsErrorBox::type_error(message)
}

fn is_javascript(content_type: &str) -> bool {
	let essence = content_type.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
	matches!(essence.as_str(), "text/javascript" | "application/javascript" | "application/x-javascript" | "text/ecmascript" | "application/ecmascript")
}

fn percent_decode(text: &str) -> Vec<u8> {
	let bytes = text.as_bytes();
	let mut out = Vec::with_capacity(bytes.len());
	let mut i = 0;
	while i < bytes.len() {
		if bytes[i] == b'%'
			&& i + 2 < bytes.len()
			&& let Ok(byte) = u8::from_str_radix(&text[i + 1..i + 3], 16)
		{
			out.push(byte);
			i += 3;
			continue;
		}
		out.push(bytes[i]);
		i += 1;
	}
	out
}

fn data_module(specifier: &ModuleSpecifier) -> Result<ModuleSource, ModuleLoaderError> {
	let rest = &specifier.as_str()["data:".len()..];
	let (meta, payload) = rest.split_once(',').ok_or_else(|| error(format!("Invalid data URL {specifier}")))?;
	if meta.ends_with(";base64") {
		return Err(error("base64 data: modules aren't supported".into()));
	}
	if !is_javascript(meta) {
		return Err(error(format!("{specifier} isn't JavaScript")));
	}
	let code = String::from_utf8(percent_decode(payload)).map_err(|_| error(format!("{specifier} isn't UTF-8")))?;
	Ok(ModuleSource::new(ModuleType::JavaScript, ModuleSourceCode::String(code.into()), specifier, None))
}

impl ModuleLoader for Loader {
	fn resolve(&self, specifier: &str, referrer: &str, _kind: ResolutionKind) -> ModuleResolveResponse {
		resolve_import(specifier, referrer).map_err(JsErrorBox::from_err)
	}

	fn load(&self, specifier: &ModuleSpecifier, _referrer: Option<&ModuleLoadReferrer>, _options: ModuleLoadOptions) -> ModuleLoadResponse {
		match specifier.scheme() {
			"data" => ModuleLoadResponse::Sync(data_module(specifier)),
			"http" | "https" => {
				let http = self.http.clone();
				let space = self.space;
				let to_agent = self.to_agent.clone();
				let specifier = specifier.clone();
				ModuleLoadResponse::Async(Box::pin(async move {
					let failed = |reason: String| error(format!("Failed to fetch {specifier}: {reason}"));
					crate::reach::permits(space, &specifier).map_err(failed)?;
					let response = http.get(specifier.as_str()).header("Accept", "text/javascript, */*;q=0.1").send().await.map_err(|e| failed(e.to_string()))?;
					if !response.status().is_success() {
						return Err(failed(format!("status {}", response.status())));
					}
					let content_type = response.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
					if !is_javascript(&content_type) {
						return Err(failed(format!("it's {content_type:?}, not JavaScript")));
					}
					// Mech doesn't apply CORS, but browsers do: say so.
					if response.headers().get("access-control-allow-origin").is_none_or(|value| value != "*") {
						let _ = to_agent.send(json!({ "type": "warning", "message": cors_warning(response.url()) }));
					}
					let found = response.url().clone();
					let code = response.text().await.map_err(|e| failed(e.to_string()))?;
					Ok(ModuleSource::new_with_redirect(ModuleType::JavaScript, ModuleSourceCode::String(code.into()), &specifier, &found, None))
				}))
			}
			scheme => ModuleLoadResponse::Sync(Err(error(format!("Can't load modules from {scheme}: URLs")))),
		}
	}
}
