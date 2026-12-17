// SilicTS compile-time registration of later fixed-image sections.
// Project license not selected.
use super::{native, native_async, resources, Reader, Result};

/// The checked loader records the two section offsets after accounting for
/// stripped ranges. Reusing the image avoids quoting source paths and ABI
/// names in generated Rust. Embedded data is borrowed without re-reading it.
pub struct FixedMetadata<const I: usize, const R: usize> {
    imports: [native::Import; I],
    resources: [resources::Row<'static>; R],
    spans: [Span; 2],
}

#[derive(Clone, Copy)]
struct Span { start: usize, bytes: usize }

impl Span {
    const fn new(start: usize, end: usize) -> Self {
        Self { start: start - 16, bytes: end - start }
    }
    fn skip(self, reader: &mut Reader<'_>) -> Result<()> {
        if self.start != reader.position { return Err("fixed metadata position mismatch".into()); }
        reader.skip(self.bytes)
    }
}

pub(super) struct Linked {
    imports: &'static [native::Import],
    resources: &'static [resources::Row<'static>],
    spans: [Span; 2],
}

impl Linked {
    pub fn imports(
        &self, reader: &mut Reader<'_>, registry: &'static [native::Binding],
        asynchronous: &'static [native_async::Binding],
    ) -> Result<native::ImportTable> {
        native::validate_registry(registry, asynchronous)?;
        self.spans[0].skip(reader)?;
        #[cfg(all(target_os = "espidf", feature = "fixed-aot"))]
        return Ok(std::borrow::Cow::Borrowed(self.imports));
        #[cfg(not(all(target_os = "espidf", feature = "fixed-aot")))]
        Ok(self.imports.to_vec())
    }

    pub fn resources(&self, reader: &mut Reader<'_>) -> Result<resources::Table> {
        self.spans[1].skip(reader)?;
        resources::Table::linked(self.resources)
    }
}

struct Cursor { image: &'static [u8], at: usize }
impl Cursor {
    const fn bytes(&mut self, n: usize) -> &'static [u8] {
        let s = self.image.split_at(self.at).1.split_at(n).0;
        self.at += n;
        s
    }
    const fn word(&mut self) -> usize {
        let b = self.bytes(2);
        u16::from_le_bytes([b[0], b[1]]) as usize
    }
    const fn dword(&mut self) -> usize {
        let b = self.bytes(4);
        u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as usize
    }
    const fn text(&mut self, max: usize) -> &'static str {
        let len = self.dword();
        assert!(len <= max);
        match std::str::from_utf8(self.bytes(len)) {
            Ok(text) => text,
            Err(_) => panic!("invalid fixed metadata string"),
        }
    }
}

impl<const I: usize, const R: usize> FixedMetadata<I, R> {
    /// Const-evaluated only on the builder. No registry or import-name
    /// searches, path decoding, or metadata allocation on fixed firmware.
    pub const fn new(
        image: &'static [u8], starts: [usize; 2],
        registry: &'static [native::Binding],
        asynchronous: &'static [native_async::Binding],
    ) -> Self {
        let mut cursor = Cursor { image, at: starts[0] };
        assert!(starts[0] >= 16 && I <= 64 && cursor.word() == I);
        let mut imports = [native::Import::GpioRead; I];
        let mut i = 0;
        while i < I {
            let name = cursor.text(128);
            let version = cursor.word();
            imports[i] = match native::resolve_import(name, version, registry, asynchronous) {
                Ok(op) => op,
                Err(_) => panic!("missing native binding in fixed firmware"),
            };
            i += 1;
        }
        let first = Span::new(starts[0], cursor.at);
        assert!(cursor.at <= starts[1]);
        cursor.at = starts[1];
        assert!(R <= 128 && cursor.word() == R);
        let mut rows = [resources::Row { route: "", mime: "", checksum: 0,
            length: 0, data: &[], offset: None, path: None }; R];
        i = 0;
        while i < R {
            let route = cursor.text(256);
            let mime = cursor.text(128);
            let length = cursor.dword();
            let checksum = cursor.dword() as u32;
            assert!(length <= resources::MAX_FILE);
            let (data, path) = match cursor.bytes(1)[0] {
                0 => (cursor.bytes(length), None),
                1 => (&[] as &[u8], Some(cursor.text(75))),
                _ => panic!("invalid fixed resource storage"),
            };
            rows[i] = resources::Row { route, mime, length, checksum, data, offset: None, path };
            i += 1;
        }
        Self { imports, resources: rows, spans: [first, Span::new(starts[1], cursor.at)] }
    }
    pub(super) const fn linked(&'static self) -> Linked {
        Linked { imports: &self.imports, resources: &self.resources, spans: self.spans }
    }
}

#[cfg(not(target_os = "espidf"))]
impl super::Package {
    pub fn aot_metadata(&self) -> Option<([usize; 2], usize, usize)> {
        Some((self.assets.linked_offsets?, self.native_imports.len(), self.assets.resources.len()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Deliberately unaligned metadata with unrelated bytes between sections.
    static IMAGE: &[u8] = b"0123456789abcdef?\x02\x00\x11\x00\x00\x00uvm.resource.info\x02\x00\x10\x00\x00\x00uvm.pwm.readDuty\x01\x00..\x02\x00\x0a\x00\x00\x00/cover.bin\x09\x00\x00\x00image/png\x03\x00\x00\x00\x00\x00\x00\x00\x00abc\x0a\x00\x00\x00/track.bin\x0a\x00\x00\x00audio/mpeg\x04\x00\x00\x00\x00\x00\x00\x00\x01K\x00\x00\x00assets/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.bin";
    static TABLE: FixedMetadata<2, 2> = FixedMetadata::new(IMAGE, [17, 66], &[], &[]);

    #[test]
    fn linked_suffix_is_static_and_checks_each_boundary() {
        let rows = TABLE.linked();
        let mut input = std::io::Cursor::new(&IMAGE[16..]);
        let mut reader = Reader {
            source: &mut input,
            position: 0,
            limit: IMAGE.len() - 16,
            boundary_error: "truncated",
            indexed_pixels: false,
            fixed_image: true,
            checksum: u32::MAX,
        };
        assert!(rows.imports(&mut reader, &[], &[]).is_err());
        reader.skip(1).unwrap();
        let imports = rows.imports(&mut reader, &[], &[]).unwrap();
        assert_eq!(imports[0], native::Import::ResourceInfo);
        assert_eq!(imports[1].name(), "uvm.pwm.readDuty");
        assert!(rows.resources(&mut reader).is_err());
        reader.skip(2).unwrap();
        let assets = crate::assets::Assets {
            resources: rows.resources(&mut reader).unwrap(),
            ..Default::default()
        };
        assert_eq!(reader.position, reader.limit);
        assert_eq!(assets.read_resource(0, 1, 999).unwrap(), b"bc");
        assert_eq!(assets.read_resource(1, 0, 1).unwrap_err(), "missing external resource source");
        assert!(native::resolve_import("uvm.resource.info", 1, &[], &[]).is_err());
    }
}
