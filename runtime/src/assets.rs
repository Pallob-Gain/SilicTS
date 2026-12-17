// uVM prototype. Project license has not yet been selected.
//! Validated immutable image descriptors and bounded on-demand pixel reads.

use super::{crc32, json_string, PackageRead, Reader, Result, Widget};
use std::cell::RefCell;
use std::fmt::{self, Write};
use std::io::{Read, SeekFrom};

pub const MAX_ASSET_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_EXTERNAL_ASSET_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_ASSETS: usize = 128;

/// Only a package backed by a seekable stream constructs this vtable.
/// A stack cursor used to decode a linked image cannot retain the dynamic
/// seek and read implementation in firmware through its own vtable.
pub(super) trait IndexedSource: PackageRead {
    fn load_range(&mut self, start: u64, length: usize, name: &str) -> Result<Vec<u8>> {
        self.seek(SeekFrom::Start(start))
            .map_err(|error| format!("cannot seek {name}: {error}"))?;
        let mut bytes = vec![0; length];
        self.read_exact(&mut bytes)
            .map_err(|error| format!("cannot read {name}: {error}"))?;
        Ok(bytes)
    }
}
impl<R: PackageRead> IndexedSource for R {}

/// Platform-owned resolver. The VM only requests validated generated paths;
/// implementations must confine reads to their intended asset storage.
pub trait ExternalAssetSource {
    fn open(&self, path: &str) -> Result<Box<dyn Read>>;
    /// Optional immutable memory mapping. The returned owner must keep its bytes
    /// alive independently of this source until the font renderer releases it.
    fn map(&self, _path: &str) -> Result<Option<crate::FontBytes>> {
        Ok(None)
    }
    /// Seek-capable providers override this to avoid scanning preceding bytes.
    fn open_at(&self, path: &str, offset: u64) -> Result<Box<dyn Read>> {
        let mut source = self.open(path)?;
        let mut remaining = offset;
        let mut scratch = [0u8; 4096];
        while remaining > 0 {
            let count = remaining.min(scratch.len() as u64) as usize;
            source
                .read_exact(&mut scratch[..count])
                .map_err(|e| format!("cannot seek resource: {e}"))?;
            remaining -= count as u64;
        }
        Ok(source)
    }
}

/// Compiled image pixel layout. RGBA8 is straight-alpha bytes (UVM5+). UVM36
/// adds the panel's own RGB565 (little-endian) and RGB565A8 (the RGB565 plane
/// followed by one alpha byte per pixel), so firmware draws without converting.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PixelFormat {
    Rgba8,
    Rgb565,
    Rgb565A8,
}

impl PixelFormat {
    pub fn bytes_per_pixel(self) -> usize {
        match self {
            Self::Rgba8 => 4,
            Self::Rgb565 => 2,
            Self::Rgb565A8 => 3,
        }
    }
    pub fn name(self) -> &'static str {
        match self {
            Self::Rgba8 => "rgba8",
            Self::Rgb565 => "rgb565",
            Self::Rgb565A8 => "rgb565a8",
        }
    }
    fn from_name(name: &str) -> Option<Self> {
        [Self::Rgba8, Self::Rgb565, Self::Rgb565A8]
            .into_iter()
            .find(|format| format.name() == name)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AssetStorage {
    Embedded,
    External { path: String, checksum: u32 },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AssetDescriptor {
    pub id: usize,
    pub width: usize,
    pub height: usize,
    pub format: PixelFormat,
    pub byte_length: usize,
    pub storage: AssetStorage,
}

#[derive(Debug)]
pub(super) struct Asset {
    pub width: usize,
    pub height: usize,
    pub format: PixelFormat,
    // Only the backwards-compatible from_bytes loader retains embedded data.
    pub data: Vec<u8>,
}

#[derive(Debug)]
pub(super) enum Location {
    /// `checksum` is `None` inside a fixed-execution image, whose linked bytes
    /// the builder verified and the bootloader's image hash protects.
    Embedded {
        offset: u64,
        checksum: Option<u32>,
    },
    External {
        path: String,
        checksum: u32,
    },
}

#[derive(Debug)]
pub(super) struct ImageRef {
    pub asset: usize,
    pub fit: u8,
}

#[derive(Default)]
pub(super) struct Assets {
    // A linked plan can be shared across worker tasks. Its mutable state
    // belongs to this package, alongside the other owner-local resources.
    #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
    pub schemas: Box<[super::typed::decode::Schema]>,
    #[cfg(feature = "threading")]
    pub worker_pool: Option<&'static dyn super::fixed_constants::WorkerPool>,
    pub fonts: super::fonts::Fonts,
    pub static_package_bytes: Option<&'static [u8]>,
    pub fixed_aot: bool,
    /// Loaded from a stripped fixed-execution image: embedded payloads carry no
    /// per-payload checksums on the device. External storage keeps its checks.
    pub fixed_image: bool,
    pub resources: super::resources::Table,
    #[cfg(not(target_os = "espidf"))]
    pub linked_offsets: Option<[usize; 2]>,
    pub items: Vec<Asset>,
    pub images: Vec<Option<ImageRef>>,
    pub locations: Vec<Option<Location>>,
    pub package_source: Option<RefCell<Box<dyn IndexedSource>>>,
    pub external_source: Option<Box<dyn ExternalAssetSource>>,
}

impl fmt::Debug for Assets {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Assets")
            .field("items", &self.items)
            .field("images", &self.images)
            .field("locations", &self.locations)
            .field("resources", &self.resources)
            .field("fonts", &self.fonts)
            .finish_non_exhaustive()
    }
}

/// The pixel format a generated `assets/<64 lowercase hex>.<format>` image path
/// names (`rgba8`, `rgb565` or `rgb565a8`), or `None` for any other path.
fn external_path_format(path: &str) -> Option<PixelFormat> {
    let name = path.strip_prefix("assets/")?;
    let (digest, extension) = name.split_at_checked(64)?;
    if !digest
        .bytes()
        .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return None;
    }
    PixelFormat::from_name(extension.strip_prefix('.')?)
}

