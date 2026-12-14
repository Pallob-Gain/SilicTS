// SilicTS bounded raw resource reads. Project license not selected.
use super::{assets::Assets, crc32, crc32_update, json_string, Reader, Result};
use std::cell::Cell;
use std::fmt::Write;
use std::io::{Read, SeekFrom};

pub(super) const MAX_CHUNK: usize = 4096;
pub(super) const MAX_FILE: usize = 4 * 1024 * 1024;

#[derive(Debug)]
pub(super) struct Resource {
    route: String,
    mime: String,
    length: usize,
    checksum: u32,
    data: Vec<u8>,
    offset: Option<u64>,
    path: Option<String>,
    verified: Cell<bool>,
}

pub(super) fn valid_path(path: &str) -> bool {
    path.len() == 75
        && path.starts_with("assets/")
        && path.ends_with(".bin")
        && path.as_bytes()[7..71]
            .iter()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(byte))
}
fn valid_route(route: &str) -> bool {
    route.starts_with('/')
        && route.len() <= 256
        && route.len() > 1
        && route[1..].split('/').all(|part| {
            !part.is_empty()
                && !part.starts_with('.')
                && part
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte))
        })
}

impl Resource {
    /// `CHECKED` as in `Assets::read`: fixed images skip embedded payloads.
    // Out of line so verify-firmware can tell a linked reader from a fixed_sections stub.
    #[cfg_attr(target_os = "espidf", inline(never))]
    pub(super) fn read_table<const CHECKED: bool>(reader: &mut Reader<'_>) -> Result<Vec<Self>> {
        let mut resources: Vec<Self> = Vec::new();
        let mut total = 0usize;
        let mut embedded = 0usize;
        for _ in 0..reader.count(128, "raw resources")? {
            let route = reader.string()?;
            let mime = reader.string()?;
            if !valid_route(&route) || resources.iter().any(|item| item.route == route) {
                return Err("invalid or duplicate resource route".into());
            }
            if mime.is_empty()
                || mime.len() > 128
                || !mime.bytes().all(|byte| (32..=126).contains(&byte))
            {
                return Err("invalid resource MIME type".into());
            }
            let length = reader.u32()?;
            let checksum = reader.u32()? as u32;
            let kind = reader.u8()?;
            total = total.checked_add(length).ok_or("resource total overflow")?;
            if length > MAX_FILE || total > 64 * 1024 * 1024 {
                return Err("raw resource size limit exceeded".into());
            }
            let mut item = Self {
                route,
                mime,
                length,
                checksum,
                data: Vec::new(),
                offset: None,
                path: None,
                verified: Cell::new(false),
            };
            match kind {
                0 => {
                    embedded += length;
                    if embedded > MAX_FILE {
                        return Err("embedded raw resources exceed 4 MiB".into());
                    }
                    if !CHECKED {
                        item.offset = Some((reader.position + 16) as u64);
                        reader.skip(length)?;
                    } else if reader.indexed_pixels {
                        item.offset = Some((reader.position + 16) as u64);
                        if reader.pixel_checksum(length)? != checksum {
                            return Err("raw resource checksum mismatch".into());
                        }
                    } else {
                        item.data = reader.bytes(length)?;
                        if crc32(&item.data) != checksum {
                            return Err("raw resource checksum mismatch".into());
                        }
                    }
                    item.verified.set(true);
                }
                1 => {
                    let path = reader.string()?;
                    if !valid_path(&path) {
                        return Err("invalid external raw resource path".into());
                    }
                    item.path = Some(path);
                }
                _ => return Err("invalid raw resource storage kind".into()),
            }
            resources.push(item);
        }
        Ok(resources)
    }

    fn json(&self, id: usize, output: &mut String) {
        let _ = write!(output, "{{\"id\":{id},\"route\":");
        json_string(output, &self.route);
        output.push_str(",\"mime\":");
        json_string(output, &self.mime);
        let _ = write!(
            output,
            ",\"byteLength\":{},\"checksum\":{},\"storage\":",
            self.length, self.checksum
        );
        json_string(
            output,
            if self.path.is_some() {
                "external"
            } else {
                "embedded"
            },
        );
        if let Some(path) = &self.path {
            output.push_str(",\"path\":");
            json_string(output, path);
        }
        output.push('}');
    }
}

impl Assets {
    pub(super) fn resources_json(&self, output: &mut String) {
        output.push('[');
        for (id, item) in self.resources.iter().enumerate() {
            if id != 0 {
                output.push(',');
            }
            item.json(id, output);
        }
        output.push(']');
    }

