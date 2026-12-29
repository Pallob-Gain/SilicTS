// uVM bounded byte storage and JavaScript binary views. Project license not selected.
use super::weak_list::{full, WeakList};
use super::{Result, Value, MAX_STRING_BYTES, MAX_STRING_STORAGE_BYTES};
use std::borrow::Cow;
use std::cell::{Cell, Ref, RefCell};
use std::rc::{Rc, Weak};

mod numeric;
pub(super) use numeric::{numeric_element, numeric_load};
mod numeric_copy;
pub(super) use numeric_copy::numeric_store;

pub const MAX_BUFFER_BYTES: usize = 1024 * 1024;
/// The most live allocations, and the most live views.
const MAX_BUFFERS: usize = u16::MAX as usize;
const WIDTHS: [usize; 21] = [
    1, 1, 1, 2, 2, 4, 4, 4, 8, 1, 1, 1, 1, 2, 2, 4, 4, 8, 8, 4, 8,
];
fn primitive_kind(kind: usize) -> Option<u8> {
    (11..=20)
        .contains(&kind)
        .then_some(kind.wrapping_sub(10) as u8)
}

fn constructor_kind(op: usize, argument: &Value) -> Result<usize> {
    let supplied = exact_index(argument, 0)?;
    match op {
        31 if (1..=10).contains(&supplied) => Ok(supplied + 10),
        31 => Err("invalid packed primitive kind".into()),
        _ if supplied <= 10 => Ok(supplied),
        _ => Err("invalid binary view kind".into()),
    }
}

pub fn valid_buffer_operation(operation: usize, arguments: usize) -> bool {
    const ARITIES: [usize; 38] = [
        1, 3, 4, 1, 1, 1, 1, 2, 3, 3, 3, 5, 3, 4, 1, 4, 3, 3, 0, 2, 1, 1, 5, 5, 2, 2, 4, 5, 2, 2,
        2, 4, 4, 5, 2, 1, 2, 3,
    ];
    if (38..=46).contains(&operation) {
        arguments == 2
    } else if matches!(operation, 47..=55 | 57) {
        arguments == 3
    } else if operation == 18 {
        (1..=32).contains(&arguments)
    } else {
        ARITIES
            .get(operation)
            .is_some_and(|arity| *arity == arguments)
    }
}

#[derive(Debug)]
pub(super) struct Backing {
    pub bytes: RefCell<Vec<u8>>,
    length: usize,
}
#[derive(Debug)]
pub(super) struct View {
    pub backing: Rc<Backing>,
    pub kind: usize,
    pub offset: usize,
    pub length: usize,
}
impl View {
    fn width(&self) -> usize {
        WIDTHS[self.kind]
    }
    pub(super) fn byte_length(&self) -> usize {
        self.length * self.width()
    }
    pub fn display(&self) -> String {
        if self.kind == 10 {
            use std::fmt::Write;
            let data = self.backing.bytes.borrow();
            let mut text = "<Buffer".to_string();
            for byte in data[self.offset..self.offset + self.byte_length()]
                .iter()
                .take(50)
            {
                let _ = write!(text, " {byte:02x}");
            }
            if self.length > 50 {
                text.push_str(" ...");
            }
            text.push('>');
            text
        } else if let Some(kind) = primitive_kind(self.kind) {
            let name = [
                "u8", "i8", "u16", "i16", "u32", "i32", "u64", "i64", "f32", "f64",
            ][(kind - 1) as usize];
            format!("<PackedArray<{name}> byteLength={}>", self.byte_length())
        } else {
            format!(
                "<{} byteLength={}>",
                [
                    "Int8Array",
                    "Uint8Array",
                    "Uint8ClampedArray",
                    "Int16Array",
                    "Uint16Array",
                    "Int32Array",
                    "Uint32Array",
                    "Float32Array",
                    "Float64Array",
                    "DataView"
                ][self.kind],
                self.byte_length()
            )
        }
    }
}

// Native calls retain a read borrow for their entire synchronous duration. No
// native code may retain these pointers, mutate them, or reenter application code.
pub(super) enum Bytes<'a> {
    Fixed(&'a [u8]),
    Shared(Ref<'a, Vec<u8>>, usize, usize),
}
impl AsRef<[u8]> for Bytes<'_> {
    fn as_ref(&self) -> &[u8] {
        match self {
            Self::Fixed(v) => v,
            Self::Shared(v, start, len) => &v[*start..*start + *len],
        }
    }
}
pub(super) fn bytes(value: &Value) -> Result<Bytes<'_>> {
    match value {
        Value::Buffer(v) => Ok(Bytes::Fixed(v)),
        Value::ArrayBuffer(v) => Ok(Bytes::Shared(v.bytes.borrow(), 0, v.length)),
        Value::ByteView(v) => Ok(Bytes::Shared(
            v.backing.bytes.borrow(),
            v.offset,
            v.byte_length(),
        )),
        _ => Err("expected a buffer or binary view".into()),
    }
}

#[derive(Default)]
pub(super) struct Registry {
    pub(super) gc_requested: super::gc::Request,
    backings: WeakList<Backing>,
    views: WeakList<View>,
    /// At least the bytes of all live allocations. Only a scan notices the end
    /// of one.
    bound: Cell<usize>,
}
/// Payload retained outside this registry, as a buffer quota check sees it:
/// an upper bound, and the exact figure on demand. A check consults the exact
/// figure only when the bound reaches its threshold, so every pressure and
/// limit decision is the one an exact scan would make.
#[derive(Clone, Copy)]
pub(super) struct Other<'a> {
    bound: usize,
    extra: usize,
    exact: Option<&'a dyn Fn() -> usize>,
}
impl<'a> Other<'a> {
    pub(super) fn exact(bytes: usize) -> Self {
        Self {
            bound: bytes,
            extra: 0,
            exact: None,
        }
    }
    /// `exact` must return at most `bound`.
    pub(super) fn bounded(bound: usize, exact: &'a dyn Fn() -> usize) -> Self {
        Self {
            bound,
            extra: 0,
            exact: Some(exact),
        }
    }
    fn plus(self, bytes: usize) -> Self {
        Self {
            bound: self.bound.saturating_add(bytes),
            extra: self.extra.saturating_add(bytes),
            ..self
        }
    }
    /// Whether this payload plus `rest` reaches `limit`.
    fn reaches(self, rest: usize, limit: usize) -> bool {
        if self.bound.saturating_add(rest) < limit {
            return false;
        }
        self.exact.map_or(true, |exact| {
            exact()
                .saturating_add(self.extra)
                .saturating_add(rest)
                >= limit
        })
    }
}

impl Registry {
    fn scratch(&self, size: usize, other: Other<'_>) -> Result<()> {
        if size > MAX_BUFFER_BYTES
            || self.reaches(size, other, MAX_STRING_STORAGE_BYTES + 1)
        {
            Err("buffer scratch exceeds live value storage limit (4 MiB)".into())
        } else {
            Ok(())
        }
    }
    pub fn storage_bytes(&self) -> usize {
        let bytes = self
            .backings
            .iter()
            .filter_map(Weak::upgrade)
            .map(|b| b.length)
            .sum();
        self.bound.set(bytes);
        bytes
    }
    pub fn storage_bound(&self) -> usize {
        self.bound.get()
    }
    /// Whether `size` more bytes reach `limit`. Most checks need no scan.
    #[inline(never)]
    fn reaches(&self, size: usize, other: Other<'_>, limit: usize) -> bool {
        other.reaches(self.bound.get().saturating_add(size), limit)
            && other.reaches(self.storage_bytes().saturating_add(size), limit)
    }
    fn reserve_backing(&mut self, length: usize, other_bytes: Other<'_>) -> Result<()> {
        if length != 0 && self.reaches(length, other_bytes, MAX_STRING_STORAGE_BYTES * 3 / 4) {
            self.gc_requested.set(true);
        }
        if length > MAX_BUFFER_BYTES {
            return Err("buffer allocation exceeds 1 MiB".into());
        }
        if !self.backings.reserve() {
            return Err(full("out of memory for another buffer"));
        }
        if self.backings.len() >= MAX_BUFFERS {
            self.backings.clean();
            if self.backings.len() >= MAX_BUFFERS {
                return Err(full("live buffer allocation limit exceeded (65535)"));
            }
        }
        if self.reaches(length, other_bytes, MAX_STRING_STORAGE_BYTES + 1) {
            return Err("live value storage exceeds 4 MiB".into());
        }
        Ok(())
    }
    fn reserve_bytes(&mut self, length: usize, other: Other<'_>) -> Result<Vec<u8>> {
        self.reserve_backing(length, other)?;
        let mut bytes = Vec::new();
        bytes
            .try_reserve_exact(length)
            .map_err(|_| "buffer allocation failed")?;
        Ok(bytes)
    }
    // Register only initialized bytes after reserve_backing has checked the quota.
    fn register_backing(&mut self, bytes: Vec<u8>) -> Rc<Backing> {
        let backing = Rc::new(Backing {
            length: bytes.len(),
            bytes: RefCell::new(bytes),
        });
        self.backings.push(Rc::downgrade(&backing));
        self.bound.set(self.bound.get().saturating_add(backing.length));
        backing
    }
    fn allocate(&mut self, length: usize, other: Other<'_>) -> Result<Rc<Backing>> {
        let mut bytes = self.reserve_bytes(length, other)?;
        bytes.resize(length, 0);
        Ok(self.register_backing(bytes))
    }
    fn view(
        &mut self,
        backing: Rc<Backing>,
        kind: usize,
        offset: usize,
        length: usize,
    ) -> Result<Value> {
        let width = *WIDTHS.get(kind).ok_or("invalid binary view kind")?;
        let size = length
            .checked_mul(width)
            .ok_or("binary view length overflow")?;
        if offset % width != 0 || offset > backing.length || size > backing.length - offset {
            return Err("binary view offset or length is out of bounds or unaligned".into());
        }
        if !self.views.reserve() {
            return Err(full("out of memory for another binary view"));
        }
        if self.views.len() >= MAX_BUFFERS {
            self.views.clean();
            if self.views.len() >= MAX_BUFFERS {
                return Err(full("live binary view limit exceeded (65535)"));
            }
        }
        let view = Rc::new(View {
            backing,
            kind,
            offset,
            length,
        });
        self.views.push(Rc::downgrade(&view));
        Ok(Value::ByteView(view))
    }
    fn owned(&mut self, kind: usize, length: usize, other: Other<'_>) -> Result<Value> {
        let size = length
            .checked_mul(*WIDTHS.get(kind).ok_or("invalid binary view kind")?)
            .ok_or("buffer length overflow")?;
        let backing = self.allocate(size, other)?;
        self.view(backing, kind, 0, length)
    }
    /// Transfer an already-owned native payload into a mutable Buffer without
    /// allocating or copying its bytes again. Backing/view quotas remain shared
    /// with ordinary Buffer/typed-array allocations and aliases are charged once.
    pub(super) fn adopt_bytes(&mut self, bytes: Vec<u8>, other: usize) -> Result<Value> {
        let length = bytes.len();
        self.reserve_backing(length, Other::exact(other))?;
        let backing = self.register_backing(bytes);
        self.view(backing, 10, 0, length)
    }
    pub(super) fn copy_bytes(&mut self, source: &[u8], kind: usize, other: usize) -> Result<Value> {
        self.copy_bytes_with(source, kind, Other::exact(other))
    }
    fn copy_bytes_with(&mut self, source: &[u8], kind: usize, other: Other<'_>) -> Result<Value> {
        let width = *WIDTHS.get(kind).ok_or("invalid binary view kind")?;
        if source.len() % width != 0 {
            return Err("copied binary data has an unaligned byte length".into());
        }
        let mut bytes = self.reserve_bytes(source.len(), other)?;
        bytes.extend_from_slice(source);
        let backing = self.register_backing(bytes);
        self.view(backing, kind, 0, source.len() / width)
    }

    pub(super) fn needs_storage_budget(op: usize, args: &[&Value]) -> bool {
        // Buffer.from(ArrayBuffer, offset, length) only aliases a registered
        // backing. View headers are bounded by MAX_BUFFERS, not the payload quota;
        // operation/view still validate bounds, prune weak entries, and retain
        // the backing. String/view overloads allocate and must keep the budget.
        if op == 16 && matches!(args.first(), Some(Value::ArrayBuffer(_))) {
            return false;
        }
        // These operations only inspect or modify existing backing bytes (or
        // return a scalar/string checked by Machine::assign). Keep allocation
        // and scratch-buffer operations on the full combined-budget path.
        // The budget walks every retained value, so a numeric read or write
        // (26/27), comparison (24/25) or at() (30) must not pay for it: audio
        // and protocol code issue them per sample or per header byte.
        !matches!(op, 3..=8 | 13..=15 | 19..=21 | 23..=27 | 30 | 32..=33 | 36..=55 | 57)
    }

