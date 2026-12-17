// SilicTS UVM40 typed view stores and numeric copies. Project license not selected.
use super::{
    constructor_kind, element_length, indexed_position,
    numeric::{element_kind, word},
    range, strict_range, view, Other, Registry, View, WIDTHS,
};
use crate::{primitives::Primitive, Result, Value};
use std::rc::Rc;

// Distinguish a clamping write from an ordinary u8 write. A read from either
// view still produces exactly the same u8 representation.
const CLAMPED: usize = 11;

fn store_kind(view: &View) -> Result<usize> {
    if view.kind == 2 {
        return Ok(CLAMPED);
    }
    element_kind(view.kind).ok_or_else(|| "DataView has no indexed elements".into())
}

fn scalar(value: &Value) -> Result<Primitive> {
    match value {
        Value::Primitive(k @ 1..=9, bits) => Ok(bits.unpack(*k)),
        Value::Number(value) => Ok(Primitive {
            kind: 10,
            bits: value.to_bits(),
        }),
        _ => Err("typed view store requires a numeric value".into()),
    }
}

// Reduce to the low destination bytes only at the store. Keep integer sources
// out of floating point entirely until a floating destination requests them.
// Float-to-integer casts truncate, saturate, and produce zero for NaN.
#[inline]
fn convert(dest: usize, source: Primitive) -> u64 {
    let bits = source.bits;
    if dest == usize::from(source.kind) {
        return bits;
    }
    macro_rules! float {
        ($x:expr) => {{
            let x = $x;
            match dest {
                1 => x as u8 as u64,
                2 => x as i8 as u64,
                3 => x as u16 as u64,
                4 => x as i16 as u64,
                5 => x as u32 as u64,
                6 => x as i32 as u64,
                7 => x as u64,
                8 => x as i64 as u64,
                9 => (x as f32).to_bits() as u64,
                10 => (x as f64).to_bits(),
                CLAMPED => x.round_ties_even() as u8 as u64,
                _ => unreachable!(),
            }
        }};
    }
    let n = match source.kind {
        9 => return float!(f32::from_bits(bits as u32)),
        10 => return float!(f64::from_bits(bits)),
        7 => {
            return match dest {
                9 => (bits as f32).to_bits() as u64,
                10 => (bits as f64).to_bits(),
                CLAMPED => bits.min(255),
                _ => bits,
            }
        }
        2 => bits as i8 as i64,
        4 => bits as i16 as i64,
        6 => bits as i32 as i64,
        _ => bits as i64,
    };
    match dest {
        9 => (n as f32).to_bits() as u64,
        10 => (n as f64).to_bits(),
        CLAMPED => n.clamp(0, 255) as u64,
        _ => n as u64,
    }
}

pub(crate) fn numeric_store(op: usize, args: &[&Value]) -> Result<Value> {
    let [receiver, index, value] = args else {
        return Err("invalid typed view store arguments".into());
    };
    let target = view(receiver)?;
    let kind = store_kind(target)?;
    if !matches!(op, 8 | 37 | 47..=55 | 57) {
        return Err("invalid typed view store selector".into());
    }
    let Some(i) = indexed_position(index, target.length, true)? else {
        return Err(crate::typed::panic::index(index.number()?, target.length));
    };
    let bits = convert(kind, scalar(value)?);
    let start = target.offset + i * target.width();
    target
        .backing
        .bytes
        .try_borrow_mut()
        .map_err(|_| "buffer is in use")?[start..start + target.width()]
        .copy_from_slice(&bits.to_le_bytes()[..target.width()]);
    Ok(if kind == CLAMPED {
        Value::primitive(Primitive { kind: 1, bits })
    } else {
        (*value).clone()
    })
}

fn source_length(value: &Value) -> Result<usize> {
    match value {
        Value::Array(array) => Ok(array
            .try_borrow()
            .map_err(|_| "array is in use")?
            .items
            .len()),
        #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
        Value::List(list) => Ok(list.len()),
        #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
        Value::PrimitiveList(list) => Ok(list.len()),
        _ => element_length(value),
    }
}

// A same-width integer conversion only discards high bits. Its byte image
// is already correct, even when the two views disagree about signedness.
fn identical_bytes(dest: usize, src: usize) -> bool {
    dest == src
        || (dest == CLAMPED && src == 1)
        || (dest <= 8 && src <= 8 && WIDTHS[dest + 10] == WIDTHS[src + 10])
}

fn transcode(output: &mut [u8], dest: usize, input: &[u8], src: usize) {
    if identical_bytes(dest, src) {
        output.copy_from_slice(input);
        return;
    }
    let width = if dest == CLAMPED {
        1
    } else {
        WIDTHS[dest + 10]
    };
    for (out, raw) in output
        .chunks_exact_mut(width)
        .zip(input.chunks_exact(WIDTHS[src + 10]))
    {
        let bits = convert(
            dest,
            Primitive {
                kind: src as u8,
                bits: word(raw),
            },
        );
        out.copy_from_slice(&bits.to_le_bytes()[..width]);
    }
}

