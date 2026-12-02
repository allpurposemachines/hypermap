//! Address spaces, for local network access: a script realm can't reach an
//! address more private than the one its resource came from, as with
//! browsers' Local Network Access. Network position is ambient authority,
//! which HyperMap has none of (spec: "Private Networks").

use std::net::{IpAddr, Ipv4Addr};

use url::{Host, Url};

/// Where an address is, from most to least private.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum AddressSpace {
	/// This machine.
	Loopback,
	/// A private network: RFC 1918, link-local, shared (CGNAT) and unique
	/// local addresses.
	Local,
	/// Everything else.
	Public,
}

const LOOPBACK: &[&str] = &["127.0.0.0/8", "0.0.0.0/8", "::1/128", "::/128"];
const LOCAL: &[&str] = &["10.0.0.0/8", "100.64.0.0/10", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "fc00::/7", "fe80::/10"];

fn contains(subnet: &str, ip: IpAddr) -> bool {
	let (base, prefix) = subnet.split_once('/').unwrap();
	let prefix: u32 = prefix.parse().unwrap();
	match (base.parse::<IpAddr>().unwrap(), ip) {
		(IpAddr::V4(base), IpAddr::V4(ip)) => {
			let mask = u32::MAX.checked_shl(32 - prefix).unwrap_or(0);
			u32::from(base) & mask == u32::from(ip) & mask
		}
		(IpAddr::V6(base), IpAddr::V6(ip)) => {
			let mask = u128::MAX.checked_shl(128 - prefix).unwrap_or(0);
			u128::from(base) & mask == u128::from(ip) & mask
		}
		_ => false,
	}
}

impl AddressSpace {
	/// The space an address is in. IPv4 addresses mapped into IPv6 are in
	/// their IPv4 address's.
	pub fn of(ip: IpAddr) -> AddressSpace {
		let ip = match ip {
			IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(ip, IpAddr::V4),
			ip => ip,
		};
		if LOOPBACK.iter().any(|subnet| contains(subnet, ip)) {
			AddressSpace::Loopback
		} else if LOCAL.iter().any(|subnet| contains(subnet, ip)) {
			AddressSpace::Local
		} else {
			AddressSpace::Public
		}
	}

	/// The space a URL's host is in, as far as the URL alone says: an
	/// address's, loopback for `localhost`, and otherwise public. The
	/// address a response actually came from says more.
	pub fn of_url(url: &Url) -> AddressSpace {
		match url.host() {
			Some(Host::Ipv4(ip)) => AddressSpace::of(IpAddr::V4(ip)),
			Some(Host::Ipv6(ip)) => AddressSpace::of(IpAddr::V6(ip)),
			Some(Host::Domain(domain)) if domain == "localhost" || domain.ends_with(".localhost") => AddressSpace::Loopback,
			_ => AddressSpace::Public,
		}
	}

	/// Whether something in this space may connect to `ip`: only to the
	/// same space or a less private one.
	pub fn may_reach(self, ip: IpAddr) -> bool {
		AddressSpace::of(ip) >= self
	}

	/// The subnets more private than this space, which its connections
	/// can't reach, in CIDR notation (IPv4 ones also as IPv4-mapped IPv6).
	pub fn unreachable(self) -> Vec<String> {
		let subnets: &[&[&str]] = match self {
			AddressSpace::Public => &[LOOPBACK, LOCAL],
			AddressSpace::Local => &[LOOPBACK],
			AddressSpace::Loopback => &[],
		};
		subnets
			.iter()
			.flat_map(|subnets| subnets.iter())
			.flat_map(|subnet| {
				let (base, prefix) = subnet.split_once('/').unwrap();
				match base.parse::<Ipv4Addr>() {
					Ok(v4) => vec![subnet.to_string(), format!("{}/{}", v4.to_ipv6_mapped(), 96 + prefix.parse::<u32>().unwrap())],
					Err(_) => vec![subnet.to_string()],
				}
			})
			.collect()
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn space(ip: &str) -> AddressSpace {
		AddressSpace::of(ip.parse().unwrap())
	}

	#[test]
	fn classifies_addresses() {
		for ip in ["127.0.0.1", "127.9.9.9", "0.0.0.0", "::1", "::ffff:127.0.0.1"] {
			assert_eq!(space(ip), AddressSpace::Loopback, "{ip}");
		}
		for ip in ["10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "fd00::1", "fe80::1", "::ffff:192.168.0.1"] {
			assert_eq!(space(ip), AddressSpace::Local, "{ip}");
		}
		for ip in ["8.8.8.8", "172.32.0.1", "192.169.0.1", "100.128.0.1", "2606:4700::1", "::ffff:8.8.8.8"] {
			assert_eq!(space(ip), AddressSpace::Public, "{ip}");
		}
	}

	#[test]
	fn classifies_urls_by_what_they_say() {
		let of = |url: &str| AddressSpace::of_url(&Url::parse(url).unwrap());
		assert_eq!(of("http://127.0.0.1:8000/"), AddressSpace::Loopback);
		assert_eq!(of("http://localhost/"), AddressSpace::Loopback);
		assert_eq!(of("http://www.localhost/"), AddressSpace::Loopback);
		assert_eq!(of("http://[::1]/"), AddressSpace::Loopback);
		assert_eq!(of("http://192.168.1.1/"), AddressSpace::Local);
		assert_eq!(of("https://service.example/"), AddressSpace::Public);
		assert_eq!(of("data:text/javascript,"), AddressSpace::Public);
	}

	#[test]
	fn reaches_only_as_private_or_less() {
		let ip = |ip: &str| ip.parse().unwrap();
		assert!(!AddressSpace::Public.may_reach(ip("127.0.0.1")));
		assert!(!AddressSpace::Public.may_reach(ip("192.168.1.1")));
		assert!(AddressSpace::Public.may_reach(ip("8.8.8.8")));
		assert!(!AddressSpace::Local.may_reach(ip("127.0.0.1")));
		assert!(AddressSpace::Local.may_reach(ip("10.0.0.1")));
		assert!(AddressSpace::Local.may_reach(ip("8.8.8.8")));
		assert!(AddressSpace::Loopback.may_reach(ip("127.0.0.1")));
		assert!(AddressSpace::Loopback.may_reach(ip("192.168.1.1")));
	}

	#[test]
	fn lists_the_unreachable_subnets() {
		assert!(AddressSpace::Loopback.unreachable().is_empty());
		assert_eq!(AddressSpace::Local.unreachable(), ["127.0.0.0/8", "::ffff:127.0.0.0/104", "0.0.0.0/8", "::ffff:0.0.0.0/104", "::1/128", "::/128"]);
		let public = AddressSpace::Public.unreachable();
		assert!(public.contains(&"192.168.0.0/16".to_string()));
		assert!(public.contains(&"::ffff:192.168.0.0/112".to_string()));
		assert!(public.contains(&"127.0.0.0/8".to_string()));
	}
}
