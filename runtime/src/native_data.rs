// SilicTS bounded owned metadata replies. Project license not selected.
// No managed references cross the provider boundary.
use super::Value;
#[cfg(any(not(target_os = "espidf"), feature = "native-data"))]
use super::MAX_PAYLOAD_BYTES;

#[cfg(any(not(target_os = "espidf"), feature = "native-data"))]
const MAX_DEPTH: usize = 32;
#[cfg(any(not(target_os = "espidf"), feature = "native-data"))]
const MAX_NODES: usize = 4096;
#[cfg(any(not(target_os = "espidf"), feature = "native-data"))]
const MAX_FIELDS: usize = 64;

/// A fresh acyclic data tree owned by a native provider. Unlike managed values,
/// this type is Send and can cross a worker boundary. It carries no callbacks,
/// getters, capabilities, pointers or shared mutable application storage.
#[derive(Clone, Debug, PartialEq)]
pub enum OwnedData {
    Null,
    Number(f64),
    U8(u8),
    U16(u16),
    U32(u32),
    U64(u64),
    I32(i32),
    I64(i64),
    Boolean(bool),
    String(String),
    Array(Vec<OwnedData>),
    Object(Vec<(String, OwnedData)>),
}
impl OwnedData {
    /// Test-only JSON rendering of typed metadata; no import returns JSON text.
    #[cfg(test)]
    pub fn test_json(&self) -> String {
        fn write(data: &OwnedData, out: &mut String) {
            match data {
                OwnedData::Null => out.push_str("null"),
                OwnedData::Boolean(value) => out.push_str(if *value { "true" } else { "false" }),
                OwnedData::U8(value) => out.push_str(&value.to_string()),
                OwnedData::U16(value) => out.push_str(&value.to_string()),
                OwnedData::U32(value) => out.push_str(&value.to_string()),
                OwnedData::U64(value) => out.push_str(&value.to_string()),
                OwnedData::I32(value) => out.push_str(&value.to_string()),
                OwnedData::I64(value) => out.push_str(&value.to_string()),
                OwnedData::Number(value) => out.push_str(&value.to_string()),
                OwnedData::String(value) => crate::json_string(out, value),
                OwnedData::Array(values) => {
                    out.push('[');
                    for (index, value) in values.iter().enumerate() {
                        if index > 0 {
                            out.push(',');
                        }
                        write(value, out);
                    }
                    out.push(']');
                }
                OwnedData::Object(fields) => {
                    out.push('{');
                    for (index, (key, value)) in fields.iter().enumerate() {
                        if index > 0 {
                            out.push(',');
                        }
                        crate::json_string(out, key);
                        out.push(':');
                        write(value, out);
                    }
                    out.push('}');
                }
            }
        }
        let mut out = String::new();
        write(self, &mut out);
        out
    }
    /// Decode a bounded native-only descriptor. This is not a package or user
    /// wire format: fixed-size scalars retain native byte order within one process.
    #[cfg(any(not(target_os = "espidf"), feature = "native-data"))]
    pub fn decode_native(bytes: &[u8]) -> crate::Result<Self> {
        if bytes.len() > MAX_PAYLOAD_BYTES || !bytes.starts_with(b"UMD\x01") {
            return Err("invalid native metadata descriptor header".into());
        }
        let mut reader = Reader {
            bytes: &bytes[4..],
            nodes: 0,
            charged: 0,
        };
        let value = reader.value(0)?;
        if !reader.bytes.is_empty() || value.storage_bytes() > MAX_PAYLOAD_BYTES {
            return Err("invalid or oversized native metadata descriptor".into());
        }
        Ok(value)
    }
    /// Structural/owned-storage charge, validated before queuing or allocating
    /// managed containers. Invalid trees fail closed through the payload bound.
    #[cfg(any(not(target_os = "espidf"), feature = "native-data"))]
    pub fn storage_bytes(&self) -> usize {
        let mut nodes = 0;
        self.measure(0, &mut nodes).unwrap_or(usize::MAX)
    }
    #[cfg(any(not(target_os = "espidf"), feature = "native-data"))]
    fn measure(&self, depth: usize, nodes: &mut usize) -> Option<usize> {
        *nodes = nodes.checked_add(1)?;
        if depth > MAX_DEPTH || *nodes > MAX_NODES {
            return None;
        }
        let base = std::mem::size_of::<Self>();
        let bytes = match self {
            Self::Null | Self::Boolean(_) | Self::U8(_) | Self::U16(_) | Self::U32(_)
            | Self::U64(_) | Self::I32(_) | Self::I64(_) => base,
            Self::Number(n) if n.is_finite() => base,
            Self::Number(_) => return None,
            Self::String(s) => base.checked_add(s.len())?,
            Self::Array(values) => {
                if values.len() > MAX_NODES {
                    return None;
                }
                let mut bytes = base;
                for value in values {
                    bytes = bytes.checked_add(value.measure(depth + 1, nodes)?)?;
                }
                bytes
            }
            Self::Object(fields) => {
                if fields.len() > MAX_FIELDS {
                    return None;
                }
                let mut bytes = base;
                for (index, (key, value)) in fields.iter().enumerate() {
                    if fields[..index].iter().any(|(prior, _)| prior == key) {
                        return None;
                    }
                    bytes = bytes
                        .checked_add(std::mem::size_of::<String>())?
                        .checked_add(key.len())?
                        .checked_add(value.measure(depth + 1, nodes)?)?;
                }
                bytes
            }
        };
        (bytes <= MAX_PAYLOAD_BYTES).then_some(bytes)
    }
    #[cfg(any(not(target_os = "espidf"), feature = "native-data"))]
    pub(crate) fn into_managed(
        self,
        registry: &mut crate::values::Registry,
        other: usize,
    ) -> crate::Result<Value> {
        if self.storage_bytes() > MAX_PAYLOAD_BYTES {
            return Err("invalid or oversized native metadata reply".into());
        }
        registry.with_storage_scope(|registry| self.materialize(registry, other))
    }
    #[cfg(any(not(target_os = "espidf"), feature = "native-data"))]
    fn materialize(
        self,
        registry: &mut crate::values::Registry,
        other: usize,
    ) -> crate::Result<Value> {
        Ok(match self {
            Self::Null => Value::Null,
            Self::Boolean(value) => Value::Bool(value),
            Self::U8(value) => Value::from(value),
            Self::U16(value) => Value::from(value),
            Self::U32(value) => Value::from(value),
            Self::U64(value) => Value::from(value),
            Self::I32(value) => Value::from(value),
            Self::I64(value) => Value::from(value),
            Self::Number(value) => Value::Number(value),
            Self::String(value) => Value::String(value.into()),
            Self::Array(values) => {
                let mut items = Vec::with_capacity(values.len());
                for value in values {
                    items.push(Some(value.materialize(registry, other)?));
                }
                registry.new_array(items, other)?
            }
            Self::Object(fields) => {
                let object = registry.new_object(None, other)?;
                for (key, value) in fields {
                    let value = value.materialize(registry, other)?;
                    registry.set(&object, key, value, other)?;
                }
                object
            }
        })
    }
    #[cfg(all(target_os = "espidf", not(feature = "native-data")))]
    pub fn decode_native(_: &[u8]) -> crate::Result<Self> {
        Err("native metadata support was not linked".into())
    }
    #[cfg(all(target_os = "espidf", not(feature = "native-data")))]
    pub fn storage_bytes(&self) -> usize {
        usize::MAX
    }
    #[cfg(all(target_os = "espidf", not(feature = "native-data")))]
    pub(super) fn into_managed(
        self,
        _: &mut crate::values::Registry,
        _: usize,
    ) -> crate::Result<Value> {
        Err("native metadata support was not linked".into())
    }
}