    /// Typed metadata for an exact public route; Null when absent.
    pub(super) fn resource_info(&self, route: &str) -> crate::native_async::OwnedData {
        use crate::native_async::OwnedData;
        let Some((id, item)) = self
            .resources
            .iter()
            .enumerate()
            .find(|(_, item)| item.route == route)
        else {
            return OwnedData::Null;
        };
        let mut fields = vec![
            ("id".into(), OwnedData::Number(id as f64)),
            ("route".into(), OwnedData::String(item.route.clone())),
            ("mime".into(), OwnedData::String(item.mime.clone())),
            ("byteLength".into(), OwnedData::Number(item.length as f64)),
            ("checksum".into(), OwnedData::Number(item.checksum as f64)),
            (
                "storage".into(),
                OwnedData::String(
                    if item.path.is_some() {
                        "external"
                    } else {
                        "embedded"
                    }
                    .into(),
                ),
            ),
        ];
        if let Some(path) = &item.path {
            fields.push(("path".into(), OwnedData::String(path.clone())));
        }
        OwnedData::Object(fields)
    }

    pub(super) fn invalidate_resources(&self) {
        for resource in &self.resources {
            if resource.path.is_some() {
                resource.verified.set(false);
            }
        }
    }

    pub(super) fn read_resource(
        &self,
        id: usize,
        offset: usize,
        maximum: usize,
    ) -> Result<Vec<u8>> {
        let item = self.resources.get(id).ok_or("invalid raw resource ID")?;
        if maximum == 0 || maximum > MAX_CHUNK || offset > item.length {
            return Err("invalid raw resource read range".into());
        }
        let length = maximum.min(item.length - offset);
        if let Some(path) = &item.path {
            let provider = self
                .external_source
                .as_ref()
                .ok_or("missing external resource source")?;
            if !item.verified.get() {
                // Generated content-addressed sidecars/flash are immutable for the mount.
                // Validate once with bounded scratch, never retain a whole file in RAM.
                let mut source = provider.open(path)?;
                let mut remaining = item.length;
                let mut checksum = u32::MAX;
                let mut scratch = [0u8; MAX_CHUNK];
                while remaining > 0 {
                    let count = remaining.min(MAX_CHUNK);
                    source
                        .read_exact(&mut scratch[..count])
                        .map_err(|e| format!("cannot read raw resource: {e}"))?;
                    crc32_update(&mut checksum, &scratch[..count]);
                    remaining -= count;
                }
                if source.read(&mut scratch[..1]).map_err(|e| e.to_string())? != 0
                    || !checksum != item.checksum
                {
                    return Err("raw resource size or checksum mismatch".into());
                }
                item.verified.set(true);
            }
            let mut source = provider.open_at(path, offset as u64)?;
            let mut bytes = vec![0; length];
            source
                .read_exact(&mut bytes)
                .map_err(|e| format!("cannot read raw resource range: {e}"))?;
            return Ok(bytes);
        }
        if let Some(start) = item.offset {
            let source = self
                .package_source
                .as_ref()
                .ok_or("missing package resource source")?;
            let mut source = source
                .try_borrow_mut()
                .map_err(|_| "package resource source is in use")?;
            source
                .seek(SeekFrom::Start(start + offset as u64))
                .map_err(|e| format!("cannot seek raw resource: {e}"))?;
            let mut bytes = vec![0; length];
            source
                .read_exact(&mut bytes)
                .map_err(|e| format!("cannot read raw resource: {e}"))?;
            return Ok(bytes);
        }
        Ok(item.data[offset..offset + length].to_vec())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ExternalAssetSource;
    use std::io::Cursor;
    use std::rc::Rc;

    fn encoded(route: &str, mime: &str, kind: u8, bytes: &[u8], checksum: u32) -> Vec<u8> {
        let mut output = vec![1, 0];
        for text in [route, mime] {
            output.extend_from_slice(&(text.len() as u32).to_le_bytes());
            output.extend_from_slice(text.as_bytes());
        }
        output.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
        output.extend_from_slice(&checksum.to_le_bytes());
        output.push(kind);
        output.extend_from_slice(bytes);
        output
    }
    fn decode(bytes: Vec<u8>) -> Result<Vec<Resource>> {
        let length = bytes.len();
        let mut source = Cursor::new(bytes);
        Resource::read_table::<true>(&mut Reader {
            source: &mut source,
            position: 0,
            limit: length,
            boundary_error: "truncated resources",
            indexed_pixels: false,
            fixed_image: false,
            checksum: u32::MAX,
        })
    }
    #[test]
    fn manifest_validates_original_bytes_and_rejects_malformed_metadata() {
        let bytes = b"raw\0\xff";
        let parsed = decode(encoded(
            "/a.bin",
            "application/octet-stream",
            0,
            bytes,
            crc32(bytes),
        ))
        .unwrap();
        assert_eq!(parsed[0].data, bytes);
        assert!(decode(encoded("/a.bin", "text/plain", 0, bytes, 1)).is_err());
        assert!(decode(encoded("/../a", "text/plain", 0, bytes, crc32(bytes))).is_err());
        assert!(decode(encoded(
            "/a.bin",
            "text/plain\r\nInjected: yes",
            0,
            bytes,
            crc32(bytes)
        ))
        .is_err());
        assert!(decode(encoded("/a.bin", "text/plain", 2, bytes, crc32(bytes))).is_err());
        assert!(decode(vec![129, 0]).is_err());
        let mut missing = encoded("/a.bin", "text/plain", 0, bytes, crc32(bytes));
        missing.pop();
        assert!(decode(missing).is_err());
    }

    struct Counted {
        data: Cursor<Vec<u8>>,
        largest: Rc<Cell<usize>>,
    }
    impl Read for Counted {
        fn read(&mut self, output: &mut [u8]) -> std::io::Result<usize> {
            self.largest.set(self.largest.get().max(output.len()));
            self.data.read(output)
        }
    }
    struct Files {
        bytes: Vec<u8>,
        largest: Rc<Cell<usize>>,
        opens: Rc<Cell<usize>>,
    }
    impl ExternalAssetSource for Files {
        fn open(&self, _: &str) -> Result<Box<dyn Read>> {
            self.opens.set(self.opens.get() + 1);
            Ok(Box::new(Counted {
                data: Cursor::new(self.bytes.clone()),
                largest: self.largest.clone(),
            }))
        }
        fn open_at(&self, _: &str, offset: u64) -> Result<Box<dyn Read>> {
            self.opens.set(self.opens.get() + 1);
            let mut data = Cursor::new(self.bytes.clone());
            data.set_position(offset);
            Ok(Box::new(Counted {
                data,
                largest: self.largest.clone(),
            }))
        }
    }
    fn resource(bytes: &[u8], external: bool) -> Resource {
        Resource {
            route: "/app.css".into(),
            mime: "text/css".into(),
            length: bytes.len(),
            checksum: crc32(bytes),
            data: if external { vec![] } else { bytes.to_vec() },
            offset: None,
            path: external.then(|| format!("assets/{}.bin", "a".repeat(64))),
            verified: Cell::new(!external),
        }
    }
    #[test]
    fn raw_ranges_are_bounded_lazy_and_verify_before_first_external_byte() {
        let bytes: Vec<u8> = (0..70000).map(|index| (index % 251) as u8).collect();
        let largest = Rc::new(Cell::new(0));
        let opens = Rc::new(Cell::new(0));
        let assets = Assets {
            resources: vec![resource(&bytes, true)],
            external_source: Some(Box::new(Files {
                bytes: bytes.clone(),
                largest: largest.clone(),
                opens: opens.clone(),
            })),
            ..Assets::default()
        };
        assert!(assets
            .resource_info("/app.css")
            .legacy_json()
            .contains("70000"));
        assert_eq!(opens.get(), 0);
        assert_eq!(
            assets.read_resource(0, 8000, 4096).unwrap(),
            bytes[8000..12096]
        );
        assert_eq!(opens.get(), 2);
        assert_eq!(
            assets.read_resource(0, 69998, 4096).unwrap(),
            bytes[69998..]
        );
        assert_eq!(opens.get(), 3);
        assert_eq!(largest.get(), 4096);
        assert!(assets.read_resource(0, 0, 4097).is_err());
        assert!(assets.read_resource(0, 70001, 1).is_err());
        assert!(assets.read_resource(1, 0, 1).is_err());
        assert_eq!(
            assets.resource_info("/missing"),
            crate::native_async::OwnedData::Null
        );
        assets.invalidate_resources();
        assets.read_resource(0, 0, 1).unwrap();
        assert_eq!(opens.get(), 5);
    }
    #[test]
    fn corrupt_or_extended_external_resource_fails_before_returning_data() {
        for bytes in [b"bad".to_vec(), b"good!".to_vec()] {
            let assets = Assets {
                resources: vec![resource(b"good", true)],
                external_source: Some(Box::new(Files {
                    bytes,
                    largest: Rc::new(Cell::new(0)),
                    opens: Rc::new(Cell::new(0)),
                })),
                ..Assets::default()
            };
            assert!(assets.read_resource(0, 0, 1).is_err());
            assert!(!assets.resources[0].verified.get());
        }
    }
    #[test]
    fn raw_metadata_rejects_ambiguous_routes_and_external_paths() {
        for route in ["/../x", "//x", "/x/", "/x%2fy", "/x?y", "/x\\y", "x"] {
            assert!(!valid_route(route), "{route}");
        }
        for path in [
            "../x",
            "assets/x.bin",
            &format!("assets/{}.bin", "A".repeat(64)),
        ] {
            assert!(!valid_path(path), "{path}");
        }
        assert!(valid_route("/images/logo.png"));
        assert!(valid_path(&format!("assets/{}.bin", "f".repeat(64))));
    }
}
