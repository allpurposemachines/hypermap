// Takes the sandbox bundle's source from the polyfill, which generates it
// (`npm run build` in polyfill/), so every host runs the same JavaScript.
use std::path::PathBuf;

fn main() {
	let bundle = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap()).join("../../polyfill/src/sandbox/bundle.js");
	println!("cargo::rerun-if-changed={}", bundle.display());
	let text = std::fs::read_to_string(&bundle).expect("polyfill/src/sandbox/bundle.js");
	let start = text.find("export const realmSource = ").expect("realmSource in bundle.js") + "export const realmSource = ".len();
	let end = text[start..].rfind(';').expect("the end of realmSource") + start;
	let source: String = serde_json::from_str(&text[start..end]).expect("realmSource as a JSON string");
	let out = PathBuf::from(std::env::var("OUT_DIR").unwrap()).join("realm_source.js");
	std::fs::write(out, source).unwrap();
}