    pub fn operation(&mut self, op: usize, args: &[&Value], other: usize) -> Result<Value> {
        self.operation_with(op, args, Other::exact(other))
    }

    /// `operation` with the payload outside this registry given as a bound.
    pub(super) fn operation_with(
        &mut self,
        op: usize,
        args: &[&Value],
        other: Other<'_>,
    ) -> Result<Value> {
        if !valid_buffer_operation(op, args.len()) {
            return Err("invalid buffer operation arguments".into());
        }
        let number = |v: usize| args[v].number();
        match op {
            0 => Ok(Value::ArrayBuffer(
                self.allocate(index(args[0], 0)?, other)?,
            )),
            1 => {
                let Value::ArrayBuffer(source) = args[0] else {
                    return Err("ArrayBuffer.slice requires an ArrayBuffer".into());
                };
                let (start, end) = range(args[1], args[2], source.length)?;
                let result = self.allocate(end - start, other)?;
                result
                    .bytes
                    .borrow_mut()
                    .copy_from_slice(&source.bytes.borrow()[start..end]);
                Ok(Value::ArrayBuffer(result))
            }
            2 | 31 => {
                let kind = constructor_kind(op, args[0])?;
                let width = WIDTHS[kind];
                match args[1] {
                    Value::ArrayBuffer(backing) => {
                        let offset = index(args[2], 0)?;
                        if offset > backing.length {
                            return Err("binary view offset is out of bounds".into());
                        }
                        let available = backing.length - offset;
                        if null(args[3]) && available % width != 0 {
                            return Err("binary view byte length must be aligned".into());
                        }
                        let length = index(args[3], available / width)?;
                        self.view(backing.clone(), kind, offset, length)
                    }
                    _ if kind == 9 => Err("DataView requires an ArrayBuffer".into()),
                    Value::Number(_) | Value::Primitive(..) | Value::Null => {
                        self.owned(kind, index(args[1], 0)?, other)
                    }
                    source => {
                        let length = source_length(source, op == 31)?;
                        let result = self.owned(kind, length, other)?;
                        let dest = view(&result)?;
                        if let Value::ByteView(source) = source {
                            if source.kind == kind {
                                dest.backing.bytes.borrow_mut().copy_from_slice(
                                    &source.backing.bytes.borrow()
                                        [source.offset..source.offset + source.byte_length()],
                                );
                                return Ok(result);
                            }
                        }
                        for i in 0..length {
                            set(dest, i, &source_element(source, i, op == 31)?)?;
                        }
                        Ok(result)
                    }
                }
            }
            3 => Ok(Value::Number(element_length(args[0])? as f64)),
            4 => Ok(Value::Number(bytes(args[0])?.as_ref().len() as f64)),
            5 => Ok(Value::Number(view(args[0])?.offset as f64)),
            6 => Ok(Value::ArrayBuffer(view(args[0])?.backing.clone())),
            7 | 36 | 38..=46 => read_index(args[0], args[1], op != 7),
            30 => numeric::at(args[0], args[1]),
            8 | 37 | 47..=55 | 57 => {
                let target = view(args[0])?;
                let index = indexed_position(args[1], target.length, op != 8)?;
                let value = if primitive_kind(target.kind).is_some() {
                    args[2].clone()
                } else {
                    Value::Number(number(2)?)
                };
                if target.kind == 9 {
                    return Err("DataView has no indexed elements".into());
                }
                if let Some(index) = index {
                    set(target, index, &value)?;
                } else if op != 8 {
                    return Err(crate::typed::panic::index(number(1)?, target.length));
                }
                Ok(args[2].clone())
            }
            9 | 10 => {
                let source = view(args[0])?;
                indexed(source)?;
                let (start, end) = range(args[1], args[2], source.length)?;
                if op == 10 || source.kind == 10 {
                    self.view(
                        source.backing.clone(),
                        source.kind,
                        source.offset + start * source.width(),
                        end - start,
                    )
                } else {
                    let result = self.owned(source.kind, end - start, other)?;
                    view(&result)?.backing.bytes.borrow_mut().copy_from_slice(
                        &source.backing.bytes.borrow()[source.offset + start * source.width()
                            ..source.offset + end * source.width()],
                    );
                    Ok(result)
                }
            }
            11 => {
                let target = view(args[0])?;
                indexed(target)?;
                let (start, end) = if target.kind == 10 {
                    strict_range(args[2], args[3], target.length)?
                } else {
                    range(args[2], args[3], target.length)?
                };
                if target.kind == 10 && matches!(args[1], Value::String(_)) {
                    let text = string(args[1])?;
                    self.scratch(text.len().saturating_mul(2), other)?;
                    let pattern = if text.is_empty() {
                        vec![0]
                    } else {
                        encode(text, encoding(args[4])?)?
                    };
                    if pattern.is_empty() && start < end {
                        return Err("Buffer.fill pattern must not be empty".into());
                    }
                    let mut data = target.backing.bytes.borrow_mut();
                    for i in start..end {
                        data[target.offset + i] = pattern[(i - start) % pattern.len()];
                    }
                } else if target.kind == 10 && matches!(args[1], Value::ByteView(_)) {
                    let source = byte_array(args[1])?;
                    if source.length == 0 && start < end {
                        return Err("Buffer.fill pattern must not be empty".into());
                    }
                    if Rc::ptr_eq(&source.backing, &target.backing) {
                        self.scratch(source.length, other)?;
                        let mut snapshot = Vec::new();
                        snapshot
                            .try_reserve_exact(source.length)
                            .map_err(|_| "buffer fill allocation failed")?;
                        snapshot.extend_from_slice(
                            &source.backing.bytes.borrow()
                                [source.offset..source.offset + source.length],
                        );
                        let mut data = target.backing.bytes.borrow_mut();
                        for i in start..end {
                            data[target.offset + i] = snapshot[(i - start) % snapshot.len()];
                        }
                    } else {
                        let pattern = source.backing.bytes.borrow();
                        let mut data = target.backing.bytes.borrow_mut();
                        for i in start..end {
                            data[target.offset + i] =
                                pattern[source.offset + (i - start) % source.length];
                        }
                    }
                } else {
                    let value = if null(args[1]) {
                        Value::Number(0.0)
                    } else {
                        args[1].clone()
                    };
                    // Check the value once even when the selected range is empty.
                    let value = if let Some(kind) = primitive_kind(target.kind) {
                        Value::primitive(super::primitives::convert(kind, &value)?)
                    } else {
                        Value::Number(value.number()?)
                    };
                    for i in start..end {
                        set(target, i, &value)?;
                    }
                }
                Ok(args[0].clone())
            }
            12 => {
                let target = view(args[0])?;
                indexed(target)?;
                let packed = primitive_kind(target.kind).is_some();
                let length = source_length(args[1], packed)?;
                let offset = index(args[2], 0)?;
                if offset > target.length || length > target.length - offset {
                    return Err("TypedArray.set source exceeds destination length".into());
                }
                // Snapshot only on shared storage; disjoint arrays need no temporary allocation.
                if let Value::ByteView(source) = args[1] {
                    if source.kind == target.kind {
                        let dest = target.offset + offset * target.width();
                        let end = source.offset + source.byte_length();
                        if Rc::ptr_eq(&source.backing, &target.backing) {
                            target
                                .backing
                                .bytes
                                .borrow_mut()
                                .copy_within(source.offset..end, dest);
                        } else {
                            target.backing.bytes.borrow_mut()[dest..dest + source.byte_length()]
                                .copy_from_slice(
                                    &source.backing.bytes.borrow()[source.offset..end],
                                );
                        }
                        return Ok(Value::Null);
                    }
                    if Rc::ptr_eq(&source.backing, &target.backing) {
                        let size = source.byte_length();
                        if self.reaches(size, other, MAX_STRING_STORAGE_BYTES + 1) {
                            return Err(
                                "buffer copy scratch exceeds live value storage limit (4 MiB)"
                                    .into(),
                            );
                        }
                        let mut snapshot = Vec::new();
                        snapshot
                            .try_reserve_exact(size)
                            .map_err(|_| "buffer copy allocation failed")?;
                        snapshot.extend_from_slice(
                            &source.backing.bytes.borrow()[source.offset..source.offset + size],
                        );
                        for i in 0..length {
                            let start = i * source.width();
                            let value = read_value(
                                &snapshot[start..start + source.width()],
                                source.kind,
                                cfg!(target_endian = "little"),
                            )?;
                            set(target, offset + i, &value)?;
                        }
                        return Ok(Value::Null);
                    }
                }
                for i in 0..length {
                    set(target, offset + i, &source_element(args[1], i, packed)?)?;
                }
                Ok(Value::Null)
            }
            13 => {
                let target = view(args[0])?;
                indexed(target)?;
                let dest = relative(args[1], target.length, 0)?;
                let (start, end) = range(args[2], args[3], target.length)?;
                let count = (end - start).min(target.length - dest);
                let width = target.width();
                target.backing.bytes.borrow_mut().copy_within(
                    target.offset + start * width..target.offset + (start + count) * width,
                    target.offset + dest * width,
                );
                Ok(args[0].clone())
            }
            14 => {
                let target = view(args[0])?;
                indexed(target)?;
                let mut data = target.backing.bytes.borrow_mut();
                for i in 0..target.length / 2 {
                    for b in 0..target.width() {
                        data.swap(
                            target.offset + i * target.width() + b,
                            target.offset + (target.length - 1 - i) * target.width() + b,
                        );
                    }
                }
                Ok(args[0].clone())
            }
            15 => {
                let target = buffer(args[0])?;
                let (start, end) = text_range(args[2], args[3], target.length)?;
                let data = target.backing.bytes.borrow();
                let text = decode(
                    &data[target.offset + start..target.offset + end],
                    encoding(args[1])?,
                )?;
                Ok(Value::String(crate::Str::from_buffer(text.as_ref())))
            }
            16 => match args[0] {
                // Native I/O produces immutable byte buffers. Copy bytes in one
                // operation instead of converting every u8 through a JS number
                // and integer coercion (software f64 on embedded targets).
                Value::Buffer(source) => self.copy_bytes_with(source, 10, other),
                Value::ByteView(source) if matches!(source.kind, 1 | 2 | 10) => {
                    let bytes = source.backing.bytes.borrow();
                    self.copy_bytes_with(
                        &bytes[source.offset..source.offset + source.length],
                        10,
                        other,
                    )
                }
                // Wider/signed/packed views retain element conversion below;
                // ArrayBuffer retains its distinct shared-backing overload.
                Value::String(text) => {
                    self.scratch(text.len().saturating_mul(2), other)?;
                    let data = encode(text, encoding(args[1])?)?;
                    self.copy_bytes_with(&data, 10, other.plus(data.capacity()))
                }
                Value::ArrayBuffer(backing) => {
                    let offset = index(args[1], 0)?;
                    if offset > backing.length {
                        return Err("Buffer.from offset exceeds ArrayBuffer".into());
                    }
                    let length = index(args[2], backing.length - offset)?;
                    self.view(backing.clone(), 10, offset, length)
                }
                source => {
                    let length = element_length(source)?;
                    let result = self.owned(10, length, other)?;
                    for i in 0..length {
                        set(view(&result)?, i, &element(source, i)?)?;
                    }
                    Ok(result)
                }
            },
            17 => {
                let size = number(0)?;
                if !size.is_finite() || size < 0.0 {
                    return Err("Buffer.alloc size is out of range".into());
                }
                let result = self.owned(10, index(args[0], 0)?, other)?;
                if !null(args[1]) {
                    self.operation_with(
                        11,
                        &[&result, args[1], &Value::Null, &Value::Null, args[2]],
                        other,
                    )?;
                }
                Ok(result)
            }
            18 => {
                let mut sum = 0usize;
                for source in &args[1..] {
                    byte_array(source)?;
                    sum = sum
                        .checked_add(bytes(source)?.as_ref().len())
                        .ok_or("Buffer.concat length overflow")?;
                }
                let length = index(args[0], sum)?;
                let result = self.owned(10, length, other)?;
                let mut target = view(&result)?.backing.bytes.borrow_mut();
                let mut offset = 0;
                for source in &args[1..] {
                    let source = bytes(source)?;
                    let count = source.as_ref().len().min(length - offset);
                    target[offset..offset + count].copy_from_slice(&source.as_ref()[..count]);
                    offset += count;
                }
                drop(target);
                Ok(result)
            }
            19 => Ok(Value::Number(match args[0] {
                Value::String(text) => encoded_length(text, encoding(args[1])?)?,
                value => bytes(value)?.as_ref().len(),
            } as f64)),
            20 => Ok(Value::Bool(
                matches!(args[0], Value::ByteView(v) if v.kind == 10),
            )),
            21 => Ok(Value::Bool(matches!(args[0], Value::ByteView(_)))),
            22 => {
                let target = buffer(args[0])?;
                let text = string(args[1])?;
                let enc = encoding(args[4])?;
                let offset = index(args[2], 0)?;
                if offset > target.length {
                    return Err("Buffer.write offset is out of bounds".into());
                }
                let length = index(args[3], target.length - offset)?.min(target.length - offset);
                // Keep the logical scratch limit and all errors before mutating the view.
                self.scratch(text.len().saturating_mul(2), other)?;
                if enc == Encoding::Base64 {
                    let start = target.offset + offset;
                    let mut data = target.backing.bytes.borrow_mut();
                    let slots = &mut data[start..start + length];
                    let mut count = 0i32;
                    for (slot, byte) in slots.iter_mut().zip(base64_bytes(text)) {
                        *slot = byte;
                        count += 1;
                    }
                    return Ok(Value::from(count));
                }
                let data = encode(text, enc)?;
                let mut count = length.min(data.len());
                if enc == Encoding::Utf8 {
                    while !text.is_char_boundary(count) {
                        count -= 1;
                    }
                }
                if enc == Encoding::Utf16 {
                    count -= count % 2;
                }
                target.backing.bytes.borrow_mut()
                    [target.offset + offset..target.offset + offset + count]
                    .copy_from_slice(&data[..count]);
                Ok(Value::from(count as i32))
            }
            23 => {
                let source = buffer(args[0])?;
                let target = byte_array(args[1])?;
                let dest = index(args[2], 0)?;
                let start = index(args[3], 0)?;
                let end = index(args[4], source.length)?.min(source.length);
                if start > source.length {
                    return Err("Buffer.copy source start is out of bounds".into());
                }
                let count = end
                    .saturating_sub(start)
                    .min(target.length.saturating_sub(dest));
                if count > 0 {
                    if Rc::ptr_eq(&source.backing, &target.backing) {
                        target.backing.bytes.borrow_mut().copy_within(
                            source.offset + start..source.offset + start + count,
                            target.offset + dest,
                        );
                    } else {
                        target.backing.bytes.borrow_mut()
                            [target.offset + dest..target.offset + dest + count]
                            .copy_from_slice(
                                &source.backing.bytes.borrow()
                                    [source.offset + start..source.offset + start + count],
                            );
                    }
                }
                Ok(Value::from(count as i32))
            }
            24 | 25 => {
                byte_array(args[0])?;
                byte_array(args[1])?;
                let a = bytes(args[0])?;
                let b = bytes(args[1])?;
                if op == 24 {
                    Ok(Value::Bool(a.as_ref() == b.as_ref()))
                } else {
                    Ok(Value::from(a.as_ref().cmp(b.as_ref()) as i32))
                }
            }
            26 => read_numeric(args[0], args[1], args[2], args[3]),
            27 => {
                let target = numeric_target(args[0])?;
                let kind = numeric_kind(index(args[1], 0)?)?;
                let offset = numeric_offset(target, args[2])?;
                let width = numeric_bounds(target, kind, offset)?;
                let little = numeric_endian(args[4])?;
                // An exact 8/16/32-bit integer already fits its wire kind.
                // Preserve the checked path for narrowing, sign changes,
                // floats (including NaN) and dynamically coerced arguments.
                if let Value::Primitive(tag @ 1..=6, bits) = args[3] {
                    if numeric::element_kind(kind) == Some(usize::from(*tag)) {
                        let start = target.offset + offset;
                        write_bits(&mut target.backing.bytes.borrow_mut()[start..start + width], bits.0, little);
                        return Ok(if target.kind == 10 { Value::from((offset + width) as i32) } else { Value::Null });
                    }
                }
                let value = number(3)?;
                if target.kind == 10 && kind <= 6 {
                    let bits = (width * 8) as i32;
                    let signed = matches!(kind, 0 | 3 | 5);
                    let min = if signed { -2f64.powi(bits - 1) } else { 0.0 };
                    let max = if signed {
                        2f64.powi(bits - 1) - 1.0
                    } else {
                        2f64.powi(bits) - 1.0
                    };
                    if value.is_infinite() || value < min || value > max {
                        return Err("Buffer numeric write value is out of range".into());
                    }
                }
                write_number(
                    &mut target.backing.bytes.borrow_mut()
                        [target.offset + offset..target.offset + offset + width],
                    kind,
                    value,
                    little,
                );
                Ok(if target.kind == 10 {
                    Value::from((offset + width) as i32)
                } else {
                    Value::Null
                })
            }
            28 => {
                let source = view(args[0])?;
                indexed(source)?;
                let separator = if null(args[1]) { "," } else { string(args[1])? };
                let mut text = String::new();
                for i in 0..source.length {
                    let item = get(source, i)?.display();
                    let extra = item.len() + if i == 0 { 0 } else { separator.len() };
                    if text.len() + extra > MAX_STRING_BYTES {
                        return Err("produced string exceeds 65536 bytes".into());
                    }
                    if i != 0 {
                        text.push_str(separator);
                    }
                    text.push_str(&item);
                }
                Ok(Value::String(text.into()))
            }
            29 => {
                let kind = index(args[1], 0)?;
                Ok(Value::Bool(match args[0] {
                    Value::ArrayBuffer(_) => kind == 11,
                    Value::ByteView(v) => match kind {
                        11 => false, // ArrayBuffer is not a view, even PackedArray<u8>.
                        12 => primitive_kind(v.kind).is_some(),
                        _ => v.kind == kind || (kind == 1 && v.kind == 10),
                    },
                    _ => false,
                }))
            }
            34 => {
                let source = view(args[0])?;
                if source.kind == 9 { return Err("DataView has no callback methods".into()); }
                self.owned(source.kind, exact_index(args[1], 0)?, other)
            }
            35 => {
                if !matches!(args[0], Value::Callable(_)) { return Err("binary callback must be callable".into()); }
                Ok(Value::Undefined)
            }
            32 | 33 => {
                let target = view(args[0])?;
                if target.kind != 9 && target.kind != 10 {
                    return Err("primitive byte access requires DataView or Buffer".into());
                }
                let kind = exact_index(args[1], 0)?;
                if !(1..=10).contains(&kind) {
                    return Err("invalid primitive byte access kind".into());
                }
                let width = WIDTHS[kind + 10];
                let offset = if target.kind == 10 {
                    exact_index(args[2], 0)?
                } else {
                    index(args[2], 0)?
                };
                if offset > target.byte_length() || width > target.byte_length() - offset {
                    return Err("primitive buffer offset is out of bounds".into());
                }
                let endian = args[if op == 32 { 3 } else { 4 }];
                let little = if null(endian) {
                    false
                } else {
                    endian.boolean()?
                };
                let start = target.offset + offset;
                if op == 32 {
                    read_value(
                        &target.backing.bytes.borrow()[start..start + width],
                        kind + 10,
                        little,
                    )
                } else {
                    let value = super::primitives::convert(kind as u8, args[3])?;
                    write_bits(
                        &mut target.backing.bytes.borrow_mut()[start..start + width],
                        value.bits,
                        little,
                    );
                    Ok(if target.kind == 10 {
                        Value::from((offset + width) as i32)
                    } else {
                        Value::Undefined
                    })
                }
            }
            _ => Err("unknown buffer operation".into()),
        }
    }
}

