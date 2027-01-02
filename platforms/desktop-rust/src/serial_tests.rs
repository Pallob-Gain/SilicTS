// uVM native serial transport tests. Project license not yet selected.
use super::*;
use std::time::Instant;

fn config() -> SerialConfig {
    SerialConfig {
        port: 1,
        baud_rate: 115200,
        data_bits: 8,
        parity: "none".into(),
        stop_bits: 1,
    }
}

fn wait(mut predicate: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(3);
    while !predicate() {
        assert!(Instant::now() < deadline, "serial test timed out");
        thread::sleep(Duration::from_millis(5));
    }
}

fn receive(bridge: &SerialBridge, length: usize) -> Vec<u8> {
    let mut data = Vec::new();
    wait(|| {
        let chunk = bridge.take_input();
        assert!(chunk.len() <= MAX_INPUT_CHUNK);
        data.extend(chunk);
        data.len() >= length
    });
    assert_eq!(data.len(), length);
    data
}

fn client(bridge: &SerialBridge) -> TcpStream {
    let client = TcpStream::connect(bridge.monitor_endpoint().unwrap()).unwrap();
    client
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    client
        .set_write_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    client
}

#[test]
fn mappings_normalize_native_endpoints_and_reject_ambiguous_devices() {
    for (input, expected) in [
        ("AUTO", "auto"),
        ("PtY", "pty"),
        ("com11:com12", "COM11:COM12"),
        ("COM9999", "COM9999"),
        ("tcp:00000", "tcp:0"),
        ("TCP:65535", "tcp:65535"),
    ] {
        assert_eq!(Endpoint::parse(input).unwrap().to_string(), expected);
    }
    for input in [
        "",
        "auto ",
        "COM0",
        "COM01",
        "COM10000",
        "COM11:COM11",
        "COM11:",
        "COM11:COM12:COM13",
        "tcp:-1",
        "tcp:65536",
        "tcp:000000",
        "tcp:1.0",
        "/dev/ttyUSB0",
        "\\\\.\\COM4",
    ] {
        assert!(Endpoint::parse(input).is_err(), "accepted {input}");
    }
    let (_, pair) = parse_mapping("uart2=com11:com12").unwrap();
    assert_eq!(pair.claimed_ports(), ["COM11", "COM12"]);
    assert_eq!(Endpoint::parse("auto").unwrap().claimed_ports().len(), 0);
    for input in ["UART3=auto", "UART01=auto", "UART1", "UART1=auto=pty"] {
        assert!(parse_mapping(input).is_err());
    }
}

#[test]
fn invalid_uart_configuration_fails_before_any_endpoint_is_opened() {
    for change in 0..6 {
        let mut config = config();
        match change {
            0 => config.port = 3,
            1 => config.baud_rate = 0,
            2 => config.baud_rate = 5_000_001,
            3 => config.data_bits = 9,
            4 => config.parity = "mark".into(),
            _ => config.stop_bits = 0,
        }
        assert!(SerialBridge::open(config, "tcp:0").is_err());
    }
}

#[cfg(windows)]
#[test]
fn windows_auto_requires_setup_and_never_substitutes_a_socket() {
    assert!(
        SerialBridge::open(config(), "auto")
            .err()
            .unwrap()
            .contains("setup required")
    );
    assert!(
        SerialBridge::open(config(), "pty")
            .err()
            .unwrap()
            .contains("POSIX")
    );
}

#[cfg(unix)]
#[test]
fn posix_rejects_windows_devices_without_opening_an_unrelated_path() {
    assert!(
        SerialBridge::open(config(), "COM11:COM12")
            .err()
            .unwrap()
            .contains("require Windows")
    );
}

