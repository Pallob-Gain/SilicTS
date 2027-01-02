// uVM native serial transports. Project license not yet selected.
// Workers move bounded bytes only; application instructions stay in the VM.

use std::collections::VecDeque;
#[cfg(any(windows, test))]
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::io::{self, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};
use std::time::Duration;

pub const MAX_RX_BYTES: usize = 4096;
pub const MAX_TX_BYTES: usize = 65536;
pub const MAX_INPUT_CHUNK: usize = 256;
const POLL_INTERVAL: Duration = Duration::from_millis(5);
#[cfg(any(windows, test))]
const MAX_DISCOVERY_BYTES: usize = 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Endpoint {
    Auto,
    Pty,
    Com {
        simulator: String,
        monitor: Option<String>,
    },
    Tcp(u16),
}

fn com_name(value: &str) -> Option<String> {
    let upper = value.to_ascii_uppercase();
    let number = upper.strip_prefix("COM")?;
    if number.is_empty()
        || number.len() > 4
        || number.starts_with('0')
        || !number.bytes().all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    Some(upper)
}

impl Endpoint {
    pub fn parse(value: &str) -> Result<Self, String> {
        if value.len() > 32 {
            return Err("Serial endpoint is too long".into());
        }
        if value.eq_ignore_ascii_case("auto") {
            return Ok(Self::Auto);
        }
        if value.eq_ignore_ascii_case("pty") {
            return Ok(Self::Pty);
        }
        let lower = value.to_ascii_lowercase();
        if let Some(number) = lower.strip_prefix("tcp:") {
            if !number.is_empty()
                && number.len() <= 5
                && number.bytes().all(|byte| byte.is_ascii_digit())
            {
                return number
                    .parse::<u16>()
                    .map(Self::Tcp)
                    .map_err(|_| "TCP port must be from 0 to 65535".into());
            }
        }
        let mut parts = value.split(':');
        if let Some(simulator) = parts.next().and_then(com_name) {
            let monitor = match parts.next() {
                Some(value) => Some(com_name(value).ok_or("Invalid monitor COM port")?),
                None => None,
            };
            if parts.next().is_none() {
                if monitor.as_ref() == Some(&simulator) {
                    return Err("Simulator and monitor COM ports must be different".into());
                }
                return Ok(Self::Com { simulator, monitor });
            }
        }
        Err("Serial endpoint must be auto, pty, COM11:COM12, COM11, or explicit tcp:9001".into())
    }

    /// Both sides are reserved when checking mappings across declared UARTs.
    pub fn claimed_ports(&self) -> Vec<&str> {
        match self {
            Self::Com { simulator, monitor } => std::iter::once(simulator.as_str())
                .chain(monitor.as_deref())
                .collect(),
            _ => Vec::new(),
        }
    }
}

impl fmt::Display for Endpoint {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Auto => formatter.write_str("auto"),
            Self::Pty => formatter.write_str("pty"),
            Self::Tcp(port) => write!(formatter, "tcp:{port}"),
            Self::Com {
                simulator,
                monitor: None,
            } => formatter.write_str(simulator),
            Self::Com {
                simulator,
                monitor: Some(monitor),
            } => write!(formatter, "{simulator}:{monitor}"),
        }
    }
}

pub fn parse_mapping(value: &str) -> Result<(u8, Endpoint), String> {
    if value.len() > 40 {
        return Err("Serial mapping is too long".into());
    }
    let (uart, endpoint) = value
        .split_once('=')
        .ok_or("Serial mapping must be UART1=auto, UART1=pty, or UART1=COM11:COM12")?;
    let upper = uart.to_ascii_uppercase();
    let port = match upper.as_str() {
        "UART0" => 0,
        "UART1" => 1,
        "UART2" => 2,
        _ => return Err("Serial controller must be UART0, UART1, or UART2".into()),
    };
    Ok((port, Endpoint::parse(endpoint)?))
}