fn null(v: &Value) -> bool {
    matches!(v, Value::Null | Value::Undefined)
}
fn string(v: &Value) -> Result<&str> {
    if let Value::String(v) = v {
        Ok(v)
    } else {
        Err("expected a string".into())
    }
}
/// A <=32-bit integer is already exact and integral. Keep its indexed access
/// entirely integer on MCUs without binary64 hardware. Other kinds retain the
/// original Number boundary, including precision-loss errors for wide integers.
fn indexed_position(value: &Value, length: usize, checked: bool) -> Result<Option<usize>> {
    if let Value::Primitive(k, bits) = value {
        let value = bits.unpack(*k);
        if (1..=6).contains(&value.kind) {
            return Ok(value.integer_index().filter(|&index| index < length));
        }
        if checked && matches!(value.kind, 7 | 8) {
            return match value.integer_index().filter(|&index| index < length) {
                Some(index) => Ok(Some(index)),
                None => Err(crate::typed::panic::wide_index(value, length)),
            };
        }
    }
    let index = value.number()?;
    Ok(
        (index.is_finite() && index.fract() == 0.0 && index >= 0.0 && index < length as f64)
            .then_some(index as usize),
    )
}

fn index(v: &Value, default: usize) -> Result<usize> {
    if null(v) {
        return Ok(default);
    }
    let n = v.number()?;
    if n.is_nan() {
        return Ok(0);
    }
    if !n.is_finite() || n.trunc() < 0.0 || n >= usize::MAX as f64 {
        return Err("buffer index or length is out of bounds".into());
    }
    Ok(n.trunc() as usize)
}
fn exact_index(v: &Value, default: usize) -> Result<usize> {
    if null(v) {
        return Ok(default);
    }
    let n = v.number()?;
    if !n.is_finite() || n.fract() != 0.0 || n < 0.0 || n >= usize::MAX as f64 {
        return Err("Buffer numeric offset must be an integer within its bounds".into());
    }
    Ok(n as usize)
}
fn relative(v: &Value, len: usize, default: usize) -> Result<usize> {
    if null(v) {
        return Ok(default);
    }
    let n = v.number()?;
    let n = if n.is_nan() { 0.0 } else { n.trunc() };
    Ok(if n < 0.0 {
        (len as f64 + n).max(0.0).min(len as f64) as usize
    } else {
        n.min(len as f64) as usize
    })
}
fn range(start: &Value, end: &Value, len: usize) -> Result<(usize, usize)> {
    let start = relative(start, len, 0)?;
    Ok((start, relative(end, len, len)?.max(start)))
}
fn strict_range(start: &Value, end: &Value, len: usize) -> Result<(usize, usize)> {
    let start = index(start, 0)?;
    let end = index(end, len)?;
    if start > len || end > len {
        Err("buffer range is out of bounds".into())
    } else {
        Ok((start, end.max(start)))
    }
}
fn text_range(start: &Value, end: &Value, len: usize) -> Result<(usize, usize)> {
    let clamp = |v: &Value, default| -> Result<usize> {
        if null(v) {
            return Ok(default);
        }
        let n = v.number()?;
        Ok(if n.is_nan() {
            0
        } else {
            n.trunc().max(0.0).min(len as f64) as usize
        })
    };
    let start = clamp(start, 0)?;
    Ok((start, clamp(end, len)?.max(start)))
}
fn view(value: &Value) -> Result<&View> {
    if let Value::ByteView(v) = value {
        Ok(v)
    } else {
        Err("expected a binary view".into())
    }
}
fn indexed(value: &View) -> Result<()> {
    if value.kind == 9 {
        Err("DataView has no indexed elements".into())
    } else {
        Ok(())
    }
}
fn buffer(value: &Value) -> Result<&View> {
    let v = view(value)?;
    if v.kind == 10 {
        Ok(v)
    } else {
        Err("expected a Buffer".into())
    }
}
fn byte_array(value: &Value) -> Result<&View> {
    let v = view(value)?;
    if matches!(v.kind, 1 | 10) {
        Ok(v)
    } else {
        Err("expected a Buffer or Uint8Array".into())
    }
}
pub(super) fn element_length(value: &Value) -> Result<usize> {
    match value {
        Value::ByteView(v) => {
            indexed(v)?;
            Ok(v.length)
        }
        Value::Buffer(v) => Ok(v.len()),
        _ => Err("expected a typed array or byte buffer".into()),
    }
}
fn source_length(value: &Value, allow_array: bool) -> Result<usize> {
    if allow_array {
        if let Value::Array(array) = value {
            return Ok(array.borrow().items.len());
        }
    }
    element_length(value)
}
fn source_element(value: &Value, index: usize, allow_array: bool) -> Result<Value> {
    if allow_array {
        if let Value::Array(array) = value {
            return array
                .borrow()
                .items
                .get(index)
                .map(|item| item.clone().unwrap_or(Value::Undefined))
                .ok_or_else(|| "packed source index is out of bounds".into());
        }
    }
    element(value, index)
}
pub(super) fn element(value: &Value, index: usize) -> Result<Value> {
    match value {
        Value::ByteView(v) => get(v, index),
        Value::Buffer(v) => v
            .get(index)
            .map(|v| Value::Number(*v as f64))
            .ok_or_else(|| "buffer element is out of bounds".into()),
        _ => Err("expected a typed array or byte buffer".into()),
    }
}
/// Read-only window for the verified AOT loop contract. The owner frame
/// keeps the view and its fixed-length backing live. DataView is accessible
/// only after a successful numeric operation. Its bracket reads always fail
/// before this point. Other widths and result tags keep the ordinary accessor.
pub(super) fn byte_window(target: &Value) -> Option<(*const u8, u32)> {
    let Value::ByteView(view) = target else { return None };
    if !matches!(view.kind, 1 | 2 | 9 | 10) || view.length == 0 {
        return None;
    }
    let data = view.backing.bytes.try_borrow().ok()?;
    let bytes = data.get(view.offset..view.offset.checked_add(view.length)?)?;
    Some((bytes.as_ptr(), u32::try_from(bytes.len()).ok()?))
}

