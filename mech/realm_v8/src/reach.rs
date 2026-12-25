//! Local network access for what realms load themselves: a script module
//! from a public resource can't come from this machine or the private
//! network. (Deno's fetch and WebSocket check the same with the realm's
//! permissions, on every address a name resolves to.)

use std::net::{IpAddr, SocketAddr};

use mech_core::network::AddressSpace;
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use url::{Host, Url};

/// Resolves names only to addresses `space` may reach, and fails otherwise,
/// so a connection goes only to an address that was checked.
struct Within(AddressSpace);

impl Resolve for Within {
	fn resolve(&self, name: Name) -> Resolving {
		let space = self.0;
		Box::pin(async move {
			let addrs: Vec<SocketAddr> = tokio::net::lookup_host((name.as_str(), 0)).await?.collect();
			if let Some(addr) = addrs.iter().find(|addr| !space.may_reach(addr.ip())) {
				return Err(unreachable(name.as_str(), addr.ip()).into());
			}
			Ok(Box::new(addrs.into_iter()) as Addrs)
		})
	}
}

fn unreachable(host: &str, ip: IpAddr) -> String {
	format!("{host} is at {ip}, on a more private network than the resource")
}

/// Whether `space` may reach `url`, as far as its host is an address. Names
/// are checked when they're resolved.
pub fn permits(space: AddressSpace, url: &Url) -> Result<(), String> {
	let ip = match url.host() {
		Some(Host::Ipv4(ip)) => IpAddr::V4(ip),
		Some(Host::Ipv6(ip)) => IpAddr::V6(ip),
		_ => return Ok(()),
	};
	if space.may_reach(ip) { Ok(()) } else { Err(unreachable(&ip.to_string(), ip)) }
}

/// A client for loading modules, which reaches only what `space` may. The
/// loader follows redirects itself, since it checks each URL.
pub fn client(space: AddressSpace) -> reqwest::Client {
	let mut builder = crate::http_client().redirect(reqwest::redirect::Policy::none());
	if space != AddressSpace::Loopback {
		builder = builder.dns_resolver(std::sync::Arc::new(Within(space)));
	}
	builder.build().expect("an HTTP client")
}
