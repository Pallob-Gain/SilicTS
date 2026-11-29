// SilicTS desktop network service. Project license not yet selected.
// The VM owner polls nonblocking sockets. Only a bounded connect operation may
// run on a worker; it transfers owned socket results and never touches VM data.
use super::{
    http, HTTP_REQUEST, HTTP_SERVER, MAX_CHUNK, MAX_CONNECTIONS, MAX_HEADERS, MAX_LISTENERS,
    TCP_LISTENER, TCP_SOCKET,
};
use crate::native_async::{
    CompletionSender, NativeHandle, OperationId, Outcome, OwnedValue, Request, SendErrorKind,
    StartError,
};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, Shutdown, SocketAddr, SocketAddrV4, TcpListener, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, TryRecvError};
use std::time::{Duration, Instant};

static GENERATION: AtomicUsize = AtomicUsize::new(1);
// Global across mounts: repeatedly resetting cannot accumulate connect workers.
static CONNECT_WORKERS: AtomicUsize = AtomicUsize::new(0);
const MAX_PENDING: usize = 64;
const HEADER_TIMEOUT: Duration = Duration::from_secs(5);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);

struct Incoming {
    stream: TcpStream,
    bytes: Vec<u8>,
    since: Instant,
    head: Option<http::Head>,
    error: Option<(Vec<u8>, usize)>,
}
impl Incoming {
    fn new(stream: TcpStream, bytes: Vec<u8>) -> Self {
        Self {
            stream,
            bytes,
            since: Instant::now(),
            head: None,
            error: None,
        }
    }
    /// At most one bounded read/write per poll; a slow peer cannot monopolize it.
    fn poll(&mut self) -> bool {
        if let Some((bytes, offset)) = &mut self.error {
            if self.since.elapsed() >= HEADER_TIMEOUT {
                return false;
            }
            if *offset != bytes.len() {
                match self.stream.write(&bytes[*offset..]) {
                    Ok(0) => return false,
                    Ok(n) => {
                        *offset += n;
                        if *offset != bytes.len() {
                            return true;
                        }
                    }
                    Err(e) if would_block(&e) => return true,
                    Err(_) => return false,
                }
                let _ = self.stream.shutdown(Shutdown::Write);
            }
            // Drain already queued input after a rejection. Dropping a socket
            // with unread bytes can send RST and discard our error response.
            let mut discard = [0; MAX_CHUNK];
            return matches!(self.stream.read(&mut discard), Ok(n) if n != 0);
        }
        if self.since.elapsed() >= HEADER_TIMEOUT {
            return false;
        }
        if self.head.is_some() {
            return true;
        }
        if let Some(end) = head_end(&self.bytes) {
            return self.parse(end);
        }
        let remaining = MAX_HEADERS.saturating_sub(self.bytes.len());
        if remaining == 0 {
            self.fail(431);
            return true;
        }
        let mut bytes = [0u8; MAX_CHUNK];
        match self.stream.read(&mut bytes[..remaining.min(MAX_CHUNK)]) {
            Ok(0) => return false,
            Ok(n) => self.bytes.extend_from_slice(&bytes[..n]),
            Err(e) if would_block(&e) => return true,
            Err(_) => return false,
        }
        if let Some(end) = head_end(&self.bytes) {
            self.parse(end)
        } else if self.bytes.len() == MAX_HEADERS {
            self.fail(431);
            true
        } else {
            true
        }
    }
    fn parse(&mut self, end: usize) -> bool {
        match http::parse_head(&self.bytes[..end]) {
            Ok(head) => {
                self.bytes.drain(..end);
                self.head = Some(head);
            }
            Err(status) => self.fail(status),
        }
        true
    }
    fn fail(&mut self, status: u16) {
        self.bytes.clear();
        let reply = format!(
            "HTTP/1.1 {status} {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            reason(status)
        );
        self.error = Some((reply.into_bytes(), 0));
    }
}

struct Response {
    started: bool,
    chunked: bool,
    expected: Option<usize>,
    written: usize,
    suppress: bool,
}
impl Default for Response {
    fn default() -> Self {
        Self {
            started: false,
            chunked: false,
            expected: None,
            written: 0,
            suppress: false,
        }
    }
}
struct HttpRequest {
    stream: TcpStream,
    server: u64,
    head: http::Head,
    bytes: Vec<u8>,
    remaining: usize,
    response: Response,
    since: Instant,
}
enum Resource {
    Listener(TcpListener),
    Socket(TcpStream),
    Server {
        listener: TcpListener,
        incoming: Vec<Incoming>,
    },
    Request(HttpRequest),
}
impl Resource {
    fn kind(&self) -> u8 {
        match self {
            Self::Listener(_) => TCP_LISTENER,
            Self::Socket(_) => TCP_SOCKET,
            Self::Server { .. } => HTTP_SERVER,
            Self::Request(_) => HTTP_REQUEST,
        }
    }
}

enum AfterWrite {
    Count(usize),
    Started,
    Finished,
}
enum Action {
    Ready(Outcome),
    Connect(Receiver<Result<TcpStream, String>>),
    Accept(NativeHandle),
    Next(NativeHandle),
    Read {
        handle: NativeHandle,
        max: usize,
        http: bool,
    },
    Write {
        handle: NativeHandle,
        bytes: Vec<u8>,
        offset: usize,
        after: AfterWrite,
    },
    WifiWait,
}
impl Action {
    // Preserve read ordering and write ordering independently. Serializing both
    // directions together would deadlock a protocol that awaits input while it
    // sends the message needed to elicit that input.
    fn lane(&self) -> Option<(u64, u8)> {
        self.handle().map(|h| {
            (
                h.id,
                match self {
                    Self::Read { .. } => 1,
                    Self::Write { .. } => 2,
                    _ => 0,
                },
            )
        })
    }
    fn handle(&self) -> Option<NativeHandle> {
        match self {
            Self::Accept(h)
            | Self::Next(h)
            | Self::Read { handle: h, .. }
            | Self::Write { handle: h, .. } => Some(*h),
            _ => None,
        }
    }
    fn bytes(&self) -> usize {
        match self {
            Self::Ready(Outcome::Resolved(OwnedValue::Buffer(b))) => b.len(),
            Self::Ready(Outcome::Resolved(OwnedValue::String(s))) => s.len(),
            Self::Write { bytes, .. } => bytes.len(),
            _ => 0,
        }
    }
}
struct Pending {
    id: OperationId,
    sender: CompletionSender,
    action: Action,
    deadline: Option<Instant>,
}