/// PackedArray backing uses the target byte order. Return the element count,
/// not the byte length. A matching width alone is insufficient (u32 vs f32).
pub(super) fn packed_window(target: &Value, kind: u32) -> Option<(*const u8, u32)> {
    let Value::ByteView(view) = target else { return None };
    if u32::from(primitive_kind(view.kind)?) != kind { return None; }
    read_span(view)
}

pub(super) fn machine_view_window(target: &Value, kind: u32) -> Option<(*const u8, u32)> {
    let Value::ByteView(view) = target else { return None };
    if (cfg!(target_endian = "big") && kind > 2) || numeric::element_kind(view.kind)? != kind as usize { return None; }
    read_span(view)
}

#[inline]
fn read_span(view: &View) -> Option<(*const u8, u32)> {
    if view.length == 0 { return None; }
    let size = view.length.checked_mul(view.width())?;
    let data = view.backing.bytes.try_borrow().ok()?;
    let bytes = data.get(view.offset..view.offset.checked_add(size)?)?;
    Some((bytes.as_ptr(), u32::try_from(view.length).ok()?))
}

/// Acquire every view after the first checked store. Each distinct backing
/// yields one mutable base. Reusing that base (including for non-adjacent
/// aliases) avoids constructing overlapping Rust references. The optimizer
/// sees the exact group size, either a pair or a two-input transform.
fn packed_spans<const N: usize>(
    views: [&View; N], mut kinds: u32,
) -> Option<([*mut u8; N], [u32; N])> {
    let mut bases = [(std::ptr::null_mut(), 0); N];
    let mut addresses = [std::ptr::null_mut(); N];
    let mut lengths = [0; N];
    for (i, v) in views.iter().enumerate() {
        use crate::aot::{TRANSFORM_BYTE, TRANSFORM_MACHINE, TRANSFORM_NUMERIC};
        let matches = match kinds as u8 {
            // These share byte loads, but their writes differ. A broad
            // hint can never authorize a store or DataView indexing.
            TRANSFORM_BYTE => i + 1 < N && matches!(v.kind, 1 | 2 | 10),
            tag if tag & TRANSFORM_NUMERIC != 0 =>
                matches!(v.kind, 0..=8 | 10) && v.kind == usize::from(tag & !TRANSFORM_NUMERIC),
            tag if tag & TRANSFORM_MACHINE != 0 =>
                i + 1 < N && numeric::element_kind(v.kind) == Some(usize::from(tag & !TRANSFORM_MACHINE)),
            tag => primitive_kind(v.kind) == Some(tag),
        };
        if v.length == 0 || !matches { return None; }
        kinds >>= 8;
        let shared = views[..i].iter().position(|prev| Rc::ptr_eq(&v.backing, &prev.backing));
        let (base, available) = if let Some(j) = shared {
            bases[j]
        } else {
            let mut bytes = v.backing.bytes.try_borrow_mut().ok()?;
            (bytes.as_mut_ptr(), bytes.len())
        };
        if v.offset.checked_add(v.length.checked_mul(v.width())?)? > available { return None; }
        bases[i] = (base, available);
        addresses[i] = base.wrapping_add(v.offset);
        lengths[i] = u32::try_from(v.length).ok()?;
    }
    (kinds == 0).then_some((addresses, lengths))
}

pub(super) fn packed_windows(
    input: &Value, output: &Value, kinds: u32,
) -> Option<(*mut u8, *mut u8, u32, u32)> {
    let (Value::ByteView(src), Value::ByteView(dst)) = (input, output) else { return None };
    let ([a, b], [m, n]) = packed_spans([src, dst], kinds)?;
    Some((a, b, m, n))
}

pub(super) fn packed_mix(
    left: &Value, right: &Value, output: &Value, kinds: u32,
) -> Option<([*mut u8; 3], [u32; 3])> {
    let (Value::ByteView(a), Value::ByteView(b), Value::ByteView(c)) = (left, right, output)
        else { return None };
    packed_spans([a, b, c], kinds)
}

/// The view tag is a specialization hint. A mismatch always declines,
/// including same-width signed, floating-point and clamped aliases.
pub(super) fn numeric_window(target: &Value, kind: u32) -> Option<(*mut u8, u32)> {
    let Value::ByteView(view) = target else { return None };
    if view.kind != kind as usize || view.kind == 9 || view.length == 0 { return None; }
    let size = view.length.checked_mul(view.width())?;
    let mut data = view.backing.bytes.try_borrow_mut().ok()?;
    let bytes = data.get_mut(view.offset..view.offset.checked_add(size)?)?;
    Some((bytes.as_mut_ptr(), u32::try_from(view.length).ok()?))
}

/// Exclusive byte window for a checked, effect-isolated numeric writer.
/// Obtain the pointer from a mutable borrow, with the same slice bounds as
/// write_number. No RefCell borrow may span the generated code.
pub(super) fn byte_store_window(target: &Value) -> Option<(*mut u8, u32)> {
    let Value::ByteView(view) = target else { return None };
    if !matches!(view.kind, 9 | 10) || view.length == 0 {
        return None;
    }
    let mut data = view.backing.bytes.try_borrow_mut().ok()?;
    let bytes = data.get_mut(view.offset..view.offset.checked_add(view.length)?)?;
    Some((bytes.as_mut_ptr(), u32::try_from(bytes.len()).ok()?))
}

// Keep target, kind, offset, bounds and endianness checks in the same
// order for DataView and Buffer on both execution paths.
fn numeric_target(target: &Value) -> Result<&View> {
    let target = view(target)?;
    if target.kind != 9 && target.kind != 10 {
        return Err("numeric byte access requires DataView or Buffer".into());
    }
    Ok(target)
}

fn numeric_kind(kind: usize) -> Result<usize> {
    if kind >= 9 || kind == 2 {
        return Err("invalid numeric buffer type".into());
    }
    Ok(kind)
}

fn numeric_offset(target: &View, offset: &Value) -> Result<usize> {
    if let Value::Primitive(6, bits) = offset {
        let index = bits.0 as i32;
        if index >= 0 { return Ok(index as usize); }
    }
    if target.kind == 10 { exact_index(offset, 0) } else { index(offset, 0) }
}

fn numeric_bounds(target: &View, kind: usize, offset: usize) -> Result<usize> {
    let width = WIDTHS[kind];
    if offset > target.byte_length() || width > target.byte_length() - offset {
        return Err("numeric buffer offset is out of bounds".into());
    }
    Ok(width)
}

fn numeric_endian(little: &Value) -> Result<bool> {
    if null(little) { Ok(false) } else { little.boolean() }
}

fn numeric_sample(target: &View, offset: usize, width: usize, kind: usize, little: bool) -> f64 {
    let start = target.offset + offset;
    read_number(&target.backing.bytes.borrow()[start..start + width], kind, little)
}

pub(super) fn read_numeric(
    target: &Value, kind: &Value, offset: &Value, little: &Value,
) -> Result<Value> {
    let target = numeric_target(target)?;
    let kind = numeric_kind(index(kind, 0)?)?;
    let offset = numeric_offset(target, offset)?;
    let width = numeric_bounds(target, kind, offset)?;
    let little = numeric_endian(little)?;
    Ok(Value::Number(numeric_sample(target, offset, width, kind, little)))
}

// Kind and byte order were verified as constants. A non-negative u32
// offset is already exact unless it reaches the platform usize sentinel.
// Fall back to numeric_offset there for the original target-specific error.
pub(super) fn read_numeric_at(
    target: &Value, kind: usize, offset: &Value, little: bool,
) -> Result<Value> {
    let target = numeric_target(target)?;
    let kind = numeric_kind(kind)?;
    let offset = match offset {
        Value::Primitive(5, bits) if bits.0 < usize::MAX as u64 => bits.0 as usize,
        _ => numeric_offset(target, offset)?,
    };
    let width = numeric_bounds(target, kind, offset)?;
    Ok(Value::Number(numeric_sample(target, offset, width, kind, little)))
}

/// Shared bracket semantics for buffered operations and native scalar reads.
#[inline]
pub(super) fn read_index(target: &Value, index: &Value, checked: bool) -> Result<Value> {
    let source = view(target)?;
    indexed(source)?;
    match indexed_position(index, source.length, checked)? {
        Some(position) => read_in_bounds(source, position),
        None if checked => Err(crate::typed::panic::index(index.number()?, source.length)),
        None => Ok(Value::Null),
    }
}

fn get(v: &View, index: usize) -> Result<Value> {
    indexed(v)?;
    if index >= v.length {
        return Err("buffer element is out of bounds".into());
    }
    read_in_bounds(v, index)
}

fn read_in_bounds(v: &View, index: usize) -> Result<Value> {
    debug_assert!(v.kind != 9 && index < v.length);
    let start = v.offset + index * v.width();
    read_value(
        &v.backing.bytes.borrow()[start..start + v.width()],
        v.kind,
        cfg!(target_endian = "little"),
    )
}
fn set(v: &View, index: usize, value: &Value) -> Result<()> {
    indexed(v)?;
    if index >= v.length {
        return Err("buffer element is out of bounds".into());
    }
    let start = v.offset + index * v.width();
    if let Some(kind) = primitive_kind(v.kind) {
        let value = super::primitives::convert(kind, value)?;
        write_bits(
            &mut v.backing.bytes.borrow_mut()[start..start + v.width()],
            value.bits,
            cfg!(target_endian = "little"),
        );
    } else {
        let number = value.number()?;
        write_number(
            &mut v.backing.bytes.borrow_mut()[start..start + v.width()],
            v.kind,
            number,
            cfg!(target_endian = "little"),
        );
    }
    Ok(())
}
fn read_value(bytes: &[u8], kind: usize, little: bool) -> Result<Value> {
    if let Some(kind) = primitive_kind(kind) {
        let mut raw = [0u8; 8];
        for (index, byte) in bytes.iter().enumerate() {
            raw[if little {
                index
            } else {
                bytes.len() - 1 - index
            }] = *byte;
        }
        Ok(Value::primitive(super::primitives::Primitive::new(
            kind,
            u64::from_le_bytes(raw),
        )?))
    } else {
        Ok(Value::Number(read_number(bytes, kind, little)))
    }
}
fn write_bits(bytes: &mut [u8], bits: u64, little: bool) {
    let raw = bits.to_le_bytes();
    let len = bytes.len();
    for (index, byte) in bytes.iter_mut().enumerate() {
        *byte = raw[if little { index } else { len - 1 - index }];
    }
}
fn read_number(bytes: &[u8], kind: usize, little: bool) -> f64 {
    let mut raw = [0u8; 8];
    if little {
        raw[..bytes.len()].copy_from_slice(bytes)
    } else {
        for (i, b) in bytes.iter().rev().enumerate() {
            raw[i] = *b
        }
    }
    let n = u64::from_le_bytes(raw);
    match kind {
        0 => (n as i8) as f64,
        1 | 2 | 10 => (n as u8) as f64,
        3 => (n as i16) as f64,
        4 => (n as u16) as f64,
        5 => (n as i32) as f64,
        6 => (n as u32) as f64,
        7 => f32::from_bits(n as u32) as f64,
        8 => f64::from_bits(n),
        _ => unreachable!(),
    }
}
fn write_number(bytes: &mut [u8], kind: usize, value: f64, little: bool) {
    let bits = match kind {
        7 => (value as f32).to_bits() as u64,
        8 => value.to_bits(),
        2 => {
            if value.is_nan() || value <= 0.0 {
                0
            } else if value >= 255.0 {
                255
            } else {
                let floor = value.floor();
                let frac = value - floor;
                if frac > 0.5 || (frac == 0.5 && floor as u8 % 2 != 0) {
                    floor as u64 + 1
                } else {
                    floor as u64
                }
            }
        }
        _ => {
            if !value.is_finite() {
                0
            } else {
                value
                    .trunc()
                    .rem_euclid(2f64.powi((bytes.len() * 8) as i32)) as u64
            }
        }
    };
    write_bits(bytes, bits, little);
}

