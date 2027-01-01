// SilicTS bounded networking providers. Project license not yet selected.
//! Built-in asynchronous imports share one contract between desktop sockets and
//! the ESP-IDF backend. Tokens are opaque, mount-bound native values, not numbers.

use crate::native::Type::{Buffer, Data, Handle, Number, Primitive, String as Text, Void};
use crate::native_async::Binding;

pub const TCP_LISTENER: u8 = 1;
pub const TCP_SOCKET: u8 = 2;
pub const HTTP_SERVER: u8 = 3;
pub const HTTP_REQUEST: u8 = 4;
pub const UDP_SOCKET: u8 = 5;
pub const TLS_LISTENER: u8 = 6;
pub const TLS_SOCKET: u8 = 7;
pub const WS_SOCKET: u8 = 8;
pub const MAX_CONNECTIONS: usize = 8;
pub const MAX_LISTENERS: usize = 4;
pub const MAX_CHUNK: usize = 4096;
pub const MAX_HEADERS: usize = 4096;
pub const MAX_BODY: usize = 16384;

macro_rules! binding {
    ($name:literal, $version:literal, [$($parameter:expr),*], $result:expr) => {
        Binding { name: $name, version: $version, parameters: &[$($parameter),*], result: $result }
    };
}
/// One version per operation. Metadata results are typed native data (v2);
/// Wi-Fi, TLS and HTTP response setup take typed arguments, never JSON. The
/// earlier JSON forms are intentionally not accepted.
pub static BINDINGS: &[Binding] = &[
    // Station: ssid, password, timeoutMs, powerSave ("" = default). A separate
    // access point import lets firmware omit the driver's SoftAP code.
    binding!("silicts.wifi.start", 4, [Text, Text, Number, Text], Data),
    // ssid, password, channel, maxClients
    binding!(
        "silicts.wifi.startAccessPoint",
        2,
        [Text, Text, Number, Number],
        Data
    ),
    binding!("silicts.wifi.stop", 1, [], Void),
    binding!("silicts.wifi.wait", 2, [Number], Data),
    binding!("silicts.net.info", 2, [], Data),
    binding!("silicts.net.lookup", 1, [Text, Number], Text),
    binding!("silicts.tcp.listen", 1, [Text, Number], Handle),
    binding!("silicts.tcp.accept", 1, [Handle, Number], Handle),
    binding!("silicts.tcp.connect", 1, [Text, Number, Number], Handle),
    binding!("silicts.tcp.read", 1, [Handle, Number, Number], Buffer),
    binding!("silicts.tcp.write", 1, [Handle, Buffer, Number], Primitive(6)),
    binding!("silicts.tcp.close", 1, [Handle], Void),
    binding!("silicts.tcp.info", 2, [Handle], Data),
    binding!("silicts.http.listen", 1, [Text, Number], Handle),
    binding!("silicts.http.next", 1, [Handle, Number], Handle),
    binding!("silicts.http.info", 2, [Handle], Data),
    binding!("silicts.http.body", 1, [Handle, Number, Number], Buffer),
    // Headers are CRLF-terminated "name: value" lines.
    binding!("silicts.http.respondStart", 2, [Handle, Number, Text], Void),
    binding!("silicts.http.write", 1, [Handle, Buffer, Number], Primitive(6)),
    binding!("silicts.http.finish", 1, [Handle], Void),
    binding!("silicts.http.close", 1, [Handle], Void),
    binding!("silicts.udp.bind", 1, [Text, Number], Handle),
    binding!("silicts.udp.receive", 1, [Handle, Number, Number], Buffer),
    binding!(
        "silicts.udp.send",
        1,
        [Handle, Text, Number, Buffer, Number],
        Primitive(6)
    ),
    binding!("silicts.udp.info", 2, [Handle], Data),
    binding!("silicts.udp.close", 1, [Handle], Void),
    binding!("silicts.tls.setTime", 1, [Number], Void),
    // host, port, certificate PEM, private key PEM
    binding!("silicts.tls.listen", 2, [Text, Number, Text, Text], Handle),
    // host, port, CA PEM, serverName ("" = host), timeoutMs
    binding!(
        "silicts.tls.connect",
        2,
        [Text, Number, Text, Text, Number],
        Handle
    ),
    // host, port, serverName ("" = host), timeoutMs. Only this import needs public roots.
    binding!(
        "silicts.tls.connectDefault",
        1,
        [Text, Number, Text, Number],
        Handle
    ),
    binding!("silicts.tls.accept", 1, [Handle, Number], Handle),
    binding!("silicts.tls.read", 1, [Handle, Number, Number], Buffer),
    binding!("silicts.tls.write", 1, [Handle, Buffer, Number], Primitive(6)),
    binding!("silicts.tls.close", 1, [Handle], Void),
    binding!("silicts.tls.info", 2, [Handle], Data),
    binding!("silicts.tls.httpListen", 2, [Text, Number, Text, Text], Handle),
    binding!("silicts.ws.upgrade", 1, [Handle, Text], Handle),
    binding!("silicts.ws.read", 1, [Handle, Number, Number], Buffer),
    binding!("silicts.ws.write", 1, [Handle, Buffer, Number], Primitive(6)),
    binding!("silicts.ws.close", 1, [Handle], Void),
];

#[cfg(not(target_os = "espidf"))]
#[path = "network_dns.rs"]
mod dns;
#[cfg(not(target_os = "espidf"))]
#[path = "network_host.rs"]
mod host;
#[cfg(not(target_os = "espidf"))]
#[path = "network_http.rs"]
mod http;
#[cfg(not(target_os = "espidf"))]
#[path = "network_tls.rs"]
mod tls;
#[cfg(not(target_os = "espidf"))]
#[path = "network_websocket.rs"]
mod websocket;
#[cfg(not(target_os = "espidf"))]
pub use host::Service;