#[test]
fn explicit_tcp_preserves_startup_and_all_byte_values_then_releases_listener() {
    let mut bridge = SerialBridge::open(config(), "tcp:0").unwrap();
    assert_eq!(bridge.kind(), "tcp");
    assert_eq!(
        bridge.simulator_endpoint(),
        bridge.monitor_endpoint().unwrap()
    );
    assert!(bridge.snapshot().ready);
    let bytes: Vec<u8> = (0..=255).collect();
    bridge.enqueue(&bytes).unwrap();
    let mut peer = client(&bridge);
    let mut received = [0; 256];
    peer.read_exact(&mut received).unwrap();
    assert_eq!(received.as_slice(), bytes);
    peer.write_all(&bytes).unwrap();
    assert_eq!(receive(&bridge, bytes.len()), bytes);
    wait(|| bridge.snapshot().sent == 256 && bridge.snapshot().received == 256);
    let address = bridge.simulator_endpoint().to_owned();
    bridge.close();
    assert!(!bridge.snapshot().ready);
    assert!(bridge.worker.is_none());
    assert!(bridge.enqueue(b"closed").is_err());
    assert!(bridge.take_input().is_empty());
    assert!(TcpStream::connect(address).is_err());
    bridge.close();
}

#[test]
fn tcp_receive_backpressure_and_bounded_transmit_are_lossless() {
    let mut bridge = SerialBridge::open(config(), "tcp:0").unwrap();
    let bytes: Vec<u8> = (0..MAX_TX_BYTES).map(|index| (index % 256) as u8).collect();
    bridge.enqueue(&bytes).unwrap();
    assert!(bridge.enqueue(&[1]).is_err());
    assert_eq!(locked(&bridge.shared).tx.len(), MAX_TX_BYTES);
    let mut peer = client(&bridge);
    let mut outgoing = vec![0; MAX_TX_BYTES];
    peer.read_exact(&mut outgoing).unwrap();
    assert_eq!(outgoing, bytes);
    peer.write_all(&bytes[..MAX_RX_BYTES * 2]).unwrap();
    wait(|| locked(&bridge.shared).rx.len() == MAX_RX_BYTES);
    thread::sleep(Duration::from_millis(20));
    assert_eq!(bridge.snapshot().received, MAX_RX_BYTES as u64);
    assert_eq!(
        receive(&bridge, MAX_RX_BYTES * 2),
        bytes[..MAX_RX_BYTES * 2]
    );
    assert!(bridge.snapshot().error.is_none());
    bridge.close();
}

#[test]
fn serial_mirror_retains_a_bounded_queue_and_releases_the_listener() {
    let mut mirror = TcpMirror::default();
    assert!(mirror.bridge().is_none());
    mirror.enable(&config());
    let address = mirror.bridge().unwrap().simulator_endpoint().to_owned();
    mirror.send(&vec![23; MAX_TX_BYTES]);
    mirror.send(&[10, 20, 30]);
    assert_eq!(mirror.dropped(), 3);
    let mut client = client(mirror.bridge().unwrap());
    let mut bytes = vec![0; MAX_TX_BYTES];
    client.read_exact(&mut bytes).unwrap();
    assert_eq!(bytes, vec![23; MAX_TX_BYTES]);
    mirror.send(&[42]);
    client.read_exact(&mut bytes[..1]).unwrap();
    assert_eq!(bytes[0], 42);
    mirror.disable();
    assert_eq!(mirror.dropped(), 0);
    assert!(!mirror.requested());
    assert!(TcpStream::connect(address).is_err());
}

#[test]
fn tcp_disconnect_discards_queues_and_accepts_a_new_client() {
    let mut bridge = SerialBridge::open(config(), "tcp:0").unwrap();
    let mut peer = client(&bridge);
    peer.write_all(b"old").unwrap();
    wait(|| bridge.snapshot().received == 3);
    drop(peer);
    wait(|| bridge.snapshot().status.contains("disconnected"));
    assert!(bridge.take_input().is_empty());
    bridge.enqueue(b"new").unwrap();
    let mut replacement = client(&bridge);
    let mut buffer = [0; 3];
    replacement.read_exact(&mut buffer).unwrap();
    assert_eq!(&buffer, b"new");
    replacement.write_all(b"ok").unwrap();
    assert_eq!(receive(&bridge, 2), b"ok");
    bridge.close();
}

struct FakeDevice {
    incoming: VecDeque<u8>,
    written: Arc<Mutex<Vec<u8>>>,
    dropped: Arc<AtomicBool>,
    failure: bool,
    blocked: bool,
}