#[cfg(any(not(target_os = "espidf"), feature = "native-data"))]
struct Reader<'a> {
    bytes: &'a [u8],
    nodes: usize,
    charged: usize,
}
#[cfg(any(not(target_os = "espidf"), feature = "native-data"))]
impl<'a> Reader<'a> {
    fn take(&mut self, count: usize) -> crate::Result<&'a [u8]> {
        if count > self.bytes.len() {
            return Err("truncated native metadata descriptor".into());
        }
        let (value, tail) = self.bytes.split_at(count);
        self.bytes = tail;
        Ok(value)
    }
    fn count(&mut self) -> crate::Result<usize> {
        Ok(u16::from_ne_bytes(self.take(2)?.try_into().unwrap()) as usize)
    }
    fn charge(&mut self, bytes: usize) -> crate::Result<()> {
        self.charged = self
            .charged
            .checked_add(bytes)
            .ok_or("native metadata storage overflow")?;
        if self.charged > MAX_PAYLOAD_BYTES {
            return Err("native metadata storage bound exceeded".into());
        }
        Ok(())
    }
    fn text(&mut self, key: bool) -> crate::Result<String> {
        let length = self.count()?;
        self.charge(
            length
                + if key {
                    std::mem::size_of::<String>()
                } else {
                    0
                },
        )?;
        let value =
            std::str::from_utf8(self.take(length)?).map_err(|_| "invalid native metadata UTF-8")?;
        Ok(value.to_owned())
    }
    fn value(&mut self, depth: usize) -> crate::Result<OwnedData> {
        self.nodes += 1;
        if depth > MAX_DEPTH || self.nodes > MAX_NODES {
            return Err("native metadata structural bound exceeded".into());
        }
        self.charge(std::mem::size_of::<OwnedData>())?;
        Ok(match self.take(1)?[0] {
            0 => OwnedData::Null,
            1 => OwnedData::Boolean(false),
            2 => OwnedData::Boolean(true),
            3 => {
                let n = f64::from_ne_bytes(self.take(8)?.try_into().unwrap());
                if !n.is_finite() {
                    return Err("non-finite native metadata number".into());
                }
                OwnedData::Number(n)
            }
            // Exact native metadata tags shared with uvm_native_data.h.
            7 => OwnedData::U16(u16::from_ne_bytes(self.take(2)?.try_into().unwrap())),
            8 => OwnedData::I64(i64::from_ne_bytes(self.take(8)?.try_into().unwrap())),
            4 => OwnedData::String(self.text(false)?),
            5 => {
                let count = self.count()?;
                if count > MAX_NODES || count > self.bytes.len() {
                    return Err("native metadata array bound exceeded".into());
                }
                let mut values = Vec::new();
                for _ in 0..count {
                    values.push(self.value(depth + 1)?);
                }
                OwnedData::Array(values)
            }
            6 => {
                let count = self.count()?;
                if count > MAX_FIELDS {
                    return Err("native metadata field bound exceeded".into());
                }
                let mut fields: Vec<(String, OwnedData)> = Vec::new();
                for _ in 0..count {
                    let key = self.text(true)?;
                    if fields.iter().any(|(prior, _)| prior == &key) {
                        return Err("duplicate native metadata field".into());
                    }
                    fields.push((key, self.value(depth + 1)?));
                }
                OwnedData::Object(fields)
            }
            _ => return Err("unknown native metadata tag".into()),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn owned_data_is_send_sync_and_rejects_unbounded_or_ambiguous_trees() {
        fn send_sync<T: Send + Sync>() {}
        send_sync::<OwnedData>();
        assert!(
            OwnedData::Object(vec![
                ("x".into(), OwnedData::Null),
                ("x".into(), OwnedData::Null)
            ])
            .storage_bytes()
                > MAX_PAYLOAD_BYTES
        );
        assert!(OwnedData::Number(f64::NAN).storage_bytes() > MAX_PAYLOAD_BYTES);
        assert!(
            OwnedData::String("x".repeat(MAX_PAYLOAD_BYTES)).storage_bytes() > MAX_PAYLOAD_BYTES
        );
        let mut tree = OwnedData::Null;
        for _ in 0..33 {
            tree = OwnedData::Array(vec![tree]);
        }
        assert!(tree.storage_bytes() > MAX_PAYLOAD_BYTES);
    }
    #[test]
    fn native_descriptors_reject_truncation_versions_tags_duplicates_and_non_finite_values() {
        let mut bytes = b"UMD\x01".to_vec();
        bytes.extend([6, 1, 0, 1, 0, b'x', 3]);
        bytes.extend(42f64.to_ne_bytes());
        assert_eq!(
            OwnedData::decode_native(&bytes).unwrap(),
            OwnedData::Object(vec![("x".into(), OwnedData::Number(42.0))])
        );
        for length in 0..bytes.len() {
            assert!(OwnedData::decode_native(&bytes[..length]).is_err());
        }
        let mut malformed = bytes.clone();
        malformed.push(0);
        assert!(OwnedData::decode_native(&malformed).is_err());
        malformed = bytes.clone();
        malformed[3] = 2;
        assert!(OwnedData::decode_native(&malformed).is_err());
        malformed = bytes.clone();
        malformed[4] = 255;
        assert!(OwnedData::decode_native(&malformed).is_err());
        malformed = bytes.clone();
        malformed[5] = 65;
        assert!(OwnedData::decode_native(&malformed).is_err());
        malformed = bytes.clone();
        malformed[9] = 255;
        assert!(OwnedData::decode_native(&malformed).is_err());
        malformed = bytes.clone();
        malformed[11..].copy_from_slice(&f64::NAN.to_ne_bytes());
        assert!(OwnedData::decode_native(&malformed).is_err());
        malformed = bytes.clone();
        malformed[5] = 2;
        malformed.extend_from_slice(&bytes[7..]);
        assert!(OwnedData::decode_native(&malformed).is_err());
        let mut nested = b"UMD\x01".to_vec();
        for _ in 0..33 {
            nested.extend([5, 1, 0]);
        }
        nested.push(0);
        assert!(OwnedData::decode_native(&nested).is_err());
        assert_eq!(
            OwnedData::decode_native(b"UMD\x01\0").unwrap(),
            OwnedData::Null
        );
    }
    #[test]
    fn machine_metadata_preserves_exact_device_and_decoder_widths() {
        let mut registry = crate::values::Registry::default();
        // uvm_native_data.h writes native-endian data on the same MCU.
        for (tag, bytes, kind, expected) in [
            (7, u16::MAX.to_ne_bytes().to_vec(), 3, u64::from(u16::MAX)),
            (8, i64::MIN.to_ne_bytes().to_vec(), 8, i64::MIN as u64),
            (8, i64::MAX.to_ne_bytes().to_vec(), 8, i64::MAX as u64),
        ] {
            let mut wire = b"UMD\x01".to_vec();
            wire.push(tag);
            wire.extend(bytes);
            let item = OwnedData::decode_native(&wire).unwrap();
            let value = item.into_managed(&mut registry, 0).unwrap();
            assert!(matches!(value, Value::Primitive(k, bits) if k == kind && bits.0 == expected));
            wire.pop();
            assert!(OwnedData::decode_native(&wire).is_err());
        }
        let status = crate::audio::DecoderInfo {
            state: "playing", sample_rate: 44100, channels: 2,
            encoded_bytes: (1 << 53) + 1, decoded_frames: u64::MAX,
            played_frames: 42, buffered_bytes: 1234, underruns: 0, stack_free: 1024,
            levels: [99; 8], error: String::new(),
        }.metadata().into_managed(&mut registry, 0).unwrap();
        for (field, kind, expected) in [
            ("sampleRate", 5, 44100),
            ("channels", 1, 2),
            ("encodedBytes", 7, (1 << 53) + 1),
            ("decodedFrames", 7, u64::MAX),
        ] {
            let value = registry.operation(1, &[&status, &Value::String(field.into())], 0).unwrap();
            assert!(matches!(value, Value::Primitive(k, bits) if k == kind && bits.0 == expected));
        }
        let levels = registry.operation(1, &[&status, &Value::String("levels".into())], 0).unwrap();
        let level = registry.operation(1, &[&levels, &Value::from(0i32)], 0).unwrap();
        assert!(matches!(level, Value::Primitive(1, bits) if bits.0 == 99));
    }

    #[test]
    fn typed_decoder_status_matches_json_values_and_benchmarks_construction() {
        fn status() -> crate::audio::DecoderInfo {
            crate::audio::DecoderInfo {
                state: "playing",
                sample_rate: 44100,
                channels: 2,
                encoded_bytes: 16384,
                decoded_frames: 4096,
                played_frames: 2048,
                buffered_bytes: 32768,
                underruns: 0,
                stack_free: 8192,
                levels: [3, 17, 29, 48, 63, 71, 82, 99],
                error: "".into(),
            }
        }
        let iterations = std::env::var("UVM_METADATA_ITERATIONS")
            .ok()
            .map(|v| v.parse::<usize>().unwrap())
            .unwrap_or(10)
            .clamp(1, 20000);
        let mut timings = Vec::new();
        let mut output = Vec::new();
        for typed in [false, true] {
            let mut registry = crate::values::Registry::default();
            let live = (0..320)
                .map(|i| {
                    let value = registry.new_object(None, 0).unwrap();
                    registry
                        .set(&value, "value".into(), Value::Number(i as f64), 0)
                        .unwrap();
                    value
                })
                .collect::<Vec<_>>();
            let start = std::time::Instant::now();
            for _ in 0..iterations {
                let result = if typed {
                    status().metadata().into_managed(&mut registry, 0).unwrap()
                } else {
                    registry
                        .operation(
                            129,
                            &[&Value::String(status().metadata().test_json().into())],
                            0,
                        )
                        .unwrap()
                };
                std::hint::black_box(result);
            }
            timings.push((typed, start.elapsed().as_nanos()));
            let result = if typed {
                status().metadata().into_managed(&mut registry, 0).unwrap()
            } else {
                registry
                    .operation(
                        129,
                        &[&Value::String(status().metadata().test_json().into())],
                        0,
                    )
                    .unwrap()
            };
            output.push(registry.operation(128, &[&result], 0).unwrap());
            assert_eq!(live.len(), 320);
        }
        assert_eq!(output[0], output[1]);
        eprintln!("METADATA_BENCH live_nodes=320 iterations={iterations} results(typed,construction_ns)={timings:?}");
    }
    #[test]
    fn valid_http_sized_field_names_keep_the_existing_accepted_range() {
        let key = "x".repeat(1025);
        let data = OwnedData::Object(vec![(key.clone(), OwnedData::String("ok".into()))]);
        assert!(data.storage_bytes() < MAX_PAYLOAD_BYTES);
        let mut bytes = b"UMD\x01".to_vec();
        bytes.extend([6, 1, 0]);
        bytes.extend((key.len() as u16).to_ne_bytes());
        bytes.extend(key.bytes());
        bytes.extend([4, 2, 0, b'o', b'k']);
        assert_eq!(OwnedData::decode_native(&bytes).unwrap(), data);
        let mut registry = crate::values::Registry::default();
        assert!(data.into_managed(&mut registry, 0).is_ok());
    }
    #[test]
    fn materialization_creates_normal_independent_data_properties_and_enforces_quota() {
        let make = || {
            OwnedData::Object(vec![
                ("__proto__".into(), OwnedData::Number(7.0)),
                (
                    "levels".into(),
                    OwnedData::Array(vec![OwnedData::Number(3.0), OwnedData::Null]),
                ),
            ])
        };
        let mut registry = crate::values::Registry::default();
        let first = make().into_managed(&mut registry, 0).unwrap();
        let second = make().into_managed(&mut registry, 0).unwrap();
        let Value::Object(first) = first else {
            panic!()
        };
        let Value::Object(second) = second else {
            panic!()
        };
        assert!(!std::rc::Rc::ptr_eq(&first, &second));
        assert!(first.borrow().prototype.is_none());
        assert!(make()
            .into_managed(&mut registry, crate::MAX_STRING_STORAGE_BYTES)
            .is_err());
        assert!(OwnedData::Array(vec![])
            .into_managed(&mut registry, 0)
            .is_ok());
    }
}