#[derive(Clone, Debug)]
pub struct SerialConfig {
    pub port: u8,
    pub baud_rate: u32,
    pub data_bits: u8,
    pub parity: String,
    pub stop_bits: u8,
}

impl SerialConfig {
    fn validate(&self) -> Result<(), String> {
        if self.port > 2
            || !(1..=5_000_000).contains(&self.baud_rate)
            || !(5..=8).contains(&self.data_bits)
            || !matches!(self.parity.as_str(), "none" | "odd" | "even")
            || !matches!(self.stop_bits, 1 | 2)
        {
            return Err("Invalid UART framing or controller configuration".into());
        }
        Ok(())
    }
}

#[derive(Clone, Debug)]
pub struct BridgeStatus {
    pub ready: bool,
    pub error: Option<String>,
    pub status: String,
    pub received: u64,
    pub sent: u64,
}

struct Shared {
    rx: VecDeque<u8>,
    tx: VecDeque<u8>,
    status: BridgeStatus,
}

fn locked(shared: &Mutex<Shared>) -> MutexGuard<'_, Shared> {
    shared
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

trait ByteStream: Read + Write + Send {
    fn pending_input(&self) -> Result<usize, String> {
        Ok(0)
    }
}

enum Transport {
    Tcp {
        listener: TcpListener,
        client: Option<TcpStream>,
    },
    Device {
        stream: Box<dyn ByteStream>,
        com: bool,
    },
}

/// Native endpoint ownership ends on close/reset/drop; installed COM pairs remain
/// owned by their provider. No physical port is selected without an explicit name.
pub struct SerialBridge {
    kind: &'static str,
    simulator_endpoint: String,
    monitor_endpoint: Option<String>,
    shared: Arc<Mutex<Shared>>,
    stop: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
}

impl SerialBridge {
    pub fn open(config: SerialConfig, endpoint: &str) -> Result<Self, String> {
        config.validate()?;
        let mut endpoint = Endpoint::parse(endpoint)?;
        if endpoint == Endpoint::Auto {
            if cfg!(unix) {
                endpoint = Endpoint::Pty;
            } else {
                return Err("Native serial setup required: select an existing virtual COM pair, such as COM11:COM12 (simulator:monitor). Windows needs an installed virtual COM provider; no port or TCP fallback was opened.".into());
            }
        }
        match endpoint {
            Endpoint::Tcp(port) => {
                let listener = TcpListener::bind(("127.0.0.1", port))
                    .map_err(|error| format!("Cannot open TCP serial endpoint: {error}"))?;
                listener
                    .set_nonblocking(true)
                    .map_err(|error| error.to_string())?;
                let address = listener
                    .local_addr()
                    .map_err(|error| error.to_string())?
                    .to_string();
                Self::start(
                    config.port,
                    "tcp",
                    address.clone(),
                    Some(address),
                    "Listening for a TCP client".into(),
                    Transport::Tcp {
                        listener,
                        client: None,
                    },
                )
            }
            Endpoint::Pty => {
                #[cfg(unix)]
                {
                    let pty = PtyStream::open()
                        .map_err(|error| format!("Cannot create native PTY: {error}"))?;
                    let monitor = pty.name.clone();
                    Self::start(
                        config.port,
                        "pty",
                        "PTY master".into(),
                        Some(monitor.clone()),
                        format!("PTY ready; open {monitor} in a serial monitor"),
                        Transport::Device {
                            stream: Box::new(pty),
                            com: false,
                        },
                    )
                }
                #[cfg(not(unix))]
                {
                    Err("PTY devices require a POSIX host such as Linux; on Windows select an existing virtual COM pair".into())
                }
            }
            Endpoint::Com { simulator, monitor } => {
                #[cfg(windows)]
                {
                    let stream = ComStream::open(&simulator, &config)?;
                    let status = format!(
                        "COM connected; open {} in a serial monitor",
                        monitor.as_deref().unwrap_or("the paired port")
                    );
                    Self::start(
                        config.port,
                        "com",
                        simulator,
                        monitor,
                        status,
                        Transport::Device {
                            stream: Box::new(stream),
                            com: true,
                        },
                    )
                }
                #[cfg(not(windows))]
                {
                    let _ = (simulator, monitor);
                    Err("COM endpoints require Windows; on POSIX use auto or pty".into())
                }
            }
            Endpoint::Auto => unreachable!("auto resolved before opening a transport"),
        }
    }

