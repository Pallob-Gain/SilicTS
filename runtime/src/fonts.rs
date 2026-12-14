// SilicTS immutable font faces, separate from image and HTTP resource assets.
use crate::{assets::Assets, crc32, json_string, validate_font, Reader, Result};
use std::fmt::{self, Write};
use std::io::{Read, SeekFrom};

pub const MAX_FONTS: usize = 64;
pub const MAX_FONT_BYTES: usize = 4 * 1024 * 1024;
const MAX_TOTAL_FONT_BYTES: usize = 64 * 1024 * 1024;

/// An immutable byte owner. A platform mapping must own its mapping handle and
/// keep its slice readable and immutable until this owner is dropped.
pub struct FontBytes(FontBacking);
enum FontBacking {
    Owned(Box<[u8]>),
    Static(&'static [u8]),
    Mapped {
        _owner: Box<dyn AsRef<[u8]>>,
        pointer: *const u8,
        length: usize,
    },
}
impl FontBytes {
    pub fn new(bytes: Vec<u8>) -> Self {
        Self(FontBacking::Owned(bytes.into_boxed_slice()))
    }
    pub fn from_static(bytes: &'static [u8]) -> Self {
        Self(FontBacking::Static(bytes))
    }
    /// # Safety
    /// The owner's first byte slice must remain at the same address, readable and
    /// immutable until the owner is dropped, including across native rendering.
    /// The owner must retain the mapping; its Drop must release it only then.
    pub unsafe fn from_mapping<T: AsRef<[u8]> + 'static>(owner: T) -> Self {
        let owner: Box<dyn AsRef<[u8]>> = Box::new(owner);
        let bytes = owner.as_ref().as_ref();
        let pointer = bytes.as_ptr();
        let length = bytes.len();
        Self(FontBacking::Mapped {
            _owner: owner,
            pointer,
            length,
        })
    }
}
impl AsRef<[u8]> for FontBytes {
    fn as_ref(&self) -> &[u8] {
        match &self.0 {
            FontBacking::Owned(bytes) => bytes,
            FontBacking::Static(bytes) => bytes,
            FontBacking::Mapped {
                pointer, length, ..
            } => {
                // SAFETY: from_mapping establishes immutable storage ownership.
                unsafe { std::slice::from_raw_parts(*pointer, *length) }
            }
        }
    }
}
impl fmt::Debug for FontBytes {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.debug_struct("FontBytes")
            .field("length", &self.as_ref().len())
            .finish()
    }
}