/// Bounded desktop provider owned by one runtime. This deliberately simulates
/// Wi-Fi status; it does not reconfigure the computer's wireless interfaces.
pub struct Service {
    generation: u64,
    next_id: u64,
    resources: BTreeMap<u64, Resource>,
    pending: Vec<Pending>,
    wifi: String,
    wifi_events: VecDeque<String>,
}
impl Default for Service {
    fn default() -> Self {
        Self {
            generation: GENERATION.fetch_add(1, Ordering::Relaxed) as u64,
            next_id: 1,
            resources: BTreeMap::new(),
            pending: Vec::new(),
            wifi: String::new(),
            wifi_events: VecDeque::new(),
        }
    }
}
impl Drop for Service {
    fn drop(&mut self) {
        self.shutdown();
    }
}

impl Service {
    pub fn start(&mut self, request: Request, sender: CompletionSender) -> Result<(), StartError> {
        if self.pending.len() >= MAX_PENDING {
            return Err(StartError::Rejected(
                "Network pending-operation limit reached".into(),
            ));
        }
        let (action, deadline) = self
            .prepare(request.operation, request.arguments)
            .map_err(StartError::Rejected)?;
        self.pending.push(Pending {
            id: request.id,
            sender,
            action,
            deadline,
        });
        Ok(())
    }
    pub fn cancel(&mut self, id: OperationId) {
        if let Some(index) = self.pending.iter().position(|p| p.id == id) {
            let pending = self.pending.remove(index);
            if let Action::Ready(Outcome::Resolved(OwnedValue::Handle(handle))) = pending.action {
                self.close(handle.id);
            }
            // Closing a partially written stream prevents another operation
            // from accidentally treating a cancelled prefix as a full message.
            else if let Action::Write { handle, .. } = pending.action {
                self.close(handle.id);
            }
        }
    }
    pub fn shutdown(&mut self) {
        self.pending.clear();
        self.resources.clear();
        self.wifi_events.clear();
        self.wifi = String::new();
        self.generation = GENERATION.fetch_add(1, Ordering::Relaxed) as u64;
    }
    pub fn storage_bytes(&self) -> usize {
        self.pending
            .iter()
            .map(|p| p.action.bytes() + std::mem::size_of::<Pending>())
            .sum::<usize>()
            + self
                .resources
                .values()
                .map(|r| match r {
                    Resource::Server { incoming, .. } => incoming
                        .iter()
                        .map(|c| {
                            c.bytes.capacity() + c.error.as_ref().map_or(0, |v| v.0.capacity())
                        })
                        .sum(),
                    Resource::Request(r) => {
                        r.bytes.capacity()
                            + r.head.method.len()
                            + r.head.path.len()
                            + r.head
                                .headers
                                .iter()
                                .map(|(key, value)| key.len() + value.len())
                                .sum::<usize>()
                    }
                    _ => 0,
                })
                .sum::<usize>()
            + self.wifi.len()
            + self.wifi_events.iter().map(String::len).sum::<usize>()
    }
    pub fn poll(&mut self) {
        self.poll_servers();
        let mut pending = std::mem::take(&mut self.pending);
        let mut blocked = BTreeSet::new();
        for mut operation in pending.drain(..) {
            let handle = operation.action.handle();
            let lane = operation.action.lane();
            let expired = operation.deadline.is_some_and(|d| Instant::now() >= d);
            let outcome = if expired {
                if matches!(operation.action, Action::WifiWait) {
                    Some(Outcome::Resolved(OwnedValue::String(String::new())))
                } else {
                    if matches!(
                        operation.action,
                        Action::Write { .. } | Action::Read { http: true, .. }
                    ) {
                        if let Some(h) = handle {
                            self.close(h.id);
                        }
                    }
                    Some(Outcome::Rejected("Network operation timed out".into()))
                }
            } else if lane.is_some_and(|key| blocked.contains(&key)) {
                None
            } else {
                self.step(&mut operation.action)
            };
            if let Some(outcome) = outcome {
                let minted = match &outcome {
                    Outcome::Resolved(OwnedValue::Handle(h)) => Some(*h),
                    _ => None,
                };
                if let Err(error) = operation.sender.complete(outcome) {
                    if error.kind == SendErrorKind::Full {
                        operation.action = Action::Ready(error.outcome);
                        operation.deadline = None;
                        self.pending.push(operation);
                    } else if let Some(handle) = minted {
                        self.close(handle.id);
                    }
                }
            } else {
                if let Some(key) = lane {
                    blocked.insert(key);
                }
                self.pending.push(operation);
            }
        }
    }