    fn start(
        port: u8,
        kind: &'static str,
        simulator_endpoint: String,
        monitor_endpoint: Option<String>,
        status: String,
        transport: Transport,
    ) -> Result<Self, String> {
        let shared = Arc::new(Mutex::new(Shared {
            rx: VecDeque::new(),
            tx: VecDeque::new(),
            status: BridgeStatus {
                ready: true,
                error: None,
                status,
                received: 0,
                sent: 0,
            },
        }));
        let stop = Arc::new(AtomicBool::new(false));
        let worker_shared = Arc::clone(&shared);
        let worker_stop = Arc::clone(&stop);
        let worker = thread::Builder::new()
            .name(format!("uvm-UART{port}"))
            .spawn(move || {
                // Transport is dropped before ready becomes false, including failures.
                let result = run_transport(transport, &worker_shared, &worker_stop);
                worker_stop.store(true, Ordering::Release);
                let mut shared = locked(&worker_shared);
                shared.status.ready = false;
                if let Err(error) = result {
                    shared.status.status = format!("Disconnected: {error}");
                    shared.status.error = Some(error);
                } else {
                    shared.status.status = "Endpoint closed".into();
                }
                shared.rx.clear();
                shared.tx.clear();
            })
            .map_err(|error| format!("Cannot start serial transport worker: {error}"))?;
        Ok(Self {
            kind,
            simulator_endpoint,
            monitor_endpoint,
            shared,
            stop,
            worker: Some(worker),
        })
    }

    pub fn kind(&self) -> &str {
        self.kind
    }
    pub fn simulator_endpoint(&self) -> &str {
        &self.simulator_endpoint
    }
    pub fn monitor_endpoint(&self) -> Option<&str> {
        self.monitor_endpoint.as_deref()
    }
    pub fn snapshot(&self) -> BridgeStatus {
        locked(&self.shared).status.clone()
    }

    pub fn enqueue(&self, data: &[u8]) -> Result<(), String> {
        let mut shared = locked(&self.shared);
        if self.stop.load(Ordering::Acquire) || shared.status.error.is_some() {
            return Err(shared
                .status
                .error
                .clone()
                .unwrap_or_else(|| "Serial endpoint is closed".into()));
        }
        if data.len() > MAX_TX_BYTES - shared.tx.len() {
            return Err("Serial transmit queue is full; reconnect or reset".into());
        }
        shared.tx.extend(data);
        if let Some(worker) = &self.worker {
            worker.thread().unpark();
        }
        Ok(())
    }

    pub fn take_input(&self) -> Vec<u8> {
        let mut shared = locked(&self.shared);
        let length = MAX_INPUT_CHUNK.min(shared.rx.len());
        shared.rx.drain(..length).collect()
    }

    pub fn close(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(worker) = self.worker.take() {
            worker.thread().unpark();
            if worker.join().is_err() {
                let mut shared = locked(&self.shared);
                shared.status.error = Some("Serial transport worker panicked".into());
                shared.status.status = "Serial transport worker panicked".into();
            }
        }
        let mut shared = locked(&self.shared);
        shared.status.ready = false;
        shared.rx.clear();
        shared.tx.clear();
    }
}

impl Drop for SerialBridge {
    fn drop(&mut self) {
        self.close();
    }
}

/// Independent, opt-in local listener. A slow or absent mirror client must
/// never block an application write or tear down its native COM/PTY endpoint.
#[derive(Default)]
pub(crate) struct TcpMirror {
    requested: bool,
    preferred_port: Option<u16>,
    bridge: Option<SerialBridge>,
    error: Option<String>,
    dropped: u64,
}