#[derive(Clone, Copy, PartialEq)]
enum Encoding {
    Utf8,
    Hex,
    Base64,
    Latin1,
    Ascii,
    Utf16,
}
fn encoding(v: &Value) -> Result<Encoding> {
    if null(v) {
        return Ok(Encoding::Utf8);
    }
    let name = string(v)?;
    let is = |label: &str| name.eq_ignore_ascii_case(label);
    Ok(if is("utf8") || is("utf-8") {
        Encoding::Utf8
    } else if is("base64") {
        Encoding::Base64
    } else if is("latin1") || is("binary") {
        Encoding::Latin1
    } else if is("ascii") {
        Encoding::Ascii
    } else if is("hex") {
        Encoding::Hex
    } else if is("utf16le") || is("utf-16le") || is("ucs2") || is("ucs-2") {
        Encoding::Utf16
    } else {
        return Err("unsupported buffer encoding".into());
    })
}
fn encoded_length(text: &str, enc: Encoding) -> Result<usize> {
    Ok(match enc {
        Encoding::Utf8 => text.len(),
        Encoding::Hex => text.len() / 2,
        Encoding::Base64 => encode(text, enc)?.len(),
        Encoding::Latin1 | Encoding::Ascii => text.encode_utf16().count(),
        Encoding::Utf16 => text.encode_utf16().count() * 2,
    })
}
fn encode(text: &str, enc: Encoding) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    out.try_reserve_exact(text.len().saturating_mul(2))
        .map_err(|_| "buffer encoding allocation failed")?;
    match enc {
        Encoding::Utf8 => out.extend_from_slice(text.as_bytes()),
        Encoding::Latin1 | Encoding::Ascii => out.extend(text.encode_utf16().map(|c| c as u8)),
        Encoding::Utf16 => {
            for c in text.encode_utf16() {
                out.extend_from_slice(&c.to_le_bytes())
            }
        }
        Encoding::Hex => {
            for pair in text.as_bytes().chunks_exact(2) {
                let Some(a) = hex(pair[0]) else { break };
                let Some(b) = hex(pair[1]) else { break };
                out.push(a * 16 + b)
            }
        }
        Encoding::Base64 => out.extend(base64_bytes(text)),
    }
    Ok(out)
}

// Buffer accepts both alphabets, skips non-alphabet bytes and stops at the
// first '='. Emit each complete octet so even a short write can stop mid-group.
fn base64_bytes(text: &str) -> impl Iterator<Item = u8> + '_ {
    let (mut bits, mut count) = (0u32, 0);
    text.bytes()
        .take_while(|&b| b != b'=')
        .filter_map(move |b| {
            let n = match b {
                b'A'..=b'Z' => b - b'A',
                b'a'..=b'z' => b - b'a' + 26,
                b'0'..=b'9' => b - b'0' + 52,
                b'+' | b'-' => 62,
                b'/' | b'_' => 63,
                _ => return None,
            };
            bits = (bits << 6) | u32::from(n);
            count += 6;
            if count < 8 {
                return None;
            }
            count -= 8;
            Some((bits >> count) as u8)
        })
}