impl Read for FakeDevice {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if self.failure {
            return Err(io::Error::other("test device disconnected"));
        }
        let count = buffer.len().min(self.incoming.len());
        if count == 0 {
            return Err(io::Error::from(io::ErrorKind::WouldBlock));
        }
        for slot in &mut buffer[..count] {
            *slot = self.incoming.pop_front().unwrap();
        }
        Ok(count)
    }
}
impl Write for FakeDevice {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if self.blocked {
            return Err(io::Error::from(io::ErrorKind::TimedOut));
        }
        let count = bytes.len().min(3);
        self.written
            .lock()
            .unwrap()
            .extend_from_slice(&bytes[..count]);
        Ok(count)
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
impl ByteStream for FakeDevice {
    fn pending_input(&self) -> Result<usize, String> {
        Ok(self.incoming.len())
    }
}
impl Drop for FakeDevice {
    fn drop(&mut self) {
        self.dropped.store(true, Ordering::Release);
    }
}

fn fake_device(
    incoming: VecDeque<u8>,
    failure: bool,
    blocked: bool,
) -> (FakeDevice, Arc<Mutex<Vec<u8>>>, Arc<AtomicBool>) {
    let written = Arc::new(Mutex::new(Vec::new()));
    let dropped = Arc::new(AtomicBool::new(false));
    (
        FakeDevice {
            incoming,
            written: Arc::clone(&written),
            dropped: Arc::clone(&dropped),
            failure,
            blocked,
        },
        written,
        dropped,
    )
}

fn fake_bridge(device: FakeDevice) -> SerialBridge {
    SerialBridge::start(
        1,
        "com",
        "COM11".into(),
        Some("COM12".into()),
        "COM connected".into(),
        Transport::Device {
            stream: Box::new(device),
            com: true,
        },
    )
    .unwrap()
}

#[test]
fn com_worker_preserves_partial_writes_and_closes_owned_handle() {
    let (device, written, dropped) = fake_device(VecDeque::from([0, 255]), false, false);
    let mut bridge = fake_bridge(device);
    bridge.enqueue(b"serial data").unwrap();
    assert_eq!(receive(&bridge, 2), [0, 255]);
    wait(|| written.lock().unwrap().as_slice() == b"serial data");
    assert_eq!(bridge.kind(), "com");
    assert_eq!(bridge.simulator_endpoint(), "COM11");
    assert_eq!(bridge.monitor_endpoint(), Some("COM12"));
    bridge.close();
    assert!(dropped.load(Ordering::Acquire));
    assert_eq!(bridge.snapshot().sent, 11);
}

#[test]
fn com_receive_overflow_closes_and_clears_the_transport() {
    let (device, _, dropped) = fake_device(vec![0; MAX_RX_BYTES + 1].into(), false, false);
    let mut bridge = fake_bridge(device);
    wait(|| bridge.snapshot().error.is_some());
    assert!(
        bridge
            .snapshot()
            .error
            .unwrap()
            .contains("receive queue is full")
    );
    assert!(bridge.take_input().is_empty());
    assert!(bridge.enqueue(b"closed").is_err());
    bridge.close();
    assert!(dropped.load(Ordering::Acquire));
}

#[test]
fn device_failure_or_slow_consumer_releases_resources_without_unbounded_queues() {
    let (device, _, dropped) = fake_device(VecDeque::new(), true, false);
    let mut bridge = fake_bridge(device);
    wait(|| bridge.snapshot().error.is_some());
    assert!(
        bridge
            .snapshot()
            .error
            .unwrap()
            .contains("test device disconnected")
    );
    bridge.close();
    assert!(dropped.load(Ordering::Acquire));
    let (device, _, dropped) = fake_device(VecDeque::new(), false, true);
    let bridge = fake_bridge(device);
    bridge.enqueue(&vec![0; MAX_TX_BYTES]).unwrap();
    assert!(bridge.enqueue(&[1]).is_err());
    let started = Instant::now();
    drop(bridge);
    assert!(started.elapsed() < Duration::from_secs(1));
    assert!(dropped.load(Ordering::Acquire));
}

#[test]
fn pair_discovery_requires_matching_provider_identity_not_neighboring_numbers() {
    let pairs = parse_com0com_pairs("CNCA0 PortName=COM11\nCNCB0 PortName=COM12\nCNCA1 PortName=COM#,RealPortName=COM21\nCNCB1 PortName=COM#,RealPortName=COM22\nBluetooth COM31\nUSB COM32").unwrap();
    assert_eq!(pairs.len(), 2);
    assert_eq!(
        pairs[0],
        VirtualComPair {
            simulator: "COM11".into(),
            monitor: "COM12".into(),
            provider: "com0com".into()
        }
    );
    assert_eq!(pairs[1].simulator, "COM21");
    for listing in [
        "CNCA0 PortName=COM11\nCNCB0 PortName=COM11",
        "CNCA0 PortName=COM11\nCNCB1 PortName=COM12",
        "CNCA0 PortName=COM11\nCNCA0 PortName=COM11\nCNCB0 PortName=COM12",
        "CNCA0 PortName=COM11,PortName=COM13\nCNCB0 PortName=COM12",
        "CNCA0 PortName=COM11\nCNCB0 PortName=COM12\nCNCA1 PortName=COM11\nCNCB1 PortName=COM14",
        "CNCA0 PortName=COM#\nCNCB0 PortName=COM12",
    ] {
        assert!(
            parse_com0com_pairs(listing).unwrap().is_empty(),
            "{listing}"
        );
    }
    assert!(parse_com0com_pairs(&"x".repeat(MAX_DISCOVERY_BYTES + 1)).is_err());
}

#[cfg(unix)]
fn pty_monitor(path: &str) -> std::fs::File {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY)
        .open(path)
        .unwrap()
}