impl TcpMirror {
    pub fn requested(&self) -> bool {
        self.requested
    }

    pub fn bridge(&self) -> Option<&SerialBridge> {
        self.bridge.as_ref()
    }

    pub fn error(&self) -> Option<&str> {
        self.error.as_deref()
    }

    pub fn dropped(&self) -> u64 {
        self.dropped
    }

    /// Stop/reset must release the listener, client, worker and queued bytes.
    /// Retain only the user's preference for the next application startup.
    pub fn suspend(&mut self) {
        self.bridge = None;
        self.dropped = 0;
        self.error = None;
    }

    pub fn disable(&mut self) {
        self.suspend();
        self.requested = false;
        self.preferred_port = None;
    }

    pub fn enable(&mut self, config: &SerialConfig) {
        if self.bridge.is_some() {
            return;
        }
        self.suspend();
        // A reset can leave an old connection in TIME_WAIT. Ask the OS for
        // another free loopback port if the previous number isn't available.
        let previous = self
            .preferred_port
            .and_then(|port| SerialBridge::open(config.clone(), &format!("tcp:{port}")).ok());
        match previous.map_or_else(|| SerialBridge::open(config.clone(), "tcp:0"), Ok) {
            Ok(bridge) => {
                self.preferred_port = bridge
                    .simulator_endpoint()
                    .parse::<std::net::SocketAddr>()
                    .ok()
                    .map(|address| address.port());
                self.bridge = Some(bridge);
                self.requested = true;
            }
            Err(error) => {
                self.requested = false;
                self.error = Some(error);
            }
        }
    }

    pub fn send(&mut self, bytes: &[u8]) {
        let Some(bridge) = &self.bridge else {
            return;
        };
        if bridge.enqueue(bytes).is_err() {
            // Keep listening after overflow. Report the exact number of lost
            // mirror bytes without disturbing the primary transport.
            self.dropped = self.dropped.saturating_add(bytes.len() as u64);
        }
    }
}

fn transient(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut | io::ErrorKind::Interrupted
    )
}

fn connection_lost(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::BrokenPipe
            | io::ErrorKind::ConnectionReset
            | io::ErrorKind::ConnectionAborted
            | io::ErrorKind::NotConnected
    )
}

fn disconnect_tcp(client: &mut Option<TcpStream>, shared: &Mutex<Shared>) {
    *client = None;
    let mut shared = locked(shared);
    shared.rx.clear();
    shared.tx.clear();
    shared.status.status = "Client disconnected; listening for a new client".into();
}