fn hex(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}
// Share the existing bounded decoder with sealed Buffer ToPrimitive conversion.
#[cfg(any(not(target_os = "espidf"), feature = "loose-coercion"))]
pub(super) fn utf8_text(value: &Value) -> Result<crate::Str> {
    let data = bytes(value)?;
    let text = decode(data.as_ref(), Encoding::Utf8)?;
    Ok(text.as_ref().into())
}
fn decode(bytes: &[u8], enc: Encoding) -> Result<Cow<'_, str>> {
    // UTF-8 replacement can only grow this byte count. Borrow valid spans
    // until the immutable value copies them, never across a buffer mutation.
    if matches!(enc, Encoding::Utf8 | Encoding::Latin1 | Encoding::Ascii) {
        if bytes.len() > MAX_STRING_BYTES {
            return Err("produced string exceeds 65536 bytes".into());
        }
        if enc == Encoding::Utf8 {
            if let Ok(text) = std::str::from_utf8(bytes) {
                return Ok(Cow::Borrowed(text));
            }
        } else if bytes.is_ascii() {
            // SAFETY: ASCII is valid UTF-8 and both encodings preserve it byte for byte.
            return Ok(Cow::Borrowed(unsafe {
                std::str::from_utf8_unchecked(bytes)
            }));
        }
    }
    let max = match enc {
        Encoding::Hex => bytes.len().saturating_mul(2),
        Encoding::Base64 => bytes.len().div_ceil(3).saturating_mul(4),
        Encoding::Latin1 => bytes.len().saturating_mul(2),
        Encoding::Utf8 => bytes.len().saturating_mul(3),
        Encoding::Utf16 => bytes.len().saturating_mul(2),
        Encoding::Ascii => bytes.len(),
    };
    // UTF decoders may expand malformed sequences, so build incrementally below.
    if matches!(enc, Encoding::Hex | Encoding::Base64 | Encoding::Ascii) && max > MAX_STRING_BYTES {
        return Err("produced string exceeds 65536 bytes".into());
    }
    let mut out = String::new();
    out.try_reserve(max.min(MAX_STRING_BYTES))
        .map_err(|_| "buffer text allocation failed")?;
    let mut push = |c: char| -> Result<()> {
        if out.len() + c.len_utf8() > MAX_STRING_BYTES {
            return Err("produced string exceeds 65536 bytes".into());
        }
        out.push(c);
        Ok(())
    };
    match enc {
        Encoding::Utf8 => {
            // Decode bounded chunks without first allocating a complete lossy string.
            let mut remaining = bytes;
            while !remaining.is_empty() {
                match std::str::from_utf8(remaining) {
                    Ok(valid) => {
                        for c in valid.chars() {
                            push(c)?
                        }
                        break;
                    }
                    Err(error) => {
                        let valid = std::str::from_utf8(&remaining[..error.valid_up_to()]).unwrap();
                        for c in valid.chars() {
                            push(c)?
                        }
                        push('\u{fffd}')?;
                        let consumed = error.valid_up_to()
                            + error
                                .error_len()
                                .unwrap_or(remaining.len() - error.valid_up_to());
                        remaining = &remaining[consumed..]
                    }
                }
            }
        }
        Encoding::Utf16 => {
            for c in char::decode_utf16(
                bytes
                    .chunks_exact(2)
                    .map(|p| u16::from_le_bytes([p[0], p[1]])),
            ) {
                push(c.unwrap_or('\u{fffd}'))?
            }
        }
        Encoding::Latin1 | Encoding::Ascii => {
            for b in bytes {
                push(char::from(if enc == Encoding::Ascii {
                    *b & 127
                } else {
                    *b
                }))?
            }
        }
        Encoding::Hex => {
            const DIGITS: &[u8] = b"0123456789abcdef";
            for b in bytes {
                push(DIGITS[(b >> 4) as usize] as char)?;
                push(DIGITS[(b & 15) as usize] as char)?
            }
        }
        Encoding::Base64 => {
            const DIGITS: &[u8] =
                b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
            for p in bytes.chunks(3) {
                let n = ((p[0] as u32) << 16)
                    | ((p.get(1).copied().unwrap_or(0) as u32) << 8)
                    | p.get(2).copied().unwrap_or(0) as u32;
                push(DIGITS[((n >> 18) & 63) as usize] as char)?;
                push(DIGITS[((n >> 12) & 63) as usize] as char)?;
                push(if p.len() > 1 {
                    DIGITS[((n >> 6) & 63) as usize] as char
                } else {
                    '='
                })?;
                push(if p.len() > 2 {
                    DIGITS[(n & 63) as usize] as char
                } else {
                    '='
                })?
            }
        }
    }
    Ok(Cow::Owned(out))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn n(value: usize) -> Value {
        Value::Number(value as f64)
    }
    fn invoke(registry: &mut Registry, op: usize, args: &[Value]) -> Value {
        registry
            .operation(op, &args.iter().collect::<Vec<_>>(), 0)
            .unwrap()
    }
    fn array(
        registry: &mut Registry,
        kind: usize,
        backing: Value,
        offset: usize,
        length: usize,
    ) -> Value {
        invoke(registry, 2, &[n(kind), backing, n(offset), n(length)])
    }

    fn primitive(kind: u8, bits: u64) -> Value {
        Value::primitive(super::super::primitives::Primitive::new(kind, bits).unwrap())
    }

    #[test]
    fn byte_window_respects_view_bounds_and_number_representation() {
        let mut registry = Registry::default();
        let backing = invoke(&mut registry, 0, &[n(8)]);
        let view = array(&mut registry, 1, backing.clone(), 2, 3);
        invoke(&mut registry, 37, &[view.clone(), n(0), n(255)]);
        invoke(&mut registry, 37, &[view.clone(), n(2), n(7)]);
        let (ptr, len) = byte_window(&view).unwrap();
        assert_eq!(len, 3);
        // SAFETY: the view is live and unchanged throughout these loads.
        assert_eq!(unsafe { std::slice::from_raw_parts(ptr, len as usize) }, &[255, 0, 7]);
        assert!(byte_window(&array(&mut registry, 0, backing.clone(), 2, 3)).is_none());
        assert!(byte_window(&array(&mut registry, 4, backing.clone(), 2, 3)).is_none());
        let data_view = array(&mut registry, 9, backing.clone(), 3, 2);
        assert_eq!(byte_window(&data_view).unwrap().1, 2);
        assert!(read_index(&data_view, &n(0), true).is_err());
        assert!(byte_window(&array(&mut registry, 1, backing, 0, 0)).is_none());
        let buffer = invoke(&mut registry, 17, &[n(4), Value::Null, Value::Null]);
        assert_eq!(byte_window(&buffer).unwrap().1, 4);
    }

    #[test]
    fn packed_window_requires_exact_kind_and_reports_the_subview_in_elements() {
        let mut registry = Registry::default();
        let backing = invoke(&mut registry, 0, &[n(16)]);
        let view = invoke(&mut registry, 31, &[n(5), backing.clone(), n(4), n(2)]);
        invoke(&mut registry, 37, &[view.clone(), n(1), primitive(5, 0x81234567)]);
        let (ptr, length) = packed_window(&view, 5).unwrap();
        assert_eq!(length, 2);
        // SAFETY: this unchanged subview owns two native-endian u32s.
        assert_eq!(unsafe { ptr.add(4).cast::<u32>().read_unaligned() }, 0x81234567);
        for wrong in [0, 1, 6, 9, 261] {
            assert!(packed_window(&view, wrong).is_none());
        }
        let ordinary = array(&mut registry, 6, backing.clone(), 4, 2);
        assert!(packed_window(&ordinary, 5).is_none());
        let empty = invoke(&mut registry, 31, &[n(5), backing, n(4), n(0)]);
        assert!(packed_window(&empty, 5).is_none());
        #[cfg(target_endian = "little")]
        {
            for owner in [&ordinary, &view] {
                assert_eq!(machine_view_window(owner, 5), Some((ptr, length)));
                assert!(machine_view_window(owner, 6).is_none());
                assert!(machine_view_window(owner, 9).is_none());
            }
            assert!(machine_view_window(&empty, 5).is_none());
        }
    }

    #[test]
    fn paired_packed_windows_share_one_borrow_and_check_both_tags() {
        let mut registry = Registry::default();
        let backing = invoke(&mut registry, 0, &[n(16)]);
        let src = invoke(&mut registry, 31, &[n(5), backing.clone(), n(0), n(4)]);
        let dst = invoke(&mut registry, 31, &[n(9), backing.clone(), n(4), n(2)]);
        let tags = 5 | (9 << 8);
        let (a, b, m, n) = packed_windows(&src, &dst, tags).unwrap();
        assert_eq!((m, n), (4, 2));
        assert_eq!(a.wrapping_add(4), b);
        assert!(packed_windows(&src, &dst, 9 | (9 << 8)).is_none());
        assert!(packed_windows(&src, &dst, 5 | (5 << 8)).is_none());
        let Value::ArrayBuffer(backing) = backing else { unreachable!() };
        let _borrow = backing.bytes.borrow();
        assert!(packed_windows(&src, &dst, tags).is_none());
    }

    #[test]
    fn transform_windows_validate_numeric_kinds_and_only_share_byte_reads() {
        use crate::aot::{TRANSFORM_BYTE, TRANSFORM_MACHINE, TRANSFORM_NUMERIC};
        let mut registry = Registry::default();
        let bytes = invoke(&mut registry, 0, &[n(32)]);
        let src = array(&mut registry, 2, bytes.clone(), 2, 10);
        let dst = array(&mut registry, 4, bytes.clone(), 4, 4);
        let packed = invoke(&mut registry, 31, &[n(5), bytes, n(8), n(2)]);
        let numeric = |view: u8| u32::from(TRANSFORM_NUMERIC | view);
        let byte = u32::from(TRANSFORM_BYTE);
        let tags = byte | (numeric(4) << 8);
        let (a, b, m, count) = packed_windows(&src, &dst, tags).unwrap();
        assert_eq!((m, count), (10, 4));
        assert_eq!(a.wrapping_add(2), b);
        let ([_, _, c], lengths) = packed_mix(&src, &dst, &packed, tags | (5 << 16)).unwrap();
        assert_eq!(lengths, [10, 4, 2]);
        assert_eq!(a.wrapping_add(6), c);
        assert!(packed_windows(&src, &src, byte | (byte << 8)).is_none());
        assert!(packed_windows(&src, &src, byte | (numeric(1) << 8)).is_none());
        assert!(packed_windows(&src, &src, byte | (numeric(2) << 8)).is_some());
        assert!(packed_windows(&src, &dst, byte | (numeric(3) << 8)).is_none());
        assert!(packed_windows(&src, &dst, byte | (3 << 8)).is_none());
        assert!(packed_windows(&packed, &dst, numeric(6) | (numeric(4) << 8)).is_none());
        let machine = |tag: u8| u32::from(TRANSFORM_MACHINE | tag);
        let output = numeric(4) << 8;
        assert!(packed_windows(&src, &dst, machine(1) | output).is_some());
        assert!(packed_windows(&packed, &dst, machine(5) | output).is_some());
        assert!(packed_windows(&packed, &dst, machine(6) | output).is_none());
        assert!(packed_windows(&src, &dst, machine(1) | (machine(3) << 8)).is_none());
        assert!(packed_windows(&src, &dst, machine(0x21) | output).is_none());
        assert!(packed_windows(&src, &dst, machine(TRANSFORM_NUMERIC | 1) | output).is_none());
    }

    #[test]
    fn packed_mix_validates_every_view_before_publishing_the_group() {
        let mut registry = Registry::default();
        let bytes = invoke(&mut registry, 0, &[n(32)]);
        let second = invoke(&mut registry, 0, &[n(12)]);
        let a = invoke(&mut registry, 31, &[n(1), bytes.clone(), n(2), n(6)]);
        let b = invoke(&mut registry, 31, &[n(3), bytes.clone(), n(4), n(5)]);
        let c = invoke(&mut registry, 31, &[n(5), bytes.clone(), n(8), n(4)]);
        let d = invoke(&mut registry, 31, &[n(3), second.clone(), n(0), n(6)]);
        let tags = 1 | (3 << 8) | (5 << 16);
        let ([x, y, z], lengths) = packed_mix(&a, &b, &c, tags).unwrap();
        assert_eq!(lengths, [6, 5, 4]);
        assert_eq!(x.wrapping_add(2), y);
        assert_eq!(x.wrapping_add(6), z);
        let ([x, _, z], lengths) = packed_mix(&a, &d, &c, tags).unwrap();
        assert_eq!(lengths, [6, 6, 4]);
        assert_eq!(x.wrapping_add(6), z);
        for mismatch in [1, 1 << 8, 1 << 16, 1 << 24] {
            assert!(packed_mix(&a, &b, &c, tags ^ mismatch).is_none());
        }
        let empty = invoke(&mut registry, 31, &[n(3), bytes, n(0), n(0)]);
        assert!(packed_mix(&a, &empty, &c, tags).is_none());
        let Value::ArrayBuffer(second) = second else { unreachable!() };
        let _borrow = second.bytes.borrow();
        assert!(packed_mix(&a, &d, &c, tags).is_none());
    }

    #[test]
    fn bounded_other_storage_decides_like_the_exact_figure() {
        let mut registry = Registry::default();
        let n = |value: f64| Value::Number(value);
        let alloc = [&n(8.0), &Value::Null, &Value::Null];
        let calls = std::cell::Cell::new(0);
        let small = || {
            calls.set(calls.get() + 1);
            16
        };
        // Far from every threshold, the exact figure is never computed.
        registry
            .operation_with(17, &alloc, Other::bounded(1024, &small))
            .unwrap();
        assert_eq!(calls.get(), 0);
        // A bound at the limit defers to the exact figure, which has room and
        // no memory pressure.
        registry
            .operation_with(17, &alloc, Other::bounded(MAX_STRING_STORAGE_BYTES, &small))
            .unwrap();
        assert!(calls.get() > 0);
        assert!(!registry.gc_requested.get());
        // A real overflow fails and requests collection, as an exact budget does.
        let full = || MAX_STRING_STORAGE_BYTES;
        assert!(registry
            .operation_with(17, &alloc, Other::bounded(MAX_STRING_STORAGE_BYTES, &full))
            .is_err());
        assert!(registry.gc_requested.get());
        registry.gc_requested.set(false);
        assert!(registry
            .operation(17, &alloc, MAX_STRING_STORAGE_BYTES)
            .is_err());
        assert!(registry.gc_requested.get());
    }

    #[test]
    fn scalar_byte_access_skips_the_combined_storage_budget() {
        let mut registry = Registry::default();
        let buffer = invoke(&mut registry, 17, &[n(8), Value::Null, Value::Null]);
        // Numeric reads/writes, comparisons and at() leave the payload size
        // unchanged and return scalars, so they never walk retained storage.
        for op in [24, 25, 26, 27, 30, 36, 37] {
            assert!(!Registry::needs_storage_budget(op, &[&buffer]), "op {op}");
        }
        // Allocating, copying-out and string-scratch operations keep it.
        for op in [0, 1, 2, 9, 10, 11, 12, 16, 17, 18, 22, 28, 29, 31] {
            assert!(Registry::needs_storage_budget(op, &[&buffer]), "op {op}");
        }
        // The exempt operations really need no budget: a zero budget works.
        let wrote = invoke(&mut registry, 27, &[buffer.clone(), n(3), n(2), n(513), Value::Bool(true)]);
        assert_eq!(wrote, Value::from(4i32));
        let read = invoke(&mut registry, 26, &[buffer.clone(), n(3), n(2), Value::Bool(true)]);
        assert!(matches!(read, Value::Number(value) if value == 513.0));
        let other = invoke(&mut registry, 17, &[n(8), Value::Null, Value::Null]);
        assert!(matches!(invoke(&mut registry, 24, &[buffer.clone(), other.clone()]), Value::Bool(false)));
        assert_eq!(invoke(&mut registry, 25, &[buffer.clone(), other]), Value::from(1i32));
    }

    #[test]
    fn integer_index_shortcut_matches_number_boundary_for_all_kinds() {
        let original =
            |value: &Value, length: usize| -> Result<Option<usize>> {
                let index = value.number()?;
                Ok((index.is_finite()
                    && index.fract() == 0.0
                    && index >= 0.0
                    && index < length as f64)
                    .then_some(index as usize))
            };
        let mut values = vec![
            Value::Null,
            Value::Undefined,
            Value::Bool(false),
            Value::String("bad".into()),
        ];
        for kind in 1..=8 {
            let width = super::super::primitives::width(kind).unwrap();
            let mask = u64::MAX >> (64 - width);
            for bits in [0, 1, 3, 4, mask >> 1, 1 << (width - 1), mask] {
                values.push(primitive(kind, bits));
            }
        }
        values.push(primitive(7, 9_007_199_254_740_993));
        values.push(primitive(8, 9_007_199_254_740_993));
        for value in [
            -0.0,
            -1.0,
            0.5,
            3.0,
            4.0,
            f64::NAN,
            f64::INFINITY,
            f64::NEG_INFINITY,
            f64::from(u32::MAX),
        ] {
            values.extend([
                Value::Number(value),
                primitive(9, u64::from((value as f32).to_bits())),
                primitive(10, value.to_bits()),
            ]);
        }
        for value in values {
            for length in [0, 1, 4, 256, 65_536, MAX_BUFFER_BYTES] {
                assert_eq!(
                    indexed_position(&value, length, false),
                    original(&value, length),
                    "value={value:?}, length={length}"
                );
            }
        }
    }

    #[test]
    fn checked_binary_indices_keep_optional_and_legacy_access_separate() {
        let mut registry = Registry::default();
        let target = invoke(&mut registry, 17, &[n(2), Value::Null, Value::Null]);
        let index = primitive(5, 1);
        let invalid = primitive(5, 2);
        invoke(&mut registry, 37, &[target.clone(), index.clone(), n(17)]);
        assert_eq!(invoke(&mut registry, 36, &[target.clone(), index.clone()]), n(17));
        for bad in [&invalid, &Value::Number(-1.0), &Value::Number(0.5)] {
            let expected = crate::typed::panic::index(bad.number().unwrap(), 2);
            assert_eq!(registry.operation(36, &[&target, bad], 0).unwrap_err(), expected);
            assert_eq!(registry.operation(37, &[&target, bad, &n(8)], 0).unwrap_err(), expected);
        }
        let wide = primitive(7, u64::MAX);
        let expected = "panic: index 18446744073709551615 outside sequence of length 2";
        assert_eq!(registry.operation(36, &[&target, &wide], 0).unwrap_err(), expected);
        assert_eq!(registry.operation(37, &[&target, &wide, &n(8)], 0).unwrap_err(), expected);
        assert!(registry.operation(7, &[&target, &wide], 0).unwrap_err().contains("precision loss"));
        assert_eq!(invoke(&mut registry, 7, &[target.clone(), invalid.clone()]), Value::Null);
        assert_eq!(invoke(&mut registry, 30, &[target.clone(), Value::from(2i32)]), Value::Undefined);
        invoke(&mut registry, 8, &[target.clone(), invalid, n(99)]);
        assert_eq!(invoke(&mut registry, 36, &[target, index]), n(17));
    }

    #[test]
    fn integer_index_access_retains_alias_ownership_and_validation_order() {
        let mut registry = Registry::default();
        let backing = invoke(&mut registry, 0, &[n(8)]);
        let source = array(&mut registry, 1, backing.clone(), 2, 4);
        let alias = invoke(&mut registry, 10, &[source.clone(), n(1), n(3)]);
        let dataview = array(&mut registry, 9, backing.clone(), 0, 8);
        drop(backing);
        for kind in 1..=6 {
            invoke(
                &mut registry,
                8,
                &[alias.clone(), primitive(kind, 0), n(17 + kind as usize)],
            );
            assert_eq!(
                invoke(&mut registry, 7, &[source.clone(), primitive(kind, 1)]),
                n(17 + kind as usize)
            );
            assert_eq!(
                invoke(&mut registry, 7, &[alias.clone(), primitive(kind, 2)]),
                Value::Null
            );
            invoke(
                &mut registry,
                8,
                &[alias.clone(), primitive(kind, 2), n(255)],
            );
            if kind % 2 == 0 {
                let bits = u64::MAX >> (64 - super::super::primitives::width(kind).unwrap());
                assert_eq!(
                    invoke(&mut registry, 7, &[alias.clone(), primitive(kind, bits)]),
                    Value::Null
                );
                invoke(
                    &mut registry,
                    8,
                    &[alias.clone(), primitive(kind, bits), n(255)],
                );
            }
        }
        drop(source);
        assert_eq!(
            invoke(&mut registry, 7, &[alias.clone(), primitive(5, 0)]),
            n(23)
        );
        let invalid = Value::String("bad".into());
        let zero = primitive(5, 0);
        let outside = primitive(5, u32::MAX as u64);
        // Reads reject DataView before inspecting its index. Stores preserve
        // index, value, then DataView validation, even for an out-of-range index.
        assert_eq!(
            registry
                .operation(7, &[&dataview, &invalid], 0)
                .unwrap_err(),
            "DataView has no indexed elements"
        );
        let number_error = invalid.number().unwrap_err();
        assert_eq!(
            registry
                .operation(8, &[&dataview, &invalid, &zero], 0)
                .unwrap_err(),
            number_error
        );
        assert_eq!(
            registry
                .operation(8, &[&dataview, &zero, &invalid], 0)
                .unwrap_err(),
            number_error
        );
        assert_eq!(
            registry
                .operation(8, &[&alias, &outside, &invalid], 0)
                .unwrap_err(),
            number_error
        );
        assert_eq!(
            registry
                .operation(8, &[&dataview, &outside, &zero], 0)
                .unwrap_err(),
            "DataView has no indexed elements"
        );
    }

    #[test]
    fn backing_identity_alias_lifetime_and_unique_accounting() {
        let mut registry = Registry::default();
        let backing = invoke(&mut registry, 0, &[n(16)]);
        let array = array(&mut registry, 1, backing.clone(), 2, 8);
        let alias = invoke(&mut registry, 10, &[array.clone(), n(2), n(6)]);
        assert_eq!(invoke(&mut registry, 6, &[alias.clone()]), backing);
        invoke(&mut registry, 8, &[alias.clone(), n(0), n(255)]);
        assert_eq!(invoke(&mut registry, 7, &[array.clone(), n(2)]), n(255));
        let copy = invoke(&mut registry, 9, &[array.clone(), n(0), n(8)]);
        invoke(&mut registry, 8, &[array.clone(), n(2), n(9)]);
        assert_eq!(invoke(&mut registry, 7, &[copy.clone(), n(2)]), n(255));
        assert_eq!(registry.storage_bytes(), 24);
        drop(backing);
        drop(array);
        drop(copy);
        assert_eq!(registry.storage_bytes(), 16);
        drop(alias);
        assert_eq!(registry.storage_bytes(), 0);
    }

    #[test]
    fn buffer_from_native_bytes_copies_full_chunks_and_owns_mutable_output() {
        let mut registry = Registry::default();
        let bytes: Rc<[u8]> = Rc::from((0..4096).map(|i| i as u8).collect::<Vec<_>>());
        let source = Value::Buffer(bytes.clone());
        let copy = invoke(&mut registry, 16, &[source, Value::Null, Value::Null]);
        assert_eq!(super::bytes(&copy).unwrap().as_ref(), bytes.as_ref());
        assert_eq!(view(&copy).unwrap().kind, 10);
        assert_eq!(registry.storage_bytes(), 4096);
        set(view(&copy).unwrap(), 255, &n(17)).unwrap();
        assert_eq!(bytes[255], 255);
        assert_eq!(get(view(&copy).unwrap(), 255).unwrap(), n(17));
        let empty = Value::Buffer(Rc::from(Vec::<u8>::new()));
        let empty_copy = invoke(&mut registry, 16, &[empty, Value::Null, Value::Null]);
        assert!(super::bytes(&empty_copy).unwrap().as_ref().is_empty());
    }

    #[test]
    fn buffer_from_byte_views_copies_only_view_bounds_without_aliasing() {
        for kind in [1, 2, 10] {
            let mut registry = Registry::default();
            let backing = registry.allocate(8, Other::exact(0)).unwrap();
            backing
                .bytes
                .borrow_mut()
                .copy_from_slice(&[10, 20, 0, 127, 128, 255, 30, 40]);
            let source = registry.view(backing.clone(), kind, 2, 4).unwrap();
            let copy = invoke(&mut registry, 16, &[source, Value::Null, Value::Null]);
            assert_eq!(bytes(&copy).unwrap().as_ref(), &[0, 127, 128, 255]);
            assert!(!Rc::ptr_eq(&backing, &view(&copy).unwrap().backing));
            backing.bytes.borrow_mut()[2] = 11;
            set(view(&copy).unwrap(), 3, &n(12)).unwrap();
            assert_eq!(backing.bytes.borrow()[5], 255);
            assert_eq!(bytes(&copy).unwrap().as_ref(), &[0, 127, 128, 12]);
            let empty = registry.view(backing.clone(), kind, 8, 0).unwrap();
            let empty_copy = invoke(&mut registry, 16, &[empty, Value::Null, Value::Null]);
            assert!(bytes(&empty_copy).unwrap().as_ref().is_empty());
            drop(backing);
            assert_eq!(bytes(&copy).unwrap().as_ref(), &[0, 127, 128, 12]);
        }
    }

    #[test]
    fn buffer_from_nonbyte_views_keeps_element_conversion_and_dataview_rejection() {
        let mut registry = Registry::default();
        let words = registry.owned(4, 2, Other::exact(0)).unwrap();
        set(view(&words).unwrap(), 0, &n(0x1234)).unwrap();
        set(view(&words).unwrap(), 1, &n(0xabff)).unwrap();
        let copy = invoke(&mut registry, 16, &[words, Value::Null, Value::Null]);
        assert_eq!(bytes(&copy).unwrap().as_ref(), &[0x34, 0xff]);
        let floats = registry.owned(7, 3, Other::exact(0)).unwrap();
        for (i, value) in [-1.5, 257.9, f64::NAN].into_iter().enumerate() {
            set(view(&floats).unwrap(), i, &Value::Number(value)).unwrap();
        }
        let copy = invoke(&mut registry, 16, &[floats, Value::Null, Value::Null]);
        assert_eq!(bytes(&copy).unwrap().as_ref(), &[255, 1, 0]);
        let signed = registry.owned(0, 1, Other::exact(0)).unwrap();
        set(view(&signed).unwrap(), 0, &Value::Number(-128.0)).unwrap();
        let copy = invoke(&mut registry, 16, &[signed, Value::Null, Value::Null]);
        assert_eq!(bytes(&copy).unwrap().as_ref(), &[128]);
        let backing = registry.allocate(4, Other::exact(0)).unwrap();
        let data = registry.view(backing, 9, 0, 4).unwrap();
        assert!(registry
            .operation(16, &[&data, &Value::Null, &Value::Null], 0)
            .unwrap_err()
            .contains("DataView has no indexed elements"));
    }

    #[test]
    fn copied_views_check_alignment_and_charge_bytes_for_wide_elements() {
        let mut registry = Registry::default();
        let mut source = [1, 2, 3, 4, 5, 6, 7, 8];
        let budget = MAX_STRING_STORAGE_BYTES - source.len();
        assert!(registry.copy_bytes(&source[..7], 6, budget).is_err());
        assert!(registry.copy_bytes(&source, 6, budget + 1).is_err());
        assert_eq!(registry.storage_bytes(), 0);
        let words = registry.copy_bytes(&source, 6, budget).unwrap();
        let words = view(&words).unwrap();
        assert_eq!((words.kind, words.length), (6, 2));
        assert_eq!(registry.storage_bytes(), 8);
        source.fill(0);
        assert_eq!(&*words.backing.bytes.borrow(), &[1, 2, 3, 4, 5, 6, 7, 8]);
        let fresh = registry.allocate(8, Other::exact(0)).unwrap();
        assert_eq!(&*fresh.bytes.borrow(), &[0; 8]);
    }

    #[test]
    fn buffer_from_bulk_copy_preserves_combined_allocation_quota() {
        for kind in [None, Some(1), Some(2), Some(10)] {
            let mut registry = Registry::default();
            let source = match kind {
                None => Value::Buffer(Rc::from(vec![0x5a; 1024])),
                Some(kind) => {
                    let backing = registry.allocate(1028, Other::exact(0)).unwrap();
                    backing.bytes.borrow_mut().fill(0x5a);
                    registry.view(backing, kind, 2, 1024).unwrap()
                }
            };
            let baseline = registry.storage_bytes();
            let budget = MAX_STRING_STORAGE_BYTES - baseline - 1024;
            assert!(registry
                .operation(16, &[&source, &Value::Null, &Value::Null], budget + 1)
                .unwrap_err()
                .contains("live value storage exceeds 4 MiB"));
            assert_eq!(registry.storage_bytes(), baseline);
            let copy = registry
                .operation(16, &[&source, &Value::Null, &Value::Null], budget)
                .unwrap();
            assert_eq!(registry.storage_bytes(), baseline + 1024);
            assert_eq!(bytes(&copy).unwrap().as_ref(), &[0x5a; 1024]);
            assert!(registry
                .operation(16, &[&source, &Value::Null, &Value::Null], budget)
                .is_err());
            drop(copy);
            assert_eq!(registry.storage_bytes(), baseline);
        }
    }

    #[test]
    fn buffer_aliases_copy_constructors_and_pattern_overlap() {
        let mut registry = Registry::default();
        let buffer = invoke(
            &mut registry,
            16,
            &[Value::String("abcdef".into()), Value::Null, Value::Null],
        );
        let alias = invoke(&mut registry, 9, &[buffer.clone(), n(2), n(4)]);
        let copy = invoke(
            &mut registry,
            16,
            &[alias.clone(), Value::Null, Value::Null],
        );
        invoke(
            &mut registry,
            11,
            &[
                buffer.clone(),
                alias.clone(),
                Value::Null,
                Value::Null,
                Value::Null,
            ],
        );
        assert_eq!(bytes(&buffer).unwrap().as_ref(), b"cdcdcd");
        assert_eq!(bytes(&copy).unwrap().as_ref(), b"cd");
        invoke(&mut registry, 8, &[alias, n(0), n(88)]);
        assert_eq!(bytes(&buffer).unwrap().as_ref(), b"cdXdcd");
        assert_eq!(bytes(&copy).unwrap().as_ref(), b"cd");
        invoke(
            &mut registry,
            11,
            &[
                buffer.clone(),
                Value::String("".into()),
                Value::Null,
                Value::Null,
                Value::Null,
            ],
        );
        assert_eq!(bytes(&buffer).unwrap().as_ref(), &[0; 6]);
    }

    #[test]
    fn cross_width_overlapping_set_snapshots_original_elements() {
        let mut registry = Registry::default();
        let backing = invoke(&mut registry, 0, &[n(8)]);
        let source = array(&mut registry, 4, backing.clone(), 0, 3);
        for (index, value) in [257, 514, 771].into_iter().enumerate() {
            invoke(&mut registry, 8, &[source.clone(), n(index), n(value)]);
        }
        let target = array(&mut registry, 1, backing, 2, 4);
        invoke(&mut registry, 12, &[target.clone(), source, n(0)]);
        assert_eq!(&bytes(&target).unwrap().as_ref()[..3], &[1, 2, 3]);
        let nan = invoke(&mut registry, 2, &[n(7), n(4), Value::Null, Value::Null]);
        let data = view(&nan).unwrap();
        data.backing.bytes.borrow_mut()[..4].copy_from_slice(&0x7fa12345u32.to_ne_bytes());
        let alias = invoke(&mut registry, 10, &[nan.clone(), n(0), n(1)]);
        invoke(&mut registry, 12, &[nan.clone(), alias, n(1)]);
        let bytes = bytes(&nan).unwrap();
        assert_eq!(&bytes.as_ref()[..4], &bytes.as_ref()[4..8]);
    }

    #[test]
    fn numeric_writes_preserve_exact_integer_bits_offsets_and_errors() {
        use crate::primitives::Primitive;
        let word = |tag, bits| Value::primitive(Primitive::new(tag, bits).unwrap());
        let mut registry = Registry::default();
        let buffer = invoke(&mut registry, 17, &[n(8), Value::Null, Value::Null]);
        let backing = invoke(&mut registry, 0, &[n(12)]);
        let view = array(&mut registry, 9, backing, 2, 8);
        for (kind, tag, bits) in [(0, 2, 0x80), (1, 1, 255), (3, 4, 0x80ff), (4, 3, 0xff04),
            (5, 6, 0x8000_0001), (6, 5, 0xffee_ddcc)]
        {
            for little in [false, true] {
                for target in [&buffer, &view] {
                    let wrote = invoke(&mut registry, 27,
                        &[target.clone(), n(kind), Value::from(1i32), word(tag, bits), Value::Bool(little)]);
                    let end = 1 + WIDTHS[kind];
                    assert_eq!(wrote, if matches!(target, Value::ByteView(v) if v.kind == 10) {
                        Value::from(end as i32)
                    } else { Value::Null });
                    let mut expected = bits.to_le_bytes()[..end - 1].to_vec();
                    if !little { expected.reverse(); }
                    assert_eq!(&bytes(target).unwrap().as_ref()[1..end], expected.as_slice());
                }
            }
        }
        let original = bytes(&buffer).unwrap().as_ref().to_vec();
        for (offset, value) in [(7, word(4, 1)), (-1, word(4, 1)), (0, word(3, 0xffff))] {
            assert!(registry.operation(27, &[&buffer, &n(3), &Value::from(offset), &value, &Value::Bool(true)], 0).is_err());
        }
        assert_eq!(bytes(&buffer).unwrap().as_ref(), original.as_slice());
    }

    #[test]
    fn numeric_coercions_endianness_and_index_bounds() {
        let mut registry = Registry::default();
        let clamped = invoke(&mut registry, 2, &[n(2), n(6), Value::Null, Value::Null]);
        for (index, value) in [-1.0, 0.5, 1.5, 2.5, 255.5, f64::NAN]
            .into_iter()
            .enumerate()
        {
            invoke(
                &mut registry,
                8,
                &[clamped.clone(), n(index), Value::Number(value)],
            );
        }
        assert_eq!(bytes(&clamped).unwrap().as_ref(), &[0, 0, 2, 2, 255, 0]);
        assert_eq!(
            invoke(&mut registry, 7, &[clamped.clone(), n(6)]),
            Value::Null
        );
        invoke(&mut registry, 8, &[clamped, n(100), n(9)]);
        let backing = invoke(&mut registry, 0, &[n(8)]);
        let view = array(&mut registry, 9, backing, 0, 8);
        assert_eq!(
            invoke(
                &mut registry,
                27,
                &[view.clone(), n(6), n(1), n(0x12345678), Value::Bool(false)]
            ),
            Value::Null
        );
        assert_eq!(
            &bytes(&view).unwrap().as_ref()[1..5],
            &[0x12, 0x34, 0x56, 0x78]
        );
        assert_eq!(
            invoke(
                &mut registry,
                26,
                &[view.clone(), n(6), n(1), Value::Bool(true)]
            ),
            n(0x78563412)
        );
        assert!(registry
            .operation(26, &[&view, &n(8), &n(1), &Value::Null], 0)
            .is_err());
        let buffer = invoke(&mut registry, 17, &[n(8), Value::Null, Value::Null]);
        assert!(registry
            .operation(26, &[&buffer, &n(1), &Value::Number(0.5), &Value::Null], 0)
            .is_err());
        assert_eq!(
            invoke(
                &mut registry,
                27,
                &[
                    buffer,
                    n(6),
                    n(0),
                    Value::Number(f64::NAN),
                    Value::Bool(true)
                ]
            ),
            n(4)
        );
    }

    #[test]
    fn utf8_decoding_borrows_valid_spans_but_returns_immutable_text() {
        let valid = "a\u{1f3b5}";
        assert!(matches!(decode(valid.as_bytes(), Encoding::Utf8), Ok(Cow::Borrowed(_))));
        let bytes = [0xff, b'a', 0xf0, 0x9f, 0x8e, 0xb5, 0x80];
        assert_eq!(decode(&bytes, Encoding::Utf8).unwrap(), "\u{fffd}a\u{1f3b5}\u{fffd}");
        let mut registry = Registry::default();
        let buffer = registry.copy_bytes(&bytes, 10, 0).unwrap();
        let Value::String(text) = invoke(
            &mut registry,
            15,
            &[buffer.clone(), Value::String("uTf-8".into()), n(1), n(6)],
        ) else {
            panic!("Buffer.toString should produce text");
        };
        view(&buffer).unwrap().backing.bytes.borrow_mut().fill(0);
        assert_eq!(text, valid);
        assert_eq!(text.utf16_len(), 3);
        let mut limit = vec![b'x'; MAX_STRING_BYTES];
        assert!(matches!(decode(&limit, Encoding::Utf8), Ok(Cow::Borrowed(_))));
        limit[0] = 0xff;
        assert!(decode(&limit, Encoding::Utf8).is_err());
        limit[0] = b'x';
        limit.push(b'x');
        assert!(decode(&limit, Encoding::Utf8).is_err());
    }

    #[test]
    fn latin1_and_ascii_borrow_only_unmodified_spans_within_the_limit() {
        let mut data = vec![b'a'; MAX_STRING_BYTES];
        for enc in [Encoding::Latin1, Encoding::Ascii] {
            assert!(matches!(decode(&data, enc), Ok(Cow::Borrowed(_))));
        }
        data[0] = 0xff;
        assert!(decode(&data, Encoding::Latin1).is_err());
        assert_eq!(decode(&data[..1], Encoding::Latin1).unwrap(), "ÿ");
        assert_eq!(decode(&data[..1], Encoding::Ascii).unwrap(), "\x7f");
        // Valid UTF-8 containing high bytes must still use byte-wise semantics.
        assert_eq!(
            decode("é".as_bytes(), Encoding::Latin1).unwrap(),
            "\u{c3}\u{a9}"
        );
        assert_eq!(decode("é".as_bytes(), Encoding::Ascii).unwrap(), "C)");
        data[0] = 0;
        data.push(0);
        for enc in [Encoding::Latin1, Encoding::Ascii] {
            assert!(decode(&data, enc).is_err());
        }
    }

    #[test]
    fn base64_write_respects_view_bounds_partial_groups_and_ignored_bytes() {
        let mut registry = Registry::default();
        let encoding = Value::String("BaSe64".into());
        for (text, expected) in [
            ("AAEC/v8=AAAA", &[0, 1, 2, 254, 255][..]),
            (" -\\/_\né*", &[251, 255]),
            ("+/", &[251]),
            ("A", &[]),
            ("=AAAA", &[]),
            ("QUJDREVGR0g=", b"ABCDEF"),
        ] {
            for limit in 0..=8 {
                let backing = invoke(&mut registry, 0, &[n(10)]);
                let buffer = invoke(&mut registry, 16, &[backing.clone(), n(1), n(7)]);
                let data = invoke(&mut registry, 16, &[backing, n(0), n(10)]);
                view(&data).unwrap().backing.bytes.borrow_mut().fill(0xcc);
                let count = limit.min(expected.len());
                let input = Value::String(text.into());
                let result = registry
                    .operation(22, &[&buffer, &input, &n(1), &n(limit), &encoding], 0)
                    .unwrap();
                assert_eq!(result, n(count));
                let mut wanted = [0xcc; 10];
                wanted[2..2 + count].copy_from_slice(&expected[..count]);
                assert_eq!(bytes(&data).unwrap().as_ref(), wanted);
            }
        }
    }

    #[test]
    fn base64_write_checks_errors_before_mutating_the_destination() {
        let mut registry = Registry::default();
        let buffer = registry.copy_bytes(b"keep", 10, 0).unwrap();
        let text = Value::String("QUJD".into());
        let encoding = Value::String("base64".into());
        let mut write = |offset, other| {
            registry.operation(22, &[&buffer, &text, &n(offset), &n(4), &encoding], other)
        };
        let err = write(5, MAX_STRING_STORAGE_BYTES).unwrap_err();
        assert!(err.contains("offset is out of bounds"));
        let err = write(0, MAX_STRING_STORAGE_BYTES - 11).unwrap_err();
        assert!(err.contains("scratch exceeds"));
        assert_eq!(bytes(&buffer).unwrap().as_ref(), b"keep");
        assert_eq!(write(0, MAX_STRING_STORAGE_BYTES - 12).unwrap(), n(3));
        assert_eq!(bytes(&buffer).unwrap().as_ref(), b"ABCp");
    }

    #[test]
    fn byte_text_encodings_and_write_never_split_utf8() {
        let mut registry = Registry::default();
        for encoding in [Encoding::Utf8, Encoding::Utf16, Encoding::Latin1] {
            assert_eq!(
                decode(&encode("é", encoding).unwrap(), encoding).unwrap(),
                "é"
            );
        }
        assert_eq!(encode("aafz", Encoding::Hex).unwrap(), &[0xaa]);
        assert_eq!(
            encode("AAEC/v8=", Encoding::Base64).unwrap(),
            &[0, 1, 2, 254, 255]
        );
        assert_eq!(
            decode(&[0, 1, 2, 254, 255], Encoding::Base64).unwrap(),
            "AAEC/v8="
        );
        let buffer = invoke(&mut registry, 17, &[n(2), Value::Null, Value::Null]);
        assert_eq!(
            invoke(
                &mut registry,
                22,
                &[
                    buffer.clone(),
                    Value::String("€".into()),
                    Value::Null,
                    Value::Null,
                    Value::Null
                ]
            ),
            n(0)
        );
        assert_eq!(bytes(&buffer).unwrap().as_ref(), &[0, 0]);
        assert_eq!(
            decode(&[0xf0, 0x28, 0x8c, 0x28], Encoding::Utf8).unwrap(),
            "�(�("
        );
        assert!(decode(&vec![0; MAX_STRING_BYTES], Encoding::Hex).is_err());
    }

    #[test]
    fn allocation_and_view_limits_are_bounded_and_reclaimable() {
        let mut registry = Registry::default();
        assert!(registry.allocate(MAX_BUFFER_BYTES + 1, Other::exact(0)).is_err());
        let values = (0..4)
            .map(|_| registry.allocate(MAX_BUFFER_BYTES, Other::exact(0)).unwrap())
            .collect::<Vec<_>>();
        assert_eq!(registry.storage_bytes(), MAX_STRING_STORAGE_BYTES);
        assert!(registry.allocate(1, Other::exact(0)).is_err());
        drop(values);
        assert_eq!(registry.storage_bytes(), 0);
        assert!(registry.allocate(1, Other::exact(MAX_STRING_STORAGE_BYTES)).is_err());
        let backing = registry.allocate(0, Other::exact(0)).unwrap();
        let views = (0..MAX_BUFFERS)
            .map(|_| registry.view(backing.clone(), 1, 0, 0).unwrap())
            .collect::<Vec<_>>();
        assert!(registry.view(backing.clone(), 1, 0, 0).is_err());
        drop(views);
        assert!(registry.view(backing, 1, 0, 0).is_ok());
    }

    #[test]
    fn machine_combines_buffers_with_retained_async_strings() {
        use crate::tests::{function, instruction};
        let mut native = crate::NativeState::default();
        let cells = (0..48)
            .map(|_| {
                native
                    .asynchronous
                    .cell(Value::String("x".repeat(MAX_STRING_BYTES).into()))
                    .unwrap()
            })
            .collect::<Vec<_>>();
        let code = function(
            vec![
                instruction(0, 0, 0, 0),
                instruction(54, 1, 0, 1 << 16),
                instruction(16, 1, 0, 0),
            ],
            2,
        );
        let mut metrics = crate::Metrics::default();
        let mut live = 0;
        let backing = crate::execute(
            &code,
            &[n(MAX_BUFFER_BYTES)],
            &mut [],
            &mut [],
            0,
            &mut metrics,
            &mut live,
            &mut native,
        )
        .unwrap()
        .0;
        assert_eq!(native.retained_storage_bytes(), MAX_STRING_STORAGE_BYTES);
        let failure = crate::execute(
            &code,
            &[n(1)],
            &mut [],
            &mut [],
            0,
            &mut metrics,
            &mut live,
            &mut native,
        )
        .unwrap_err();
        assert!(
            matches!(failure.error, crate::ExecutionError::Trap(message) if message.contains("4 MiB"))
        );
        let string_code = function(vec![instruction(0, 0, 0, 0), instruction(16, 0, 0, 0)], 1);
        let failure = crate::execute(
            &string_code,
            &[Value::String("hello".into())],
            &mut [],
            &mut [],
            0,
            &mut metrics,
            &mut live,
            &mut native,
        )
        .unwrap_err();
        assert!(
            matches!(failure.error, crate::ExecutionError::Trap(message) if message.contains("4 MiB"))
        );
        drop(cells);
        assert_eq!(native.retained_storage_bytes(), MAX_BUFFER_BYTES);
        assert!(crate::execute(
            &string_code,
            &[Value::String("hello".into())],
            &mut [],
            &mut [],
            0,
            &mut metrics,
            &mut live,
            &mut native
        )
        .is_ok());
        drop(backing);
        assert_eq!(native.retained_storage_bytes(), 0);
    }
}