    fn token(&self, id: u64, kind: u8) -> NativeHandle {
        NativeHandle {
            kind,
            id,
            generation: self.generation,
        }
    }
    fn insert(&mut self, resource: Resource) -> NativeHandle {
        let id = self.next_id;
        self.next_id += 1;
        let handle = self.token(id, resource.kind());
        self.resources.insert(id, resource);
        handle
    }
    fn check(&self, h: NativeHandle, kinds: &[u8]) -> Result<(), String> {
        if h.generation != self.generation
            || !kinds.contains(&h.kind)
            || self.resources.get(&h.id).is_none_or(|r| r.kind() != h.kind)
        {
            Err("Stale, closed, or incorrect network handle".into())
        } else {
            Ok(())
        }
    }
    fn connections(&self) -> usize {
        self.resources
            .values()
            .map(|r| match r {
                Resource::Socket(_) | Resource::Request(_) => 1,
                Resource::Server { incoming, .. } => incoming.len(),
                _ => 0,
            })
            .sum::<usize>()
            + self
                .pending
                .iter()
                .filter(|p| matches!(p.action, Action::Connect(_)))
                .count()
    }
    fn close(&mut self, id: u64) {
        if matches!(self.resources.get(&id), Some(Resource::Server { .. })) {
            self.resources
                .retain(|_, resource| !matches!(resource, Resource::Request(r) if r.server == id));
        }
        if let Some(Resource::Socket(s)) = self.resources.remove(&id) {
            let _ = s.shutdown(Shutdown::Both);
        }
    }
    fn prepare(
        &mut self,
        name: &str,
        args: Vec<OwnedValue>,
    ) -> Result<(Action, Option<Instant>), String> {
        let ready = |value| Ok((Action::Ready(Outcome::Resolved(value)), None));
        match name {
            "silicts.wifi.start" => {
                let config = http::parse_object(text(&args, 0)?)?;
                for key in config.keys() {
                    if ![
                        "mode",
                        "ssid",
                        "password",
                        "channel",
                        "maxClients",
                        "timeoutMs",
                        "powerSave",
                    ]
                    .contains(&key.as_str())
                    {
                        return Err(format!("Unknown Wi-Fi option {key}"));
                    }
                }
                let str_option = |key: &str, default: &str| -> Result<String, String> {
                    match config.get(key) {
                        None => Ok(default.into()),
                        Some(http::Scalar::Text(s)) => Ok(s.clone()),
                        _ => Err(format!("Wi-Fi {key} must be a string")),
                    }
                };
                let mode = str_option("mode", "ap")?;
                if !matches!(mode.as_str(), "ap" | "station") {
                    return Err("Wi-Fi mode must be ap or station".into());
                }
                if mode != "station" && config.contains_key("powerSave") {
                    return Err("Wi-Fi powerSave is only supported in station mode".into());
                }
                // Match firmware validation without changing host radio settings.
                let power_save = str_option("powerSave", "minimum")?;
                if !matches!(power_save.as_str(), "none" | "minimum") {
                    return Err("Wi-Fi powerSave must be none or minimum".into());
                }
                let ssid = str_option("ssid", "SilicTS")?;
                let password = str_option("password", "")?;
                if ssid.is_empty() || ssid.len() > 32 || ssid.contains('\0') {
                    return Err("Wi-Fi SSID requires 1..32 bytes".into());
                }
                if !password.is_empty() && !(8..=63).contains(&password.len())
                    || password.contains('\0')
                {
                    return Err(
                        "Wi-Fi password requires 8..63 bytes or empty for an open network".into(),
                    );
                }
                for (key, max) in [
                    ("channel", 13.0),
                    ("maxClients", 8.0),
                    ("timeoutMs", 60000.0),
                ] {
                    if let Some(value) = config.get(key) {
                        if !matches!(value, http::Scalar::Number(n) if *n >= 1.0 && *n <= max && n.fract() == 0.0)
                        {
                            return Err(format!("Invalid Wi-Fi {key}"));
                        }
                    }
                }
                self.wifi = wifi_status("connected", &mode, &ssid);
                self.event();
                ready(OwnedValue::String(self.wifi.clone()))
            }
            "silicts.wifi.stop" => {
                self.wifi = wifi_status("stopped", "ap", "");
                self.event();
                ready(OwnedValue::Null)
            }
            "silicts.net.info" => ready(OwnedValue::String(if self.wifi.is_empty() {
                wifi_status("stopped", "ap", "")
            } else {
                self.wifi.clone()
            })),
            "silicts.wifi.wait" => Ok((Action::WifiWait, deadline(number(&args, 0, 0, 60000)?))),
            "silicts.tcp.listen" | "silicts.http.listen" => {
                let count = self
                    .resources
                    .values()
                    .filter(|r| matches!(r, Resource::Listener(_) | Resource::Server { .. }))
                    .count();
                if count >= MAX_LISTENERS {
                    return Err("Network listener limit reached".into());
                }
                let addr = address(text(&args, 0)?, number(&args, 1, 0, 65535)? as u16)?;
                let listener = TcpListener::bind(addr).map_err(io_error)?;
                listener.set_nonblocking(true).map_err(io_error)?;
                let resource = if name == "silicts.tcp.listen" {
                    Resource::Listener(listener)
                } else {
                    Resource::Server {
                        listener,
                        incoming: Vec::new(),
                    }
                };
                ready(OwnedValue::Handle(self.insert(resource)))
            }
            "silicts.tcp.connect" => {
                if self.connections() >= MAX_CONNECTIONS {
                    return Err("Network connection limit reached".into());
                }
                let addr = address(text(&args, 0)?, number(&args, 1, 1, 65535)? as u16)?;
                let timeout = number(&args, 2, 0, 60000)?;
                let timeout = Duration::from_millis(if timeout == 0 {
                    5000
                } else {
                    timeout.min(5000)
                });
                if CONNECT_WORKERS
                    .fetch_update(Ordering::AcqRel, Ordering::Acquire, |v| {
                        (v < MAX_CONNECTIONS).then_some(v + 1)
                    })
                    .is_err()
                {
                    return Err("Network connect worker limit reached".into());
                }
                let (send, receive) = mpsc::sync_channel(1);
                if let Err(error) = std::thread::Builder::new()
                    .name("silicts-connect".into())
                    .spawn(move || {
                        struct Guard;
                        impl Drop for Guard {
                            fn drop(&mut self) {
                                CONNECT_WORKERS.fetch_sub(1, Ordering::AcqRel);
                            }
                        }
                        let _guard = Guard;
                        let result = TcpStream::connect_timeout(&addr, timeout)
                            .and_then(|s| {
                                s.set_nonblocking(true)?;
                                s.set_nodelay(true)?;
                                Ok(s)
                            })
                            .map_err(io_error);
                        let _ = send.send(result);
                    })
                {
                    CONNECT_WORKERS.fetch_sub(1, Ordering::AcqRel);
                    return Err(format!("Cannot start bounded connect operation: {error}"));
                }
                Ok((Action::Connect(receive), Some(Instant::now() + timeout)))
            }
            "silicts.tcp.accept" | "silicts.http.next" => {
                let h = handle(&args, 0)?;
                self.check(
                    h,
                    &[if name == "silicts.tcp.accept" {
                        TCP_LISTENER
                    } else {
                        HTTP_SERVER
                    }],
                )?;
                let action = if h.kind == TCP_LISTENER {
                    Action::Accept(h)
                } else {
                    Action::Next(h)
                };
                Ok((action, deadline(number(&args, 1, 0, 60000)?)))
            }
            "silicts.tcp.read" | "silicts.http.body" => {
                let h = handle(&args, 0)?;
                let is_http = name == "silicts.http.body";
                self.check(h, &[if is_http { HTTP_REQUEST } else { TCP_SOCKET }])?;
                Ok((
                    Action::Read {
                        handle: h,
                        max: number(&args, 1, 1, MAX_CHUNK as u64)? as usize,
                        http: is_http,
                    },
                    deadline(number(&args, 2, 0, 60000)?),
                ))
            }
            "silicts.tcp.write" | "silicts.http.write" => {
                let h = handle(&args, 0)?;
                self.check(
                    h,
                    &[if name == "silicts.http.write" {
                        HTTP_REQUEST
                    } else {
                        TCP_SOCKET
                    }],
                )?;
                let OwnedValue::Buffer(bytes) = args.get(1).ok_or("Missing bytes")? else {
                    return Err("Expected bytes".into());
                };
                if bytes.len() > MAX_CHUNK {
                    return Err("Network write exceeds 4096-byte chunk limit".into());
                }
                let len = bytes.len();
                let timeout = deadline(number(&args, 2, 0, 60000)?);
                let mut wire = bytes.clone();
                if let Some(Resource::Request(r)) = self.resources.get_mut(&h.id) {
                    if !r.response.started {
                        return Err("HTTP response headers have not started".into());
                    }
                    if r.response
                        .expected
                        .is_some_and(|n| r.response.written + len > n)
                        && !r.response.suppress
                    {
                        return Err("HTTP response exceeds Content-Length".into());
                    }
                    r.response.written += len;
                    if r.response.suppress {
                        wire.clear();
                    } else if r.response.chunked && len != 0 {
                        wire = format!("{len:x}\r\n").into_bytes();
                        wire.extend_from_slice(bytes);
                        wire.extend_from_slice(b"\r\n");
                    }
                }
                Ok((
                    Action::Write {
                        handle: h,
                        bytes: wire,
                        offset: 0,
                        after: AfterWrite::Count(len),
                    },
                    timeout,
                ))
            }
            "silicts.tcp.close" | "silicts.http.close" => {
                let h = handle(&args, 0)?;
                self.check(
                    h,
                    if name == "silicts.tcp.close" {
                        &[TCP_LISTENER, TCP_SOCKET]
                    } else {
                        &[HTTP_SERVER, HTTP_REQUEST]
                    },
                )?;
                self.close(h.id);
                ready(OwnedValue::Null)
            }
            "silicts.tcp.info" | "silicts.http.info" => {
                let h = handle(&args, 0)?;
                self.check(
                    h,
                    if name == "silicts.tcp.info" {
                        &[TCP_LISTENER, TCP_SOCKET]
                    } else {
                        &[HTTP_SERVER, HTTP_REQUEST]
                    },
                )?;
                let info = match &self.resources[&h.id] {
                    Resource::Request(r) => r.head.json(),
                    Resource::Listener(l) | Resource::Server { listener: l, .. } => {
                        address_json(l.local_addr().map_err(io_error)?, None)
                    }
                    Resource::Socket(s) => address_json(
                        s.local_addr().map_err(io_error)?,
                        Some(s.peer_addr().map_err(io_error)?),
                    ),
                };
                ready(OwnedValue::String(info))
            }
            "silicts.http.respondStart" => {
                let h = handle(&args, 0)?;
                self.check(h, &[HTTP_REQUEST])?;
                let status = number(&args, 1, 200, 599)? as u16;
                let config = http::parse_object(text(&args, 2)?)?;
                let Some(Resource::Request(r)) = self.resources.get_mut(&h.id) else {
                    unreachable!()
                };
                if r.response.started {
                    return Err("HTTP response already started".into());
                }
                let mut headers = BTreeMap::new();
                for (name, value) in config {
                    let http::Scalar::Text(value) = value else {
                        return Err("HTTP response header values must be strings".into());
                    };
                    if !http::token(&name) || value.bytes().any(|b| b < 32 || b == 127) {
                        return Err("Invalid HTTP response header".into());
                    }
                    let name = name.to_ascii_lowercase();
                    if matches!(
                        name.as_str(),
                        "connection" | "transfer-encoding" | "trailer" | "upgrade"
                    ) {
                        return Err(format!("HTTP {name} is controlled by the server"));
                    }
                    if headers.insert(name, value).is_some() {
                        return Err("Duplicate HTTP response header".into());
                    }
                }
                let expected = headers
                    .get("content-length")
                    .map(|s| http::decimal(s).ok_or("Invalid response Content-Length"))
                    .transpose()?;
                if status == 204 && expected.is_some() {
                    return Err("HTTP 204 forbids Content-Length".into());
                }
                if status == 205 && expected.is_some_and(|v| v != 0) {
                    return Err("HTTP 205 requires zero response length".into());
                }
                let suppress = r.head.method == "HEAD" || matches!(status, 204 | 205 | 304);
                let chunked = expected.is_none() && !suppress && r.head.http11;
                if expected.is_none() && !suppress && !r.head.http11 {
                    r.head.keep_alive = false;
                }
                let mut wire = format!("HTTP/1.1 {status} {}\r\n", reason(status));
                for (key, value) in headers {
                    wire.push_str(&key);
                    wire.push_str(": ");
                    wire.push_str(&value);
                    wire.push_str("\r\n");
                }
                if chunked {
                    wire.push_str("Transfer-Encoding: chunked\r\n");
                }
                // HEAD/304 may describe a representation, but its length is
                // unknown here. Omitting Content-Length is correct; inventing
                // zero would misdescribe a GET response. 204 forbids the field.
                if status == 205 && expected.is_none() {
                    wire.push_str("Content-Length: 0\r\n");
                }
                // Unread bodies cannot be recycled safely after the response.
                if r.remaining != 0 {
                    r.head.keep_alive = false;
                }
                wire.push_str(if r.head.keep_alive {
                    "Connection: keep-alive\r\n\r\n"
                } else {
                    "Connection: close\r\n\r\n"
                });
                if wire.len() > MAX_HEADERS {
                    return Err("HTTP response headers exceed 4096 bytes".into());
                }
                r.response = Response {
                    started: true,
                    chunked,
                    expected,
                    written: 0,
                    suppress,
                };
                Ok((
                    Action::Write {
                        handle: h,
                        bytes: wire.into_bytes(),
                        offset: 0,
                        after: AfterWrite::Started,
                    },
                    Some(Instant::now() + WRITE_TIMEOUT),
                ))
            }
            "silicts.http.finish" => {
                let h = handle(&args, 0)?;
                self.check(h, &[HTTP_REQUEST])?;
                let Some(Resource::Request(r)) = self.resources.get(&h.id) else {
                    unreachable!()
                };
                if !r.response.started {
                    return Err("HTTP response headers have not started".into());
                }
                if !r.response.suppress
                    && r.response.expected.is_some_and(|n| n != r.response.written)
                {
                    self.close(h.id);
                    return Err("HTTP response does not match Content-Length".into());
                }
                let bytes = if r.response.chunked {
                    b"0\r\n\r\n".to_vec()
                } else {
                    Vec::new()
                };
                Ok((
                    Action::Write {
                        handle: h,
                        bytes,
                        offset: 0,
                        after: AfterWrite::Finished,
                    },
                    Some(Instant::now() + WRITE_TIMEOUT),
                ))
            }
            _ => Err(format!("Unknown network operation {name}")),
        }
    }