impl Asset {
    fn byte_length(&self) -> usize {
        self.width * self.height * self.format.bytes_per_pixel()
    }
}

impl Assets {
    /// `CHECKED` parses a complete `.uvm` package; otherwise the reader holds a
    /// stripped fixed-execution image, whose embedded pixels are stepped over
    /// unchecksummed. A const keeps the checksum path out of fixed firmware.
    // Out of line so verify-firmware can tell a linked reader from a fixed_sections stub.
    #[cfg_attr(target_os = "espidf", inline(never))]
    pub fn read<const CHECKED: bool>(
        reader: &mut Reader<'_>,
        widgets: &[Widget],
        version: usize,
    ) -> Result<Self> {
        let mut items = Vec::new();
        let mut locations = Vec::new();
        let mut embedded_total = 0;
        let mut external_total = 0;
        let mut total = 0;
        for _ in 0..reader.count(MAX_ASSETS, "assets")? {
            // Bit 0 selects external storage; UVM36 adds pixel formats above it.
            let kind = reader.u8()?;
            let format = match kind >> 1 {
                0 => PixelFormat::Rgba8,
                1 if version >= 36 => PixelFormat::Rgb565,
                2 if version >= 36 => PixelFormat::Rgb565A8,
                _ => return Err("unsupported asset kind".into()),
            };
            let external = kind & 1 == 1;
            if external && version < 8 {
                return Err("unsupported asset kind".into());
            }
            let width = reader.u16()?;
            let height = reader.u16()?;
            let length = reader.u32()?;
            if !(1..=1024).contains(&width) || !(1..=1024).contains(&height) {
                return Err("asset dimensions must be 1..1024".into());
            }
            let expected = width
                .checked_mul(height)
                .and_then(|pixels| pixels.checked_mul(format.bytes_per_pixel()))
                .ok_or("asset dimensions overflow")?;
            if length != expected {
                return Err(match format {
                    PixelFormat::Rgba8 => "RGBA8 asset byte length must equal width * height * 4",
                    PixelFormat::Rgb565 => "RGB565 asset byte length must equal width * height * 2",
                    PixelFormat::Rgb565A8 => {
                        "RGB565A8 asset byte length must equal width * height * 3"
                    }
                }
                .into());
            }
            if length > MAX_EXTERNAL_ASSET_BYTES - total {
                return Err("total asset pixels exceed 64 MiB".into());
            }
            total += length;
            let (data, location) = if external {
                if length > MAX_EXTERNAL_ASSET_BYTES - external_total {
                    return Err("external assets exceed 64 MiB".into());
                }
                external_total += length;
                let path_length = reader.u32()?;
                if path_length != 71 + 1 + format.name().len() {
                    return Err("invalid external asset path".into());
                }
                let path = String::from_utf8(reader.bytes(path_length)?)
                    .map_err(|_| "invalid external asset path")?;
                if external_path_format(&path) != Some(format) {
                    return Err("invalid external asset path".into());
                }
                let checksum = reader.u32()? as u32;
                (Vec::new(), Some(Location::External { path, checksum }))
            } else {
                if length > MAX_ASSET_BYTES - embedded_total {
                    return Err("embedded assets exceed 4 MiB".into());
                }
                embedded_total += length;
                if !CHECKED {
                    let offset = (reader.position + 16) as u64;
                    reader.skip(length)?;
                    (
                        Vec::new(),
                        Some(Location::Embedded {
                            offset,
                            checksum: None,
                        }),
                    )
                } else if reader.indexed_pixels {
                    let offset = (reader.position + 16) as u64;
                    let checksum = Some(reader.pixel_checksum(length)?);
                    (Vec::new(), Some(Location::Embedded { offset, checksum }))
                } else {
                    (reader.bytes(length)?, None)
                }
            };
            items.push(Asset {
                width,
                height,
                format,
                data,
            });
            locations.push(location);
        }
        let mut images: Vec<Option<ImageRef>> = (0..widgets.len()).map(|_| None).collect();
        for _ in 0..reader.count(4096, "image references")? {
            let widget = reader.u16()?;
            let asset = reader.u16()?;
            let fit = reader.u8()?;
            if widgets.get(widget).is_none_or(|widget| widget.kind != 3)
                || images[widget].is_some()
                || asset >= items.len()
                || fit > 2
            {
                return Err("invalid or duplicate image reference".into());
            }
            images[widget] = Some(ImageRef { asset, fit });
        }
        if widgets
            .iter()
            .enumerate()
            .any(|(id, widget)| widget.kind == 3 && images[id].is_none())
        {
            return Err("every Image needs exactly one asset reference".into());
        }
        Ok(Self {
            items,
            images,
            locations,
            ..Self::default()
        })
    }