fn run_transport(
    mut transport: Transport,
    shared: &Mutex<Shared>,
    stop: &AtomicBool,
) -> Result<(), String> {
    while !stop.load(Ordering::Acquire) {
        if let Transport::Tcp { listener, client } = &mut transport {
            if client.is_none() {
                match listener.accept() {
                    Ok((stream, _)) => {
                        stream
                            .set_nonblocking(true)
                            .map_err(|error| error.to_string())?;
                        stream
                            .set_nodelay(true)
                            .map_err(|error| error.to_string())?;
                        *client = Some(stream);
                        locked(shared).status.status = "TCP client connected".into();
                    }
                    Err(error) if transient(&error) => {
                        thread::park_timeout(POLL_INTERVAL);
                        continue;
                    }
                    Err(error) => return Err(error.to_string()),
                }
            }
        }
        let (available, outgoing) = {
            let shared = locked(shared);
            (
                MAX_RX_BYTES - shared.rx.len(),
                shared.tx.iter().take(4096).copied().collect::<Vec<_>>(),
            )
        };
        let mut incoming = [0; MAX_INPUT_CHUNK];
        if available > 0 {
            let count = available.min(incoming.len());
            let result = match &mut transport {
                Transport::Tcp { client, .. } => client
                    .as_mut()
                    .expect("accepted TCP client")
                    .read(&mut incoming[..count]),
                Transport::Device { stream, .. } => stream.read(&mut incoming[..count]),
            };
            match result {
                Ok(0) if matches!(transport, Transport::Tcp { .. }) => {
                    if let Transport::Tcp { client, .. } = &mut transport {
                        disconnect_tcp(client, shared);
                    }
                    continue;
                }
                Ok(count) => {
                    let mut shared = locked(shared);
                    shared.rx.extend(&incoming[..count]);
                    shared.status.received = shared.status.received.saturating_add(count as u64);
                }
                Err(error) if transient(&error) => {}
                Err(error)
                    if connection_lost(&error) && matches!(transport, Transport::Tcp { .. }) =>
                {
                    if let Transport::Tcp { client, .. } = &mut transport {
                        disconnect_tcp(client, shared);
                    }
                    continue;
                }
                Err(error) => return Err(error.to_string()),
            }
        } else if let Transport::Device { stream, com: true } = &transport {
            if stream.pending_input()? > 0 {
                return Err("Serial receive queue is full; reset the application".into());
            }
        }
        if !outgoing.is_empty() {
            let result = match &mut transport {
                Transport::Tcp { client, .. } => client
                    .as_mut()
                    .expect("accepted TCP client")
                    .write(&outgoing),
                Transport::Device { stream, .. } => stream.write(&outgoing),
            };
            match result {
                Ok(count) => {
                    if count > outgoing.len() {
                        return Err("Invalid serial write result".into());
                    }
                    let mut shared = locked(shared);
                    shared.tx.drain(..count);
                    shared.status.sent = shared.status.sent.saturating_add(count as u64);
                }
                Err(error) if transient(&error) => {}
                Err(error)
                    if connection_lost(&error) && matches!(transport, Transport::Tcp { .. }) =>
                {
                    if let Transport::Tcp { client, .. } = &mut transport {
                        disconnect_tcp(client, shared);
                    }
                    continue;
                }
                Err(error) => return Err(error.to_string()),
            }
        }
        thread::park_timeout(POLL_INTERVAL);
    }
    Ok(())
}

#[cfg(windows)]
struct ComStream {
    port: Box<dyn serialport::SerialPort>,
}

#[cfg(windows)]
impl ComStream {
    fn open(name: &str, config: &SerialConfig) -> Result<Self, String> {
        let data_bits = match config.data_bits {
            5 => serialport::DataBits::Five,
            6 => serialport::DataBits::Six,
            7 => serialport::DataBits::Seven,
            _ => serialport::DataBits::Eight,
        };
        let parity = match config.parity.as_str() {
            "odd" => serialport::Parity::Odd,
            "even" => serialport::Parity::Even,
            _ => serialport::Parity::None,
        };
        let stop_bits = if config.stop_bits == 2 {
            serialport::StopBits::Two
        } else {
            serialport::StopBits::One
        };
        let port = serialport::new(name, config.baud_rate)
            .data_bits(data_bits)
            .parity(parity)
            .stop_bits(stop_bits)
            .flow_control(serialport::FlowControl::None)
            .timeout(POLL_INTERVAL)
            .open()
            .map_err(|error| format!("Cannot open {name}: {error}"))?;
        Ok(Self { port })
    }
}

#[cfg(windows)]
impl Read for ComStream {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        self.port.read(buffer)
    }
}
#[cfg(windows)]
impl Write for ComStream {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        self.port.write(buffer)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.port.flush()
    }
}
#[cfg(windows)]
impl ByteStream for ComStream {
    fn pending_input(&self) -> Result<usize, String> {
        self.port
            .bytes_to_read()
            .map(|count| count as usize)
            .map_err(|error| error.to_string())
    }
}

#[cfg(unix)]
struct PtyStream {
    master: std::fs::File,
    // Keep the raw slave alive so startup TX survives before a monitor opens it.
    _slave: std::fs::File,
    name: String,
}

