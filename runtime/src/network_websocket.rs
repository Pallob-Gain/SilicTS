// SilicTS WebSocket opening handshake. Project license not selected.
// RFC 6455 server validation; frame processing is in the executable SDK.
use super::http::{self, Head};
use base64::{engine::general_purpose::STANDARD, Engine};
use sha1::{Digest, Sha1};

pub(super) fn handshake(head: &Head, protocol: &str) -> Result<Vec<u8>, String> {
    let get = |name: &str| head.headers.get(name).map(String::as_str).unwrap_or("");
    let connection: Vec<_> = get("connection").split(',').map(str::trim).collect();
    if head.method != "GET"
        || !head.http11
        || head.length != 0
        || get("host").is_empty()
        || !get("upgrade").eq_ignore_ascii_case("websocket")
        || !connection.iter().any(|s| s.eq_ignore_ascii_case("upgrade"))
        || connection
            .iter()
            .any(|s| !http::token(s) || s.eq_ignore_ascii_case("close"))
        || get("sec-websocket-version") != "13"
        || head.headers.contains_key("transfer-encoding")
    {
        return Err("Invalid WebSocket upgrade request".into());
    }
    let key = get("sec-websocket-key");
    let decoded = STANDARD.decode(key).map_err(|_| "Invalid WebSocket key")?;
    if decoded.len() != 16 || STANDARD.encode(decoded) != key {
        return Err("WebSocket key must be canonical base64 for 16 bytes".into());
    }
    let offered = get("sec-websocket-protocol");
    let protocols: Vec<_> = offered.split(',').map(str::trim).collect();
    if !offered.is_empty() && protocols.iter().any(|s| !http::token(s) || s.len() > 128) {
        return Err("Invalid WebSocket subprotocol offer".into());
    }
    if !protocol.is_empty()
        && (protocol.len() > 128 || !http::token(protocol) || !protocols.contains(&protocol))
    {
        return Err("WebSocket subprotocol was not offered by the client".into());
    }
    let mut digest = Sha1::new();
    digest.update(key.as_bytes());
    digest.update(b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11");
    let accept = STANDARD.encode(digest.finalize());
    let mut response = format!(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n"
    );
    if !protocol.is_empty() {
        response.push_str("Sec-WebSocket-Protocol: ");
        response.push_str(protocol);
        response.push_str("\r\n");
    }
    response.push_str("\r\n");
    Ok(response.into_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn head() -> Head {
        http::parse_head(b"GET /chat HTTP/1.1\r\nHost: localhost\r\nUpgrade: WebSocket\r\nConnection: keep-alive, Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Protocol: chat, superchat\r\n\r\n").unwrap()
    }

    #[test]
    fn websocket_rfc_handshake_and_subprotocol() {
        let reply = String::from_utf8(handshake(&head(), "chat").unwrap()).unwrap();
        assert!(reply.contains("Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n"));
        assert!(reply.contains("Sec-WebSocket-Protocol: chat\r\n"));
        assert!(!String::from_utf8(handshake(&head(), "").unwrap())
            .unwrap()
            .contains("Sec-WebSocket-Protocol"));
        assert!(handshake(&head(), "unknown").is_err());
        assert!(handshake(&head(), "chat\r\nX: injected").is_err());
    }

    #[test]
    fn websocket_rejects_invalid_handshake_without_protocol_downgrade() {
        for (key, value) in [
            ("host", ""),
            ("upgrade", "h2c"),
            ("connection", "keep-alive"),
            ("connection", "upgrade, close"),
            ("sec-websocket-version", "8"),
            ("sec-websocket-key", ""),
            ("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZR=="),
            ("sec-websocket-key", "AA=="),
            ("sec-websocket-protocol", "chat, bad name"),
        ] {
            let mut h = head();
            h.headers.insert(key.into(), value.into());
            assert!(handshake(&h, "").is_err(), "{key}={value}");
        }
        let mut h = head();
        h.http11 = false;
        assert!(handshake(&h, "").is_err());
        h = head();
        h.method = "POST".into();
        assert!(handshake(&h, "").is_err());
        h = head();
        h.length = 1;
        assert!(handshake(&h, "").is_err());
    }
}
