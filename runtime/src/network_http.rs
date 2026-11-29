// SilicTS bounded HTTP framing and native configuration. No project license yet.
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

pub(super) fn quote(out: &mut String, value: &str) {
    crate::json_string(out, value);
}
pub(super) fn object_json(values: impl IntoIterator<Item = (String, String)>) -> String {
    let mut out = String::from("{");
    for (i, (key, value)) in values.into_iter().enumerate() {
        if i != 0 {
            out.push(',');
        }
        quote(&mut out, &key);
        out.push(':');
        quote(&mut out, &value);
    }
    out.push('}');
    out
}
impl Head {
    pub fn json(&self) -> String {
        let mut out = String::from("{\"method\":");
        quote(&mut out, &self.method);
        out.push_str(",\"path\":");
        quote(&mut out, &self.path);
        out.push_str(",\"headers\":");
        out.push_str(&object_json(self.headers.clone()));
        out.push('}');
        out
    }
}

#[derive(Debug, PartialEq)]
pub(super) enum Scalar {
    Text(String),
    Number(f64),
    Bool(bool),
    Null,
}

/// Native options are deliberately flat and small. Parsing never allocates VM
/// objects, evaluates code, or accepts arbitrary recursive configuration.
pub(super) fn parse_object(text: &str) -> Result<BTreeMap<String, Scalar>, String> {
    parse_object_with_limit(text, MAX_HEADERS)
}
pub(super) fn parse_object_with_limit(
    text: &str,
    limit: usize,
) -> Result<BTreeMap<String, Scalar>, String> {
    if text.len() > limit {
        return Err(format!("Native options exceed {limit} bytes"));
    }
    struct Parser<'a> {
        bytes: &'a [u8],
        at: usize,
    }
    impl Parser<'_> {
        fn ws(&mut self) {
            while self
                .bytes
                .get(self.at)
                .is_some_and(|b| matches!(b, b' ' | b'\r' | b'\n' | b'\t'))
            {
                self.at += 1;
            }
        }
        fn eat(&mut self, b: u8) -> bool {
            self.ws();
            if self.bytes.get(self.at) == Some(&b) {
                self.at += 1;
                true
            } else {
                false
            }
        }
        fn string(&mut self) -> Result<String, String> {
            if !self.eat(b'"') {
                return Err("Expected JSON string".into());
            }
            let mut out = Vec::<u16>::new();
            let mut start = self.at;
            loop {
                let b = *self.bytes.get(self.at).ok_or("Unterminated JSON string")?;
                if b < 32 {
                    return Err("Invalid JSON string control character".into());
                }
                if b == b'"' || b == b'\\' {
                    out.extend(
                        std::str::from_utf8(&self.bytes[start..self.at])
                            .map_err(|_| "Invalid UTF-8")?
                            .encode_utf16(),
                    );
                    self.at += 1;
                    if b == b'"' {
                        return String::from_utf16(&out)
                            .map_err(|_| "Invalid Unicode in JSON string".into());
                    }
                    let escaped = *self.bytes.get(self.at).ok_or("Incomplete JSON escape")?;
                    self.at += 1;
                    out.push(match escaped {
                        b'"' => 34,
                        b'\\' => 92,
                        b'/' => 47,
                        b'b' => 8,
                        b'f' => 12,
                        b'n' => 10,
                        b'r' => 13,
                        b't' => 9,
                        b'u' => {
                            let end = self.at + 4;
                            let value = std::str::from_utf8(
                                self.bytes
                                    .get(self.at..end)
                                    .ok_or("Incomplete Unicode escape")?,
                            )
                            .map_err(|_| "Invalid Unicode escape")?;
                            if !value.bytes().all(|b| b.is_ascii_hexdigit()) {
                                return Err("Invalid Unicode escape".into());
                            }
                            self.at = end;
                            u16::from_str_radix(value, 16).map_err(|_| "Invalid Unicode escape")?
                        }
                        _ => return Err("Invalid JSON escape".into()),
                    });
                    start = self.at;
                } else {
                    self.at += 1;
                }
            }
        }
        fn value(&mut self) -> Result<Scalar, String> {
            self.ws();
            if self.bytes.get(self.at) == Some(&b'"') {
                return self.string().map(Scalar::Text);
            }
            for (text, value) in [
                ("true", Scalar::Bool(true)),
                ("false", Scalar::Bool(false)),
                ("null", Scalar::Null),
            ] {
                if self.bytes[self.at..].starts_with(text.as_bytes()) {
                    self.at += text.len();
                    return Ok(value);
                }
            }
            let start = self.at;
            if self.bytes.get(self.at) == Some(&b'-') {
                self.at += 1;
            }
            if self.bytes.get(self.at) == Some(&b'0') {
                self.at += 1;
            } else {
                let digits = self.at;
                while self.bytes.get(self.at).is_some_and(u8::is_ascii_digit) {
                    self.at += 1;
                }
                if self.at == digits {
                    return Err("Expected flat JSON value".into());
                }
            }
            if self.bytes.get(self.at) == Some(&b'.') {
                self.at += 1;
                let digits = self.at;
                while self.bytes.get(self.at).is_some_and(u8::is_ascii_digit) {
                    self.at += 1;
                }
                if digits == self.at {
                    return Err("Invalid JSON number".into());
                }
            }
            if self
                .bytes
                .get(self.at)
                .is_some_and(|b| matches!(b, b'e' | b'E'))
            {
                self.at += 1;
                if self
                    .bytes
                    .get(self.at)
                    .is_some_and(|b| matches!(b, b'+' | b'-'))
                {
                    self.at += 1;
                }
                let digits = self.at;
                while self.bytes.get(self.at).is_some_and(u8::is_ascii_digit) {
                    self.at += 1;
                }
                if digits == self.at {
                    return Err("Invalid JSON number".into());
                }
            }
            let number: f64 = std::str::from_utf8(&self.bytes[start..self.at])
                .map_err(|_| "Invalid number")?
                .parse()
                .map_err(|_| "Invalid JSON number")?;
            if !number.is_finite() {
                return Err("Non-finite JSON number".into());
            }
            Ok(Scalar::Number(number))
        }
    }
    let mut p = Parser {
        bytes: text.as_bytes(),
        at: 0,
    };
    if !p.eat(b'{') {
        return Err("Expected JSON object".into());
    }
    let mut out = BTreeMap::new();
    if !p.eat(b'}') {
        loop {
            if out.len() >= 32 {
                return Err("Too many JSON properties".into());
            }
            let key = p.string()?;
            if !p.eat(b':') {
                return Err("Expected JSON colon".into());
            }
            if out.insert(key, p.value()?).is_some() {
                return Err("Duplicate JSON property".into());
            }
            if p.eat(b'}') {
                break;
            }
            if !p.eat(b',') {
                return Err("Expected JSON comma".into());
            }
        }
    }
    p.ws();
    if p.at != p.bytes.len() {
        return Err("Unexpected text after JSON object".into());
    }
    Ok(out)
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
    fn bounded_flat_json_validates_unicode_and_duplicates() {
        assert_eq!(
            parse_object("{\"x\":\"\\ud83d\\ude00\",\"n\":-1.5e2}").unwrap()["x"],
            Scalar::Text("😀".into())
        );
        for text in [
            "{\"x\":1,\"x\":2}",
            "{\"x\":01}",
            "{\"x\":[]}",
            "{\"x\":\"\\ud800\"}",
            "{}false",
            "{\"x\":1,}",
        ] {
            assert!(parse_object(text).is_err(), "{text}");
        }
    }
}