#[cfg(unix)]
impl PtyStream {
    fn open() -> io::Result<Self> {
        use std::os::fd::{AsRawFd, FromRawFd};
        let (mut master, mut slave) = (-1, -1);
        // SAFETY: output pointers are writable and optional arguments are null.
        if unsafe {
            libc::openpty(
                &mut master,
                &mut slave,
                std::ptr::null_mut(),
                std::ptr::null(),
                std::ptr::null(),
            )
        } == -1
        {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: successful openpty returned two owned descriptors; File closes
        // both on any later failure, and they are never independently reused.
        let master = unsafe { std::fs::File::from_raw_fd(master) };
        let slave = unsafe { std::fs::File::from_raw_fd(slave) };
        for descriptor in [master.as_raw_fd(), slave.as_raw_fd()] {
            if unsafe { libc::fcntl(descriptor, libc::F_SETFD, libc::FD_CLOEXEC) } == -1 {
                return Err(io::Error::last_os_error());
            }
        }
        let mut attributes = std::mem::MaybeUninit::<libc::termios>::uninit();
        if unsafe { libc::tcgetattr(slave.as_raw_fd(), attributes.as_mut_ptr()) } == -1 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: tcgetattr initialized the structure; cfmakeraw edits it in place.
        let mut attributes = unsafe { attributes.assume_init() };
        unsafe {
            libc::cfmakeraw(&mut attributes);
        }
        if unsafe { libc::tcsetattr(slave.as_raw_fd(), libc::TCSANOW, &attributes) } == -1 {
            return Err(io::Error::last_os_error());
        }
        let flags = unsafe { libc::fcntl(master.as_raw_fd(), libc::F_GETFL) };
        if flags == -1
            || unsafe { libc::fcntl(master.as_raw_fd(), libc::F_SETFL, flags | libc::O_NONBLOCK) }
                == -1
        {
            return Err(io::Error::last_os_error());
        }
        let mut name = [0 as libc::c_char; 4096];
        let result = unsafe { libc::ttyname_r(slave.as_raw_fd(), name.as_mut_ptr(), name.len()) };
        if result != 0 {
            return Err(io::Error::from_raw_os_error(result));
        }
        // SAFETY: successful ttyname_r writes a NUL-terminated name into buffer.
        let name = unsafe { std::ffi::CStr::from_ptr(name.as_ptr()) }
            .to_str()
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "PTY name is not UTF-8"))?
            .to_owned();
        Ok(Self {
            master,
            _slave: slave,
            name,
        })
    }
}

