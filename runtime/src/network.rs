// SilicTS bounded networking providers. Project license not yet selected.
//! Built-in asynchronous imports share one contract between desktop sockets and
//! the ESP-IDF backend. Tokens are opaque, mount-bound native values, not numbers.

use crate::native::Type::{Buffer, Data, Handle, Number, String as Text, Void};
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
    ($name:literal, [$($parameter:expr),*], $result:expr) => {
        Binding { name: $name, version: 1, parameters: &[$($parameter),*], result: $result }
    };
}
pub static BINDINGS: &[Binding] = &[
    binding!("silicts.wifi.start", [Text], Text),
    Binding {
        name: "silicts.wifi.start",
        version: 2,
        parameters: &[Text],
        result: Data,
    },
    binding!("silicts.wifi.stop", [], Void),
    binding!("silicts.wifi.wait", [Number], Text),
    Binding {
        name: "silicts.wifi.wait",
        version: 2,
        parameters: &[Number],
        result: Data,
    },
    binding!("silicts.net.info", [], Text),
    Binding {
        name: "silicts.net.info",
        version: 2,
        parameters: &[],
        result: Data,
    },
    binding!("silicts.net.lookup", [Text, Number], Text),
    binding!("silicts.tcp.listen", [Text, Number], Handle),
    binding!("silicts.tcp.accept", [Handle, Number], Handle),
    binding!("silicts.tcp.connect", [Text, Number, Number], Handle),
    binding!("silicts.tcp.read", [Handle, Number, Number], Buffer),
    binding!("silicts.tcp.write", [Handle, Buffer, Number], Number),
    binding!("silicts.tcp.close", [Handle], Void),
    binding!("silicts.tcp.info", [Handle], Text),
    Binding {
        name: "silicts.tcp.info",
        version: 2,
        parameters: &[Handle],
        result: Data,
    },
    binding!("silicts.http.listen", [Text, Number], Handle),
    binding!("silicts.http.next", [Handle, Number], Handle),
    binding!("silicts.http.info", [Handle], Text),
    Binding {
        name: "silicts.http.info",
        version: 2,
        parameters: &[Handle],
        result: Data,
    },
    binding!("silicts.http.body", [Handle, Number, Number], Buffer),
    binding!("silicts.http.respondStart", [Handle, Number, Text], Void),
    binding!("silicts.http.write", [Handle, Buffer, Number], Number),
    binding!("silicts.http.finish", [Handle], Void),
    binding!("silicts.http.close", [Handle], Void),
    binding!("silicts.udp.bind", [Text, Number], Handle),
    binding!("silicts.udp.receive", [Handle, Number, Number], Buffer),
    binding!(
        "silicts.udp.send",
        [Handle, Text, Number, Buffer, Number],
        Number
    ),
    binding!("silicts.udp.info", [Handle], Text),
    Binding {
        name: "silicts.udp.info",
        version: 2,
        parameters: &[Handle],
        result: Data,
    },
    binding!("silicts.udp.close", [Handle], Void),
    binding!("silicts.tls.setTime", [Number], Void),
    binding!("silicts.tls.listen", [Text, Number, Text], Handle),
    binding!("silicts.tls.connect", [Text, Number, Text, Number], Handle),
    binding!("silicts.tls.accept", [Handle, Number], Handle),
    binding!("silicts.tls.read", [Handle, Number, Number], Buffer),
    binding!("silicts.tls.write", [Handle, Buffer, Number], Number),
    binding!("silicts.tls.close", [Handle], Void),
    binding!("silicts.tls.info", [Handle], Text),
    Binding {
        name: "silicts.tls.info",
        version: 2,
        parameters: &[Handle],
        result: Data,
    },
    binding!("silicts.tls.httpListen", [Text, Number, Text], Handle),
    binding!("silicts.ws.upgrade", [Handle, Text], Handle),
    binding!("silicts.ws.read", [Handle, Number, Number], Buffer),
    binding!("silicts.ws.write", [Handle, Buffer, Number], Number),
    binding!("silicts.ws.close", [Handle], Void),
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