/// Font bytes which passed the runtime's supported TrueType profile validation.
/// Hold this owner until the renderer has destroyed all associated native fonts.
#[derive(Debug)]
pub struct ValidatedFont(FontBytes);
impl AsRef<[u8]> for ValidatedFont {
    fn as_ref(&self) -> &[u8] {
        self.0.as_ref()
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FontStorage {
    Embedded { offset: u64 },
    External { path: String },
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FontDescriptor {
    pub id: usize,
    pub byte_length: usize,
    pub checksum: u32,
    pub storage: FontStorage,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FontFamily {
    pub normal: usize,
    pub bold: usize,
}
#[derive(Debug)]
pub(super) struct Face {
    descriptor: FontDescriptor,
    data: Vec<u8>,
}
#[derive(Default, Debug)]
pub(super) struct Fonts {
    faces: Vec<Face>,
    pub families: Vec<FontFamily>,
    pub default_family: Option<usize>,
    pub references: Vec<Option<usize>>,
}

pub fn valid_font_path(path: &str) -> bool {
    path.len() == 75
        && path.starts_with("assets/")
        && path.ends_with(".ttf")
        && path.as_bytes()[7..71]
            .iter()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(b))
}

impl Fonts {
    /// `CHECKED` as in `Assets::read`: fixed images skip embedded faces.
    // Out of line so verify-firmware can tell a linked reader from a fixed_sections stub.
    #[cfg_attr(target_os = "espidf", inline(never))]
    pub(super) fn read<const CHECKED: bool>(
        reader: &mut Reader<'_>,
        widgets: usize,
        allow_absent: bool,
    ) -> Result<Self> {
        let count = reader.count(MAX_FONTS, "font faces")?;
        if count == 0 && widgets == 0 && allow_absent {
            return Ok(Self::default());
        }
        if count == 0 || widgets == 0 {
            return Err("font table requires faces and a GUI".into());
        }
        let mut faces = Vec::with_capacity(count);
        let mut total = 0usize;
        for id in 0..count {
            if reader.u8()? != 0 {
                return Err("unsupported font face format".into());
            }
            let byte_length = reader.u32()?;
            if !(12..=MAX_FONT_BYTES).contains(&byte_length)
                || byte_length > MAX_TOTAL_FONT_BYTES - total
            {
                return Err("font byte limit exceeded".into());
            }
            total += byte_length;
            let checksum = reader.u32()? as u32;
            let mut data = Vec::new();
            let storage = match reader.u8()? {
                0 => {
                    let offset = (reader.position + 16) as u64;
                    if !CHECKED {
                        reader.skip(byte_length)?;
                    } else if reader.indexed_pixels {
                        if reader.pixel_checksum(byte_length)? != checksum {
                            return Err("font checksum mismatch".into());
                        }
                    } else {
                        data = reader.bytes(byte_length)?;
                        if crc32(&data) != checksum {
                            return Err("font checksum mismatch".into());
                        }
                    }
                    FontStorage::Embedded { offset }
                }
                1 => {
                    if reader.u32()? != 75 {
                        return Err("invalid external font path".into());
                    }
                    let path = String::from_utf8(reader.bytes(75)?)
                        .map_err(|_| "invalid external font path")?;
                    if !valid_font_path(&path) {
                        return Err("invalid external font path".into());
                    }
                    FontStorage::External { path }
                }
                _ => return Err("unsupported font storage kind".into()),
            };
            faces.push(Face {
                descriptor: FontDescriptor {
                    id,
                    byte_length,
                    checksum,
                    storage,
                },
                data,
            });
        }
        let count = reader.count(MAX_FONTS, "font families")?;
        if count == 0 {
            return Err("font table requires a default family".into());
        }
        let mut families = Vec::with_capacity(count);
        for _ in 0..count {
            let normal = reader.u16()?;
            let bold = reader.u16()?;
            if normal >= faces.len() || bold >= faces.len() {
                return Err("font family references an invalid face".into());
            }
            families.push(FontFamily { normal, bold });
        }
        let default_family = reader.u16()?;
        if default_family >= families.len() {
            return Err("invalid default font family".into());
        }
        let mut references = vec![None; widgets];
        for _ in 0..reader.count(widgets.min(4096), "widget font references")? {
            let widget = reader.u16()?;
            let family = reader.u16()?;
            if widget >= widgets || family >= families.len() || references[widget].is_some() {
                return Err("invalid or duplicate widget font reference".into());
            }
            references[widget] = Some(family);
        }
        Ok(Self {
            faces,
            families,
            default_family: Some(default_family),
            references,
        })
    }
    pub(super) fn descriptors(&self) -> Vec<FontDescriptor> {
        self.faces.iter().map(|f| f.descriptor.clone()).collect()
    }
    pub(super) fn json(&self, out: &mut String) {
        out.push_str("[");
        for (i, face) in self.faces.iter().enumerate() {
            if i != 0 {
                out.push(',');
            }
            let d = &face.descriptor;
            let _ = write!(
                out,
                "{{\"id\":{},\"format\":\"ttf\",\"byteLength\":{},\"crc32\":{}",
                d.id, d.byte_length, d.checksum
            );
            match &d.storage {
                FontStorage::Embedded { offset } => {
                    let _ = write!(out, ",\"storage\":\"embedded\",\"offset\":{offset}");
                }
                FontStorage::External { path } => {
                    out.push_str(",\"storage\":\"external\",\"path\":");
                    json_string(out, path);
                }
            }
            out.push('}');
        }
        out.push(']');
    }
    pub(super) fn metadata_json(&self, out: &mut String) {
        out.push_str(",\"fonts\":");
        self.json(out);
        out.push_str(",\"fontFamilies\":[");
        for (i, family) in self.families.iter().enumerate() {
            if i != 0 {
                out.push(',');
            }
            let _ = write!(
                out,
                "{{\"normal\":{},\"bold\":{}}}",
                family.normal, family.bold
            );
        }
        out.push_str("],\"defaultFontFamily\":");
        match self.default_family {
            Some(id) => {
                let _ = write!(out, "{id}");
            }
            None => out.push_str("null"),
        }
    }
}

impl Assets {
    pub(super) fn load_font(&self, id: usize) -> Result<ValidatedFont> {
        let bytes = self.font_bytes(id)?;
        validate_font(bytes.as_ref())?;
        Ok(ValidatedFont(bytes))
    }
    /// Caller upholds Package::load_fixed_font's exact trusted-byte contract.
    pub(super) unsafe fn load_fixed_font(&self, id: usize) -> Result<ValidatedFont> {
        if !self.fixed_aot || self.static_package_bytes.is_none() {
            return Err("fixed font loading requires an immutable fixed AOT package".into());
        }
        Ok(ValidatedFont(self.font_bytes(id)?))
    }
    fn font_bytes(&self, id: usize) -> Result<FontBytes> {
        let face = self.fonts.faces.get(id).ok_or("invalid font face ID")?;
        let d = &face.descriptor;
        let bytes = match &d.storage {
            FontStorage::Embedded { offset } => {
                if let Some(static_bytes) = self.static_package_bytes {
                    let at = usize::try_from(*offset).map_err(|_| "font offset overflow")?;
                    let slice = static_bytes
                        .get(
                            at..at
                                .checked_add(d.byte_length)
                                .ok_or("font offset overflow")?,
                        )
                        .ok_or("invalid embedded font range")?;
                    FontBytes::from_static(slice)
                } else if !face.data.is_empty() {
                    FontBytes::new(face.data.clone())
                } else {
                    let source = self
                        .package_source
                        .as_ref()
                        .ok_or("missing package font source")?;
                    let mut source = source
                        .try_borrow_mut()
                        .map_err(|_| "package font source is in use")?;
                    source
                        .seek(SeekFrom::Start(*offset))
                        .map_err(|e| format!("cannot seek font: {e}"))?;
                    let mut bytes = vec![0; d.byte_length];
                    source
                        .read_exact(&mut bytes)
                        .map_err(|e| format!("cannot read font: {e}"))?;
                    FontBytes::new(bytes)
                }
            }
            FontStorage::External { path } => {
                let source = self
                    .external_source
                    .as_ref()
                    .ok_or("external font source is not configured")?;
                if let Some(bytes) = source.map(path)? {
                    bytes
                } else {
                    let mut file = source.open(path)?;
                    let mut bytes = vec![0; d.byte_length];
                    file.read_exact(&mut bytes)
                        .map_err(|e| format!("cannot read external font: {e}"))?;
                    let mut extra = [0; 1];
                    if file.read(&mut extra).map_err(|e| e.to_string())? != 0 {
                        return Err("external font byte length mismatch".into());
                    }
                    FontBytes::new(bytes)
                }
            }
        };
        // A fixed image's embedded faces are linked, builder-verified bytes that
        // the bootloader's image hash covers; external storage keeps its CRC.
        let linked = self.fixed_image && matches!(d.storage, FontStorage::Embedded { .. });
        if bytes.as_ref().len() != d.byte_length || (!linked && crc32(bytes.as_ref()) != d.checksum)
        {
            return Err("font size or checksum mismatch".into());
        }
        Ok(bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ExternalAssetSource;
    use std::{
        cell::{Cell, RefCell},
        io::Cursor,
        rc::Rc,
    };

    fn encoded(font: &[u8], external: bool) -> Vec<u8> {
        let mut bytes = vec![1, 0, 0];
        bytes.extend_from_slice(&(font.len() as u32).to_le_bytes());
        bytes.extend_from_slice(&crc32(font).to_le_bytes());
        bytes.push(u8::from(external));
        if external {
            let path = format!("assets/{}.ttf", "a".repeat(64));
            bytes.extend_from_slice(&(path.len() as u32).to_le_bytes());
            bytes.extend(path.as_bytes());
        } else {
            bytes.extend(font);
        }
        bytes.extend_from_slice(&[1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0]);
        bytes
    }
    fn decode(bytes: Vec<u8>, indexed: bool) -> Result<Assets> {
        decode_image(bytes, indexed, false)
    }
    fn decode_image(bytes: Vec<u8>, indexed: bool, fixed_image: bool) -> Result<Assets> {
        let length = bytes.len();
        let mut file = vec![0; 16];
        file.extend(bytes);
        let mut source = Cursor::new(file);
        source.set_position(16);
        let mut reader = Reader {
            source: &mut source,
            position: 0,
            limit: length,
            boundary_error: "truncated fonts",
            indexed_pixels: indexed,
            fixed_image,
            checksum: u32::MAX,
        };
        let fonts = if fixed_image {
            Fonts::read::<false>(&mut reader, 2, false)
        } else {
            Fonts::read::<true>(&mut reader, 2, false)
        }?;
        Ok(Assets {
            fonts,
            package_source: Some(RefCell::new(Box::new(source))),
            ..Assets::default()
        })
    }
    #[test]
    fn font_assets_preserve_lazy_index_metadata_and_font_references() {
        let font = crate::font_validation::tests::fixture();
        let assets = decode(encoded(&font, false), true).unwrap();
        assert!(assets.fonts.faces[0].data.is_empty());
        assert_eq!(assets.fonts.default_family, Some(0));
        assert_eq!(assets.fonts.references, vec![None, Some(0)]);
        assert_eq!(
            assets.fonts.families,
            vec![FontFamily { normal: 0, bold: 0 }]
        );
        let mut json = String::new();
        assets.fonts.metadata_json(&mut json);
        assert!(json.contains("\"storage\":\"embedded\",\"offset\":28"));
        assert!(!json.contains("data"));
        assert_eq!(assets.load_font(0).unwrap().as_ref(), font);
        assert!(assets.fonts.faces[0].data.is_empty());
        assert!(assets.load_font(1).is_err());
        assert!(assets.resources.is_empty());
        let direct = decode(encoded(&font, false), false).unwrap();
        assert_eq!(direct.load_font(0).unwrap().as_ref(), font);
    }
    #[test]
    fn font_assets_validate_counts_paths_references_and_checksums() {
        let font = crate::font_validation::tests::fixture();
        let valid = encoded(&font, false);
        for offset in [0, 2, valid.len() - 1] {
            assert!(decode(valid[..offset].to_vec(), true).is_err());
        }
        let mut bad = valid.clone();
        bad[0] = 65;
        assert!(decode(bad, true).is_err());
        let mut bad = valid.clone();
        bad[2] = 1;
        assert!(decode(bad, true).is_err());
        let mut bad = valid.clone();
        bad[7] ^= 1;
        assert!(decode(bad, true).is_err());
        let mut bad = valid.clone();
        let at = bad.len() - 6;
        bad[at + 2] = 2;
        assert!(decode(bad, true).is_err());
        let mut bad = valid.clone();
        let at = bad.len() - 6;
        bad[at + 4] = 1;
        assert!(decode(bad, true).is_err());
        let mut bad = encoded(&font, true);
        bad[16] = b'.';
        assert!(decode(bad, true).is_err());
        let mut malformed = font.clone();
        malformed[..4].copy_from_slice(b"OTTO");
        let parsed = decode(encoded(&malformed, false), true).unwrap();
        assert!(parsed.load_font(0).is_err());
    }

    struct Mapping {
        bytes: Vec<u8>,
        dropped: Rc<Cell<usize>>,
    }
    impl AsRef<[u8]> for Mapping {
        fn as_ref(&self) -> &[u8] {
            &self.bytes
        }
    }
    impl Drop for Mapping {
        fn drop(&mut self) {
            self.dropped.set(self.dropped.get() + 1);
        }
    }
    struct Provider {
        bytes: Vec<u8>,
        opened: Rc<Cell<usize>>,
        mapped: Rc<Cell<usize>>,
        dropped: Rc<Cell<usize>>,
        mapping: bool,
    }
    impl ExternalAssetSource for Provider {
        fn open(&self, _: &str) -> Result<Box<dyn Read>> {
            self.opened.set(self.opened.get() + 1);
            Ok(Box::new(Cursor::new(self.bytes.clone())))
        }
        fn map(&self, _: &str) -> Result<Option<FontBytes>> {
            if !self.mapping {
                return Ok(None);
            }
            self.mapped.set(self.mapped.get() + 1);
            // SAFETY: the owner retains its unmodified heap allocation until Drop.
            Ok(Some(unsafe {
                FontBytes::from_mapping(Mapping {
                    bytes: self.bytes.clone(),
                    dropped: self.dropped.clone(),
                })
            }))
        }
    }
    #[test]
    fn font_assets_mapped_owner_outlives_source_and_rejects_corruption() {
        let font = crate::font_validation::tests::fixture();
        let opened = Rc::new(Cell::new(0));
        let mapped = Rc::new(Cell::new(0));
        let dropped = Rc::new(Cell::new(0));
        let mut assets = decode(encoded(&font, true), true).unwrap();
        assert_eq!(opened.get(), 0);
        assert_eq!(mapped.get(), 0);
        assets.external_source = Some(Box::new(Provider {
            bytes: font.clone(),
            opened: opened.clone(),
            mapped: mapped.clone(),
            dropped: dropped.clone(),
            mapping: true,
        }));
        let loaded = assets.load_font(0).unwrap();
        let pointer = loaded.as_ref().as_ptr();
        assert_eq!(opened.get(), 0);
        assert_eq!(mapped.get(), 1);
        assert_eq!(dropped.get(), 0);
        drop(assets);
        assert_eq!(loaded.as_ref().as_ptr(), pointer);
        assert_eq!(loaded.as_ref(), font);
        assert_eq!(dropped.get(), 0);
        drop(loaded);
        assert_eq!(dropped.get(), 1);
        let mut corrupt = font.clone();
        corrupt[0] ^= 1;
        let mut assets = decode(encoded(&font, true), true).unwrap();
        assets.external_source = Some(Box::new(Provider {
            bytes: corrupt,
            opened,
            mapped,
            dropped: dropped.clone(),
            mapping: true,
        }));
        assert!(assets.load_font(0).unwrap_err().contains("checksum"));
        assert_eq!(dropped.get(), 2);
    }
    #[test]
    fn font_assets_external_fallback_checks_exact_length_and_static_load_is_zero_copy() {
        let font = crate::font_validation::tests::fixture();
        let opened = Rc::new(Cell::new(0));
        for extra in [false, true] {
            let mut data = font.clone();
            if extra {
                data.push(0);
            }
            let mut assets = decode(encoded(&font, true), true).unwrap();
            assets.external_source = Some(Box::new(Provider {
                bytes: data,
                opened: opened.clone(),
                mapped: Rc::new(Cell::new(0)),
                dropped: Rc::new(Cell::new(0)),
                mapping: false,
            }));
            assert_eq!(assets.load_font(0).is_err(), extra);
        }
        assert_eq!(opened.get(), 2);
        let mut all = vec![0; 16];
        all.extend(encoded(&font, false));
        let all = Box::leak(all.into_boxed_slice());
        let expected = all[28..].as_ptr();
        let mut assets = decode(encoded(&font, false), true).unwrap();
        assets.static_package_bytes = Some(all);
        assert_eq!(assets.load_font(0).unwrap().as_ref().as_ptr(), expected);
    }
    #[test]
    fn fixed_image_fonts_borrow_linked_faces_without_crc_and_check_external_faces() {
        let font = crate::font_validation::tests::fixture();
        // The table's CRC disagrees with the face: the checked path rejects it,
        // while a fixed image skips the linked payload and never recomputes it.
        let mut table = encoded(&font, false);
        table[7] ^= 1;
        assert!(decode(table.clone(), true).is_err());
        let mut assets = decode_image(table.clone(), true, true).unwrap();
        let mut all = vec![0; 16];
        all.extend(&table);
        let all = Box::leak(all.into_boxed_slice());
        assets.static_package_bytes = Some(all);
        assets.fixed_aot = true;
        assets.fixed_image = true;
        // SAFETY: the immutable fixture models builder-verified linked bytes.
        let loaded = unsafe { assets.load_fixed_font(0) }.unwrap();
        assert_eq!(loaded.as_ref(), font);
        assert_eq!(loaded.as_ref().as_ptr(), all[28..].as_ptr());
        // External faces live in a separately flashed partition: length and CRC
        // checks remain even inside a fixed image.
        let mut corrupt = font.clone();
        corrupt[20] ^= 1;
        for (data, accepted) in [(font.clone(), true), (corrupt, false)] {
            let mut assets = decode_image(encoded(&font, true), true, true).unwrap();
            assets.fixed_aot = true;
            assets.fixed_image = true;
            assets.static_package_bytes = Some(all);
            assets.external_source = Some(Box::new(Provider {
                bytes: data,
                opened: Rc::new(Cell::new(0)),
                mapped: Rc::new(Cell::new(0)),
                dropped: Rc::new(Cell::new(0)),
                mapping: true,
            }));
            // SAFETY: as above; corruption must still be detected externally.
            assert_eq!(unsafe { assets.load_fixed_font(0) }.is_ok(), accepted);
        }
    }
    #[test]
    fn font_assets_fixed_path_requires_fixed_identity_and_retains_checksums() {
        let font = crate::font_validation::tests::fixture();
        validate_font(&font).unwrap();
        let mut bytes = vec![0; 16];
        bytes.extend(encoded(&font, false));
        let bytes = Box::leak(bytes.into_boxed_slice());
        let mut assets = decode(encoded(&font, false), true).unwrap();
        // The exact face is independently validated above; absence of fixed
        // package provenance must still reject the optimization.
        assert!(unsafe { assets.load_fixed_font(0) }
            .unwrap_err()
            .contains("fixed AOT"));
        assets.static_package_bytes = Some(bytes);
        assert!(unsafe { assets.load_fixed_font(0) }.is_err());
        assets.fixed_aot = true;
        // SAFETY: immutable fixture bytes were fully validated above.
        let loaded = unsafe { assets.load_fixed_font(0) }.unwrap();
        assert_eq!(loaded.as_ref(), font);
        assert_eq!(loaded.as_ref().as_ptr(), bytes[28..].as_ptr());
        assert_eq!(loaded.as_ref(), assets.load_font(0).unwrap().as_ref());
        assets.fonts.faces[0].descriptor.checksum ^= 1;
        assert!(unsafe { assets.load_fixed_font(0) }
            .unwrap_err()
            .contains("checksum"));
    }
}
