//! The mech binary end to end: a daemon, a small HyperMap service on a
//! local port, and the commands a person would type.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Command, Output};
use std::time::{Duration, Instant};

const SCRIPT: &str = r#"export const start = (hypermap) => {
	hypermap.root.set('script', 'ran');
	hypermap.addEventListener('input', () => {
		hypermap.root.set('shout', String(hypermap.root.at('form').at('title').value).toUpperCase());
	});
};"#;

fn respond(stream: &mut TcpStream, status: &str, headers: &[(&str, &str)], body: &str) {
	let mut response = format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n", body.len());
	for (name, value) in headers {
		response.push_str(&format!("{name}: {value}\r\n"));
	}
	response.push_str("\r\n");
	response.push_str(body);
	let _ = stream.write_all(response.as_bytes());
}

fn handle(mut stream: TcpStream) {
	let mut reader = BufReader::new(stream.try_clone().unwrap());
	let mut request_line = String::new();
	reader.read_line(&mut request_line).unwrap();
	let mut length = 0;
	let mut authorization = String::new();
	loop {
		let mut line = String::new();
		reader.read_line(&mut line).unwrap();
		if line.trim().is_empty() {
			break;
		}
		let lower = line.to_ascii_lowercase();
		if let Some(value) = lower.strip_prefix("content-length:") {
			length = value.trim().parse().unwrap();
		}
		if lower.starts_with("authorization:") {
			authorization = line["authorization:".len()..].trim().to_string();
		}
	}
	let mut body = vec![0; length];
	reader.read_exact(&mut body).unwrap();
	let body = String::from_utf8(body).unwrap();
	let hypermap = [("Content-Type", "application/vnd.hypermap+json")];
	let parts: Vec<&str> = request_line.split_whitespace().collect();
	match (parts[0], parts[1]) {
		("GET", "/") => respond(&mut stream, "200 OK", &hypermap, &serde_json::json!({
			"#": { "scripts": ["/script.js"] },
			"form": { "#": { "href": "/add", "method": "POST", "capability": "secret" }, "title": "" },
			"next": { "#": { "href": "/next", "rels": ["next"] } },
		}).to_string()),
		("GET", "/script.js") => respond(&mut stream, "200 OK", &[("Content-Type", "text/javascript")], SCRIPT),
		("POST", "/add") => {
			let location = format!("/added?body={}&auth={}", urlencode(&body), urlencode(&authorization));
			respond(&mut stream, "303 See Other", &[("Location", &location)], "");
		}
		("GET", path) if path.starts_with("/added") => respond(&mut stream, "200 OK", &hypermap, &serde_json::json!({ "received": path }).to_string()),
		("GET", "/next") => respond(&mut stream, "200 OK", &hypermap, r#"{"page":2}"#),
		_ => respond(&mut stream, "404 Not Found", &[], ""),
	}
}

fn urlencode(text: &str) -> String {
	text.bytes().map(|b| if b.is_ascii_alphanumeric() { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}

fn serve() -> String {
	let listener = TcpListener::bind("127.0.0.1:0").unwrap();
	let address = listener.local_addr().unwrap();
	std::thread::spawn(move || {
		for stream in listener.incoming().flatten() {
			std::thread::spawn(move || handle(stream));
		}
	});
	format!("http://{address}/")
}

struct Mech {
	dir: PathBuf,
}

impl Mech {
	fn new(name: &str) -> Mech {
		let dir = std::env::temp_dir().join(format!("mech-e2e-{name}-{}", std::process::id()));
		std::fs::create_dir_all(&dir).unwrap();
		Mech { dir }
	}

	fn run(&self, args: &[&str]) -> Output {
		Command::new(env!("CARGO_BIN_EXE_mech"))
			.args(args)
			.env("MECH_SOCKET_PATH", self.dir.join("mech.sock"))
			.env("MECH_PID_PATH", self.dir.join("mech.pid"))
			.env("MECH_STORAGE_PATH", self.dir.join("storage"))
			.output()
			.unwrap()
	}

	fn ok(&self, args: &[&str]) -> String {
		let output = self.run(args);
		assert!(output.status.success(), "mech {args:?} failed: {}", String::from_utf8_lossy(&output.stderr));
		String::from_utf8(output.stdout).unwrap()
	}

	fn until(&self, args: &[&str], expected: &str) -> String {
		let deadline = Instant::now() + Duration::from_secs(10);
		loop {
			let output = self.ok(args);
			if output.contains(expected) || Instant::now() > deadline {
				return output;
			}
			std::thread::sleep(Duration::from_millis(50));
		}
	}
}

impl Drop for Mech {
	fn drop(&mut self) {
		self.run(&["stop"]);
		let _ = std::fs::remove_dir_all(&self.dir);
	}
}

#[test]
fn browses_a_service_with_scripts_forms_and_capabilities() {
	let url = serve();
	let mech = Mech::new("browse");
	assert!(mech.ok(&["start"]).contains("Daemon started"));
	assert!(mech.ok(&["open", &url, "--name", "app"]).contains("Opened tab 1 (app)"));
	let shown = mech.until(&["show", "app"], "script: ran");
	assert_eq!(shown, "form@/\n  title: \nnext@\nscript: ran\n");

	mech.ok(&["set", "app:form/title", "milk"]);
	assert!(mech.until(&["show", "app:shout"], "MILK").contains("MILK"));

	mech.ok(&["use", "app:form", "title=eggs"]);
	let received = mech.ok(&["show", "app:received"]);
	assert!(received.contains("body=%7B%22title%22%3A%22eggs%22%7D"), "{received}");
	assert!(received.contains("auth=Biscuit%20secret"), "{received}");

	mech.ok(&["back", "app"]);
	let nothing = mech.run(&["follow", "app", "up"]);
	assert!(!nothing.status.success());
	assert_eq!(String::from_utf8_lossy(&nothing.stderr), "NotFoundError: There is no control with the relation type up\n");
	mech.ok(&["follow", "app", "next"]);
	assert_eq!(mech.ok(&["show", "app"]), "page: 2\n");
	mech.ok(&["back", "app"]);
	mech.ok(&["use", "app:next"]);
	assert_eq!(mech.ok(&["show", "app"]), "page: 2\n");
	assert!(mech.ok(&["tabs"]).contains(&format!("1 (app)  {url}next")));

	let missing = mech.run(&["show", "app:nowhere"]);
	assert!(!missing.status.success());
	assert_eq!(String::from_utf8_lossy(&missing.stderr), "Path 'nowhere' not found in tab 'app'\n");
	assert!(mech.ok(&["stop"]).contains("Daemon stopped"));
}

#[test]
fn warns_about_what_browsers_cant_load() {
	// The test service sends no Access-Control-Allow-Origin.
	let url = serve();
	let mech = Mech::new("cors");
	mech.ok(&["start"]);
	mech.ok(&["open", &url, "--name", "app"]);
	let deadline = Instant::now() + Duration::from_secs(10);
	let mut warnings = String::new();
	while !warnings.contains("script.js") && Instant::now() < deadline {
		warnings.push_str(&String::from_utf8_lossy(&mech.run(&["show", "app"]).stderr));
		std::thread::sleep(Duration::from_millis(50));
	}
	assert!(warnings.contains(&format!("Warning: {url} has no Access-Control-Allow-Origin: *, so user agents in browsers can't load it")), "{warnings}");
	assert!(warnings.contains(&format!("Warning: {url}script.js has no Access-Control-Allow-Origin: *")), "{warnings}");
}
