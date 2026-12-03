//! mech: a native HyperMap user agent. The client sends commands to the
//! daemon (`mech daemon`, started by `mech start`) over a Unix socket.

use std::collections::HashMap;
use std::io::{IsTerminal, Read};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::process::{Command, Stdio};
use std::time::Duration;

use clap::{Parser, Subcommand};
use mech::{DaemonCommand, DaemonReply, cleanup, parse_target, socket_path, write_message};

#[derive(Parser)]
#[command(name = "mech", version, about = "Browse and use HyperMap resources")]
struct Cli {
	#[command(subcommand)]
	command: Commands,
}

#[derive(Subcommand)]
enum Commands {
	/// Start the daemon
	Start {
		/// Run in the foreground
		#[arg(short, long)]
		foreground: bool,
	},
	/// Stop the daemon
	Stop,
	/// Run the daemon in this process (what start runs)
	#[command(hide = true)]
	Daemon,
	/// Open a URL in a new tab
	Open {
		url: String,
		/// A name for the tab
		#[arg(short, long)]
		name: Option<String>,
	},
	/// Show a tab, or the node at a path in it
	Show {
		#[arg(value_name = "TAB[:PATH]")]
		target: String,
	},
	/// Set a value, as the client typing it, without using a control
	Set {
		#[arg(value_name = "TAB:PATH")]
		target: String,
		value: String,
	},
	/// Use a control, with form data as key=value pairs
	Use {
		#[arg(value_name = "TAB:PATH")]
		target: String,
		#[arg(value_name = "KEY=VALUE")]
		data: Vec<String>,
	},
	/// Go to the next resource in a series, as the resource says
	Next {
		#[arg(value_name = "TAB")]
		tab: String,
	},
	/// Go to the previous resource in a series, as the resource says
	Prev {
		#[arg(value_name = "TAB")]
		tab: String,
	},
	/// Go to the first resource in a series, as the resource says
	First {
		#[arg(value_name = "TAB")]
		tab: String,
	},
	/// Go to the last resource in a series, as the resource says
	Last {
		#[arg(value_name = "TAB")]
		tab: String,
	},
	/// Go up to the resource's parent, as the resource says
	Up {
		#[arg(value_name = "TAB")]
		tab: String,
	},
	/// Go to the collection the resource is a member of
	Collection {
		#[arg(value_name = "TAB")]
		tab: String,
	},
	/// Go back in a tab's history
	Back {
		#[arg(value_name = "TAB")]
		tab: String,
	},
	/// Go forward in a tab's history
	Forward {
		#[arg(value_name = "TAB")]
		tab: String,
	},
	/// Copy a tab, with its state
	Fork {
		#[arg(value_name = "TAB")]
		tab: String,
		#[arg(short, long)]
		name: Option<String>,
	},
	/// Close a tab
	Close {
		#[arg(value_name = "TAB")]
		tab: String,
	},
	/// Name or rename a tab
	Name {
		#[arg(value_name = "TAB")]
		tab: String,
		name: String,
	},
	/// List open tabs
	Tabs,
}

