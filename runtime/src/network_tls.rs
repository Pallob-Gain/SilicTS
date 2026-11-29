// SilicTS nonblocking desktop TLS transport. Project license not selected.
use super::http::{self, Scalar};
use rustls::pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer, ServerName, UnixTime};
use rustls::{
    ClientConfig, ClientConnection, Connection, RootCertStore, ServerConfig, ServerConnection,
};
use std::io::{self, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
use std::sync::Arc;
use std::time::{Duration, Instant};

#[derive(Clone, Debug)]
pub(super) struct Clock {
    pub milliseconds: u64,
    pub since: Instant,
}
impl rustls::time_provider::TimeProvider for Clock {
    fn current_time(&self) -> Option<UnixTime> {
        Some(UnixTime::since_unix_epoch(
            Duration::from_millis(self.milliseconds) + self.since.elapsed(),
        ))
    }
}
fn configuration(
    json: &str,
    keys: &[&str],
) -> Result<std::collections::BTreeMap<String, Scalar>, String> {
    if json.len() > 12288 {
        return Err("TLS configuration exceeds 12288 bytes".into());
    }
    let values = http::parse_object_with_limit(json, 12288)?;
    for (key, value) in &values {
        if !keys.contains(&key.as_str())
            || !matches!(value, Scalar::Text(s) if !s.contains('\0') && s.len() <= 8192)
        {
            return Err(format!("Invalid TLS configuration field {key}"));
        }
    }
    Ok(values)
}
fn required<'a>(
    values: &'a std::collections::BTreeMap<String, Scalar>,
    key: &str,
) -> Result<&'a str, String> {
    match values.get(key) {
        Some(Scalar::Text(s)) if !s.is_empty() => Ok(s),
        _ => Err(format!("TLS requires {key}")),
    }
}
fn certificates(pem: &str) -> Result<Vec<CertificateDer<'static>>, String> {
    let certs: Vec<_> = CertificateDer::pem_slice_iter(pem.as_bytes())
        .collect::<Result<_, _>>()
        .map_err(|_| "Invalid TLS certificate PEM")?;
    if certs.is_empty() || certs.len() > 8 {
        return Err("TLS requires 1..8 certificates".into());
    }
    Ok(certs)
}
pub(super) fn server_config(json: &str) -> Result<Arc<ServerConfig>, String> {
    let values = configuration(json, &["certificate", "privateKey"])?;
    let certs = certificates(required(&values, "certificate")?)?;
    let key = PrivateKeyDer::from_pem_slice(required(&values, "privateKey")?.as_bytes())
        .map_err(|_| "Invalid TLS private key PEM")?;
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut config = ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|_| "TLS protocol configuration failed")?
        .with_no_client_auth()
        .with_single_cert(certs, key)
        .map_err(|_| "TLS certificate/private key mismatch")?;
    config.max_fragment_size = Some(4096);
    config.send_tls13_tickets = 0;
    Ok(Arc::new(config))
}
pub(super) fn client_config(
    json: &str,
    host: &str,
    clock: Option<&Clock>,
) -> Result<(Arc<ClientConfig>, ServerName<'static>), String> {
    let values = configuration(json, &["ca", "serverName"])?;
    let mut roots = RootCertStore::empty();
    for certificate in certificates(required(&values, "ca")?)? {
        roots
            .add(certificate)
            .map_err(|_| "Invalid TLS CA certificate")?;
    }
    let name = match values.get("serverName") {
        Some(Scalar::Text(value)) => value.as_str(),
        _ => host,
    };
    // Validate identity independently of the resolved destination. In particular,
    // never reinterpret alternate numeric IP forms as a DNS certificate name.
    super::dns::host(name).map_err(|error| format!("Invalid TLS serverName: {error}"))?;
    let name = ServerName::try_from(name.to_owned()).map_err(|_| "Invalid TLS serverName")?;
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut config = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|_| "TLS protocol configuration failed")?
        .with_root_certificates(roots)
        .with_no_client_auth();
    config.max_fragment_size = Some(4096);
    if let Some(clock) = clock {
        config.time_provider = Arc::new(clock.clone());
    }
    Ok((Arc::new(config), name))
}
pub(super) enum Stream {
    Plain(TcpStream),
    Secure {
        socket: TcpStream,
        connection: Box<Connection>,
        eof: bool,
        closing: bool,
    },
}
impl Stream {
    pub fn client(
        socket: TcpStream,
        config: Arc<ClientConfig>,
        name: ServerName<'static>,
    ) -> Result<Self, String> {
        let connection =
            ClientConnection::new(config, name).map_err(|_| "TLS client setup failed")?;
        Ok(Self::secure(socket, Connection::Client(connection)))
    }
    fn secure(socket: TcpStream, mut connection: Connection) -> Self {
        connection.set_buffer_limit(Some(8192));
        Self::Secure {
            socket,
            connection: Box::new(connection),
            eof: false,
            closing: false,
        }
    }
    pub fn is_secure(&self) -> bool {
        matches!(self, Self::Secure { .. })
    }
    pub fn socket(&self) -> &TcpStream {
        match self {
            Self::Plain(s) | Self::Secure { socket: s, .. } => s,
        }
    }
    pub fn local_addr(&self) -> io::Result<SocketAddr> {
        self.socket().local_addr()
    }
    pub fn peer_addr(&self) -> io::Result<SocketAddr> {
        self.socket().peer_addr()
    }
    pub fn set_nonblocking(&self, value: bool) -> io::Result<()> {
        self.socket().set_nonblocking(value)
    }
    pub fn set_nodelay(&self, value: bool) -> io::Result<()> {
        self.socket().set_nodelay(value)
    }
    pub fn shutdown(&self, how: Shutdown) -> io::Result<()> {
        self.socket().shutdown(how)
    }
    /// Queue close_notify once, flush it without blocking, then half-close TCP.
    pub fn finish_write(&mut self) -> io::Result<()> {
        if let Self::Secure {
            connection,
            closing,
            ..
        } = self
        {
            if !*closing {
                connection.send_close_notify();
                *closing = true;
            }
        }
        self.flush()?;
        self.shutdown(Shutdown::Write)
    }
    pub fn handshake(&mut self) -> io::Result<bool> {
        self.pump()?;
        Ok(match self {
            Self::Plain(_) => true,
            Self::Secure { connection, .. } => {
                !connection.is_handshaking() && !connection.wants_write()
            }
        })
    }
    /// One bounded ciphertext read and write per owner poll. Never blocks.
    fn pump(&mut self) -> io::Result<()> {
        if let Self::Secure {
            socket,
            connection,
            eof,
            ..
        } = self
        {
            if connection.wants_write() {
                match connection.write_tls(socket) {
                    Ok(_) => (),
                    Err(e) if pending(&e) => (),
                    Err(e) => return Err(e),
                }
            }
            if connection.wants_read() && !*eof {
                match connection.read_tls(socket) {
                    Ok(0) => *eof = true,
                    Ok(_) => {
                        connection.process_new_packets().map_err(|e| {
                            io::Error::new(io::ErrorKind::InvalidData, format!("TLS: {e}"))
                        })?;
                    }
                    Err(e) if pending(&e) => (),
                    Err(e) => return Err(e),
                }
            }
            if *eof && connection.is_handshaking() {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "TLS handshake ended early",
                ));
            }
        }
        Ok(())
    }
}
fn pending(e: &io::Error) -> bool {
    matches!(
        e.kind(),
        io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
    )
}
impl Read for Stream {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        self.pump()?;
        match self {
            Self::Plain(s) => s.read(bytes),
            Self::Secure { connection, .. } => connection.reader().read(bytes),
        }
    }
}
impl Write for Stream {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.pump()?;
        match self {
            Self::Plain(s) => s.write(bytes),
            Self::Secure { connection, .. } => {
                if connection.is_handshaking() {
                    return Err(io::ErrorKind::WouldBlock.into());
                }
                connection.writer().write(bytes)
            }
        }
    }
    fn flush(&mut self) -> io::Result<()> {
        self.pump()?;
        match self {
            Self::Plain(s) => s.flush(),
            Self::Secure { connection, .. } if connection.wants_write() => {
                Err(io::ErrorKind::WouldBlock.into())
            }
            _ => Ok(()),
        }
    }
}
pub(super) struct Listener {
    pub socket: TcpListener,
    pub tls: Option<Arc<ServerConfig>>,
}
impl Listener {
    pub fn local_addr(&self) -> io::Result<SocketAddr> {
        self.socket.local_addr()
    }
    pub fn accept(&self) -> io::Result<(Stream, SocketAddr)> {
        let (socket, peer) = self.socket.accept()?;
        socket.set_nonblocking(true)?;
        socket.set_nodelay(true)?;
        let stream = match &self.tls {
            None => Stream::Plain(socket),
            Some(config) => Stream::secure(
                socket,
                Connection::Server(
                    ServerConnection::new(config.clone()).map_err(io::Error::other)?,
                ),
            ),
        };
        Ok((stream, peer))
    }
}