    fn event(&mut self) {
        if self.wifi_events.len() == 8 {
            self.wifi_events.pop_front();
        }
        self.wifi_events.push_back(self.wifi.clone());
    }
    fn poll_servers(&mut self) {
        let stale: Vec<_> = self
            .resources
            .iter()
            .filter_map(|(id, r)| {
                matches!(r, Resource::Request(r) if r.since.elapsed() > REQUEST_TIMEOUT)
                    .then_some(*id)
            })
            .collect();
        for id in stale {
            self.close(id);
        }
        let mut available = MAX_CONNECTIONS.saturating_sub(self.connections());
        for resource in self.resources.values_mut() {
            if let Resource::Server { listener, incoming } = resource {
                // Accept at most one per listener per tick; account globally.
                if available != 0 {
                    if let Ok((stream, _)) = listener.accept() {
                        if stream.set_nonblocking(true).is_ok() && stream.set_nodelay(true).is_ok()
                        {
                            incoming.push(Incoming::new(stream, Vec::new()));
                            available -= 1;
                        }
                    }
                }
                incoming.retain_mut(Incoming::poll);
            }
        }
    }
    fn step(&mut self, action: &mut Action) -> Option<Outcome> {
        if let Some(h) = action.handle() {
            if let Err(error) = self.check(h, &[h.kind]) {
                return Some(Outcome::Rejected(error));
            }
        }
        let result: Result<Option<OwnedValue>, String> = match action {
            Action::Ready(_) => {
                let Action::Ready(outcome) = std::mem::replace(action, Action::WifiWait) else {
                    unreachable!()
                };
                return Some(outcome);
            }
            Action::WifiWait => Ok(self.wifi_events.pop_front().map(OwnedValue::String)),
            Action::Connect(receive) => match receive.try_recv() {
                Ok(Ok(stream)) => {
                    if self.connections() >= MAX_CONNECTIONS {
                        Err("Network connection limit reached".into())
                    } else {
                        Ok(Some(OwnedValue::Handle(
                            self.insert(Resource::Socket(stream)),
                        )))
                    }
                }
                Ok(Err(e)) => Err(e),
                Err(TryRecvError::Empty) => Ok(None),
                Err(TryRecvError::Disconnected) => Err("Connect worker stopped".into()),
            },
            Action::Accept(h) => {
                if self.connections() >= MAX_CONNECTIONS {
                    Err("Network connection limit reached".into())
                } else {
                    let Some(Resource::Listener(listener)) = self.resources.get(&h.id) else {
                        unreachable!()
                    };
                    match listener.accept() {
                        Ok((stream, _)) => match stream
                            .set_nonblocking(true)
                            .and_then(|_| stream.set_nodelay(true))
                        {
                            Ok(()) => Ok(Some(OwnedValue::Handle(
                                self.insert(Resource::Socket(stream)),
                            ))),
                            Err(e) => Err(io_error(e)),
                        },
                        Err(e) if would_block(&e) => Ok(None),
                        Err(e) => Err(io_error(e)),
                    }
                }
            }
            Action::Next(h) => {
                let Some(Resource::Server { incoming, .. }) = self.resources.get_mut(&h.id) else {
                    unreachable!()
                };
                if let Some(index) = incoming.iter().position(|c| c.head.is_some()) {
                    let mut conn = incoming.remove(index);
                    let head = conn.head.take().unwrap();
                    let remaining = head.length;
                    let request = HttpRequest {
                        stream: conn.stream,
                        server: h.id,
                        head,
                        bytes: conn.bytes,
                        remaining,
                        response: Response::default(),
                        since: Instant::now(),
                    };
                    Ok(Some(OwnedValue::Handle(
                        self.insert(Resource::Request(request)),
                    )))
                } else {
                    Ok(None)
                }
            }
            Action::Read {
                handle,
                max,
                http: is_http,
            } => {
                let mut out = vec![0u8; *max];
                let read = match self.resources.get_mut(&handle.id).unwrap() {
                    Resource::Socket(stream) => stream.read(&mut out),
                    Resource::Request(r) => {
                        let length = (*max).min(r.remaining);
                        out.resize(length, 0);
                        if length == 0 {
                            Ok(0)
                        } else if !r.bytes.is_empty() {
                            let n = length.min(r.bytes.len());
                            out[..n].copy_from_slice(&r.bytes[..n]);
                            r.bytes.drain(..n);
                            r.remaining -= n;
                            Ok(n)
                        } else {
                            match r.stream.read(&mut out) {
                                Ok(0) => Err(io::Error::new(
                                    io::ErrorKind::UnexpectedEof,
                                    "HTTP body ended before Content-Length",
                                )),
                                Ok(n) => {
                                    r.remaining -= n;
                                    Ok(n)
                                }
                                Err(e) => Err(e),
                            }
                        }
                    }
                    _ => unreachable!(),
                };
                match read {
                    Ok(n) => {
                        out.truncate(n);
                        Ok(Some(OwnedValue::Buffer(out)))
                    }
                    Err(e) if would_block(&e) => Ok(None),
                    Err(e) => {
                        if *is_http {
                            self.close(handle.id);
                        }
                        Err(io_error(e))
                    }
                }
            }
            Action::Write {
                handle,
                bytes,
                offset,
                after,
            } => {
                let stream = match self.resources.get_mut(&handle.id).unwrap() {
                    Resource::Socket(s) => s,
                    Resource::Request(r) => &mut r.stream,
                    _ => unreachable!(),
                };
                let sent = if *offset == bytes.len() {
                    Ok(0)
                } else {
                    stream.write(&bytes[*offset..])
                };
                match sent {
                    Ok(0) if *offset != bytes.len() => {
                        self.close(handle.id);
                        Err("Network socket closed during write".into())
                    }
                    Ok(n) => {
                        *offset += n;
                        if *offset != bytes.len() {
                            Ok(None)
                        } else {
                            let value = match after {
                                AfterWrite::Count(n) => OwnedValue::Number(*n as f64),
                                AfterWrite::Started => OwnedValue::Null,
                                AfterWrite::Finished => {
                                    self.finish(handle.id);
                                    OwnedValue::Null
                                }
                            };
                            Ok(Some(value))
                        }
                    }
                    Err(e) if would_block(&e) => Ok(None),
                    Err(e) => {
                        self.close(handle.id);
                        Err(io_error(e))
                    }
                }
            }
        };
        match result {
            Ok(Some(value)) => Some(Outcome::Resolved(value)),
            Ok(None) => None,
            Err(error) => Some(Outcome::Rejected(error)),
        }
    }
    fn finish(&mut self, id: u64) {
        if let Some(Resource::Request(request)) = self.resources.remove(&id) {
            if request.head.keep_alive && request.remaining == 0 {
                if let Some(Resource::Server { incoming, .. }) =
                    self.resources.get_mut(&request.server)
                {
                    incoming.push(Incoming::new(request.stream, request.bytes));
                }
            } else if let Some(Resource::Server { incoming, .. }) =
                self.resources.get_mut(&request.server)
            {
                let _ = request.stream.shutdown(Shutdown::Write);
                let mut closing = Incoming::new(request.stream, Vec::new());
                closing.error = Some((Vec::new(), 0));
                incoming.push(closing);
            }
        }
    }
}

