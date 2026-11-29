// SilicTS bounded native hostname resolution. Project license not selected.
use std::net::{Ipv4Addr, ToSocketAddrs};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, OnceLock};

pub(super) enum Host {
    Address(Ipv4Addr),
    Name(String),
}

/// Deliberately limited to ASCII DNS hostnames and canonical IPv4 literals.
/// Do not pass arbitrary resolver syntax (scopes, service names, NULs or IDNs).
pub(super) fn host(value: &str) -> Result<Host, String> {
    if value.is_empty() || value.len() > 253 || !value.is_ascii() {
        return Err("Network hostname must contain 1..253 ASCII characters".into());
    }
    if let Ok(address) = value.parse::<Ipv4Addr>() {
        return Ok(Host::Address(address));
    }
    if value.trim_end_matches('.').split('.').all(|label| {
        label.bytes().all(|b| b.is_ascii_digit())
            || label
                .strip_prefix("0x")
                .or_else(|| label.strip_prefix("0X"))
                .is_some_and(|hex| !hex.is_empty() && hex.bytes().all(|b| b.is_ascii_hexdigit()))
    }) {
        return Err("Invalid canonical IPv4 address".into());
    }
    let name = value.strip_suffix('.').unwrap_or(value);
    for label in name.split('.') {
        if label.is_empty()
            || label.len() > 63
            || !label.as_bytes()[0].is_ascii_alphanumeric()
            || !label.as_bytes()[label.len() - 1].is_ascii_alphanumeric()
            || !label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        {
            return Err("Invalid ASCII DNS hostname".into());
        }
    }
    if name.eq_ignore_ascii_case("localhost") {
        Ok(Host::Address(Ipv4Addr::LOCALHOST))
    } else {
        Ok(Host::Name(value.to_owned()))
    }
}

/// Called only from a bounded native worker. OS name resolution may outlive the
/// application's deadline: abandoning its receiver discards the owned result,
/// while the worker continues occupying its global slot until the OS returns.
pub(super) fn resolve(host: Host) -> Result<Ipv4Addr, String> {
    match host {
        Host::Address(address) => Ok(address),
        Host::Name(name) => (name.as_str(), 0)
            .to_socket_addrs()
            .map_err(|error| format!("DNS lookup failed: {error}"))?
            .find_map(|address| match address.ip() {
                std::net::IpAddr::V4(ip) => Some(ip),
                _ => None,
            })
            .ok_or_else(|| "DNS lookup returned no IPv4 address".into()),
    }
}

struct Workers {
    active: AtomicUsize,
    limit: usize,
}

impl Workers {
    fn new(limit: usize) -> Arc<Self> {
        Arc::new(Self {
            active: AtomicUsize::new(0),
            limit,
        })
    }

    fn spawn<T, F>(self: &Arc<Self>, work: F) -> Result<Receiver<Result<T, String>>, String>
    where
        T: Send + 'static,
        F: FnOnce() -> Result<T, String> + Send + 'static,
    {
        self.active
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |count| {
                (count < self.limit).then_some(count + 1)
            })
            .map_err(|_| "Network native worker limit reached")?;
        let workers = Arc::clone(self);
        let (send, receive) = mpsc::sync_channel(1);
        if let Err(error) = std::thread::Builder::new()
            .name("silicts-network".into())
            .spawn(move || {
                struct Permit(Arc<Workers>);
                impl Drop for Permit {
                    fn drop(&mut self) {
                        self.0.active.fetch_sub(1, Ordering::AcqRel);
                    }
                }
                let _permit = Permit(workers);
                let _ = send.send(work());
            })
        {
            self.active.fetch_sub(1, Ordering::AcqRel);
            return Err(format!("Cannot start bounded network operation: {error}"));
        }
        Ok(receive)
    }
}

// Shared by standalone DNS and TCP/TLS connects, across every runtime mount.
// Repeated resets cannot create an unbounded number of OS resolver threads.
pub(super) fn spawn<T, F>(work: F) -> Result<Receiver<Result<T, String>>, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    static WORKERS: OnceLock<Arc<Workers>> = OnceLock::new();
    WORKERS
        .get_or_init(|| Workers::new(super::MAX_CONNECTIONS))
        .spawn(work)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    #[test]
    fn dns_hostnames_reject_resolver_syntax_and_preserve_valid_names() {
        for value in [
            "",
            " ",
            "x\0.test",
            "::1",
            "[::1]",
            "é.test",
            "-a.test",
            "a-.test",
            "a..test",
            "a.test..",
            ".",
            "127.1",
            "01.2.3.4",
            "256.2.3.4",
            "0x7f000001",
            "0X7f.0.0.1",
            "127.0.0.1.",
            "a_test",
        ] {
            assert!(host(value).is_err(), "accepted {value:?}");
        }
        assert!(host(&format!("{}.test", "a".repeat(64))).is_err());
        assert!(host(&format!(
            "{}.{}.{}.{}",
            "a".repeat(63),
            "b".repeat(63),
            "c".repeat(63),
            "d".repeat(63)
        ))
        .is_err());
        for value in ["example.test", "Example-Test.local.", "a"] {
            assert!(matches!(host(value).unwrap(), Host::Name(name) if name == value));
        }
        for value in ["localhost", "LOCALHOST.", "127.0.0.1"] {
            assert_eq!(resolve(host(value).unwrap()).unwrap(), Ipv4Addr::LOCALHOST);
        }
        // Exercise the OS resolver without depending on an external DNS server.
        assert_eq!(
            resolve(Host::Name("localhost".into())).unwrap(),
            Ipv4Addr::LOCALHOST
        );
    }

    #[test]
    fn abandoned_dns_workers_keep_their_slot_and_drop_owned_results() {
        struct ResultDrop(Arc<AtomicUsize>);
        impl Drop for ResultDrop {
            fn drop(&mut self) {
                self.0.fetch_add(1, Ordering::SeqCst);
            }
        }
        let workers = Workers::new(1);
        let released = Arc::new(AtomicUsize::new(0));
        let worker_released = Arc::clone(&released);
        let (resume, waiting) = mpsc::sync_channel(1);
        let receiver = workers
            .spawn(move || {
                waiting.recv().unwrap();
                Ok(ResultDrop(worker_released))
            })
            .unwrap();
        assert!(receiver.recv_timeout(Duration::from_millis(5)).is_err());
        drop(receiver); // timeout, cancellation or reset on the runtime owner
        assert!(workers.spawn(|| Ok(())).is_err());
        resume.send(()).unwrap();
        let until = Instant::now() + Duration::from_secs(2);
        while workers.active.load(Ordering::Acquire) != 0 {
            assert!(Instant::now() < until);
            std::thread::yield_now();
        }
        assert_eq!(released.load(Ordering::SeqCst), 1);
        assert_eq!(
            workers.spawn(|| Ok(17)).unwrap().recv().unwrap().unwrap(),
            17
        );
    }
}
