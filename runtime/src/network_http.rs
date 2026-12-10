// SilicTS bounded HTTP framing and response headers. No project license yet.
use std::collections::BTreeMap;

use super::{MAX_BODY, MAX_HEADERS};

#[derive(Debug)]
pub(super) struct Head {
    pub method: String,
    pub path: String,
    pub headers: BTreeMap<String, String>,
    pub length: usize,
    pub keep_alive: bool,
    pub http11: bool,
}

pub(super) fn token(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&c))
}

pub(super) fn parse_head(bytes: &[u8]) -> Result<Head, u16> {
    if bytes.len() > MAX_HEADERS {
        return Err(431);
    }
    let text = std::str::from_utf8(bytes).map_err(|_| 400u16)?;
    let mut lines = text.strip_suffix("\r\n\r\n").ok_or(400u16)?.split("\r\n");
    let line = lines.next().ok_or(400u16)?;
    if line.len() > 1024 {
        return Err(414);
    }
    let mut parts = line.split(' ');
    let method = parts.next().ok_or(400u16)?;
    let path = parts.next().ok_or(400u16)?;
    let version = parts.next().ok_or(400u16)?;
    if parts.next().is_some()
        || !token(method)
        || !path.starts_with('/')
        || path.bytes().any(|b| b <= 32 || b == 127 || b == b'#')
        || !matches!(version, "HTTP/1.0" | "HTTP/1.1")
    {
        return Err(400);
    }
    let mut headers = BTreeMap::new();
    for line in lines {
        if headers.len() >= 32 {
            return Err(431);
        }
        let (name, value) = line.split_once(':').ok_or(400u16)?;
        if !token(name) || value.bytes().any(|b| (b < 32 && b != b'\t') || b == 127) {
            return Err(400);
        }
        let name = name.to_ascii_lowercase();
        // An object cannot preserve duplicates; refusing them also prevents
        // disagreement about framing between intermediaries and this server.
        if headers.insert(name, value.trim().to_owned()).is_some() {
            return Err(400);
        }
    }
    if version == "HTTP/1.1" && headers.get("host").is_none_or(|v| v.is_empty()) {
        return Err(400);
    }
    if headers.contains_key("transfer-encoding") {
        return Err(if headers.contains_key("content-length") {
            400
        } else {
            501
        });
    }
    if headers.contains_key("expect") {
        return Err(417);
    }
    let length = match headers.get("content-length") {
        Some(value) => decimal(value).ok_or(400u16)?,
        None => 0,
    };
    if length > MAX_BODY {
        return Err(413);
    }
    let connection = headers.get("connection").map(String::as_str).unwrap_or("");
    let close = connection
        .split(',')
        .any(|s| s.trim().eq_ignore_ascii_case("close"));
    let keep_alive =
        !close && (version == "HTTP/1.1" || connection.eq_ignore_ascii_case("keep-alive"));
    Ok(Head {
        method: method.to_owned(),
        path: path.to_owned(),
        headers,
        length,
        keep_alive,
        http11: version == "HTTP/1.1",
    })
}

pub(super) fn decimal(text: &str) -> Option<usize> {
    if text.is_empty() || !text.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    text.parse().ok()
}

impl Head {
    pub fn metadata(&self) -> crate::native_async::OwnedData {
        use crate::native_async::OwnedData;
        OwnedData::Object(vec![
            ("method".into(), OwnedData::String(self.method.clone())),
            ("path".into(), OwnedData::String(self.path.clone())),
            (
                "headers".into(),
                OwnedData::Object(
                    self.headers
                        .iter()
                        .map(|(key, value)| (key.clone(), OwnedData::String(value.clone())))
                        .collect(),
                ),
            ),
        ])
    }
}

/// Splits response headers given as "name: value\r\n" lines. Every line,
/// including the last, ends with CRLF; a lone CR or LF cannot split a value.
pub(super) fn header_lines(text: &str) -> Result<Vec<(&str, &str)>, String> {
    if text.len() > MAX_HEADERS {
        return Err(format!("HTTP response headers exceed {MAX_HEADERS} bytes"));
    }
    let mut lines = Vec::new();
    let mut rest = text;
    while !rest.is_empty() {
        if lines.len() >= 32 {
            return Err("Too many HTTP response headers".into());
        }
        let end = rest
            .find("\r\n")
            .ok_or("HTTP response header line must end with CRLF")?;
        let (name, value) = rest[..end]
            .split_once(": ")
            .ok_or("HTTP response header line requires \"name: value\"")?;
        if value.contains(['\r', '\n']) {
            return Err("Invalid HTTP response header".into());
        }
        lines.push((name, value));
        rest = &rest[end + 2..];
    }
    Ok(lines)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn strict_request_framing() {
        let head =
            parse_head(b"POST /a?b=c HTTP/1.1\r\nHost: localhost\r\nContent-Length: 3\r\n\r\n")
                .unwrap();
        assert_eq!(head.length, 3);
        assert!(head.keep_alive);
        assert_eq!(head.path, "/a?b=c");
        for headers in [
            "Content-Length: 1\r\nContent-Length: 1",
            "Content-Length: 1\r\nTransfer-Encoding: chunked",
            "Bad : x",
            " X: y",
            "Content-Length: +2",
        ] {
            assert_eq!(
                parse_head(format!("POST / HTTP/1.1\r\nHost: x\r\n{headers}\r\n\r\n").as_bytes())
                    .unwrap_err(),
                400
            );
        }
        assert_eq!(
            parse_head(b"POST / HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n")
                .unwrap_err(),
            501
        );
        assert_eq!(
            parse_head(b"POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 16385\r\n\r\n").unwrap_err(),
            413
        );
    }
    #[test]
    fn response_header_lines_are_bounded_and_crlf_terminated() {
        assert_eq!(
            header_lines("Content-Type: text/plain\r\nX-Empty: \r\n").unwrap(),
            vec![("Content-Type", "text/plain"), ("X-Empty", "")]
        );
        assert!(header_lines("").unwrap().is_empty());
        for text in ["x: a", "x a\r\n", "x: a\rb\r\n", "x: a\nb\r\n"] {
            assert!(header_lines(text).is_err(), "{text:?}");
        }
        assert!(header_lines(&"x: y\r\n".repeat(33)).is_err());
    }
}