#[cfg(test)]
#[path = "buffer_primitive_tests.rs"]
mod primitive_tests;

#[cfg(test)]
mod owned_buffer_tests {
    use super::*;

    #[test]
    fn owned_buffer_adoption_moves_payload_and_charges_aliases_once() {
        let mut registry = Registry::default();
        let payload = vec![1, 2, 3, 4];
        let original = payload.as_ptr();
        let value = registry.adopt_bytes(payload, 0).unwrap();
        assert_eq!(bytes(&value).unwrap().as_ref().as_ptr(), original);
        let Value::ByteView(owner) = &value else {
            panic!("expected mutable Buffer")
        };
        assert_eq!(owner.kind, 10);
        let alias = registry.view(owner.backing.clone(), 10, 1, 2).unwrap();
        let Value::ByteView(shared) = &alias else {
            unreachable!()
        };
        shared.backing.bytes.borrow_mut()[1] = 99;
        assert_eq!(bytes(&value).unwrap().as_ref(), &[1, 99, 3, 4]);
        assert_eq!(registry.storage_bytes(), 4);
        drop(value);
        assert_eq!(registry.storage_bytes(), 4);
        drop(alias);
        assert_eq!(registry.storage_bytes(), 0);
    }

    #[test]
    fn owned_buffer_adoption_preserves_payload_backing_and_view_quotas() {
        let mut registry = Registry::default();
        assert!(registry
            .adopt_bytes(vec![0; 5], MAX_STRING_STORAGE_BYTES - 4)
            .is_err());
        assert!(registry
            .adopt_bytes(vec![0; MAX_BUFFER_BYTES + 1], 0)
            .is_err());
        assert_eq!(registry.storage_bytes(), 0);
        let mut retained = Vec::new();
        for _ in 0..MAX_BUFFERS {
            retained.push(registry.adopt_bytes(vec![7], 0).unwrap());
        }
        assert!(registry.adopt_bytes(vec![8], 0).is_err());
        retained.pop();
        retained.push(registry.adopt_bytes(vec![8], 0).unwrap());
        assert_eq!(registry.storage_bytes(), MAX_BUFFERS);
        drop(retained);
        let value = registry.adopt_bytes(vec![9], 0).unwrap();
        let Value::ByteView(owner) = &value else {
            unreachable!()
        };
        let mut aliases = Vec::new();
        for _ in 1..MAX_BUFFERS {
            aliases.push(registry.view(owner.backing.clone(), 10, 0, 1).unwrap());
        }
        assert!(registry.adopt_bytes(vec![10], 0).is_err());
        assert_eq!(
            registry.storage_bytes(),
            1,
            "failed adoption must drop its backing"
        );
        drop(aliases);
        drop(value);
        assert_eq!(registry.storage_bytes(), 0);
        let empty = registry.adopt_bytes(Vec::new(), 0).unwrap();
        assert!(bytes(&empty).unwrap().as_ref().is_empty());
    }
}