#[cfg(unix)]
fn pty_read(file: &mut std::fs::File, length: usize) -> Vec<u8> {
    let mut bytes = Vec::new();
    wait(|| {
        let mut part = [0; 4096];
        match file.read(&mut part) {
            Ok(count) => bytes.extend_from_slice(&part[..count]),
            Err(error) if transient(&error) => {}
            Err(error) => panic!("PTY read failed: {error}"),
        }
        bytes.len() >= length
    });
    assert_eq!(bytes.len(), length);
    bytes
}

#[cfg(unix)]
#[test]
fn native_pty_preserves_raw_startup_binary_data_reopen_and_cleanup() {
    use std::os::fd::AsRawFd;
    let mut bridge = SerialBridge::open(config(), "auto").unwrap();
    assert_eq!(bridge.kind(), "pty");
    assert_eq!(bridge.simulator_endpoint(), "PTY master");
    let name = bridge.monitor_endpoint().unwrap().to_owned();
    bridge.enqueue(b"ready\r\n").unwrap();
    wait(|| bridge.snapshot().sent == 7);
    let mut monitor = pty_monitor(&name);
    assert_eq!(pty_read(&mut monitor, 7), b"ready\r\n");
    let bytes: Vec<u8> = (0..=255).collect();
    monitor.write_all(&bytes).unwrap();
    assert_eq!(receive(&bridge, 256), bytes);
    bridge.enqueue(&bytes).unwrap();
    assert_eq!(pty_read(&mut monitor, 256), bytes);
    drop(monitor);
    bridge.enqueue(b"reopened").unwrap();
    let mut monitor = pty_monitor(&name);
    assert_eq!(pty_read(&mut monitor, 8), b"reopened");
    bridge.close();
    let mut descriptor = libc::pollfd {
        fd: monitor.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    assert!(unsafe { libc::poll(&mut descriptor, 1, 500) } > 0);
    assert_ne!(descriptor.revents & libc::POLLHUP, 0);
    assert!(
        std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&name)
            .is_err()
    );
    assert!(bridge.worker.is_none());
    assert!(!bridge.snapshot().ready);
}

#[cfg(unix)]
#[test]
fn native_pty_backpressure_preserves_large_output_and_replacement_endpoint() {
    let mut bridge = SerialBridge::open(config(), "pty").unwrap();
    let bytes: Vec<u8> = (0..MAX_TX_BYTES).map(|index| (index % 256) as u8).collect();
    bridge.enqueue(&bytes).unwrap();
    let mut monitor = pty_monitor(bridge.monitor_endpoint().unwrap());
    assert_eq!(pty_read(&mut monitor, bytes.len()), bytes);
    assert!(bridge.snapshot().error.is_none());
    bridge.close();
    let mut replacement = SerialBridge::open(config(), "pty").unwrap();
    let mut second = pty_monitor(replacement.monitor_endpoint().unwrap());
    replacement.enqueue(b"fresh").unwrap();
    assert_eq!(pty_read(&mut second, 5), b"fresh");
    replacement.close();
}