    pub fn descriptors(&self) -> Vec<AssetDescriptor> {
        self.items
            .iter()
            .enumerate()
            .map(|(id, asset)| AssetDescriptor {
                id,
                width: asset.width,
                height: asset.height,
                format: asset.format,
                byte_length: asset.byte_length(),
                storage: match self.locations.get(id).and_then(Option::as_ref) {
                    Some(Location::External { path, checksum }) => AssetStorage::External {
                        path: path.clone(),
                        checksum: *checksum,
                    },
                    _ => AssetStorage::Embedded,
                },
            })
            .collect()
    }

    pub(super) fn embedded_range(&self, start: u64, length: usize, resource: bool) -> Result<Vec<u8>> {
        if let Some(image) = self.static_package_bytes {
            let at = usize::try_from(start).map_err(|_| "embedded payload offset overflow")?;
            let bytes = image.get(at..).and_then(|tail| tail.get(..length))
                .ok_or("invalid embedded payload range")?;
            return Ok(bytes.to_vec());
        }
        let source = self.package_source.as_ref().ok_or(if resource {
            "missing package resource source"
        } else {
            "missing package asset source"
        })?;
        let mut source = source.try_borrow_mut().map_err(|_| if resource {
            "package resource source is in use"
        } else {
            "package asset source is in use"
        })?;
        source.as_mut().load_range(start, length, if resource { "raw resource" } else { "asset" })
    }

    pub fn load(&self, id: usize) -> Result<Vec<u8>> {
        let asset = self.items.get(id).ok_or("invalid asset ID")?;
        let length = asset.byte_length();
        match self.locations.get(id).and_then(Option::as_ref) {
            Some(Location::Embedded { offset, checksum }) => {
                let bytes = self.embedded_range(*offset, length, false)?;
                if checksum.is_some_and(|checksum| crc32(&bytes) != checksum) {
                    return Err("asset checksum mismatch".into());
                }
                Ok(bytes)
            }
            Some(Location::External { path, checksum }) => {
                let source = self
                    .external_source
                    .as_ref()
                    .ok_or("external asset source is not configured")?;
                let mut source = source.open(path)?;
                let mut bytes = vec![0; length];
                source
                    .read_exact(&mut bytes)
                    .map_err(|error| format!("cannot read external asset: {error}"))?;
                let mut extra = [0; 1];
                if source
                    .read(&mut extra)
                    .map_err(|error| format!("cannot read external asset: {error}"))?
                    != 0
                {
                    return Err("external asset byte length mismatch".into());
                }
                if crc32(&bytes) != *checksum {
                    return Err("asset checksum mismatch".into());
                }
                Ok(bytes)
            }
            None => Ok(asset.data.clone()),
        }
    }