fn head_end(bytes: &[u8]) -> Option<usize> {
    bytes
        .windows(4)
        .position(|s| s == b"\r\n\r\n")
        .map(|p| p + 4)
}
fn would_block(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
    )
}
fn io_error(error: io::Error) -> String {
    format!("Network I/O: {error}")
}
fn deadline(ms: u64) -> Option<Instant> {
    (ms != 0).then(|| Instant::now() + Duration::from_millis(ms))
}
fn text(args: &[OwnedValue], index: usize) -> Result<&str, String> {
    match args.get(index) {
        Some(OwnedValue::String(s)) => Ok(s),
        _ => Err("Expected native string argument".into()),
    }
}
fn handle(args: &[OwnedValue], index: usize) -> Result<NativeHandle, String> {
    match args.get(index) {
        Some(OwnedValue::Handle(h)) => Ok(*h),
        _ => Err("Expected opaque network handle".into()),
    }
}
fn number(args: &[OwnedValue], index: usize, min: u64, max: u64) -> Result<u64, String> {
    match args.get(index) {
        Some(OwnedValue::Number(n))
            if n.is_finite() && n.fract() == 0.0 && *n >= min as f64 && *n <= max as f64 =>
        {
            Ok(*n as u64)
        }
        _ => Err(format!(
            "Native numeric argument must be an integer in {min}..{max}"
        )),
    }
}
fn address(host: &str, port: u16) -> Result<SocketAddr, String> {
    let ip = if host == "localhost" {
        Ipv4Addr::LOCALHOST
    } else {
        host.parse::<Ipv4Addr>().map_err(|_| {
            "This milestone requires an IPv4 address (or localhost); DNS is not implemented"
        })?
    };
    Ok(SocketAddr::V4(SocketAddrV4::new(ip, port)))
}
fn address_json(addr: SocketAddr, peer: Option<SocketAddr>) -> String {
    let mut out = format!("{{\"address\":\"{}\",\"port\":{}", addr.ip(), addr.port());
    if let Some(peer) = peer {
        out.push_str(&format!(
            ",\"remoteAddress\":\"{}\",\"remotePort\":{}",
            peer.ip(),
            peer.port()
        ));
    }
    out.push('}');
    out
}
fn wifi_status(state: &str, mode: &str, ssid: &str) -> String {
    let mut out = format!("{{\"state\":\"{state}\",\"connected\":{},\"mode\":\"{mode}\",\"address\":\"127.0.0.1\",\"simulated\":true,\"ssid\":", state == "connected");
    http::quote(&mut out, ssid);
    out.push('}');
    out
}
fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        201 => "Created",
        204 => "No Content",
        301 => "Moved Permanently",
        302 => "Found",
        304 => "Not Modified",
        400 => "Bad Request",
        404 => "Not Found",
        405 => "Method Not Allowed",
        408 => "Request Timeout",
        413 => "Content Too Large",
        414 => "URI Too Long",
        417 => "Expectation Failed",
        431 => "Request Header Fields Too Large",
        500 => "Internal Server Error",
        501 => "Not Implemented",
        503 => "Service Unavailable",
        _ => "Response",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bridge_rejects_numeric_capability_before_calling_provider() {
        let binding = super::super::BINDINGS
            .iter()
            .find(|b| b.name == "silicts.tcp.close")
            .unwrap();
        let mut native = crate::NativeState::default();
        let fabricated = crate::Value::Number(1.0);
        let error = crate::native_async::start(binding, &[&fabricated], &mut native).unwrap_err();
        assert!(error.contains("argument type mismatch"));
        assert!(!native.native_async.pending());
        assert!(native.network.resources.is_empty());
    }
    fn string(value: &str) -> OwnedValue {
        OwnedValue::String(value.into())
    }
    fn num(value: usize) -> OwnedValue {
        OwnedValue::Number(value as f64)
    }
    fn h(value: NativeHandle) -> OwnedValue {
        OwnedValue::Handle(value)
    }
    fn run(service: &mut Service, name: &str, args: Vec<OwnedValue>) -> OwnedValue {
        let (mut action, deadline) = service.prepare(name, args).unwrap();
        let until = Instant::now() + Duration::from_secs(2);
        loop {
            service.poll_servers();
            if let Some(outcome) = service.step(&mut action) {
                return match outcome {
                    Outcome::Resolved(value) => value,
                    _ => panic!("{name}: {outcome:?}"),
                };
            }
            assert!(
                Instant::now() < until && deadline.is_none_or(|d| Instant::now() < d),
                "{name} timed out"
            );
            std::thread::sleep(Duration::from_millis(1));
        }
    }
    fn token(value: OwnedValue) -> NativeHandle {
        let OwnedValue::Handle(h) = value else {
            panic!("Expected handle")
        };
        h
    }
    fn listener(service: &mut Service, http: bool) -> (NativeHandle, SocketAddr) {
        let handle = token(run(
            service,
            if http {
                "silicts.http.listen"
            } else {
                "silicts.tcp.listen"
            },
            vec![string("127.0.0.1"), num(0)],
        ));
        let addr = match &service.resources[&handle.id] {
            Resource::Listener(l) | Resource::Server { listener: l, .. } => l.local_addr().unwrap(),
            _ => panic!(),
        };
        (handle, addr)
    }
    fn connect(addr: SocketAddr) -> TcpStream {
        let stream = TcpStream::connect(addr).unwrap();
        stream.set_nonblocking(true).unwrap();
        stream.set_nodelay(true).unwrap();
        stream
    }
    fn receive(service: &mut Service, client: &mut TcpStream, suffix: &[u8]) -> Vec<u8> {
        let until = Instant::now() + Duration::from_secs(2);
        let mut received = Vec::new();
        loop {
            service.poll_servers();
            let mut bytes = [0u8; 4096];
            match client.read(&mut bytes) {
                Ok(0) => return received,
                Ok(n) => {
                    received.extend_from_slice(&bytes[..n]);
                    if received.ends_with(suffix) {
                        return received;
                    }
                }
                Err(e) if would_block(&e) => (),
                Err(e) => panic!("{e}"),
            }
            assert!(
                Instant::now() < until,
                "read timed out: {}",
                String::from_utf8_lossy(&received)
            );
            std::thread::sleep(Duration::from_millis(1));
        }
    }
    fn response(service: &mut Service, request: NativeHandle, bytes: &[u8]) {
        run(
            service,
            "silicts.http.respondStart",
            vec![
                h(request),
                num(200),
                string("{\"Content-Type\":\"text/plain\"}"),
            ],
        );
        run(
            service,
            "silicts.http.write",
            vec![h(request), OwnedValue::Buffer(bytes.to_vec()), num(1000)],
        );
        run(service, "silicts.http.finish", vec![h(request)]);
    }

    #[test]
    fn tcp_loopback_owned_bytes_eof_and_generation_validation() {
        let mut service = Service::default();
        let (listener, addr) = listener(&mut service, false);
        let OwnedValue::String(info) = run(&mut service, "silicts.tcp.info", vec![h(listener)])
        else {
            panic!()
        };
        assert!(info.contains(&format!("\"port\":{}", addr.port())));
        let mut peer = connect(addr);
        let socket = token(run(
            &mut service,
            "silicts.tcp.accept",
            vec![h(listener), num(1000)],
        ));
        peer.write_all(b"hello").unwrap();
        assert_eq!(
            run(
                &mut service,
                "silicts.tcp.read",
                vec![h(socket), num(3), num(1000)]
            ),
            OwnedValue::Buffer(b"hel".to_vec())
        );
        assert_eq!(
            run(
                &mut service,
                "silicts.tcp.read",
                vec![h(socket), num(3), num(1000)]
            ),
            OwnedValue::Buffer(b"lo".to_vec())
        );
        assert_eq!(
            run(
                &mut service,
                "silicts.tcp.write",
                vec![h(socket), OwnedValue::Buffer(b"world".to_vec()), num(1000)]
            ),
            num(5)
        );
        assert_eq!(receive(&mut service, &mut peer, b"world"), b"world");
        peer.shutdown(Shutdown::Write).unwrap();
        assert_eq!(
            run(
                &mut service,
                "silicts.tcp.read",
                vec![h(socket), num(3), num(1000)]
            ),
            OwnedValue::Buffer(Vec::new())
        );
        assert!(service
            .prepare(
                "silicts.tcp.read",
                vec![
                    h(NativeHandle {
                        kind: TCP_LISTENER,
                        ..socket
                    }),
                    num(1),
                    num(1)
                ]
            )
            .is_err());
        assert!(service
            .prepare(
                "silicts.tcp.read",
                vec![
                    h(NativeHandle {
                        generation: socket.generation + 1,
                        ..socket
                    }),
                    num(1),
                    num(1)
                ]
            )
            .is_err());
        assert!(service
            .prepare(
                "silicts.tcp.write",
                vec![
                    h(socket),
                    OwnedValue::Buffer(vec![0; MAX_CHUNK + 1]),
                    num(1)
                ]
            )
            .is_err());
        service.shutdown();
        assert!(service.resources.is_empty());
        assert!(service
            .prepare("silicts.tcp.accept", vec![h(listener), num(1)])
            .is_err());
        assert!(
            TcpListener::bind(addr).is_ok(),
            "shutdown must release listeners"
        );
    }

    #[test]
    fn connect_worker_returns_owned_stream_and_does_not_block_owner() {
        let server = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let addr = server.local_addr().unwrap();
        let mut service = Service::default();
        let socket = token(run(
            &mut service,
            "silicts.tcp.connect",
            vec![string("127.0.0.1"), num(addr.port() as usize), num(1000)],
        ));
        let (mut peer, _) = server.accept().unwrap();
        peer.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        run(
            &mut service,
            "silicts.tcp.write",
            vec![h(socket), OwnedValue::Buffer(vec![0, 128, 255]), num(1000)],
        );
        let mut bytes = [0; 3];
        peer.read_exact(&mut bytes).unwrap();
        assert_eq!(bytes, [0, 128, 255]);
        run(&mut service, "silicts.tcp.close", vec![h(socket)]);
        assert_eq!(peer.read(&mut bytes).unwrap(), 0);
        assert!(service
            .prepare(
                "silicts.tcp.connect",
                vec![string("example.com"), num(80), num(1000)]
            )
            .is_err());
    }

    #[test]
    fn http_fragmented_slow_client_does_not_block_body_or_other_requests() {
        let mut service = Service::default();
        let (server, addr) = listener(&mut service, true);
        let mut slow = connect(addr);
        slow.write_all(b"GET /slow HTTP/1.1\r\nHo").unwrap();
        service.poll_servers();
        let mut fast = connect(addr);
        fast.write_all(
            b"POST /echo?x=1 HTTP/1.1\r\nHost: localhost\r\nContent-Length: 5\r\n\r\nhe",
        )
        .unwrap();
        let request = token(run(
            &mut service,
            "silicts.http.next",
            vec![h(server), num(1000)],
        ));
        let OwnedValue::String(info) = run(&mut service, "silicts.http.info", vec![h(request)])
        else {
            panic!()
        };
        assert!(info.contains("/echo?x=1"));
        assert!(info.contains("\"content-length\":\"5\""));
        assert_eq!(
            run(
                &mut service,
                "silicts.http.body",
                vec![h(request), num(4096), num(1000)]
            ),
            OwnedValue::Buffer(b"he".to_vec())
        );
        fast.write_all(b"llo").unwrap();
        assert_eq!(
            run(
                &mut service,
                "silicts.http.body",
                vec![h(request), num(4096), num(1000)]
            ),
            OwnedValue::Buffer(b"llo".to_vec())
        );
        assert_eq!(
            run(
                &mut service,
                "silicts.http.body",
                vec![h(request), num(4096), num(1000)]
            ),
            OwnedValue::Buffer(Vec::new())
        );
        response(&mut service, request, b"hello");
        let bytes = receive(&mut service, &mut fast, b"0\r\n\r\n");
        assert!(bytes.starts_with(b"HTTP/1.1 200 OK\r\n"));
        assert!(bytes.ends_with(b"5\r\nhello\r\n0\r\n\r\n"));
        slow.write_all(b"st: localhost\r\n\r\n").unwrap();
        let slow_request = token(run(
            &mut service,
            "silicts.http.next",
            vec![h(server), num(1000)],
        ));
        response(&mut service, slow_request, b"slow");
        assert!(receive(&mut service, &mut slow, b"0\r\n\r\n").ends_with(b"4\r\nslow\r\n0\r\n\r\n"));
    }

    #[test]
    fn http_keep_alive_retains_pipelined_request_and_head_suppresses_body() {
        let mut service = Service::default();
        let (server, addr) = listener(&mut service, true);
        let mut client = connect(addr);
        client.write_all(b"GET /one HTTP/1.1\r\nHost: x\r\n\r\nHEAD /two HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n").unwrap();
        let first = token(run(
            &mut service,
            "silicts.http.next",
            vec![h(server), num(1000)],
        ));
        response(&mut service, first, b"one");
        let first_bytes = receive(&mut service, &mut client, b"0\r\n\r\n");
        assert!(first_bytes.ends_with(b"3\r\none\r\n0\r\n\r\n"));
        let second = token(run(
            &mut service,
            "silicts.http.next",
            vec![h(server), num(1000)],
        ));
        assert_ne!(first.id, second.id);
        run(
            &mut service,
            "silicts.http.respondStart",
            vec![h(second), num(200), string("{\"Content-Length\":\"7\"}")],
        );
        run(
            &mut service,
            "silicts.http.write",
            vec![
                h(second),
                OwnedValue::Buffer(b"ignored".to_vec()),
                num(1000),
            ],
        );
        run(&mut service, "silicts.http.finish", vec![h(second)]);
        let head_bytes = receive(&mut service, &mut client, b"\r\n\r\n");
        assert!(!head_bytes.windows(7).any(|b| b == b"ignored"));
        assert!(String::from_utf8(head_bytes)
            .unwrap()
            .contains("content-length: 7"));
        assert!(service
            .prepare("silicts.http.body", vec![h(first), num(1), num(1)])
            .is_err());
    }

    #[test]
    fn http_rejects_smuggling_and_oversize_requests_before_exposing_handles() {
        let mut service = Service::default();
        let (_server, addr) = listener(&mut service, true);
        for (extra, code) in [
            ("Content-Length: 1\r\nTransfer-Encoding: chunked\r\n", 400),
            ("Content-Length: 1\r\nContent-Length: 1\r\n", 400),
            ("Transfer-Encoding: chunked\r\n", 501),
            ("Content-Length: 16385\r\n", 413),
            ("Expect: 100-continue\r\n", 417),
        ] {
            let mut client = connect(addr);
            client
                .write_all(format!("POST / HTTP/1.1\r\nHost: x\r\n{extra}\r\n").as_bytes())
                .unwrap();
            let bytes = receive(&mut service, &mut client, b"\r\n\r\n");
            assert!(bytes.starts_with(format!("HTTP/1.1 {code} ").as_bytes()));
        }
        let mut client = connect(addr);
        client
            .write_all(
                format!("GET / HTTP/1.1\r\nHost: x\r\nLong: {}", "a".repeat(5000)).as_bytes(),
            )
            .unwrap();
        assert!(receive(&mut service, &mut client, b"\r\n\r\n").starts_with(b"HTTP/1.1 431 "));
        assert_eq!(service.resources.len(), 1);
    }

    #[test]
    fn http_response_injection_and_wrong_length_are_rejected_and_cleanup_is_complete() {
        let mut service = Service::default();
        let (server, addr) = listener(&mut service, true);
        let mut client = connect(addr);
        client
            .write_all(b"GET / HTTP/1.1\r\nHost: x\r\n\r\n")
            .unwrap();
        let request = token(run(
            &mut service,
            "silicts.http.next",
            vec![h(server), num(1000)],
        ));
        for headers in [
            "{\"x\":\"a\\r\\nInjected: true\"}",
            "{\"Transfer-Encoding\":\"chunked\"}",
            "{\"Content-Length\":\"1\",\"content-length\":\"2\"}",
        ] {
            assert!(service
                .prepare(
                    "silicts.http.respondStart",
                    vec![h(request), num(200), string(headers)]
                )
                .is_err());
        }
        run(
            &mut service,
            "silicts.http.respondStart",
            vec![h(request), num(200), string("{\"Content-Length\":\"5\"}")],
        );
        assert!(service
            .prepare("silicts.http.finish", vec![h(request)])
            .is_err());
        assert!(service.check(request, &[HTTP_REQUEST]).is_err());
        service.close(server.id);
        assert!(service.resources.is_empty());
        assert!(TcpListener::bind(addr).is_ok());
    }

    #[test]
    fn wifi_station_power_save_is_validated_without_configuring_host_radio() {
        let mut service = Service::default();
        for config in [
            r#"{"mode":"station","ssid":"SilicTS"}"#,
            r#"{"mode":"station","ssid":"SilicTS","powerSave":"minimum"}"#,
            r#"{"mode":"station","ssid":"SilicTS","powerSave":"none"}"#,
        ] {
            let OwnedValue::String(status) =
                run(&mut service, "silicts.wifi.start", vec![string(config)])
            else {
                panic!()
            };
            assert!(status.contains("\"simulated\":true"));
            assert!(status.contains("\"connected\":true"));
            assert!(!status.contains("powerSave"));
            run(&mut service, "silicts.wifi.stop", vec![]);
        }
        for config in [
            r#"{"mode":"station","ssid":"SilicTS","powerSave":"maximum"}"#,
            r#"{"mode":"station","ssid":"SilicTS","powerSave":false}"#,
            r#"{"mode":"station","ssid":"SilicTS","powerSave":null}"#,
            r#"{"mode":"ap","ssid":"SilicTS","powerSave":"none"}"#,
        ] {
            assert!(service
                .prepare("silicts.wifi.start", vec![string(config)])
                .is_err());
        }
    }

    #[test]
    fn wifi_simulation_is_explicit_validated_and_event_queue_is_bounded() {
        let mut service = Service::default();
        let OwnedValue::String(status) = run(&mut service, "silicts.wifi.start", vec![string("{\"mode\":\"ap\",\"ssid\":\"SilicTS \\\"lab\\\"\",\"password\":\"password123\",\"maxClients\":4}")]) else { panic!() };
        assert!(status.contains("\"simulated\":true"));
        assert!(status.contains("\"connected\":true"));
        assert!(!status.contains("password123"));
        assert!(http::parse_object(&status).is_ok());
        assert_eq!(
            run(&mut service, "silicts.wifi.wait", vec![num(100)]),
            OwnedValue::String(status)
        );
        assert!(service
            .prepare(
                "silicts.wifi.start",
                vec![string("{\"ssid\":\"x\",\"password\":\"short\"}")]
            )
            .is_err());
        for _ in 0..20 {
            run(&mut service, "silicts.wifi.stop", vec![]);
        }
        assert_eq!(service.wifi_events.len(), 8);
    }
}