#[cfg(unix)]
impl Read for PtyStream {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        self.master.read(buffer)
    }
}
#[cfg(unix)]
impl Write for PtyStream {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        self.master.write(buffer)
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
#[cfg(unix)]
impl ByteStream for PtyStream {}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VirtualComPair {
    pub simulator: String,
    pub monitor: String,
    pub provider: String,
}

/// Only documented CNCA<n>/CNCB<n> identities establish a pair. Port-number
/// adjacency, vendor strings, physical devices, and Bluetooth are not evidence.
#[cfg(any(windows, test))]
fn parse_com0com_pairs(text: &str) -> Result<Vec<VirtualComPair>, String> {
    if text.len() > MAX_DISCOVERY_BYTES {
        return Err("com0com listing exceeds 1 MiB".into());
    }
    let mut endpoints = BTreeMap::new();
    let mut invalid = BTreeSet::new();
    for line in text.lines() {
        let line = line.trim();
        let Some((identifier, parameters)) = line.split_once(char::is_whitespace) else {
            continue;
        };
        let identifier = identifier.to_ascii_uppercase();
        let Some(rest) = identifier.strip_prefix("CNC") else {
            continue;
        };
        let (side, number) = rest.split_at_checked(1).unwrap_or(("", ""));
        if !matches!(side, "A" | "B")
            || number.is_empty()
            || number.len() > 6
            || !number.bytes().all(|byte| byte.is_ascii_digit())
        {
            continue;
        }
        let number = number.parse::<u32>().map_err(|error| error.to_string())?;
        let mut options = BTreeMap::new();
        for entry in parameters.trim().split(',') {
            let Some((name, value)) = entry.trim().split_once('=') else {
                invalid.insert(number);
                continue;
            };
            if options.insert(name.to_ascii_lowercase(), value).is_some() {
                invalid.insert(number);
            }
        }
        let mut port = options.get("portname").copied().unwrap_or("");
        if port.eq_ignore_ascii_case("COM#") {
            port = options.get("realportname").copied().unwrap_or("");
        }
        if endpoints
            .insert((number, side == "B"), com_name(port))
            .is_some()
        {
            invalid.insert(number);
        }
        if endpoints.len() > 128 {
            return Err("More than 128 virtual COM endpoints were reported".into());
        }
    }
    let mut occurrences = BTreeMap::new();
    for port in endpoints.values().flatten() {
        *occurrences.entry(port).or_insert(0_usize) += 1;
    }
    let mut pairs = Vec::new();
    for ((number, side), left) in &endpoints {
        if *side || invalid.contains(number) {
            continue;
        }
        let (Some(left), Some(Some(right))) = (left, endpoints.get(&(*number, true))) else {
            continue;
        };
        if left != right && occurrences.get(left) == Some(&1) && occurrences.get(right) == Some(&1)
        {
            pairs.push(VirtualComPair {
                simulator: left.clone(),
                monitor: right.clone(),
                provider: "com0com".into(),
            });
            if pairs.len() > 64 {
                return Err("More than 64 virtual COM pairs were reported".into());
            }
        }
    }
    Ok(pairs)
}

/// Read-only discovery; selecting/opening a pair remains a separate user action.
pub fn discover_pairs() -> Result<Vec<VirtualComPair>, String> {
    #[cfg(windows)]
    {
        let Some(setupc) = find_setupc() else {
            return Ok(Vec::new());
        };
        let listing = setupc_listing(&setupc)?;
        let active: BTreeSet<_> = serialport::available_ports()
            .map_err(|error| error.to_string())?
            .into_iter()
            .filter_map(|port| com_name(&port.port_name))
            .collect();
        Ok(parse_com0com_pairs(&listing)?
            .into_iter()
            .filter(|pair| active.contains(&pair.simulator) && active.contains(&pair.monitor))
            .collect())
    }
    #[cfg(not(windows))]
    {
        Ok(Vec::new())
    }
}

#[cfg(windows)]
fn find_setupc() -> Option<std::path::PathBuf> {
    let mut roots: Vec<_> = ["ProgramW6432", "ProgramFiles", "ProgramFiles(x86)"]
        .into_iter()
        .filter_map(std::env::var_os)
        .map(|root| std::path::PathBuf::from(root).join("com0com"))
        .collect();
    roots.extend(registered_com0com_locations());
    roots
        .into_iter()
        .map(|root| root.join("setupc.exe"))
        .find(|candidate| candidate.is_absolute() && candidate.is_file())
}

#[cfg(windows)]
fn registered_com0com_locations() -> Vec<std::path::PathBuf> {
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::*;
    struct Key(HKEY);
    impl Drop for Key {
        fn drop(&mut self) {
            unsafe {
                RegCloseKey(self.0);
            }
        }
    }
    fn open(parent: HKEY, path: &str) -> Option<Key> {
        let wide: Vec<_> = path.encode_utf16().chain(Some(0)).collect();
        let mut key = std::ptr::null_mut();
        if unsafe {
            RegOpenKeyExW(
                parent,
                wide.as_ptr(),
                0,
                KEY_READ | KEY_WOW64_64KEY,
                &mut key,
            )
        } == ERROR_SUCCESS
        {
            Some(Key(key))
        } else {
            None
        }
    }
    fn string(key: HKEY, name: &str) -> Option<String> {
        let name: Vec<_> = name.encode_utf16().chain(Some(0)).collect();
        let mut value_type = 0;
        let mut bytes = 0;
        if unsafe {
            RegQueryValueExW(
                key,
                name.as_ptr(),
                std::ptr::null(),
                &mut value_type,
                std::ptr::null_mut(),
                &mut bytes,
            )
        } != ERROR_SUCCESS
            || !matches!(value_type, REG_SZ | REG_EXPAND_SZ)
            || bytes == 0
            || bytes > 8192
            || bytes % 2 != 0
        {
            return None;
        }
        let mut buffer = vec![0_u16; bytes as usize / 2];
        if unsafe {
            RegQueryValueExW(
                key,
                name.as_ptr(),
                std::ptr::null(),
                &mut value_type,
                buffer.as_mut_ptr().cast(),
                &mut bytes,
            )
        } != ERROR_SUCCESS
        {
            return None;
        }
        let length = buffer
            .iter()
            .position(|item| *item == 0)
            .unwrap_or(buffer.len());
        String::from_utf16(&buffer[..length]).ok()
    }
    let mut locations = Vec::new();
    for path in [
        r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall",
        r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall",
    ] {
        let Some(key) = open(HKEY_LOCAL_MACHINE, path) else {
            continue;
        };
        for index in 0..4096 {
            let mut name = [0_u16; 512];
            let mut length = name.len() as u32;
            if unsafe {
                RegEnumKeyExW(
                    key.0,
                    index,
                    name.as_mut_ptr(),
                    &mut length,
                    std::ptr::null(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                )
            } != ERROR_SUCCESS
            {
                break;
            }
            let Ok(name) = String::from_utf16(&name[..length as usize]) else {
                continue;
            };
            let Some(item) = open(key.0, &name) else {
                continue;
            };
            if string(item.0, "DisplayName")
                .is_some_and(|name| name.to_ascii_lowercase().contains("com0com"))
            {
                if let Some(location) = string(item.0, "InstallLocation") {
                    locations.push(location.into());
                }
            }
        }
    }
    locations
}

#[cfg(windows)]
fn setupc_listing(executable: &std::path::Path) -> Result<String, String> {
    use std::io::{Seek, SeekFrom};
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::time::{Instant, SystemTime, UNIX_EPOCH};
    static SEQUENCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    struct TempPath(std::path::PathBuf);
    impl Drop for TempPath {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_nanos();
    let path = std::env::temp_dir().join(format!(
        "uvm-com0com-{}-{timestamp}-{}.txt",
        std::process::id(),
        SEQUENCE.fetch_add(1, Ordering::Relaxed)
    ));
    let opened = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .open(&path)
        .map_err(|error| error.to_string())?;
    let _cleanup = TempPath(path);
    // Declared after cleanup so the file closes before its path is removed.
    let mut file = opened;
    let mut child = Command::new(executable)
        .arg("list")
        .stdin(Stdio::null())
        .stdout(file.try_clone().map_err(|error| error.to_string())?)
        .stderr(Stdio::null())
        .creation_flags(0x08000000)
        .spawn()
        .map_err(|error| format!("Cannot list installed com0com pairs: {error}"))?;
    let deadline = Instant::now() + Duration::from_secs(5);
    let exit = loop {
        match child.try_wait() {
            Ok(Some(exit)) => break exit,
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(10)),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("com0com discovery timed out".into());
            }
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(error.to_string());
            }
        }
    };
    if !exit.success() {
        return Err(format!("com0com discovery failed: {exit}"));
    }
    if file.metadata().map_err(|error| error.to_string())?.len() > MAX_DISCOVERY_BYTES as u64 {
        return Err("com0com listing exceeds 1 MiB".into());
    }
    file.seek(SeekFrom::Start(0))
        .map_err(|error| error.to_string())?;
    let mut output = Vec::new();
    (&mut file)
        .take((MAX_DISCOVERY_BYTES + 1) as u64)
        .read_to_end(&mut output)
        .map_err(|error| error.to_string())?;
    if output.len() > MAX_DISCOVERY_BYTES {
        return Err("com0com listing exceeds 1 MiB".into());
    }
    Ok(String::from_utf8_lossy(&output).into_owned())
}

#[cfg(test)]
#[path = "serial_tests.rs"]
mod tests;