    fn descriptor_json(&self, id: usize, output: &mut String) {
        let asset = &self.items[id];
        let _ = write!(
            output,
            "{{\"id\":{id},\"kind\":\"{}\",\"width\":{},\"height\":{},\"byteLength\":{}",
            asset.format.name(),
            asset.width,
            asset.height,
            asset.byte_length()
        );
        if let Some(Location::External { path, checksum }) =
            self.locations.get(id).and_then(Option::as_ref)
        {
            output.push_str(",\"storage\":\"external\",\"path\":");
            json_string(output, path);
            let _ = write!(output, ",\"crc32\":{checksum}");
        }
    }

    pub fn json(&self, output: &mut String) {
        output.push('[');
        for id in 0..self.items.len() {
            if id != 0 {
                output.push(',');
            }
            self.descriptor_json(id, output);
            output.push('}');
        }
        output.push(']');
    }

    /// Binary asset reply payload (docs/spec/host-protocol-v1.md): a count,
    /// then per asset its id, format code, size, storage and raw bytes.
    pub fn encode_data(
        &self,
        id: Option<usize>,
        out: &mut crate::protocol::Writer<'_>,
    ) -> Result<()> {
        if id.is_some_and(|id| id >= self.items.len()) {
            return Err("invalid asset ID".into());
        }
        if id.is_none()
            && self.items.iter().map(Asset::byte_length).sum::<usize>() > MAX_ASSET_BYTES
        {
            return Err("bulk assets exceed 4 MiB; request one asset ID at a time".into());
        }
        let indices = id.map_or(0..self.items.len(), |id| id..id + 1);
        out.count(indices.len());
        for id in indices {
            let bytes = self.load(id)?;
            let asset = &self.items[id];
            out.u16(id as u16);
            out.u8(match asset.format {
                PixelFormat::Rgba8 => 0,
                PixelFormat::Rgb565 => 1,
                PixelFormat::Rgb565A8 => 2,
            });
            out.u16(asset.width as u16);
            out.u16(asset.height as u16);
            match self.locations.get(id).and_then(Option::as_ref) {
                Some(Location::External { path, checksum }) => {
                    out.u8(1);
                    out.name(path);
                    out.u32(*checksum);
                }
                _ => out.u8(0),
            }
            out.bytes(&bytes);
        }
        Ok(())
    }

    #[cfg(test)]
    pub fn data_json(&self, id: Option<usize>) -> Result<String> {
        if id.is_some_and(|id| id >= self.items.len()) {
            return Err("invalid asset ID".into());
        }
        if id.is_none()
            && self.items.iter().map(Asset::byte_length).sum::<usize>() > MAX_ASSET_BYTES
        {
            return Err("bulk assets exceed 4 MiB; request one asset ID at a time".into());
        }
        let mut output = String::from(if id.is_some() {
            "{\"type\":\"asset\",\"asset\":"
        } else {
            "{\"type\":\"assets\",\"assets\":["
        });
        let indices = id.map_or(0..self.items.len(), |id| id..id + 1);
        for (index, id) in indices.enumerate() {
            if index != 0 {
                output.push(',');
            }
            let bytes = self.load(id)?;
            self.descriptor_json(id, &mut output);
            output.push_str(",\"data\":\"");
            base64(&mut output, &bytes);
            output.push_str("\"}");
        }
        output.push_str(if id.is_some() { "}" } else { "]}" });
        Ok(output)
    }
}

#[cfg(test)]
fn base64(output: &mut String, bytes: &[u8]) {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    for chunk in bytes.chunks(3) {
        let first = chunk[0];
        let second = chunk.get(1).copied().unwrap_or(0);
        let third = chunk.get(2).copied().unwrap_or(0);
        output.push(ALPHABET[usize::from(first >> 2)] as char);
        output.push(ALPHABET[usize::from(((first & 3) << 4) | (second >> 4))] as char);
        output.push(if chunk.len() > 1 {
            ALPHABET[usize::from(((second & 15) << 2) | (third >> 6))] as char
        } else {
            '='
        });
        output.push(if chunk.len() > 2 {
            ALPHABET[usize::from(third & 63)] as char
        } else {
            '='
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_handles_padding_and_binary_bytes() {
        for (bytes, expected) in [
            (b"".as_slice(), ""),
            (b"f", "Zg=="),
            (b"fo", "Zm8="),
            (b"foo", "Zm9v"),
            (b"foob", "Zm9vYg=="),
            (b"fooba", "Zm9vYmE="),
            (b"foobar", "Zm9vYmFy"),
            (&[0, 255, 128], "AP+A"),
        ] {
            let mut output = String::new();
            base64(&mut output, bytes);
            assert_eq!(output, expected);
        }
    }
}
