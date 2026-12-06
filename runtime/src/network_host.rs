use crate::native_async::OwnedData;
// SilicTS desktop network service. Project license not yet selected.
// The VM owner polls nonblocking sockets. Bounded DNS/connect workers transfer
// owned results and never touch VM data.
use super::dns;
use super::tls::{Listener, Stream};
use super::{
    http, tls, websocket, HTTP_REQUEST, HTTP_SERVER, MAX_CHUNK, MAX_CONNECTIONS, MAX_HEADERS,
    MAX_LISTENERS, TCP_LISTENER, TCP_SOCKET, TLS_LISTENER, TLS_SOCKET, UDP_SOCKET, WS_SOCKET,
};
use crate::native_async::{
    CompletionSender, NativeHandle, OperationId, Outcome, OwnedValue, Request, SendErrorKind,
    StartError,
};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, Shutdown, SocketAddr, SocketAddrV4, TcpListener, TcpStream, UdpSocket};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, TryRecvError};
use std::time::{Duration, Instant};

static GENERATION: AtomicUsize = AtomicUsize::new(1);
const MAX_PENDING: usize = 64;
const HEADER_TIMEOUT: Duration = Duration::from_secs(5);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);

struct Incoming {
    stream: Stream,
    bytes: Vec<u8>,
    since: Instant,
    head: Option<http::Head>,
    error: Option<(Vec<u8>, usize)>,
}
impl Incoming {
    fn new(stream: Stream, bytes: Vec<u8>) -> Self {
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
            }
            match self.stream.finish_write() {
                Ok(()) => (),
                Err(error) if would_block(&error) => return true,
                Err(_) => return false,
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
    stream: Stream,
    server: u64,
    head: http::Head,
    bytes: Vec<u8>,
    remaining: usize,
    response: Response,
    since: Instant,
}
enum Resource {
    Listener(Listener),
    Socket(Stream),
    Datagram(UdpSocket),
    WebSocket {
        stream: Stream,
        bytes: Vec<u8>,
        server: u64,
    },
    Server {
        listener: Listener,
        incoming: Vec<Incoming>,
    },
    Request(HttpRequest),
}
impl Resource {
    fn kind(&self) -> u8 {
        match self {
            Self::Listener(listener) => {
                if listener.tls.is_some() {
                    TLS_LISTENER
                } else {
                    TCP_LISTENER
                }
            }
            Self::Socket(stream) => {
                if stream.is_secure() {
                    TLS_SOCKET
                } else {
                    TCP_SOCKET
                }
            }
            Self::Datagram(_) => UDP_SOCKET,
            Self::WebSocket { .. } => WS_SOCKET,
            Self::Server { .. } => HTTP_SERVER,
            Self::Request(_) => HTTP_REQUEST,
        }
    }
}

enum AfterWrite {
    Count(usize),
    Started,
    Finished,
    Upgraded,
}
enum Action {
    Ready(Outcome),
    Lookup(Receiver<Result<Ipv4Addr, String>>),
    Connect(Receiver<Result<Stream, String>>),
    Handshake {
        handle: NativeHandle,
        since: Instant,
        listener: Option<NativeHandle>,
    },
    Close(NativeHandle),
    DatagramRead {
        handle: NativeHandle,
        max: usize,
    },
    DatagramWrite {
        handle: NativeHandle,
        peer: SocketAddr,
        bytes: Vec<u8>,
    },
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
    WifiWait {
        typed: bool,
    },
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
                    Self::Read { .. } | Self::DatagramRead { .. } => 1,
                    Self::Write { .. } | Self::DatagramWrite { .. } => 2,
                    _ => 0,
                },
            )
        })
    }
    fn handle(&self) -> Option<NativeHandle> {
        match self {
            Self::Accept(h)
            | Self::Close(h)
            | Self::Handshake { handle: h, .. }
            | Self::Next(h)
            | Self::DatagramRead { handle: h, .. }
            | Self::DatagramWrite { handle: h, .. }
            | Self::Read { handle: h, .. }
            | Self::Write { handle: h, .. } => Some(*h),
            _ => None,
        }
    }
    fn bytes(&self) -> usize {
        match self {
            Self::Ready(Outcome::Resolved(OwnedValue::Buffer(b))) => b.len(),
            Self::Ready(Outcome::Resolved(OwnedValue::String(s))) => s.len(),
            Self::Ready(Outcome::Resolved(OwnedValue::Data(data))) => data.storage_bytes(),
            Self::Write { bytes, .. } | Self::DatagramWrite { bytes, .. } => bytes.len(),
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
    wifi: Option<OwnedData>,
    wifi_events: VecDeque<OwnedData>,
    tls_clock: Option<tls::Clock>,
}
impl Default for Service {
    fn default() -> Self {
        Self {
            generation: GENERATION.fetch_add(1, Ordering::Relaxed) as u64,
            next_id: 1,
            resources: BTreeMap::new(),
            pending: Vec::new(),
            wifi: None,
            wifi_events: VecDeque::new(),
            tls_clock: None,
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
            .prepare(
                &if request.version == 2 {
                    format!("{}.typed", request.operation)
                } else {
                    request.operation.to_owned()
                },
                request.arguments,
            )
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
            else if let Action::Write { handle, .. }
            | Action::Handshake { handle, .. }
            | Action::Close(handle) = pending.action
            {
                self.close(handle.id);
            }
        }
    }
    pub fn shutdown(&mut self) {
        self.pending.clear();
        self.resources.clear();
        self.wifi_events.clear();
        self.wifi = None;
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
            + self.wifi.as_ref().map_or(0, OwnedData::storage_bytes)
            + self
                .wifi_events
                .iter()
                .map(OwnedData::storage_bytes)
                .sum::<usize>()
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
                if let Action::WifiWait { typed } = operation.action {
                    Some(Outcome::Resolved(if typed {
                        OwnedValue::Data(OwnedData::Null)
                    } else {
                        OwnedValue::String(String::new())
                    }))
                } else {
                    if matches!(
                        operation.action,
                        Action::Write { .. }
                            | Action::Read { http: true, .. }
                            | Action::Handshake { .. }
                            | Action::Close(_)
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
                    } else {
                        if let Some(handle) = minted {
                            self.close(handle.id);
                        }
                        if error.kind == SendErrorKind::TooLarge {
                            // A provider invariant failure must still terminate its
                            // accepted operation; silently dropping it hangs await.
                            operation.action = Action::Ready(Outcome::Trap(
                                "Network metadata completion exceeds its bound".into(),
                            ));
                            operation.deadline = None;
                            self.pending.push(operation);
                        }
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
                Resource::Socket(_)
                | Resource::Request(_)
                | Resource::Datagram(_)
                | Resource::WebSocket { .. } => 1,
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
            self.resources.retain(|_, resource| {
                !matches!(resource, Resource::Request(r) if r.server == id)
                    && !matches!(resource, Resource::WebSocket { server, .. } if *server == id)
            });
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
        let typed = name.ends_with(".typed");
        let name = name.strip_suffix(".typed").unwrap_or(name);
        let ready = |value| Ok((Action::Ready(Outcome::Resolved(value)), None));
        let stream_kind = if name.starts_with("silicts.tls.") {
            TLS_SOCKET
        } else if name.starts_with("silicts.ws.") {
            WS_SOCKET
        } else {
            TCP_SOCKET
        };
        let listener_kind = if stream_kind == TLS_SOCKET {
            TLS_LISTENER
        } else if stream_kind == WS_SOCKET {
            WS_SOCKET
        } else {
            TCP_LISTENER
        };
        let stream_kinds = [stream_kind];
        let listener_kinds = [listener_kind];
        let endpoint_kinds = [listener_kind, stream_kind];
        let name = match name {
            "silicts.tls.accept" => "silicts.tcp.accept",
            "silicts.tls.read" | "silicts.ws.read" => "silicts.tcp.read",
            "silicts.tls.write" | "silicts.ws.write" => "silicts.tcp.write",
            "silicts.tls.info" => "silicts.tcp.info",
            "silicts.tls.close" | "silicts.ws.close" => "silicts.tcp.close",
            other => other,
        };
        match name {
            "silicts.net.lookup" => {
                let host = dns::host(text(&args, 0)?)?;
                let timeout = number(&args, 1, 1, 60000)?;
                if let dns::Host::Address(address) = host {
                    return ready(OwnedValue::String(address.to_string()));
                }
                let receive = dns::spawn(move || dns::resolve(host))?;
                Ok((Action::Lookup(receive), deadline(timeout)))
            }
            "silicts.tls.setTime" => {
                let milliseconds = number(&args, 0, 1577836800000, 4102444800000)?;
                self.tls_clock = Some(tls::Clock {
                    milliseconds,
                    since: Instant::now(),
                });
                ready(OwnedValue::Null)
            }
            "silicts.udp.bind" => {
                if self.connections() >= MAX_CONNECTIONS {
                    return Err("Network connection limit reached".into());
                }
                let addr = address(text(&args, 0)?, number(&args, 1, 0, 65535)? as u16)?;
                let socket = UdpSocket::bind(addr).map_err(io_error)?;
                socket.set_nonblocking(true).map_err(io_error)?;
                ready(OwnedValue::Handle(self.insert(Resource::Datagram(socket))))
            }
            "silicts.udp.receive"
            | "silicts.udp.send"
            | "silicts.udp.info"
            | "silicts.udp.close" => {
                let h = handle(&args, 0)?;
                self.check(h, &[UDP_SOCKET])?;
                if name == "silicts.udp.close" {
                    self.close(h.id);
                    return ready(OwnedValue::Null);
                }
                if name == "silicts.udp.info" {
                    let Some(Resource::Datagram(socket)) = self.resources.get(&h.id) else {
                        unreachable!()
                    };
                    return ready(metadata_reply(
                        address_data(socket.local_addr().map_err(io_error)?, None),
                        typed,
                    ));
                }
                if name == "silicts.udp.receive" {
                    return Ok((
                        Action::DatagramRead {
                            handle: h,
                            max: number(&args, 1, 1, MAX_CHUNK as u64)? as usize,
                        },
                        deadline(number(&args, 2, 0, 60000)?),
                    ));
                }
                let peer = address(text(&args, 1)?, number(&args, 2, 1, 65535)? as u16)?;
                let Some(OwnedValue::Buffer(bytes)) = args.get(3) else {
                    return Err("Expected UDP bytes".into());
                };
                if bytes.len() > MAX_CHUNK {
                    return Err("UDP datagram exceeds 4096 bytes".into());
                }
                Ok((
                    Action::DatagramWrite {
                        handle: h,
                        peer,
                        bytes: bytes.clone(),
                    },
                    deadline(number(&args, 4, 0, 60000)?),
                ))
            }
            "silicts.ws.upgrade" => {
                let h = handle(&args, 0)?;
                self.check(h, &[HTTP_REQUEST])?;
                let Some(Resource::Request(request)) = self.resources.get(&h.id) else {
                    unreachable!()
                };
                if request.response.started || request.remaining != 0 {
                    return Err("WebSocket upgrade requires an unused body-free request".into());
                }
                let bytes = websocket::handshake(&request.head, text(&args, 1)?)?;
                let Some(Resource::Request(request)) = self.resources.remove(&h.id) else {
                    unreachable!()
                };
                let ws = self.insert(Resource::WebSocket {
                    stream: request.stream,
                    bytes: request.bytes,
                    server: request.server,
                });
                Ok((
                    Action::Write {
                        handle: ws,
                        bytes,
                        offset: 0,
                        after: AfterWrite::Upgraded,
                    },
                    Some(Instant::now() + WRITE_TIMEOUT),
                ))
            }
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
                self.wifi = Some(wifi_status("connected", &mode, &ssid));
                self.event();
                ready(metadata_reply(self.wifi.clone().unwrap(), typed))
            }
            "silicts.wifi.stop" => {
                self.wifi = Some(wifi_status("stopped", "ap", ""));
                self.event();
                ready(OwnedValue::Null)
            }
            "silicts.net.info" => ready(metadata_reply(
                self.wifi
                    .clone()
                    .unwrap_or_else(|| wifi_status("stopped", "ap", "")),
                typed,
            )),
            "silicts.wifi.wait" => Ok((
                Action::WifiWait { typed },
                deadline(number(&args, 0, 0, 60000)?),
            )),
            "silicts.tcp.listen"
            | "silicts.http.listen"
            | "silicts.tls.listen"
            | "silicts.tls.httpListen" => {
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
                let config = if name.starts_with("silicts.tls.") {
                    Some(tls::server_config(text(&args, 2)?)?)
                } else {
                    None
                };
                let listener = Listener {
                    socket: listener,
                    tls: config,
                };
                let resource = if name == "silicts.tcp.listen" || name == "silicts.tls.listen" {
                    Resource::Listener(listener)
                } else {
                    Resource::Server {
                        listener,
                        incoming: Vec::new(),
                    }
                };
                ready(OwnedValue::Handle(self.insert(resource)))
            }
            "silicts.tcp.connect" | "silicts.tls.connect" => {
                if self.connections() >= MAX_CONNECTIONS {
                    return Err("Network connection limit reached".into());
                }
                let host = dns::host(text(&args, 0)?)?;
                let port = number(&args, 1, 1, 65535)? as u16;
                let config = if name == "silicts.tls.connect" {
                    Some(tls::client_config(
                        text(&args, 2)?,
                        text(&args, 0)?,
                        self.tls_clock.as_ref(),
                    )?)
                } else {
                    None
                };
                let timeout = number(&args, if config.is_some() { 3 } else { 2 }, 0, 60000)?;
                let timeout = Duration::from_millis(if timeout == 0 {
                    5000
                } else {
                    timeout.min(5000)
                });
                let until = Instant::now() + timeout;
                let receive = dns::spawn(move || {
                    let ip = dns::resolve(host)?;
                    let remaining = until
                        .checked_duration_since(Instant::now())
                        .filter(|time| !time.is_zero())
                        .ok_or("TCP DNS lookup timed out")?;
                    let addr = SocketAddr::V4(SocketAddrV4::new(ip, port));
                    TcpStream::connect_timeout(&addr, remaining)
                        .and_then(|s| {
                            s.set_nonblocking(true)?;
                            s.set_nodelay(true)?;
                            Ok(s)
                        })
                        .map_err(io_error)
                        .and_then(|stream| match config {
                            Some((config, name)) => Stream::client(stream, config, name),
                            None => Ok(Stream::Plain(stream)),
                        })
                })?;
                Ok((Action::Connect(receive), Some(until)))
            }
            "silicts.tcp.accept" | "silicts.http.next" => {
                let h = handle(&args, 0)?;
                self.check(
                    h,
                    if name == "silicts.tcp.accept" {
                        &listener_kinds
                    } else {
                        &[HTTP_SERVER]
                    },
                )?;
                let action = if h.kind == TCP_LISTENER || h.kind == TLS_LISTENER {
                    Action::Accept(h)
                } else {
                    Action::Next(h)
                };
                Ok((action, deadline(number(&args, 1, 0, 60000)?)))
            }
            "silicts.tcp.read" | "silicts.http.body" => {
                let h = handle(&args, 0)?;
                let is_http = name == "silicts.http.body";
                self.check(
                    h,
                    if is_http {
                        &[HTTP_REQUEST]
                    } else {
                        &stream_kinds
                    },
                )?;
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
                    if name == "silicts.http.write" {
                        &[HTTP_REQUEST]
                    } else {
                        &stream_kinds
                    },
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
                        &endpoint_kinds
                    } else {
                        &[HTTP_SERVER, HTTP_REQUEST]
                    },
                )?;
                if matches!(self.resources.get(&h.id), Some(Resource::Socket(stream)) if stream.is_secure())
                {
                    Ok((Action::Close(h), Some(Instant::now() + WRITE_TIMEOUT)))
                } else {
                    self.close(h.id);
                    ready(OwnedValue::Null)
                }
            }
            "silicts.tcp.info" | "silicts.http.info" => {
                let h = handle(&args, 0)?;
                self.check(
                    h,
                    if name == "silicts.tcp.info" {
                        &endpoint_kinds
                    } else {
                        &[HTTP_SERVER, HTTP_REQUEST]
                    },
                )?;
                let info = match &self.resources[&h.id] {
                    Resource::Request(r) => r.head.metadata(),
                    Resource::Listener(l) | Resource::Server { listener: l, .. } => {
                        address_data(l.local_addr().map_err(io_error)?, None)
                    }
                    Resource::Socket(s) => address_data(
                        s.local_addr().map_err(io_error)?,
                        Some(s.peer_addr().map_err(io_error)?),
                    ),
                    _ => return Err("Incorrect network metadata handle".into()),
                };
                ready(metadata_reply(info, typed))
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
        if let Some(info) = &self.wifi {
            self.wifi_events.push_back(info.clone());
        }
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
                let Action::Ready(outcome) =
                    std::mem::replace(action, Action::WifiWait { typed: false })
                else {
                    unreachable!()
                };
                return Some(outcome);
            }
            Action::WifiWait { typed } => Ok(self
                .wifi_events
                .pop_front()
                .map(|info| metadata_reply(info, *typed))),
            Action::Lookup(receive) => match receive.try_recv() {
                Ok(Ok(address)) => Ok(Some(OwnedValue::String(address.to_string()))),
                Ok(Err(error)) => Err(error),
                Err(TryRecvError::Empty) => Ok(None),
                Err(TryRecvError::Disconnected) => Err("DNS worker ended without a result".into()),
            },
            Action::Handshake {
                handle,
                since,
                listener,
            } => {
                let id = *handle;
                if listener.is_some_and(|parent| self.check(parent, &[TLS_LISTENER]).is_err()) {
                    self.close(id.id);
                    return Some(Outcome::Rejected(
                        "TLS listener closed during accept".into(),
                    ));
                }
                // Waiting for a connection may be indefinite; a peer that has
                // already connected receives only five seconds to negotiate.
                if since.elapsed() >= HEADER_TIMEOUT {
                    self.close(id.id);
                    return Some(Outcome::Rejected("TLS handshake timed out".into()));
                }
                let Some(Resource::Socket(stream)) = self.resources.get_mut(&id.id) else {
                    unreachable!()
                };
                match stream.handshake() {
                    Ok(true) => Ok(Some(OwnedValue::Handle(id))),
                    Ok(false) => Ok(None),
                    Err(error) => {
                        self.close(id.id);
                        Err(io_error(error))
                    }
                }
            }
            Action::Close(handle) => {
                let id = handle.id;
                let Some(Resource::Socket(stream)) = self.resources.get_mut(&id) else {
                    unreachable!()
                };
                match stream.finish_write() {
                    Err(error) if would_block(&error) => Ok(None),
                    _ => {
                        self.close(id);
                        Ok(Some(OwnedValue::Null))
                    }
                }
            }
            Action::DatagramRead { handle, max } => {
                let Some(Resource::Datagram(socket)) = self.resources.get(&handle.id) else {
                    unreachable!()
                };
                // Windows recv_from discards peer information on WSAEMSGSIZE.
                // One bounded wire-sized scratch preserves truncation metadata.
                let mut bytes = vec![0; 65535];
                match socket.recv_from(&mut bytes) {
                    Ok((length, SocketAddr::V4(peer))) => {
                        let count = length.min(*max);
                        let mut result = Vec::with_capacity(count + 8);
                        result.extend_from_slice(&peer.ip().octets());
                        result.extend_from_slice(&peer.port().to_be_bytes());
                        result.extend_from_slice(&[u8::from(length > *max), 0]);
                        result.extend_from_slice(&bytes[..count]);
                        Ok(Some(OwnedValue::Buffer(result)))
                    }
                    Ok(_) => Err("UDP supports IPv4 peers".into()),
                    Err(e) if would_block(&e) => Ok(None),
                    Err(e) => Err(io_error(e)),
                }
            }
            Action::DatagramWrite {
                handle,
                peer,
                bytes,
            } => {
                let Some(Resource::Datagram(socket)) = self.resources.get(&handle.id) else {
                    unreachable!()
                };
                match socket.send_to(bytes, *peer) {
                    Ok(n) if n == bytes.len() => Ok(Some(OwnedValue::Number(n as f64))),
                    Ok(_) => Err("UDP datagram was not sent atomically".into()),
                    Err(e) if would_block(&e) => Ok(None),
                    Err(e) => Err(io_error(e)),
                }
            }
            Action::Connect(receive) => match receive.try_recv() {
                Ok(Ok(stream)) => {
                    if self.connections() >= MAX_CONNECTIONS {
                        Err("Network connection limit reached".into())
                    } else {
                        let secure = stream.is_secure();
                        let handle = self.insert(Resource::Socket(stream));
                        if secure {
                            *action = Action::Handshake {
                                handle,
                                since: Instant::now(),
                                listener: None,
                            };
                            Ok(None)
                        } else {
                            Ok(Some(OwnedValue::Handle(handle)))
                        }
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
                            Ok(()) => {
                                let secure = stream.is_secure();
                                let handle = self.insert(Resource::Socket(stream));
                                if secure {
                                    *action = Action::Handshake {
                                        handle,
                                        since: Instant::now(),
                                        listener: Some(*h),
                                    };
                                    Ok(None)
                                } else {
                                    Ok(Some(OwnedValue::Handle(handle)))
                                }
                            }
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
                    Resource::WebSocket { stream, bytes, .. } => {
                        if bytes.is_empty() {
                            stream.read(&mut out)
                        } else {
                            let n = out.len().min(bytes.len());
                            out[..n].copy_from_slice(&bytes[..n]);
                            bytes.drain(..n);
                            Ok(n)
                        }
                    }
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
                    Resource::WebSocket { stream, .. } => stream,
                    Resource::Request(r) => &mut r.stream,
                    _ => unreachable!(),
                };
                let sent = if *offset == bytes.len() {
                    stream.flush().map(|_| 0)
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
                            if let Err(error) = stream.flush() {
                                if would_block(&error) {
                                    return None;
                                }
                                self.close(handle.id);
                                return Some(Outcome::Rejected(io_error(error)));
                            }
                            let value = match after {
                                AfterWrite::Count(n) => OwnedValue::Number(*n as f64),
                                AfterWrite::Started => OwnedValue::Null,
                                AfterWrite::Upgraded => OwnedValue::Handle(*handle),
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
fn metadata_reply(data: OwnedData, typed: bool) -> OwnedValue {
    if typed {
        OwnedValue::Data(data)
    } else {
        OwnedValue::String(data.legacy_json())
    }
}
fn address_data(addr: SocketAddr, peer: Option<SocketAddr>) -> OwnedData {
    let mut fields = vec![
        ("address".into(), OwnedData::String(addr.ip().to_string())),
        ("port".into(), OwnedData::Number(addr.port() as f64)),
    ];
    if let Some(peer) = peer {
        fields.push((
            "remoteAddress".into(),
            OwnedData::String(peer.ip().to_string()),
        ));
        fields.push(("remotePort".into(), OwnedData::Number(peer.port() as f64)));
    }
    OwnedData::Object(fields)
}
fn wifi_status(state: &str, mode: &str, ssid: &str) -> OwnedData {
    OwnedData::Object(vec![
        ("state".into(), OwnedData::String(state.into())),
        ("connected".into(), OwnedData::Boolean(state == "connected")),
        ("mode".into(), OwnedData::String(mode.into())),
        ("address".into(), OwnedData::String("127.0.0.1".into())),
        ("simulated".into(), OwnedData::Boolean(true)),
        ("ssid".into(), OwnedData::String(ssid.into())),
    ])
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
    #[test]
    fn typed_metadata_matches_legacy_values_and_retains_independent_records() {
        let mut service = Service::default();
        let legacy = run(&mut service, "silicts.net.info", vec![]);
        let OwnedValue::Data(data) = run(&mut service, "silicts.net.info.typed", vec![]) else {
            panic!()
        };
        assert_eq!(legacy, OwnedValue::String(data.legacy_json()));
        let (listener, _) = listener(&mut service, false);
        let legacy = run(&mut service, "silicts.tcp.info", vec![h(listener)]);
        let OwnedValue::Data(data) = run(&mut service, "silicts.tcp.info.typed", vec![h(listener)])
        else {
            panic!()
        };
        assert_eq!(legacy, OwnedValue::String(data.legacy_json()));
        assert!(data.storage_bytes() < 1024);
        let (action, _) = service
            .prepare("silicts.wifi.wait.typed", vec![num(1)])
            .unwrap();
        assert!(matches!(action, Action::WifiWait { typed: true }));
    }
    #[test]
    fn typed_http_metadata_preserves_long_valid_header_names() {
        let key = "x".repeat(1025);
        let head = http::parse_head(
            format!("GET / HTTP/1.1\r\nHost: example\r\n{key}: allowed\r\n\r\n").as_bytes(),
        )
        .unwrap();
        let data = head.metadata();
        assert!(data.storage_bytes() < crate::native_async::MAX_PAYLOAD_BYTES);
        let OwnedData::Object(fields) = data else {
            panic!()
        };
        let (_, OwnedData::Object(headers)) =
            fields.iter().find(|(key, _)| key == "headers").unwrap()
        else {
            panic!()
        };
        assert!(headers
            .iter()
            .any(|(name, value)| name == &key && *value == OwnedData::String("allowed".into())));
    }
    #[test]
    fn invalid_provider_metadata_terminates_the_accepted_operation() {
        let mut native = crate::NativeState::default();
        let binding = super::super::BINDINGS
            .iter()
            .find(|b| b.name == "silicts.net.info" && b.version == 2)
            .unwrap();
        crate::native_async::start(binding, &[], &mut native).unwrap();
        native.network.pending[0].action = Action::Ready(Outcome::Resolved(OwnedValue::Data(
            OwnedData::Number(f64::NAN),
        )));
        native.network.poll();
        assert!(
            matches!(&native.network.pending[0].action,Action::Ready(Outcome::Trap(message)) if message.contains("bound"))
        );
        assert_eq!(native.native_async.storage_bytes(), 0);
        native.network.poll();
        assert!(native.network.pending.is_empty());
        assert!(
            native.native_async.storage_bytes() > 0,
            "terminal failure must be published"
        );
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
                vec![string("bad host"), num(80), num(1000)]
            )
            .is_err());
    }

    #[test]
    fn dns_lookup_literal_validation_and_abandoned_completions_are_bounded() {
        let mut service = Service::default();
        for name in ["localhost", "LOCALHOST.", "127.0.0.1"] {
            assert_eq!(
                run(
                    &mut service,
                    "silicts.net.lookup",
                    vec![string(name), num(5000)]
                ),
                string("127.0.0.1")
            );
        }
        for timeout in [0, 60001] {
            assert!(service
                .prepare(
                    "silicts.net.lookup",
                    vec![string("localhost"), num(timeout)]
                )
                .is_err());
        }
        for mode in 0..3 {
            let binding = super::super::BINDINGS
                .iter()
                .find(|b| b.name == "silicts.net.lookup")
                .unwrap();
            let mut native = crate::NativeState::default();
            let name = crate::Value::String("localhost".into());
            let timeout = crate::Value::Number(5000.0);
            crate::native_async::start(binding, &[&name, &timeout], &mut native).unwrap();
            let (send, receive) = std::sync::mpsc::sync_channel(1);
            assert_eq!(native.network.pending.len(), 1);
            native.network.pending[0].action = Action::Lookup(receive);
            match mode {
                0 => {
                    native.network.pending[0].deadline = Some(Instant::now());
                    native.network.poll();
                }
                1 => {
                    let id = native.network.pending[0].id;
                    native.network.cancel(id);
                }
                _ => native.network.shutdown(),
            }
            assert!(native.network.pending.is_empty());
            assert!(
                send.send(Ok(Ipv4Addr::LOCALHOST)).is_err(),
                "late DNS result survived abandonment"
            );
            native.network.poll();
            assert!(native.network.resources.is_empty());
        }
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