impl Registry {
    /// Non-copying view constructors and Buffer pattern fills retain their
    /// original argument validation, backing ownership and quota accounting.
    pub(crate) fn numeric_copy(
        &mut self,
        op: usize,
        args: &[&Value],
        other: Other<'_>,
    ) -> Result<Value> {
        match (op, args) {
            (2 | 31, [kind, source, _, _])
                if match source {
                    Value::Buffer(_) | Value::ByteView(_) | Value::Array(_) => true,
                    #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
                    Value::List(_) | Value::PrimitiveList(_) => true,
                    _ => false,
                } =>
            {
                let kind = constructor_kind(op, kind)?;
                if kind == 9 {
                    return Err("DataView requires an ArrayBuffer".into());
                }
                let length = source_length(source)?;
                let result = self.owned(kind, length, other)?;
                self.copy_into(view(&result)?, 0, source, length, other)?;
                Ok(result)
            }
            (12, [receiver, source, offset]) => {
                let target = view(receiver)?;
                let length = source_length(source)?;
                let offset = super::exact_index(offset, 0)?;
                if offset > target.length || length > target.length - offset {
                    return Err("TypedArray.set source exceeds destination length".into());
                }
                self.copy_into(target, offset, source, length, other)?;
                Ok(Value::Undefined)
            }
            (11, [receiver, value, start, end, _])
                if matches!(value, Value::Primitive(..) | Value::Number(_)) =>
            {
                let target = view(receiver)?;
                let kind = store_kind(target)?;
                let (start, end) = if target.kind == 10 {
                    strict_range(start, end, target.length)?
                } else {
                    range(start, end, target.length)?
                };
                let raw = convert(kind, scalar(value)?).to_le_bytes();
                let width = target.width();
                let mut data = target
                    .backing
                    .bytes
                    .try_borrow_mut()
                    .map_err(|_| "buffer is in use")?;
                let output = &mut data[target.offset + start * width..target.offset + end * width];
                if width == 1 {
                    output.fill(raw[0]);
                } else {
                    for slot in output.chunks_exact_mut(width) {
                        slot.copy_from_slice(&raw[..width]);
                    }
                }
                Ok((*receiver).clone())
            }
            (2 | 11 | 31, _) => self.operation_with(op, args, other),
            _ => Err("invalid typed view copy arguments".into()),
        }
    }

    fn copy_into(
        &self,
        target: &View,
        offset: usize,
        source: &Value,
        length: usize,
        other: Other<'_>,
    ) -> Result<()> {
        let dest = store_kind(target)?;
        let width = target.width();
        let start = target.offset + offset * width;
        let end = start + length * width;
        if length == 0 {
            return Ok(());
        }
        let mut backing = target
            .backing
            .bytes
            .try_borrow_mut()
            .map_err(|_| "buffer is in use")?;
        if let Value::ByteView(input) = source {
            let src = element_kind(input.kind).ok_or("DataView has no indexed elements")?;
            let from = input.offset;
            let to = from + input.byte_length();
            if !Rc::ptr_eq(&target.backing, &input.backing) {
                let data = input
                    .backing
                    .bytes
                    .try_borrow()
                    .map_err(|_| "buffer is in use")?;
                transcode(&mut backing[start..end], dest, &data[from..to], src);
            } else if identical_bytes(dest, src) {
                backing.copy_within(from..to, start);
            } else if to <= start {
                let (left, right) = backing.split_at_mut(start);
                transcode(&mut right[..end - start], dest, &left[from..to], src);
            } else if end <= from {
                let (left, right) = backing.split_at_mut(from);
                transcode(&mut left[start..end], dest, &right[..to - from], src);
            } else {
                // Only overlapping, differently encoded copies need scratch.
                // Reserve the whole snapshot before changing a destination byte.
                self.scratch(to - from, other)?;
                let mut snapshot = Vec::new();
                snapshot
                    .try_reserve_exact(to - from)
                    .map_err(|_| "buffer copy allocation failed")?;
                snapshot.extend_from_slice(&backing[from..to]);
                transcode(&mut backing[start..end], dest, &snapshot, src);
            }
            return Ok(());
        }
        let output = &mut backing[start..end];
        let put = |slot: &mut [u8], value: Primitive| {
            let bits = convert(dest, value);
            slot.copy_from_slice(&bits.to_le_bytes()[..width]);
        };
        match source {
            Value::Buffer(bytes) => transcode(output, dest, bytes, 1),
            Value::Array(array) => {
                let array = array.try_borrow().map_err(|_| "array is in use")?;
                // Validate the full ordinary list before publishing any writes.
                for item in &array.items {
                    scalar(item.as_ref().ok_or("hole in typed view source")?)?;
                }
                for (slot, item) in output
                    .chunks_exact_mut(width)
                    .zip(array.items.iter().flatten())
                {
                    put(slot, scalar(item)?);
                }
            }
            #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
            Value::List(_) | Value::PrimitiveList(_) => {
                crate::typed::list::copy_numeric_words(source, output.chunks_exact_mut(width), put)?;
            }
            _ => return Err("expected a typed array or numeric list".into()),
        }
        Ok(())
    }
}