fn main() {
	let cli = Cli::parse();
	match cli.command {
		Commands::Start { foreground } => start(foreground),
		Commands::Stop => stop(),
		Commands::Daemon => {
			if let Err(error) = mech::daemon::run() {
				eprintln!("mech daemon: {error}");
				std::process::exit(1);
			}
		}
		Commands::Open { url, name } => send(&DaemonCommand::Open { url, name }),
		Commands::Show { target } => {
			let (tab, path) = parse_target(&target);
			send(&DaemonCommand::Show { tab, path, color: std::io::stdout().is_terminal() });
		}
		Commands::Set { target, value } => {
			let (tab, path) = needs_path(&target, "set");
			send(&DaemonCommand::Set { tab, path, value });
		}
		Commands::Use { target, data } => {
			let (tab, path) = needs_path(&target, "use");
			let data: HashMap<String, String> = data.iter().filter_map(|pair| pair.split_once('=')).map(|(k, v)| (k.to_string(), v.to_string())).collect();
			send(&DaemonCommand::Use { tab, path, data });
		}
		Commands::Next { tab } => send(&DaemonCommand::Follow { tab, rel: "next".into() }),
		Commands::Prev { tab } => send(&DaemonCommand::Follow { tab, rel: "prev".into() }),
		Commands::Up { tab } => send(&DaemonCommand::Follow { tab, rel: "up".into() }),
		Commands::Collection { tab } => send(&DaemonCommand::Follow { tab, rel: "collection".into() }),
		Commands::First { tab } => send(&DaemonCommand::Follow { tab, rel: "first".into() }),
		Commands::Last { tab } => send(&DaemonCommand::Follow { tab, rel: "last".into() }),
		Commands::Back { tab } => send(&DaemonCommand::Back { tab }),
		Commands::Forward { tab } => send(&DaemonCommand::Forward { tab }),
		Commands::Fork { tab, name } => send(&DaemonCommand::Fork { tab, name }),
		Commands::Close { tab } => send(&DaemonCommand::Close { tab }),
		Commands::Name { tab, name } => send(&DaemonCommand::Name { tab, name }),
		Commands::Tabs => send(&DaemonCommand::Tabs),
	}
}

fn needs_path(target: &str, command: &str) -> (String, String) {
	match parse_target(target) {
		(tab, Some(path)) => (tab, path),
		(tab, None) => {
			eprintln!("error: {command} needs a path (e.g. \"{tab}:path/to/node\")");
			std::process::exit(2);
		}
	}
}

fn send(command: &DaemonCommand) {
	let Ok(mut stream) = UnixStream::connect(socket_path()) else {
		eprintln!("Couldn't connect to the daemon. Is it running? Try: mech start");
		std::process::exit(1);
	};
	let json = serde_json::to_vec(command).expect("a command");
	if let Err(error) = write_message(&mut stream, &json) {
		eprintln!("Couldn't send the command: {error}");
		std::process::exit(1);
	}
	let mut buffer = vec![];
	if stream.read_to_end(&mut buffer).is_err() || buffer.is_empty() {
		eprintln!("No reply from the daemon");
		std::process::exit(1);
	}
	if buffer.last() == Some(&0) {
		buffer.pop();
	}
	match serde_json::from_slice::<DaemonReply>(&buffer) {
		Ok(DaemonReply::Ok { parameters }) => {
			print!("{}", parameters.message);
			for warning in parameters.warnings {
				eprintln!("{warning}");
			}
		}
		Ok(DaemonReply::Err(error)) => {
			eprintln!("{}", error.user_message());
			std::process::exit(1);
		}
		Err(_) => {
			eprintln!("Invalid reply from the daemon. Is it up to date? Try: mech stop && mech start");
			std::process::exit(1);
		}
	}
}

fn start(foreground: bool) {
	if UnixStream::connect(socket_path()).is_ok() {
		eprintln!("The daemon is already running");
		return;
	}
	if foreground {
		if let Err(error) = mech::daemon::run() {
			eprintln!("mech daemon: {error}");
			std::process::exit(1);
		}
		return;
	}
	let exe = std::env::current_exe().expect("the mech executable");
	let spawned = Command::new(exe).arg("daemon").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).process_group(0).spawn();
	if let Err(error) = spawned {
		eprintln!("Couldn't start the daemon: {error}");
		std::process::exit(1);
	}
	for _ in 0..50 {
		std::thread::sleep(Duration::from_millis(100));
		if UnixStream::connect(socket_path()).is_ok() {
			println!("Daemon started");
			return;
		}
	}
	eprintln!("The daemon didn't start");
	std::process::exit(1);
}

fn stop() {
	if UnixStream::connect(socket_path()).is_err() {
		cleanup();
		eprintln!("The daemon isn't running");
		return;
	}
	send(&DaemonCommand::Shutdown);
	for _ in 0..30 {
		std::thread::sleep(Duration::from_millis(100));
		if UnixStream::connect(socket_path()).is_err() {
			break;
		}
	}
	cleanup();
	println!("Daemon stopped");
}
