// uVM managed async jobs and timers. Project license not selected.
use super::variable::{CellRef, Variable};
use super::{release, Result, Value};
#[cfg(feature = "profiling")]
use super::profiling::awaits::{AwaitProfile, Outcome, Phase, Stamp};
use std::cell::RefCell;
use std::collections::VecDeque;
use std::rc::{Rc, Weak};
use std::time::Instant;
use super::waiters::{Waiter, Waiters, SHORT};
use super::weak_list::{full, give_back, WeakList, SHARE};

/// The most live nodes of one kind: Promises, reactions, callbacks, captured
/// variables, suspended tasks or timers. No list reserves a place in advance
/// and none costs more time when it is long, so memory ends a program first.
pub(super) const MAX_ASYNC: usize = u16::MAX as usize;
/// Settled Promises may keep this many bytes until the next sweep.
const SETTLED_BYTES: usize = 128 * 1024;

// Without iterator methods the original two-variant Callable fits in four
// words using Vec's pointer niche. Keep that footprint by dropping the
// capacity word from its immutable capture array. Iterator-enabled builds
// already have a separate discriminant and keep their existing accounting.
#[cfg(all(target_os = "espidf", not(feature = "iterator-protocols")))]
type Captures = Box<[Value]>;
#[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
type Captures = Vec<Value>;

#[derive(Debug)]
pub(super) enum Callable {
    #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
    GeneratorMethod(u8),
    #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
    IteratorMethod(u8),
    // Store the exact scalar bits in the space otherwise used by Vec.
    // Byte alignment keeps the callback header compact on 32-bit owners.
    Scalar {
        function: usize,
        kind: u8,
        bits: [u8; 8],
    },
    // Mutable captures retain the cells themselves. Two pointers fit
    // beside the function id without growing the existing header.
    Cells {
        function: usize,
        first: CellRef,
        second: Option<CellRef>,
    },
    Function {
        function: usize,
        captures: Captures,
    },
    Resolver {
        promise: Rc<RefCell<Promise>>,
        reject: bool,
    },
}

const _: () = assert!(
    std::mem::size_of::<Callable>() <= std::mem::size_of::<(u8, usize, Captures)>()
);

pub(super) fn restore_scalar(kind: u8, bits: u64) -> Value {
    match kind {
        11 => Value::Number(f64::from_bits(bits)),
        12 => Value::Bool(bits != 0),
        _ => Value::primitive(super::primitives::Primitive { kind, bits }),
    }
}

impl Drop for Callable {
    fn drop(&mut self) { release::contents(|release| self.hand_over(release)); }
}

impl Callable {
    pub fn hand_over(&mut self, release: &mut release::Release) {
        match self {
            Self::Function { captures, .. } => for value in captures.iter_mut() { release.slot(value); },
            Self::Cells { first, second, .. } => {
                // Both can be the same variable.
                if let Some(cell) = second.take() { release.value(Value::Cell(cell)); }
                release.variable(first);
            }
            _ => {}
        }
    }

    /// Text and buffer payload of the captures. Scalars and cells hold none.
    fn captured_bytes(&self) -> usize {
        match self {
            Self::Function { captures, .. } => captures.iter().map(Value::string_bytes).sum(),
            _ => 0,
        }
    }

    pub fn closure(function: usize, slots: &[Option<Value>]) -> Self {
        if let [Some(value)] = slots {
            if matches!(SavedSlot::tag(&slots[0]), 1..=12) {
                let (kind, bits) = super::aot::scalar_parts(value);
                return Self::Scalar { function, kind, bits: bits.to_ne_bytes() };
            }
        }
        // Two word-sized captures fit in the same payload. A real
        // 64-bit value still has its own full-width singleton encoding.
        if let [Some(a), Some(b)] = slots {
            let x = SavedSlot::tag(&slots[0]);
            let y = SavedSlot::tag(&slots[1]);
            if matches!(x, 1..=6 | 9 | 12) && matches!(y, 1..=6 | 9 | 12) {
                let lo = super::aot::scalar_parts(a).1;
                let hi = super::aot::scalar_parts(b).1;
                return Self::Scalar { function, kind: x | (y << 4), bits: (lo | (hi << 32)).to_ne_bytes() };
            }
        }
        if let [Some(Value::Cell(first)), rest @ ..] = slots {
            match rest {
                [] => return Self::Cells { function, first: first.clone(), second: None },
                [Some(Value::Cell(next))] => return Self::Cells {
                    function, first: first.clone(), second: Some(next.clone()),
                },
                _ => {}
            }
        }
        Self::Function {
            function,
            captures: slots.iter().map(|s| s.clone().expect("checked capture window")).collect(),
        }
    }

    // Decode either into register values or directly into adapter inputs.
    // A singleton may need all 64 bits. Only pairs have a nonzero upper tag.
    pub fn unpack_captures<T>(
        kind: u8, bits: [u8; 8], slots: &mut [T], decode: impl Fn(u8, u64) -> T,
    ) -> usize {
        let raw = u64::from_ne_bytes(bits);
        if kind < 16 {
            slots[0] = decode(kind, raw);
            1
        } else {
            slots[0] = decode(kind & 15, raw & u32::MAX as u64);
            slots[1] = decode(kind >> 4, raw >> 32);
            2
        }
    }

    pub fn signature(&self) -> Option<(usize, usize)> {
        match self {
            Self::Function { function, captures } => Some((*function, captures.len())),
            Self::Scalar { function, kind, .. } => Some((*function, 1 + usize::from(*kind >= 16))),
            Self::Cells { function, second, .. } => Some((*function, 1 + usize::from(second.is_some()))),
            _ => None,
        }
    }

    /// The function of a closure. Built-in callables and Promise resolvers
    /// belong to no function of the package.
    pub fn closed_function(&self) -> Option<usize> {
        match self {
            Self::Function { function, .. } | Self::Scalar { function, .. } | Self::Cells { function, .. } => Some(*function),
            _ => None,
        }
    }

    /// Whether this is a closure of the function.
    pub fn is_closure_of(&self, id: usize) -> bool { self.closed_function() == Some(id) }

    /// One captured value of a closure of the function, as its entry gets it.
    pub fn capture(&self, id: usize, index: usize) -> Option<Value> {
        let mut slot = [Value::Undefined, Value::Undefined];
        let (_, captures) = self.function(&mut slot).filter(|(function, _)| **function == id)?;
        captures.get(index).cloned()
    }

    // The caller owns the temporary slots for inline captures. Ordinary
    // environments stay borrowed from their live closure throughout entry.
    pub fn function<'a>(&'a self, slot: &'a mut [Value; 2]) -> Option<(&'a usize, &'a [Value])> {
        match self {
            Self::Function { function, captures } => Some((function, captures)),
            Self::Cells { function, first, second } => {
                slot[0] = Value::Cell(first.clone());
                if let Some(value) = second { slot[1] = Value::Cell(value.clone()); }
                Some((function, &slot[..1 + usize::from(second.is_some())]))
            }
            Self::Scalar { function, kind, bits } => {
                let count = Self::unpack_captures(*kind, *bits, slot, restore_scalar);
                Some((function, &slot[..count]))
            }
            _ => None,
        }
    }
}

// Owned observation at the existing await, reaction and thread boundaries.
// Adoption stays pending until the forwarding job runs.
#[derive(Debug)]
pub(super) enum Settlement {
    Pending,
    Fulfilled(Value),
    Rejected(Value),
}

// The scheduler clock is needed only while the promise can still settle.
// Keeping it and the flags inside their respective variants avoids a second
// word of metadata on both Xtensa and desktop. Managed payloads stay inline.
#[derive(Clone, Debug)]
pub(super) enum PromiseState {
    Pending {
        clock: Option<Rc<QueueClock>>,
        handled: bool,
    },
    Adopt {
        next: Rc<RefCell<Promise>>,
        forwarding: bool,
        handled: bool,
    },
    Number {
        value: f64,
        handled: bool,
    },
    Bool {
        value: bool,
        handled: bool,
    },
    Primitive {
        value: super::primitives::Primitive,
        handled: bool,
    },
    Empty {
        null: bool,
        handled: bool,
    },
    String {
        value: super::Str,
        handled: bool,
    },
    Buffer {
        value: Rc<[u8]>,
        handled: bool,
    },
    Array {
        value: Rc<RefCell<super::values::Array>>,
        handled: bool,
    },
    Object {
        value: Rc<RefCell<super::values::Object>>,
        handled: bool,
    },
    Fulfilled {
        value: Value,
        handled: bool,
    },
    Rejected {
        value: Value,
        handled: bool,
    },
}

impl PromiseState {
    fn fulfilled(value: Value, handled: bool) -> Self {
        match value {
            Value::Number(value) => Self::Number { value, handled },
            Value::Bool(value) => Self::Bool { value, handled },
            Value::Primitive(k, bits) => Self::Primitive { value: bits.unpack(k), handled },
            Value::Null => Self::Empty { null: true, handled },
            Value::Undefined => Self::Empty { null: false, handled },
            Value::String(value) => Self::String { value, handled },
            Value::Buffer(value) => Self::Buffer { value, handled },
            Value::Array(value) => Self::Array { value, handled },
            Value::Object(value) => Self::Object { value, handled },
            value => Self::Fulfilled { value, handled },
        }
    }

    fn set_handled(&mut self, observed: bool) {
        let handled = match self {
            Self::Pending { handled, .. }
            | Self::Adopt { handled, .. }
            | Self::Number { handled, .. }
            | Self::Bool { handled, .. }
            | Self::Primitive { handled, .. }
            | Self::Empty { handled, .. }
            | Self::String { handled, .. }
            | Self::Buffer { handled, .. }
            | Self::Array { handled, .. }
            | Self::Object { handled, .. }
            | Self::Fulfilled { handled, .. }
            | Self::Rejected { handled, .. } => handled,
        };
        *handled = observed;
    }
}

impl PromiseState {
    fn direct_bytes(&self) -> usize {
        match self {
            Self::String { value, .. } => value.byte_len(),
            Self::Buffer { value, .. } => value.len(),
            Self::Fulfilled { value, .. } | Self::Rejected { value, .. } => value.string_bytes(),
            _ => 0,
        }
    }
}

#[derive(Debug)]
pub(super) struct Promise {
    pub state: PromiseState,
    /// The time of the settlement. An unsettled Promise keeps its chain of
    /// waiters here.
    pub order: u64,
}

const _: () = assert!(std::mem::size_of::<Promise>() <= std::mem::size_of::<Value>() + 16);

impl Promise {
    // An await of this Promise is ready and transfers no quota charge.
    pub fn fulfilled_uncharged(&self) -> bool {
        self.ready() && !matches!(self.state, PromiseState::Rejected { .. }) && self.direct_bytes() == 0
    }

    fn direct_bytes(&self) -> usize { self.state.direct_bytes() }

    // Pending adoption only becomes ready after its forwarding job. Readiness
    // checks must never clone a settled payload just to inspect its tag.
    pub fn ready(&self) -> bool {
        !matches!(
            self.state,
            PromiseState::Pending { .. } | PromiseState::Adopt { .. }
        )
    }

    pub fn mark_handled(&mut self) {
        self.state.set_handled(true);
    }

    // Disposal severs pending resolvers as well as managed payloads. An
    // outstanding completion cannot advance the discarded scheduler's clock.
    pub fn clear(&mut self) {
        self.state = PromiseState::Pending {
            clock: None,
            handled: false,
        };
    }
}

// A suspended frame owns every managed root until resume or cancellation.
// Only identical actual scalar tags can share a lane. In particular Number,
// f64 and u64 have distinct tags even though the bits occupy the same width.
// Absent indices are uninitialized, distinct from runs of explicit undefined.
const LANE_BYTES: usize = std::mem::size_of::<Value>();
const LANE_REFS: usize = LANE_BYTES / std::mem::size_of::<usize>();
// Option<Rc<T>> is a single pointer for these sized types. A reference
// lane moves each root without cloning, collapsing, or erasing its type.
type RefLane<T> = [Option<Rc<T>>; LANE_REFS];
#[derive(Debug)]
pub(super) enum SavedSlot {
    // Inclusive first and last indices. Only Undefined repeats in this form.
    Value(u8, u8, Value),
    // Inclusive indices, scalar tag and naturally aligned native words.
    U8(u8, u8, u8, [u8; LANE_BYTES]),
    U16(u8, u8, u8, [u16; LANE_BYTES / 2]),
    U32(u8, u8, u8, [u32; LANE_BYTES / 4]),
    U64(u8, u8, u8, [u64; LANE_BYTES / 8]),
    Cell(u8, [Option<CellRef>; LANE_REFS]),
    Object(u8, RefLane<RefCell<super::values::Object>>),
    Array(u8, RefLane<RefCell<super::values::Array>>),
    Callable(u8, RefLane<Callable>),
    Promise(u8, RefLane<RefCell<Promise>>),
}

// Adding numeric lanes must not cost a byte in existing sparse frames.
const _: () = assert!(
    std::mem::size_of::<SavedSlot>() <= std::mem::size_of::<(u8, u8, Value)>()
);

impl SavedSlot {
    const HOLE: u8 = 13;
    const UNDEFINED: u8 = 14;
    const CELL: u8 = 15;
    const OBJECT: u8 = 16;
    const ARRAY: u8 = 17;
    const CALLABLE: u8 = 18;
    const PROMISE: u8 = 19;

    // Same scalar tags as scalar_parts. A noncanonical primitive stays in
    // an ordinary slot rather than losing high bits on a narrow store.
    #[inline]
    fn tag(value: &Option<Value>) -> u8 {
        match value {
            None => Self::HOLE,
            Some(Value::Undefined) => Self::UNDEFINED,
            Some(Value::Cell(_)) => Self::CELL,
            Some(Value::Object(_)) => Self::OBJECT,
            Some(Value::Array(_)) => Self::ARRAY,
            Some(Value::Callable(_)) => Self::CALLABLE,
            Some(Value::Promise(_)) => Self::PROMISE,
            Some(Value::Number(_)) => 11,
            Some(Value::Bool(_)) => 12,
            Some(Value::Primitive(k, bits)) => match *k {
                1 | 2 if bits.0 <= u8::MAX as u64 => *k,
                3 | 4 if bits.0 <= u16::MAX as u64 => *k,
                5 | 6 | 9 if bits.0 <= u32::MAX as u64 => *k,
                7 | 8 | 10 => *k,
                _ => 0,
            },
            _ => 0,
        }
    }

    fn run(input: &[Option<Value>]) -> (u8, usize) {
        if input[0].is_none() {
            // Empty stretches need no scalar tag inspection.
            return (Self::HOLE, 1 + input[1..].iter().take_while(|v| v.is_none()).count());
        }
        let tag = Self::tag(&input[0]);
        let capacity = match tag {
            Self::UNDEFINED => input.len(),
            Self::CELL | Self::OBJECT | Self::ARRAY | Self::CALLABLE | Self::PROMISE => LANE_REFS,
            1 | 2 | 12 => LANE_BYTES,
            3 | 4 => LANE_BYTES / 2,
            5 | 6 | 9 => LANE_BYTES / 4,
            7 | 8 | 10 | 11 => LANE_BYTES / 8,
            _ => return (0, 1),
        };
        let mut n = 1;
        while n < capacity.min(input.len()) && Self::tag(&input[n]) == tag {
            n += 1;
        }
        (tag, n)
    }

    fn pack(first: u8, last: u8, tag: u8, run: &mut [Option<Value>]) -> Self {
        // Singletons reuse their existing Value, with no conversion.
        if first == last || tag == Self::UNDEFINED {
            return Self::Value(first, last, run[0].take().expect("initialized run"));
        }
        fn words<T: Copy + Default, const N: usize>(
            run: &[Option<Value>], word: impl Fn(u64) -> T,
        ) -> [T; N] {
            let mut data = [T::default(); N];
            debug_assert!(run.len() <= N);
            for (dst, value) in data.iter_mut().zip(run) {
                *dst = word(super::aot::scalar_parts(value.as_ref().unwrap()).1);
            }
            data
        }
        macro_rules! refs {
            ($variant:ident) => {{
                let mut data = std::array::from_fn(|_| None);
                for (destination, slot) in data.iter_mut().zip(run) {
                    let Some(Value::$variant(owner)) = slot.take() else { unreachable!() };
                    *destination = Some(owner);
                }
                Self::$variant(first, data)
            }};
        }
        match tag {
            Self::CELL => refs!(Cell),
            Self::OBJECT => refs!(Object),
            Self::ARRAY => refs!(Array),
            Self::CALLABLE => refs!(Callable),
            Self::PROMISE => refs!(Promise),
            1 | 2 | 12 => Self::U8(first, last, tag, words(run, |v| v as u8)),
            3 | 4 => Self::U16(first, last, tag, words(run, |v| v as u16)),
            5 | 6 | 9 => Self::U32(first, last, tag, words(run, |v| v as u32)),
            7 | 8 | 10 | 11 => Self::U64(first, last, tag, words(run, |v| v)),
            _ => unreachable!("not a numeric lane"),
        }
    }

    fn restore(self, registers: &mut [Option<Value>]) {
        fn unpack<T: Copy + Into<u64>>(
            registers: &mut [Option<Value>], first: u8, last: u8, kind: u8, data: &[T],
        ) {
            let run = &mut registers[first as usize..=last as usize];
            debug_assert!(run.len() <= data.len());
            for (item, word) in run.iter_mut().zip(data) {
                let bits = (*word).into();
                *item = Some(restore_scalar(kind, bits));
            }
        }
        fn roots<R>(
            registers: &mut [Option<Value>], first: u8, data: [Option<R>; LANE_REFS], wrap: fn(R) -> Value,
        ) {
            for (slot, root) in registers[first as usize..].iter_mut().zip(data.into_iter().flatten()) {
                *slot = Some(wrap(root));
            }
        }
        match self {
            Self::Cell(i, data) => roots(registers, i, data, Value::Cell),
            Self::Object(i, data) => roots(registers, i, data, Value::Object),
            Self::Array(i, data) => roots(registers, i, data, Value::Array),
            Self::Callable(i, data) => roots(registers, i, data, Value::Callable),
            Self::Promise(i, data) => roots(registers, i, data, Value::Promise),
            Self::Value(first, last, value) => {
                registers[first as usize] = Some(value);
                for item in &mut registers[first as usize + 1..last as usize + 1] {
                    *item = Some(Value::Undefined);
                }
            }
            Self::U8(i, j, tag, data) => unpack(registers, i, j, tag, &data),
            Self::U16(i, j, tag, data) => unpack(registers, i, j, tag, &data),
            Self::U32(i, j, tag, data) => unpack(registers, i, j, tag, &data),
            Self::U64(i, j, tag, data) => unpack(registers, i, j, tag, &data),
        }
    }
}

#[derive(Debug)]
pub(super) enum SavedRegisters {
    // Store immutable direct payload bytes in the existing header padding.
    // u16::MAX means rescan. Managed pointees have their own registry charge.
    Dense(Box<[Option<Value>]>, u16),
    // The maximum register index fits in a byte, leaving room beside
    // the discriminant for the same direct charge as in the dense form.
    Sparse { last: u8, bytes: u16, slots: Box<[SavedSlot]> },
    // Heterogeneous word-sized locals. One native word per register,
    // then eight four-bit scalar kinds per tag word. No managed owners.
    Words { last: u8, data: Box<[u32]> },
    // Same three words as Dense on the MCU. Two register indices and
    // (frame width - 1) take five bits each. Each scalar tag takes four.
    Inline { layout: u16, kinds: u8, words: [u32; 2] },
    // One scalar can use the whole payload even with 256 addressable
    // slots. A zero tag represents a frame with no live inputs.
    Single { last: u8, index: u8, kind: u8, words: [u32; 2] },
}

// Generator quota accounting includes the size of the frame header. Neither
// that charge nor the logical register-capacity charge changes with packing.
const _: () = assert!(
    std::mem::size_of::<SavedRegisters>() == std::mem::size_of::<Vec<Option<Value>>>()
);

impl Default for SavedRegisters {
    fn default() -> Self {
        Self::Dense(Box::default(), 0)
    }
}

impl SavedRegisters {
    #[cfg(test)]
    pub fn save(registers: Vec<Option<Value>>, may_pack: bool) -> Self {
        Self::suspend(registers, may_pack, usize::MAX)
    }

    // Inspect the verified live-ins before detaching a borrowed child.
    // A real Promise may reject, so its destination still has the old
    // value if a catch can read it. Only private ready awaits forward.
    pub fn inline_child(
        slots: &[Option<Value>], rows: &[super::aot::SuspendMask], pc: usize,
        forward: Option<(usize, usize)>,
    ) -> Option<Self> {
        if !(1..=32).contains(&slots.len()) { return None; }
        let mut live = u32::MAX >> (32 - slots.len());
        for row in rows {
            if row.pc as usize != pc { break; }
            live &= !(row.dead << row.first);
        }
        if let Some((dst, _)) = forward { live |= 1 << dst; }
        // Larger continuations go directly to the usual ownership path.
        if live != 0 {
            let rest = live & (live - 1);
            if rest != 0 && rest & (rest - 1) != 0 { return None; }
        }

        let mut layout = (slots.len() - 1) as u16;
        let mut kinds = 0;
        let mut words = [0; 2];
        while live != 0 {
            let index = live.trailing_zeros() as usize;
            live &= live - 1;
            let source = match forward {
                Some((dst, src)) if index == dst => src,
                _ => index,
            };
            let (kind, bits) = match &slots[source] {
                None => continue,
                Some(Value::Null) => (13, 0),
                Some(Value::Undefined) => (14, 0),
                Some(value) if matches!(SavedSlot::tag(&slots[source]), 1..=12) =>
                    super::aot::scalar_parts(value),
                _ => return None,
            };
            let lane = usize::from(kinds != 0);
            if lane == 1 && (words[1] != 0 || bits > u32::MAX as u64) {
                return None;
            }
            layout |= (index as u16) << (5 + lane * 5);
            kinds |= kind << (lane * 4);
            words[lane] = bits as u32;
            if lane == 0 { words[1] = (bits >> 32) as u32; }
        }
        Some(Self::Inline { layout, kinds, words })
    }

    fn dense(registers: Vec<Option<Value>>, upper: usize) -> Self {
        // Dead slots and moved arguments may have reduced the charge. Only
        // zero is exact without inspecting the slots surviving suspension.
        let bytes = if upper == 0 { 0 } else {
            super::execution::frame_text(&registers)
        };
        debug_assert!(bytes <= upper);
        Self::Dense(registers.into_boxed_slice(), bytes.try_into().unwrap_or(u16::MAX))
    }

    pub fn suspend(mut registers: Vec<Option<Value>>, may_pack: bool, upper: usize) -> Self {
        // Active await/generator frames are allocated at their exact length.
        // Keep that allocation for short frames and hot immediate resumptions.
        let len = registers.len();
        if may_pack && (16..=256).contains(&len) {
            if let Some(saved) = Self::try_pack(&mut registers, upper) {
                return saved;
            }
        }
        Self::dense(registers, upper)
    }

    // A ready private job usually runs on the next turn through the queue.
    // Inspect occupied slots after release and forwarding. Fixed masks may
    // omit unwritten slots, so their complement isn't a count of live values.
    // Collect only indices on the stack, and stop early on dense frames.
    pub fn pack_ready(slots: &mut [Option<Value>], upper: usize, owned: bool) -> Option<Self> {
        if !(1..=256).contains(&slots.len()) { return None; }
        let mut indices = [0u8; 8];
        let limit = if owned { 1 } else {
            indices.len().min(std::mem::size_of_val(&*slots) / (2 * std::mem::size_of::<SavedSlot>()))
        };
        let mut count = 0;
        for (i, value) in slots.iter().enumerate() {
            if value.is_none() { continue; }
            if count == limit { return None; }
            indices[count] = i as u8;
            count += 1;
        }
        if count <= 1 {
            let only = (count == 1).then_some(indices[0] as usize);
            if let Some(saved) = Self::single(slots, only) { return Some(saved); }
            // An owned frame already has a directly resumable allocation.
            if owned { return None; }
        }
        // A failed reservation leaves every owner in the original frame.
        // Even adjacent roots keep distinct positions and drop order.
        let mut values = Vec::new();
        values.try_reserve_exact(count).ok()?;
        let mut bytes = 0;
        for &index in &indices[..count] {
            let value = slots[index as usize].take().unwrap();
            if upper != 0 { bytes += value.string_bytes(); }
            values.push(SavedSlot::Value(index, index, value));
        }
        debug_assert!(bytes <= upper);
        Some(Self::Sparse {
            last: (slots.len() - 1) as u8,
            slots: values.into_boxed_slice(),
            bytes: bytes.try_into().unwrap_or(u16::MAX),
        })
    }

    fn single(slots: &[Option<Value>], only: Option<usize>) -> Option<Self> {
        let index = only.unwrap_or(0);
        let (kind, bits) = match only.and_then(|i| slots[i].as_ref()) {
            None => (0, 0),
            Some(Value::Null) => (13, 0),
            Some(Value::Undefined) => (14, 0),
            Some(value) if matches!(SavedSlot::tag(&slots[index]), 1..=12) =>
                super::aot::scalar_parts(value),
            _ => return None,
        };
        Some(Self::Single {
            last: (slots.len() - 1) as u8, index: index as u8, kind,
            words: [bits as u32, (bits >> 32) as u32],
        })
    }

    // The caller owns this storage until a pack succeeds. Reserve just
    // the live lanes and transfer their owners directly from the shared
    // suffix, leaving the parent prefix in place throughout.
    pub fn pack_child(slots: &mut [Option<Value>], upper: usize) -> Option<Self> {
        if !(1..=256).contains(&slots.len()) { return None; }
        let mut live = slots.iter().enumerate().filter_map(|(i, v)| v.as_ref().map(|_| i));
        let only = live.next();
        if live.next().is_none() {
            if let Some(frame) = Self::single(slots, only) { return Some(frame); }
        }
        Self::try_pack(slots, upper)
    }

    // A busy mixture of scalar kinds can exceed the run limit even
    // with no references. Keep aligned words so resuming a register
    // never needs a byte decoder, layout lookup or unaligned access.
    // Only actual values can select this layout. The borrowed input is
    // unchanged on every decline, including a failed reservation.
    fn try_words(registers: &[Option<Value>]) -> Option<Self> {
        let len = registers.len();
        let capacity = len + len.div_ceil(8);
        if len < 16 || 2 * capacity * std::mem::size_of::<u32>() > std::mem::size_of_val(registers)
            || !registers.iter().all(|slot| matches!(SavedSlot::tag(slot), 1..=6 | 9 | 12..=14))
        {
            return None;
        }
        let mut data = Vec::new();
        data.try_reserve_exact(capacity).ok()?;
        data.resize(capacity, 0u32);
        let (words, tags) = data.split_at_mut(len);
        for (i, slot) in registers.iter().enumerate() {
            let Some(value) = slot else { continue };
            let (tag, bits) = match value {
                Value::Undefined => (SavedSlot::UNDEFINED, 0),
                _ => super::aot::scalar_parts(value),
            };
            debug_assert!(bits <= u32::MAX as u64 && tag != 0);
            words[i] = bits as u32;
            tags[i / 8] |= u32::from(tag) << (4 * (i % 8));
        }
        Some(Self::Words { last: (len - 1) as u8, data: data.into_boxed_slice() })
    }

    fn try_pack(registers: &mut [Option<Value>], upper: usize) -> Option<Self> {
        let len = registers.len();
        // Stop as soon as retained slot bytes cannot halve. Count before
        // moving any roots, so even a failed reservation reuses the dense frame.
        let limit = std::mem::size_of_val(&*registers)
            / (2 * std::mem::size_of::<SavedSlot>());
        // Remember the first runs, so that an ordinary frame is classified
        // only once. The packing loop rescans whatever lies behind them.
        let mut runs = [(0u8, 0u8, 0u8); 24];
        let mut count = 0;
        let mut bytes = 0;
        let mut offset = 0;
        while offset < len {
            let (tag, n) = SavedSlot::run(&registers[offset..]);
            if tag != SavedSlot::HOLE {
                if let Some(entry) = runs.get_mut(count) {
                    *entry = (offset as u8, (offset + n - 1) as u8, tag);
                }
                // Only unclassified singletons can carry a direct charge.
                // The pointees of typed root lanes have separate owners.
                if upper != 0 && tag == 0 {
                    bytes += registers[offset].as_ref().unwrap().string_bytes();
                }
                count += 1;
                if count > limit { return Self::try_words(registers); }
            }
            offset += n;
        }
        let mut slots = Vec::new();
        slots.try_reserve_exact(count).ok()?;
        let mut offset = 0;
        for &(first, last, tag) in &runs[..count.min(runs.len())] {
            let range = first as usize..=last as usize;
            offset = range.end() + 1;
            slots.push(SavedSlot::pack(first, last, tag, &mut registers[range]));
        }
        while offset < len && slots.len() < count {
            let (tag, n) = SavedSlot::run(&registers[offset..]);
            let end = offset + n;
            if tag != SavedSlot::HOLE {
                slots.push(SavedSlot::pack(
                    offset as u8, (end - 1) as u8, tag, &mut registers[offset..end],
                ));
            }
            offset = end;
        }
        debug_assert_eq!(slots.len(), count);
        debug_assert!(bytes <= upper);
        Some(Self::Sparse {
            last: (len - 1) as u8,
            bytes: bytes.try_into().unwrap_or(u16::MAX),
            slots: slots.into_boxed_slice(),
        })
    }

    #[cfg(test)]
    pub fn restore(self) -> Result<Vec<Option<Value>>> {
        self.restore_into(&mut Vec::new())
    }

    // Dense frames already own their register storage. Sparse and inline
    // resumes can consume a vacant callback allocation. Never grow the
    // spare or move roots out of a suspended frame before reserving.
    fn restore_into(self, spare: &mut Vec<Option<Value>>) -> Result<Vec<Option<Value>>> {
        let len = match self {
            Self::Dense(registers, _) => return Ok(registers.into_vec()),
            Self::Sparse { last, .. } | Self::Single { last, .. } | Self::Words { last, .. } => last as usize + 1,
            Self::Inline { layout, .. } => (layout & 31) as usize + 1,
        };
        let mut registers = if spare.is_empty() && spare.capacity() >= len {
            std::mem::take(spare)
        } else {
            let mut fresh = Vec::new();
            fresh.try_reserve_exact(len).map_err(|_| "suspended frame allocation failed")?;
            fresh
        };
        let value = |kind, bits| match kind {
            13 => Value::Null,
            14 => Value::Undefined,
            _ => restore_scalar(kind, bits),
        };
        registers.resize_with(len, || None);
        match self {
            Self::Sparse { slots, .. } => {
                for slot in slots.into_vec() { slot.restore(&mut registers); }
            }
            Self::Words { data, .. } => {
                let (words, tags) = data.split_at(len);
                for (i, (slot, &word)) in registers.iter_mut().zip(words).enumerate() {
                    let kind = ((tags[i / 8] >> (4 * (i % 8))) & 15) as u8;
                    if kind != 0 { *slot = Some(value(kind, u64::from(word))); }
                }
            }
            Self::Single { index, kind, words, .. } => {
                if kind != 0 {
                    let bits = words[0] as u64 | ((words[1] as u64) << 32);
                    registers[index as usize] = Some(value(kind, bits));
                }
            }
            Self::Inline { layout, kinds, words } => {
                let mut low = words[0] as u64;
                if kinds >> 4 != 0 {
                    registers[(layout >> 10) as usize] = Some(value(kinds >> 4, words[1] as u64));
                } else {
                    low |= (words[1] as u64) << 32;
                }
                if kinds != 0 {
                    registers[((layout >> 5) & 31) as usize] = Some(value(kinds & 15, low));
                }
            }
            Self::Dense(..) => unreachable!(),
        }
        Ok(registers)
    }

    pub fn direct_bytes(&self) -> usize {
        match self {
            Self::Inline { .. } | Self::Single { .. } | Self::Words { .. } => 0,
            Self::Dense(_, bytes) | Self::Sparse { bytes, .. } if *bytes != u16::MAX => *bytes as usize,
            _ => self.ordinary_values().map(Value::string_bytes).sum(),
        }
    }

    // Account for the actual resumed slots, including an old payload
    // overwritten by a catch register or the sent value of a generator.
    #[cfg(any(test, not(target_os = "espidf"), feature = "generators"))]
    pub fn resume(self, writes: &mut [(usize, Value)]) -> Result<(Vec<Option<Value>>, usize)> {
        self.resume_into(writes, &mut Vec::new())
    }

    pub fn resume_into(
        self, writes: &mut [(usize, Value)], spare: &mut Vec<Option<Value>>,
    ) -> Result<(Vec<Option<Value>>, usize)> {
        let mut bytes = self.direct_bytes();
        let mut registers = self.restore_into(spare)?;
        for (index, value) in writes {
            bytes -= registers[*index].as_ref().map_or(0, Value::string_bytes);
            bytes += value.string_bytes();
            registers[*index] = Some(std::mem::replace(value, Value::Undefined));
        }
        debug_assert_eq!(bytes, registers.iter().flatten().map(Value::string_bytes).sum::<usize>());
        Ok((registers, bytes))
    }

    // Only ordinary slots can carry direct charges. Each packed reference
    // points at a separately registered node, preserving its original charge.
    pub fn ordinary_values(&self) -> impl Iterator<Item = &Value> {
        let (dense, sparse): (&[_], &[_]) = match self {
            Self::Dense(registers, _) => (registers, &[]),
            Self::Sparse { slots, .. } => (&[], slots),
            Self::Inline { .. } | Self::Single { .. } | Self::Words { .. } => (&[], &[]),
        };
        dense
            .iter()
            .flatten()
            .chain(sparse.iter().filter_map(|slot| match slot {
                SavedSlot::Value(_, _, value) => Some(value),
                _ => None,
            }))
    }

    // Trace every edge, including repeated aliases. A temporary Value is
    // needed only during cycle collection, never on suspend or restore.
    #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
    pub fn visit_values<E>(&self, visit: &mut impl FnMut(&Value) -> std::result::Result<(), E>)
        -> std::result::Result<(), E>
    {
        macro_rules! visit_refs {
            ($lane:ident, $variant:ident) => {
                for owner in $lane.iter().flatten() {
                    visit(&Value::$variant(owner.clone()))?;
                }
            };
        }
        match self {
            Self::Inline { .. } | Self::Single { .. } | Self::Words { .. } => {}
            Self::Dense(slots, _) => {
                for value in slots.iter().flatten() { visit(value)?; }
            }
            Self::Sparse { slots, .. } => {
                for slot in slots {
                    match slot {
                        SavedSlot::Value(_, _, value) => visit(value)?,
                        SavedSlot::Cell(_, data) => visit_refs!(data, Cell),
                        SavedSlot::Object(_, data) => visit_refs!(data, Object),
                        SavedSlot::Array(_, data) => visit_refs!(data, Array),
                        SavedSlot::Callable(_, data) => visit_refs!(data, Callable),
                        SavedSlot::Promise(_, data) => visit_refs!(data, Promise),
                        SavedSlot::U8(..) | SavedSlot::U16(..)
                        | SavedSlot::U32(..) | SavedSlot::U64(..) => {}
                    }
                }
            }
        }
        Ok(())
    }

    #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
    pub fn hand_over(&mut self, release: &mut release::Release) {
        macro_rules! release_refs {
            ($lane:ident, $variant:ident) => {
                for owner in $lane.iter_mut().filter_map(Option::take) { release.value(Value::$variant(owner)); }
            };
        }
        match self {
            Self::Inline { .. } | Self::Single { .. } | Self::Words { .. } => {}
            Self::Dense(slots, _) => for value in slots.iter_mut().flatten() { release.slot(value); },
            Self::Sparse { slots, .. } => {
                for slot in slots {
                    match slot {
                        SavedSlot::Value(_, _, value) => release.slot(value),
                        SavedSlot::Cell(_, data) => release_refs!(data, Cell),
                        SavedSlot::Object(_, data) => release_refs!(data, Object),
                        SavedSlot::Array(_, data) => release_refs!(data, Array),
                        SavedSlot::Callable(_, data) => release_refs!(data, Callable),
                        SavedSlot::Promise(..) | SavedSlot::U8(..) | SavedSlot::U16(..)
                        | SavedSlot::U32(..) | SavedSlot::U64(..) => {}
                    }
                }
            }
        }
    }
}

#[derive(Debug)]
pub(super) struct Task {
    pub function: usize,
    pub registers: SavedRegisters,
    pub pc: usize,
    pub await_pc: usize,
    pub destination: usize,
    pub ready_order: u64,
    pub registered_order: u64,
    // None holds a private result. A zero ready order parks the parent
    // until child settlement. Otherwise the result lives in the resume
    // slot or the matching private link when its child has completed. It
    // occupies one logical Promise slot until dequeue, without another Rc.
    pub waiting: Option<Rc<RefCell<Promise>>>,
    pub completion: Rc<RefCell<Promise>>,
}
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
#[derive(Debug)]
pub(super) struct Aggregate {
    pub kind: usize,
    pub remaining: usize,
    pub values: Value,
    pub completion: Rc<RefCell<Promise>>,
    // Pending inputs of a short-circuiting combinator. A link is valid only
    // while the waiter still belongs to this aggregate.
    pub blocked: Vec<u32>,
}
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
#[derive(Debug)]
pub(super) enum ReactionAction {
    Then {
        fulfilled: Value,
        rejected: Value,
        completion: Rc<RefCell<Promise>>,
    },
    Finally {
        callback: Value,
        completion: Rc<RefCell<Promise>>,
    },
    Preserve {
        value: Value,
        rejected: bool,
        completion: Rc<RefCell<Promise>>,
    },
    Collect {
        group: Rc<RefCell<Aggregate>>,
        index: usize,
    },
}
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
#[derive(Debug)]
pub(super) struct Reaction {
    pub waiting: Rc<RefCell<Promise>>,
    pub registered_order: u64,
    pub ready_order: u64,
    pub action: ReactionAction,
}
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
impl Reaction {
    fn direct_bytes(&self) -> usize {
        let group;
        let (value, other) = match &self.action {
            ReactionAction::Then { fulfilled, rejected, .. } => (fulfilled, rejected),
            ReactionAction::Finally { callback: value, .. } | ReactionAction::Preserve { value, .. } => {
                (value, &Value::Undefined)
            }
            ReactionAction::Collect { group: shared, .. } => {
                group = shared.borrow();
                (&group.values, &Value::Undefined)
            }
        };
        let mut bytes = 0;
        for value in [value, other] { bytes += value.string_bytes(); }
        bytes
    }
}
// All pending promises on one owner share this clock. Enqueuing or
// settling a job invalidates the idle proof at the source, even when a
// completion only holds the clock and has no reference to the scheduler.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
enum Checkpoint {
    #[default]
    Unknown,
    Idle,
    // Idle and a sweep released nothing, or all owners are provably live.
    Stable,
}

// Settlement during queue exhaustion must not allocate another string or
// Error. The name carries the reason. The empty message adds no quota charge.
#[derive(Debug, Default)]
pub(super) struct QueueClock {
    reservation_error: std::cell::OnceCell<Rc<super::ErrorValue>>,
    // Owner-only cells. No callbacks or suspension between word accesses.
    low: std::cell::Cell<u32>,
    high: std::cell::Cell<u32>,
    // The number of jobs in `waiters`, or u32::MAX on allocation failure.
    // Even all three queues at MAX_ASYNC cannot reach the sentinel.
    aside: std::cell::Cell<u32>,
    checkpoint: std::cell::Cell<Checkpoint>,
    // A Promise may have a rejection that nobody has observed.
    rejected: std::cell::Cell<bool>,
    /// At least the direct bytes of every registered value. A new value adds
    /// its own and only a scan notices the end of one, so scans are rare. The
    /// largest number stands for an unknown figure.
    payload: std::cell::Cell<usize>,
    // The bytes that settled Promises received since the last sweep.
    settled_bytes: std::cell::Cell<usize>,
    // Every settlement can reach this clock, and the scheduler takes the
    // waiters that it wakes.
    waiters: RefCell<Waiters>,
}

impl QueueClock {
    fn get(&self) -> u64 { (u64::from(self.high.get()) << 32) | u64::from(self.low.get()) }

    fn set(&self, value: u64) {
        self.publish(value, Checkpoint::Unknown);
    }

    fn publish(&self, value: u64, checkpoint: Checkpoint) {
        debug_assert!(checkpoint == Checkpoint::Unknown || !matches!(value, 0 | u64::MAX));
        self.checkpoint.set(checkpoint);
        self.high.set((value >> 32) as u32);
        self.low.set(value as u32);
    }

    // Only a private settlement followed by an immediately consumed
    // registration may preserve the proof. Neither tick publishes work.
    // Leave carries and the saturation sentinel to the full-width path.
    #[inline(always)]
    fn try_private_pair<const REPEAT: bool>(&self) -> bool {
        debug_assert!(!REPEAT || self.checkpoint.get() == Checkpoint::Stable);
        let low = self.low.get();
        if low >= u32::MAX - 2 { return false; }
        self.low.set(low + 2);
        // The initial owner proved the queue empty. The repeat already
        // has that proof. Neither can arrive at zero or u64::MAX here.
        if !REPEAT { self.checkpoint.set(Checkpoint::Stable); }
        true
    }

    #[inline]
    fn grow(&self, bytes: usize) { self.payload.set(self.payload.get().saturating_add(bytes)); }

    #[inline]
    fn charge(&self, state: &PromiseState) {
        let bytes = state.direct_bytes();
        if bytes != 0 {
            self.grow(bytes);
            self.settled_bytes.set(self.settled_bytes.get().saturating_add(bytes));
        }
    }

    /// The waiter becomes ready when the Promise settles. Without a Promise it
    /// is ready now.
    #[inline(never)]
    fn try_wait_for(&self, promise: Option<&RefCell<Promise>>, waiter: Waiter) -> bool {
        let waiters = &mut *self.waiters.borrow_mut();
        if let Some(promise) = promise {
            let mut promise = promise.borrow_mut();
            debug_assert!(!promise.ready());
            let Some(chain) = waiters.append(promise.order as u32, waiter) else { return false };
            promise.order = chain.into();
        } else {
            let Some(chain) = waiters.append(waiters.ready, waiter) else { return false };
            waiters.ready = chain;
        }
        self.update_waiters(waiters);
        true
    }

    #[cold]
    fn reservation_failure(&self, handled: bool) -> PromiseState {
        let reason = self.reservation_error.get().expect("registered Promise owns a rejection reason");
        PromiseState::Rejected { value: Value::Error(reason.clone()), handled }
    }

    #[inline]
    fn update_waiters(&self, waiters: &Waiters) {
        if waiters.lost {
            // A failed allocation must also revoke an idle/inline proof.
            self.checkpoint.set(Checkpoint::Unknown);
            self.aside.set(u32::MAX);
        } else {
            self.aside.set(waiters.count as u32);
        }
    }

    /// The Promise of these waiters has settled.
    #[inline(never)]
    fn wake(&self, chain: u32) {
        let waiters = &mut *self.waiters.borrow_mut();
        waiters.ready = waiters.join(waiters.ready, chain);
    }

    fn remember_idle(&self, proof: Checkpoint) {
        self.checkpoint.set(if matches!(self.get(), 0 | u64::MAX) {
            Checkpoint::Unknown
        } else { proof });
    }
}

// A private child uses its parent's completion only as an owner token.
// It never resolves the parent. At most one link is active per owner
// scheduler. Nested or concurrent calls still get ordinary promises.
struct PrivateCall {
    owner: Rc<RefCell<Promise>>,
    phase: PrivatePhase,
    parent: ParentTurn,
}

// The caller's owner turn while its joined child runs. The next instruction
// of the caller waits for the child, so nothing else can use the turn.
#[derive(Default)]
struct ParentTurn {
    function: usize,
    await_pc: usize,
    // Zero until the caller offers its turn.
    jobs: u16,
    taken: bool,
    // A separately allocated child borrows its caller's frame from here.
    frame: Option<super::execution::Registers>,
}

enum PrivatePhase {
    Calling,
    Joining,
    // The callee returned a scalar before its first suspension. The
    // settlement has happened, but the caller has yet to register.
    Immediate(u8, u64),
    Waiting,
    Ready(u8, u64),
}

#[derive(Default)]
pub(super) struct Scheduler {
    private_call: Option<PrivateCall>,
    #[cfg(feature = "profiling")]
    pub await_profile: AwaitProfile,
    /// Registered managed nodes: Promises, cells and closures. A private
    /// wait or a parked frame creates no node or edge and is not counted.
    pub(super) allocations: u64,
    pub(super) gc_requested: super::gc::Request,
    gc_checked_bytes: std::cell::Cell<usize>,
    gc_checked_allocations: std::cell::Cell<u64>,
    pub tasks: VecDeque<Task>,
    #[cfg(test)]
    pub fail_task: bool,
    #[cfg(test)]
    pub fail_reaction: bool,
    #[cfg(test)]
    pub fail_input: bool,
    // Only verified fixed images may remove the fields and code for a
    // queue. AWAIT and adoption always retain their own state.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-timer-jobs")))]
    pub timers: super::timers::Timers,
    // The owner's running timer holds the callback through its synchronous
    // prefix, just like the ordinary invoke path. No per-task storage.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-timer-jobs")))]
    pub timer_root: Option<Rc<Callable>>,
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
    pub reactions: VecDeque<Reaction>,
    pub promises: Vec<Rc<RefCell<Promise>>>,
    // Registrations since the last sweep of `promises`, times SHARE.
    swept_for: usize,
    // The last sweep passed every Promise and released none.
    clean: bool,
    pub cells: WeakList<Variable>,
    pub closures: WeakList<Callable>,
    clock: Rc<QueueClock>,
    // The running caller's next await already passed its lock check.
    #[cfg(feature = "threading")]
    pub(super) awaited_early: bool,
    pub depth: usize,
    /// Async calls whose body runs in the frame of its caller. The Promise of
    /// each one is made at its end, but its slot is taken from the start.
    pub(super) plain_calls: usize,
    /// Monotonic milliseconds passed to the current frame's callbacks.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-timer-jobs")))]
    pub frame_time: f64,
}
impl Scheduler {
    pub fn next_order(&self) -> u64 {
        let order = self.clock.get().saturating_add(1);
        self.clock.set(order);
        order
    }

    fn prune_promises(&mut self) {
        drop(self.reclaim_promises(false));
    }

    /// Drop every settled promise that only the registry owns. A released
    /// value can hold the last other reference to an earlier entry.
    pub(super) fn release_settled_promises(&mut self) -> bool {
        let count = self.promises.len();
        loop {
            let before = self.promises.len();
            self.swept_for = before;
            self.prune_promises();
            if self.promises.len() == before {
                return before != count;
            }
        }
    }

    // Recycle one fulfilled allocation during registration only. A sole
    // registry owner and no weak observers make the old identity invisible.
    // Up to SHARE Promises are swept every time. A longer registry is swept
    // once its registrations have paid for a complete pass.
    fn reclaim_promises(&mut self, reuse: bool) -> Option<Rc<RefCell<Promise>>> {
        self.forget_discard_proof();
        let count = self.promises.len();
        let mut spare = None;
        self.swept_for += SHARE;
        // Values do not wait for the end of a long share.
        if self.swept_for < count && self.clock.settled_bytes.get() < SETTLED_BYTES {
            self.clean = false;
            // An ordinary call is the newest Promise and has just ended.
            while self.promises.last().is_some_and(|p| !Self::keep_promise(p, reuse, &mut spare)) {
                self.promises.pop();
            }
            return spare;
        }
        self.swept_for = 0;
        self.clock.settled_bytes.set(0);
        self.promises.retain(|p| Self::keep_promise(p, reuse, &mut spare));
        self.clean = self.promises.len() == count;
        give_back(&mut self.promises);
        spare
    }

    #[inline]
    fn keep_promise(p: &Rc<RefCell<Promise>>, reuse: bool, spare: &mut Option<Rc<RefCell<Promise>>>) -> bool {
        if Rc::strong_count(p) != 1 {
            return true;
        }
        let promise = p.borrow();
        match &promise.state {
            PromiseState::Adopt { .. } => true,
            PromiseState::Rejected { handled, .. } => !handled,
            PromiseState::Number { .. }
            | PromiseState::Bool { .. }
            | PromiseState::Primitive { .. }
            | PromiseState::Empty { .. }
            | PromiseState::String { .. }
            | PromiseState::Buffer { .. }
            | PromiseState::Array { .. }
            | PromiseState::Object { .. }
                if reuse && spare.is_none() && Rc::weak_count(p) == 0 =>
            {
                // Release managed roots here, as ordinary removal would.
                // They may be the last owners of later registry entries.
                if matches!(promise.state, PromiseState::String { .. } | PromiseState::Buffer { .. }
                    | PromiseState::Array { .. } | PromiseState::Object { .. })
                {
                    drop(promise);
                    p.borrow_mut().clear();
                }
                *spare = Some(p.clone());
                false
            }
            _ => false,
        }
    }

    pub fn storage_bytes(&self) -> usize {
        if self.clock.payload.get() == 0 {
            debug_assert!(self.promises.len() > 1000 || self.scan_storage_bytes() == 0);
            return 0;
        }
        let bytes = self.scan_storage_bytes();
        self.clock.payload.set(bytes);
        bytes
    }

    /// Every cell is registered from creation to its last owner, so the bound
    /// already covers the old payload. The exact difference keeps it an upper
    /// bound in both directions.
    pub fn replace_cell_payload(&self, previous: usize, next: usize) {
        let bytes = self.clock.payload.get();
        if bytes != usize::MAX {
            debug_assert!(bytes >= previous, "a cell payload was never charged");
            self.clock.payload.set(bytes.saturating_sub(previous).saturating_add(next));
        }
    }

    // The completion already exists and wake() only joins existing rings.
    // Never settle a shared private owner or bypass a catch/finally block.
    #[cold]
    pub(super) fn reject_reservation(&self, completion: &Rc<RefCell<Promise>>) {
        settle_with(completion, QueueClock::reservation_failure);
    }

    #[cold]
    fn lost_task(&self) {
        let mut waiters = self.clock.waiters.borrow_mut();
        waiters.lost = true;
        self.clock.update_waiters(&waiters);
    }

    pub fn enqueue_await(&mut self, task: Task) {
        if !self.push_task(task) { self.lost_task(); }
    }

    #[inline]
    pub(super) fn push_task(&mut self, task: Task) -> bool {
        let bytes = task.registers.direct_bytes();
        if self.tasks.len() >= SHORT && task.ready_order == 0 && task.waiting.is_some() {
            let waiting = task.waiting.clone().unwrap();
            if !self.clock.try_wait_for(Some(&waiting), Waiter::Task(task)) { return false; }
        } else {
            #[cfg(test)]
            if std::mem::take(&mut self.fail_task) { return false; }
            if self.tasks.try_reserve(1).is_err() { return false; }
            self.tasks.push_back(task);
        }
        self.clock.grow(bytes);
        true
    }

    #[cold]
    pub(super) fn failed_await(&self, completion: &Rc<RefCell<Promise>>, has_handler: bool) {
        if has_handler || self.has_private_call() {
            self.lost_task();
        } else {
            self.reject_reservation(completion);
        }
    }

    pub fn storage_bound(&self) -> usize {
        match self.clock.payload.get() {
            usize::MAX => self.storage_bytes(),
            bytes => {
                // A long registry would make every check of a debug build slow.
                debug_assert!(self.promises.len().max(self.cells.len()) > 1000 || bytes >= self.scan_storage_bytes(),
                    "async storage grew without a charge");
                bytes
            }
        }
    }
    #[cfg(feature = "threading")]
    pub fn forget_storage_bound(&self) {
        self.clock.payload.set(usize::MAX);
    }
    fn scan_storage_bytes(&self) -> usize {
        if self.tasks.is_empty()
            && self.promises.is_empty()
            && self.cells.is_empty()
            && self.closures.is_empty()
            && !self.has_reactions()
            && !self.has_aside()
        {
            return 0;
        }
        // Every live Cell/Callable/Promise is registered exactly once by the
        // constructors below. Weak entries cover cells/closures even in cycles;
        // prune_promises removes only promises with no surviving owner (or
        // preserves unhandled rejections/adoptions). Resolver-, task-, reaction-
        // and adoption-held promises therefore remain registered too.
        //
        // Charge each node's direct payload once, plus direct task/reaction
        // values. Links to other registered nodes have zero string_bytes():
        // their payload belongs to their own entry. This is the same accounting
        // as traversing all registry roots with a visited set, without allocating
        // and hashing a temporary graph on every instruction's quota check.
        let mut bytes = 0;
        for c in self.cells.iter().filter_map(CellRef::upgrade) {
            bytes += c.borrow().string_bytes();
        }
        for c in self.closures.iter().filter_map(Weak::upgrade) {
            bytes += c.captured_bytes();
        }
        for p in &self.promises {
            bytes += p.borrow().direct_bytes();
        }
        for task in &self.tasks {
            bytes += task.registers.direct_bytes();
        }
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
        for reaction in &self.reactions {
            bytes += reaction.direct_bytes();
        }
        if self.has_aside() {
            for waiter in self.clock.waiters.borrow().iter() {
                bytes += match waiter {
                    Waiter::Task(task) => task.registers.direct_bytes(),
                    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
                    Waiter::Reaction(reaction) => reaction.direct_bytes(),
                    Waiter::Adopter(..) => 0,
                };
            }
        }
        bytes
    }
    pub fn check_storage(&self) -> Result<()> {
        let mut bytes = self.storage_bound();
        if bytes >= super::MAX_STRING_STORAGE_BYTES * 3 / 4 { bytes = self.storage_bytes(); }
        let previous_bytes = self.gc_checked_bytes.replace(bytes);
        let previous_allocations = self.gc_checked_allocations.replace(self.allocations);
        if bytes >= super::MAX_STRING_STORAGE_BYTES * 3 / 4
            && (bytes > previous_bytes || self.allocations != previous_allocations)
        {
            self.gc_requested.set(true);
        }
        // Pressure retry gating never bypasses the live-payload quota.
        if bytes > super::MAX_STRING_STORAGE_BYTES {
            Err("retained async value storage exceeds 4 MiB".into())
        } else {
            Ok(())
        }
    }
    // Managed nodes and queue ticks advance independently.
    #[cfg(test)]
    pub(super) fn counts(&self) -> (u64, u64) {
        (self.allocations, self.clock.get())
    }
    #[cfg(test)]
    pub(super) fn promise_count(&self) -> usize {
        self.promises.len() + usize::from(self.private_call.is_some())
    }

    // A parked waiter with no waiting Rc already counts as a private
    // Promise in require_promise_slot. Account separately until enqueue.
    #[inline]
    fn unqueued_private(&self) -> usize {
        usize::from(self.private_call.as_ref().is_some_and(|link|
            matches!(link.phase, PrivatePhase::Calling | PrivatePhase::Joining | PrivatePhase::Immediate(..))))
    }

    pub(super) fn start_private(&mut self, parent: &Rc<RefCell<Promise>>) -> bool {
        if self.private_call.is_some() || !self.tasks.is_empty() || self.has_reactions()
            || self.has_aside() || !matches!(&self.promises[..], [only] if Rc::ptr_eq(only, parent))
            || !matches!(&parent.borrow().state, PromiseState::Pending { .. })
        { return false; }
        // The sole registry entry has a live strong owner, so the usual
        // registration sweep would release nothing. The link itself is
        // not a managed node until an outcome has to be reified.
        self.forget_discard_proof();
        self.private_call = Some(PrivateCall {
            owner: parent.clone(), phase: PrivatePhase::Calling, parent: ParentTurn::default(),
        });
        true
    }

    // The child did not acquire a frame or run. Drop only the pending
    // private link, never reject the parent in its place.
    #[cold]
    pub(super) fn abandon_private_entry(&mut self) {
        debug_assert!(self.private_call.as_ref().is_some_and(|link|
            matches!(link.phase, PrivatePhase::Calling) && link.parent.frame.is_none()));
        self.private_call = None;
    }

    pub(super) fn offer_turn(
        &mut self, function: usize, await_pc: usize, jobs: u16,
        frame: Option<super::execution::Registers>,
    ) {
        let link = self.private_call.as_mut().unwrap();
        debug_assert!(matches!(link.phase, PrivatePhase::Calling));
        link.parent = ParentTurn { function, await_pc, jobs, taken: false, frame };
    }

    // The child reached an await whose operand is already settled. In queue
    // order it would park, its caller would park behind it, and this same
    // child would be the next job. Let it take that job in place. Every
    // limit that either registration could hit declines here, and so does an
    // order close to saturation, where equal orders fall back to positions.
    pub(super) fn take_turn(&mut self, completion: &Rc<RefCell<Promise>>) -> Option<u16> {
        if !self.calling_private(completion) || self.clock.high.get() == u32::MAX
            || self.tasks.len() + 2 > MAX_ASYNC || !self.promise_slot_guaranteed()
            || self.has_ready_microtask()
        {
            return None;
        }
        let parent = &mut self.private_call.as_mut().unwrap().parent;
        if parent.taken || parent.jobs == 0 { return None; }
        parent.taken = true;
        Some(parent.jobs)
    }

    #[cfg(test)]
    pub(super) fn withhold_turn(&mut self) {
        if let Some(link) = &mut self.private_call { link.parent.jobs = 0; }
    }

    #[inline]
    pub(super) fn turn_taken(&self) -> bool {
        self.private_call.as_ref().is_some_and(|link|
            link.parent.taken && matches!(link.phase, PrivatePhase::Calling))
    }

    // The caller parks at this point of the queue order. Release what its
    // own suspension would release and return the bytes that survive.
    pub(super) fn park_taken_parent(
        &mut self, functions: &[super::Function], prefix: &mut [Option<Value>], strings: usize,
    ) -> usize {
        let parent = &mut self.private_call.as_mut().unwrap().parent;
        let frame = match &mut parent.frame {
            Some(frame) => &mut **frame,
            None => prefix,
        };
        functions[parent.function].release_at_suspension(parent.await_pc, frame);
        if strings == 0 { 0 } else { super::execution::frame_text(frame) }
    }

    // End the loan before the caller runs again, whatever the child's status.
    pub(super) fn return_turn(&mut self) -> (bool, Option<super::execution::Registers>) {
        let parent = &mut self.private_call.as_mut().unwrap().parent;
        (parent.taken, parent.frame.take())
    }

    // A caller whose turn was taken counts as parked before it registers.
    #[inline(always)]
    pub(super) fn tasks_full(&self) -> bool {
        self.tasks.len() >= MAX_ASYNC - 1
            && self.tasks.len() + usize::from(self.turn_taken()) >= MAX_ASYNC
    }

    #[inline]
    pub(super) fn calling_private(&self, completion: &Rc<RefCell<Promise>>) -> bool {
        self.private_call.as_ref().is_some_and(|link|
            matches!(link.phase, PrivatePhase::Calling) && Rc::ptr_eq(&link.owner, completion))
    }

    pub(super) fn join_private(&mut self) {
        let link = self.private_call.as_mut().unwrap();
        debug_assert!(matches!(link.phase, PrivatePhase::Calling));
        link.phase = PrivatePhase::Joining;
    }

    #[inline]
    pub(super) fn joining_private(&self) -> bool {
        self.private_call.as_ref().is_some_and(|link|
            matches!(link.phase, PrivatePhase::Joining | PrivatePhase::Immediate(..)))
    }

    // Keep only copyable bits. A reference, rejection or adoption still
    // needs its normal owner, handled flag and registry position.
    pub(super) fn finish_immediate(&mut self, value: &Value) -> bool {
        let (kind, bits) = match value {
            Value::Null => (13, 0),
            Value::Undefined => (14, 0),
            _ => super::aot::scalar_parts(value),
        };
        if kind == 0 { return false; }
        self.finish_immediate_bits(kind, bits);
        true
    }

    pub(super) fn finish_immediate_bits(&mut self, kind: u8, bits: u64) {
        debug_assert!((1..=14).contains(&kind));
        let link = self.private_call.as_mut().unwrap();
        debug_assert!(matches!(link.phase, PrivatePhase::Calling));
        link.phase = PrivatePhase::Immediate(kind, bits);
        self.next_order(); // settle_with, without allocating a Promise
    }

    pub(super) fn consume_immediate(&mut self) -> Option<Value> {
        let PrivatePhase::Immediate(kind, bits) = self.private_call.as_ref()?.phase else { return None };
        // The callee can have enqueued work even when it never suspended.
        if self.has_ready_microtask() { return None; }
        self.private_call = None;
        self.next_order(); // register_wait on a fulfilled Promise
        self.clock.remember_idle(Checkpoint::Idle);
        Some(Self::private_value(kind, bits))
    }

    #[inline]
    pub(super) fn has_private_call(&self) -> bool {
        self.private_call.is_some()
    }

    // A verified private child and its caller can transfer exact dense
    // frames in two consecutive jobs. This is only a registration shortcut:
    // neither job may resume here. The sole Promise has a strong owner, so
    // the child's prune would remove nothing. Reserve both logical waits
    // at their normal positions and leave any other queue shape untouched.
    #[inline]
    pub(super) fn register_dense_pair(
        &mut self, completion: &Rc<RefCell<Promise>>, child: bool,
    ) -> Option<(u64, u64)> {
        let link = self.private_call.as_ref()?;
        if !Rc::ptr_eq(&link.owner, completion) || !matches!(self.promises.as_slice(),
            [only] if Rc::ptr_eq(only, completion)) || self.has_reactions() || self.has_aside()
        {
            return None;
        }
        if child {
            if !matches!(link.phase, PrivatePhase::Calling) || !self.tasks.is_empty() { return None; }
            debug_assert!(self.promise_slot_guaranteed());
            let order = self.commit_private_wait(Checkpoint::Unknown);
            Some((order, order))
        } else {
            let first = self.tasks.front()?;
            if !matches!(link.phase, PrivatePhase::Joining) || self.tasks.len() != 1
                || first.waiting.is_some() || first.ready_order == 0
                || !Rc::ptr_eq(&first.completion, completion)
                || !matches!(first.registers, SavedRegisters::Dense(..))
            {
                return None;
            }
            Some(self.register_private_parent())
        }
    }

    pub(super) fn register_private_parent(&mut self) -> (u64, u64) {
        let link = self.private_call.as_mut().unwrap();
        let ready = match link.phase {
            PrivatePhase::Joining => {
                link.phase = PrivatePhase::Waiting;
                false
            }
            PrivatePhase::Immediate(kind, bits) => {
                link.phase = PrivatePhase::Ready(kind, bits);
                true
            }
            _ => unreachable!("no private await to register"),
        };
        let order = self.next_order();
        (order, if ready { order } else { 0 })
    }

    // Complex outcomes rejoin the regular adoption and exception paths.
    // Reify at the original registry position, without a second quota,
    // prune, registration or settlement tick. This is the call's first
    // managed node, so the collector counts it here.
    pub(super) fn materialize_private(&mut self, handled: bool) -> Rc<RefCell<Promise>> {
        let link = self.private_call.take().unwrap();
        debug_assert!(Rc::ptr_eq(&link.owner, &self.promises[0]));
        let promise = Rc::new(RefCell::new(Promise {
            state: PromiseState::Pending { clock: Some(self.clock.clone()), handled }, order: 0,
        }));
        self.promises.insert(1, promise.clone());
        self.allocations = self.allocations.saturating_add(1);
        self.forget_discard_proof();
        promise
    }

    #[inline]
    pub(super) fn finishing_private(&self, completion: &Rc<RefCell<Promise>>) -> bool {
        self.private_call.as_ref().is_some_and(|link| Rc::ptr_eq(&link.owner, completion)
            && matches!(link.phase, PrivatePhase::Waiting))
    }

    // Only the child's terminal job can wake this parent. Use its actual
    // settlement time, leaving older reactions and timers in their places.
    pub(super) fn finish_job(&mut self, completion: &Rc<RefCell<Promise>>, value: Value, reject: bool) {
        if !self.finishing_private(completion) {
            settle(completion, value, reject);
            return;
        }
        let index = self.tasks.iter().position(|job| job.waiting.is_none()
            && job.ready_order == 0 && Rc::ptr_eq(&job.completion, completion))
            .expect("private child must have a parked parent");
        let (kind, bits) = match &value {
            Value::Null => (13, 0),
            Value::Undefined => (14, 0),
            _ => super::aot::scalar_parts(&value),
        };
        if !reject && kind != 0 {
            self.private_call.as_mut().unwrap().phase = PrivatePhase::Ready(kind, bits);
            self.tasks[index].ready_order = self.next_order();
        } else {
            let promise = self.materialize_private(true);
            settle(&promise, value, reject);
            self.tasks[index].waiting = Some(promise);
        }
    }

    pub(super) fn take_private_result(&mut self, task: &Task) -> Option<Value> {
        let link = self.private_call.as_ref()?;
        if !Rc::ptr_eq(&link.owner, &task.completion) { return None; }
        let PrivatePhase::Ready(kind, bits) = link.phase else { return None };
        self.private_call = None;
        self.forget_discard_proof();
        Some(Self::private_value(kind, bits))
    }

    fn private_value(kind: u8, bits: u64) -> Value {
        match kind {
            13 => Value::Null,
            14 => Value::Undefined,
            _ => restore_scalar(kind, bits),
        }
    }

    pub fn promise(&mut self) -> Result<Rc<RefCell<Promise>>> {
        self.register_promise(PromiseState::Pending {
            clock: Some(self.clock.clone()),
            handled: false,
        })
    }

    pub fn settled_promise(&mut self, value: Value, reject: bool) -> Result<Rc<RefCell<Promise>>> {
        match (reject, value) {
            // Promise.resolve and raw await preserve a Promise operand's identity.
            (false, Value::Promise(p)) => Ok(p),
            (false, value) => self.register_promise(PromiseState::fulfilled(value, false)),
            (true, value) => self.register_promise(PromiseState::Rejected {
                value,
                handled: false,
            }),
        }
    }

    #[inline(always)]
    pub(super) fn promise_slot_guaranteed(&self) -> bool {
        // At most one completion can be held outside the registry and
        // the waiter queue. Avoid reading its phase on every scalar step.
        let used = self.promises.len() + self.plain_calls + self.tasks.len();
        used < MAX_ASYNC - 1 || (used == MAX_ASYNC - 1 && self.unqueued_private() == 0)
    }

    /// An awaited plain call makes no Promise, and the interpreter can keep its
    /// Promise for a while. Close to the limit both must count the same ones.
    #[inline(always)]
    pub(super) fn has_room_for_plain_call(&self) -> bool {
        self.promises.len() + self.plain_calls + self.tasks.len() < MAX_ASYNC - 16
    }

    // Only inspect queued tasks close to the limit. Deriving the count
    // from the queue also handles cancellation, teardown and direct clears.
    fn promise_slots_taken(&self) -> bool {
        !self.promise_slot_guaranteed()
            && self.promises.len() + self.plain_calls + self.unqueued_private()
                + self.tasks.iter().filter(|t| t.waiting.is_none()).count() >= MAX_ASYNC
    }

    // A long registry can still hold settled Promises without an owner.
    #[inline]
    fn require_promise_slot(&mut self) -> Result<()> {
        if self.promise_slots_taken() && (!self.release_settled_promises() || self.promise_slots_taken()) {
            Err(full("live promise limit exceeded (65535)"))
        } else {
            Ok(())
        }
    }

    fn register_promise(&mut self, state: PromiseState) -> Result<Rc<RefCell<Promise>>> {
        self.try_register_promise(state)?.ok_or_else(|| full("out of memory for another Promise"))
    }

    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
    pub(super) fn try_input(&mut self, value: Value) -> Result<Option<Rc<RefCell<Promise>>>> {
        if let Value::Promise(p) = value { return Ok(Some(p)); }
        #[cfg(test)]
        if std::mem::take(&mut self.fail_input) { return Ok(None); }
        self.try_register_promise(PromiseState::fulfilled(value, false))
    }

    // Pay for the immutable error only at the first registry growth. Programs
    // with no Promises need no error object and no new startup allocation.
    #[cold]
    fn grow_promises(&mut self) -> bool {
        if self.promises.try_reserve(1).is_err() { return false; }
        self.clock.reservation_error.get_or_init(|| Rc::new(super::ErrorValue {
            name: "OutOfMemoryError", message: String::new(), errors: None,
        }));
        true
    }

    fn try_register_promise(&mut self, state: PromiseState) -> Result<Option<Rc<RefCell<Promise>>>> {
        let spare = self.reclaim_promises(true);
        self.require_promise_slot()?;
        if self.promises.len() == self.promises.capacity() && !self.grow_promises() {
            return Ok(None);
        }
        // Preserve the pending-then-settle order and the logical allocation
        // counter used for quota invalidation and GC, even when reusing storage.
        let order = if matches!(state, PromiseState::Pending { .. }) {
            0
        } else {
            self.next_order()
        };
        if matches!(state, PromiseState::Rejected { .. }) { self.clock.rejected.set(true); }
        self.clock.charge(&state);
        let initial = RefCell::new(Promise { state, order });
        let p = if let Some(mut spare) = spare {
            *Rc::get_mut(&mut spare).expect("exclusive pruned promise") = initial;
            spare
        } else {
            Rc::new(initial)
        };
        self.promises.push(p.clone());
        self.allocations = self.allocations.saturating_add(1);
        Ok(Some(p))
    }

    // An await registered now would follow every already runnable Promise job.
    // Timers and new host completions cannot interrupt this microtask checkpoint.
    fn idle_checkpoint(&self) -> bool {
        self.clock.checkpoint.get() != Checkpoint::Unknown
    }

    fn has_reactions(&self) -> bool {
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
        { !self.reactions.is_empty() }
        #[cfg(all(target_os = "espidf", feature = "fixed-no-reactions"))]
        { false }
    }

    fn has_ready_reaction(&self) -> bool {
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
        { self.reactions.iter().any(|r| r.ready_order != 0 || r.waiting.borrow().ready()) }
        #[cfg(all(target_os = "espidf", feature = "fixed-no-reactions"))]
        { false }
    }

    #[inline(always)]
    fn has_aside(&self) -> bool { self.clock.aside.get() != 0 }

    pub fn has_ready_microtask(&self) -> bool {
        if self.idle_checkpoint() {
            return false;
        }
        self.tasks.iter().any(|task| ready_order(task).is_some())
            || self.has_ready_reaction()
            || self.has_aside() && self.clock.waiters.borrow().has_ready()
    }

    // Called only for a fulfilled Promise or an uncharged bare value. Remember an empty
    // checkpoint only after successful consumption. A decline must not mutate
    // the registry or mark a promise handled before spilling the native frame.
    pub fn consume_ready_await(&mut self, waiting: Option<&RefCell<Promise>>) -> Result<bool> {
        #[cfg(feature = "profiling")]
        let start = Stamp::start();
        if self.has_ready_microtask() {
            #[cfg(feature = "profiling")]
            {
                self.await_profile.finish(Phase::Consume, start);
                self.await_profile.record(Outcome::ReadyJob);
            }
            return Ok(false);
        }
        if let Some(waiting) = waiting {
            self.register_wait(waiting);
        } else {
            self.private_wait::<true>()?;
        }
        self.clock.remember_idle(Checkpoint::Idle);
        #[cfg(feature = "profiling")]
        self.await_profile.finish(Phase::Consume, start);
        Ok(true)
    }

    /// A first private await can skip both the queue search and the Promise
    /// sweep when this running frame owns the sole registered completion.
    /// Its strong reference survives dead-slot and timer callback cleanup,
    /// so the next proven scalar backedge can reuse this checkpoint too.
    #[inline(always)]
    pub(super) fn consume_lone_await(&mut self, completion: &Rc<RefCell<Promise>>) -> bool {
        if !matches!(self.promises.as_slice(), [only] if Rc::ptr_eq(only, completion))
            || !self.tasks.is_empty() || self.has_reactions() || self.has_aside()
        {
            return false;
        }
        // One registered Promise and no tasks leave room for the logical wrapper.
        debug_assert!(self.promise_slot_guaranteed());
        self.consume_stable_pair::<false>();
        true
    }

    // A private child can resume with only its parent blocked on it.
    // Both completions are rooted by that task, and settling the child
    // advances this clock before the parent can run. This proves both
    // that the queue is idle and that a sweep would release nothing.
    pub(super) fn note_private_resume(&mut self, child: &Rc<RefCell<Promise>>) {
        let Some(parent) = self.tasks.front() else { return };
        if self.tasks.len() != 1 || parent.ready_order != 0 || self.has_reactions() || self.has_aside() {
            return;
        }
        match (self.promises.as_slice(), &parent.waiting) {
            ([outer, inner], Some(p)) if self.private_call.is_none() && Rc::ptr_eq(inner, child)
                && Rc::ptr_eq(outer, &parent.completion) && Rc::ptr_eq(p, child) => {}
            ([only], None) if Rc::ptr_eq(only, child) && Rc::ptr_eq(only, &parent.completion)
                && self.private_call.as_ref().is_some_and(|link|
                    Rc::ptr_eq(&link.owner, child) && matches!(link.phase, PrivatePhase::Waiting)) => {}
            _ => return,
        }
        if matches!(&child.borrow().state,
            PromiseState::Pending { clock: Some(clock), .. } if Rc::ptr_eq(clock, &self.clock))
        {
            self.clock.remember_idle(Checkpoint::Stable);
        }
    }

    #[inline(always)]
    pub(super) fn stable_checkpoint(&self) -> bool {
        self.clock.checkpoint.get() == Checkpoint::Stable
    }

    /// Do not scan or prune on a speculative repeat. Counting all tasks
    /// conservatively covers both the task limit and the promise slot.
    #[inline(always)]
    pub(super) fn repeat_ready(&self) -> bool {
        self.stable_checkpoint() && self.promise_slot_guaranteed()
    }

    /// Commit only after repeat_ready() or the equivalent exact slot check.
    #[inline(always)]
    pub(super) fn consume_stable_repeat(&mut self) {
        debug_assert!(self.stable_checkpoint() && !self.promise_slots_taken());
        self.consume_stable_pair::<true>();
    }

    #[inline(always)]
    fn consume_stable_pair<const REPEAT: bool>(&mut self) {
        #[cfg(feature = "profiling")]
        let start = Stamp::start();
        // On a 32-bit core avoid a software saturating u64 add on every
        // ready wait. The ordinary path handles a carry and an order that
        // could equal the idle sentinel.
        if !cfg!(any(target_pointer_width = "32", test))
            || !self.clock.try_private_pair::<REPEAT>()
        {
            self.advance_stable_pair_wide();
        }
        #[cfg(feature = "profiling")]
        self.await_profile.finish(Phase::Consume, start);
    }

    #[cfg_attr(target_pointer_width = "32", cold)]
    #[cfg_attr(target_pointer_width = "32", inline(never))]
    #[cfg_attr(target_pointer_width = "64", inline)]
    fn advance_stable_pair_wide(&mut self) {
        self.commit_private_wait(Checkpoint::Stable);
    }

    // Only the same verified pure continuation can repeat this operation.
    // A previous prune must have released nothing: dropping a late entry
    // can make an earlier one collectible on the following pass.
    pub fn consume_repeated_discard(&mut self) -> Result<bool> {
        if self.stable_checkpoint() {
            self.require_promise_slot()?;
            self.consume_stable_repeat();
            // Reused a sweep, but the direct entry declined and this job
            // still has to perform the general continuation checks.
            #[cfg(feature = "profiling")]
            self.await_profile.record(Outcome::RepeatGeneral);
            return Ok(true);
        }
        let consumed = self.consume_scalar_transition()?;
        #[cfg(feature = "profiling")]
        if consumed {
            self.await_profile.record(Outcome::RepeatGeneral);
        }
        Ok(consumed)
    }

    pub(super) fn consume_scalar_transition(&mut self) -> Result<bool> {
        let consumed = self.consume_ready_await(None)?;
        // consume_ready_await only certified Idle for a non-sentinel order.
        if consumed && self.clean && self.idle_checkpoint() {
            self.clock.checkpoint.set(Checkpoint::Stable);
        }
        Ok(consumed)
    }

    pub fn forget_discard_proof(&mut self) {
        if self.stable_checkpoint() {
            self.clock.checkpoint.set(Checkpoint::Idle);
        }
    }

    // A bare operand needs no externally visible Promise or separate payload.
    // Still release unreachable roots and count its settlement and wait.
    #[inline]
    pub fn register_private_wait(&mut self) -> Result<u64> {
        // A nested child's first suspension must enqueue a real job. With
        // no tasks and one externally held Promise, a registry sweep cannot
        // drop anything and even an unqueued parent leaves room. Publish
        // Unknown, never Stable, so the queue sees the newly ready child.
        if self.tasks.is_empty()
            && matches!(self.promises.as_slice(), [p] if Rc::strong_count(p) > 1)
        {
            return Ok(self.commit_private_wait(Checkpoint::Unknown));
        }
        self.private_wait::<false>()
    }

    fn private_wait<const INLINE: bool>(&mut self) -> Result<u64> {
        #[cfg(feature = "profiling")]
        let start = INLINE.then(Stamp::start);
        self.prune_promises();
        #[cfg(feature = "profiling")]
        if let Some(start) = start {
            self.await_profile.finish(Phase::Prune, start);
        }
        self.advance_private_wait()
    }

    fn advance_private_wait(&mut self) -> Result<u64> {
        self.require_promise_slot()?;
        Ok(self.commit_private_wait(Checkpoint::Unknown))
    }

    #[inline(always)]
    fn commit_private_wait(&mut self, proof: Checkpoint) -> u64 {
        let registered = self.clock.get().saturating_add(2);
        self.clock.publish(registered, if registered == u64::MAX { Checkpoint::Unknown } else { proof });
        registered
    }

    pub fn register_wait(&self, waiting: &RefCell<Promise>) -> (u64, u64) {
        let mut promise = waiting.borrow_mut();
        promise.mark_handled();
        let registered = self.next_order();
        (registered, if promise.ready() { registered } else { 0 })
    }
    pub fn callable(&mut self, c: Callable) -> Result<Value> {
        if !self.closures.reserve() {
            return Err(full("out of memory for another callback"));
        }
        if self.closures.len() >= MAX_ASYNC {
            self.release_settled_promises();
            self.closures.clean();
            if self.closures.len() >= MAX_ASYNC {
                return Err(full("live callback limit exceeded (65535)"));
            }
        }
        self.clock.grow(c.captured_bytes());
        let c = Rc::new(c);
        self.closures.push(Rc::downgrade(&c));
        self.allocations = self.allocations.saturating_add(1);
        Ok(Value::Callable(c))
    }
    pub fn cell(&mut self, value: Value) -> Result<Value> {
        if !self.cells.reserve() {
            return Err(full("out of memory for another captured variable"));
        }
        if self.cells.len() >= MAX_ASYNC {
            self.release_settled_promises();
            self.cells.clean();
            if self.cells.len() >= MAX_ASYNC {
                return Err(full("live captured variable limit exceeded (65535)"));
            }
        }
        self.clock.grow(value.string_bytes());
        let c = CellRef::new(value);
        self.cells.push(CellRef::downgrade(&c));
        self.allocations = self.allocations.saturating_add(1);
        Ok(Value::Cell(c))
    }
    // Teardown only, after clearing every registered promise.
    pub fn clear_jobs(&mut self) {
        self.private_call = None;
        self.clock.waiters.borrow_mut().clear();
        self.clock.aside.set(0);
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-timer-jobs")))]
        self.timers.clear();
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
        self.reactions.clear();
    }
}

#[cfg(all(target_os = "espidf", feature = "fixed-no-timer-jobs"))]
impl Scheduler {
    pub fn frames_requested(&self) -> bool { false }
    pub fn next_deadline(&self) -> Option<Instant> { None }
    pub fn frame_pending(&self) -> bool { false }
    pub fn begin_frame(&mut self, _time_ms: f64) -> bool { false }
    pub fn ready(&self) -> bool { self.has_ready_microtask() }
    pub fn pending(&self) -> bool { self.has_ready_microtask() }
    pub fn take_timer(&mut self, _ran_timer: &mut bool) -> Option<(Value, Option<Value>)> { None }
}

#[cfg(not(all(target_os = "espidf", feature = "fixed-no-timer-jobs")))]
impl Scheduler {
    pub fn frames_requested(&self) -> bool { self.timers.frames_requested() }
    pub fn next_deadline(&self) -> Option<Instant> { self.timers.next_deadline() }
    pub fn frame_pending(&self) -> bool { self.timers.frame_pending() }
    /// Make every frame callback requested so far due, with the frame's time.
    pub fn begin_frame(&mut self, time_ms: f64) -> bool {
        self.frame_time = time_ms;
        self.timers.begin_frame()
    }
    pub fn ready(&self) -> bool {
        self.has_ready_microtask() || self.timers.frame_pending()
            || self.timers.next_deadline().is_some_and(|deadline| deadline <= Instant::now())
    }
    pub fn pending(&self) -> bool {
        // Frames come only from a display host; waiting for one does not
        // keep a headless host alive.
        self.has_ready_microtask() || self.timers.frame_pending() || self.timers.next_deadline().is_some()
    }
    // Drain a frame in request order, separated by microtask checkpoints.
    // Only one non-frame timeout starts a new task in each poll.
    pub fn take_timer(&mut self, ran_timer: &mut bool) -> Option<(Value, Option<Value>)> {
        if let Some(callback) = self.timers.take_frame() {
            return Some((callback, Some(Value::Number(self.frame_time))));
        }
        if std::mem::replace(ran_timer, true) { return None; }
        self.timers.take().map(|callback| (callback, None))
    }
}

impl Scheduler {
    #[cfg(test)]
    pub fn adoption_job(&self) -> Option<(u64, u64)> {
        self.clock.waiters.borrow().first().filter(|(job, _)| *job == Job::Adopt).map(|(_, key)| key)
    }

    /// Takes the next waiter that is in no queue.
    #[inline(never)]
    pub(super) fn take_aside(&self) -> Option<Waiter> {
        let mut waiters = self.clock.waiters.borrow_mut();
        let waiter = waiters.pop();
        self.clock.update_waiters(&waiters);
        waiter
    }

    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
    // Run only the selected forwarding job. A missing handler invokes no
    // application code and cannot add payload besides the copied settlement.
    pub fn forward_without_callback(&self, reaction: &Reaction) -> bool {
        let source = reaction.waiting.borrow();
        let (callback, completion) = match &reaction.action {
            ReactionAction::Then { fulfilled, rejected, completion } => (
                if matches!(source.state, PromiseState::Rejected { .. }) { rejected } else { fulfilled },
                completion,
            ),
            ReactionAction::Finally { callback, completion } => (callback, completion),
            _ => return false,
        };
        if matches!(callback, Value::Callable(_)) || !source.ready()
            || matches!(source.state, PromiseState::Fulfilled { value: Value::Promise(_), .. })
        {
            return false;
        }
        forward_settlement(completion, &source);
        true
    }

    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
    #[cfg(test)]
    pub fn reaction(&mut self, waiting: Rc<RefCell<Promise>>, action: ReactionAction) -> Result<()> {
        if self.try_reaction(waiting, action)? { Ok(()) } else { Err(full("reaction allocation failed")) }
    }

    /// False leaves the caller's existing completion available for rejection.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
    pub fn try_reaction(
        &mut self,
        waiting: Rc<RefCell<Promise>>,
        action: ReactionAction,
    ) -> Result<bool> {
        if self.reaction_count() >= MAX_ASYNC {
            return Err(full("pending Promise reaction limit exceeded (65535)"));
        }
        let (registered_order, ready_order) = self.register_wait(&waiting);
        let promise = waiting.clone();
        let reaction = Reaction {
            waiting,
            registered_order,
            ready_order,
            action,
        };
        let bytes = reaction.direct_bytes();
        // A winner may detach blocked siblings. Keep them out of the queue
        // whose indices the current Microtasks cursor has already cached.
        if ready_order == 0 && (self.reactions.len() >= SHORT ||
            matches!(&reaction.action, ReactionAction::Collect { group, .. } if matches!(group.borrow().kind, 2 | 3 | 5))) {
            if !self.clock.try_wait_for(Some(&promise), Waiter::Reaction(reaction)) {
                return Ok(false);
            }
        } else {
            #[cfg(test)]
            if std::mem::take(&mut self.fail_reaction) { return Ok(false); }
            if self.reactions.try_reserve(1).is_err() { return Ok(false); }
            self.reactions.push_back(reaction);
        }
        self.clock.grow(bytes);
        Ok(true)
    }

    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
    pub fn reaction_count(&self) -> usize {
        self.reactions.len() + if self.has_aside() { self.clock.waiters.borrow().reactions } else { 0 }
    }
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
    #[cold]
    pub(super) fn rollback_group(&mut self, group: &Rc<RefCell<Aggregate>>, start: usize) {
        // Registration runs synchronously. Only this group's entries can
        // follow start, including the short queue's pending inputs.
        self.reactions.truncate(start);
        if group.borrow().kind == 4 && self.has_aside() {
            let mut waiters = self.clock.waiters.borrow_mut();
            waiters.rollback(group);
            self.clock.update_waiters(&waiters);
        }
        self.finish_group(group);
        self.reject_reservation(&group.borrow().completion);
    }

    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
    pub fn finish_group(&self, group: &Rc<RefCell<Aggregate>>) {
        let links = {
            let mut group = group.borrow_mut();
            group.values = Value::Undefined;
            std::mem::take(&mut group.blocked)
        };
        if links.is_empty() { return; }
        let mut waiters = self.clock.waiters.borrow_mut();
        waiters.detach(group, links);
        self.clock.update_waiters(&waiters);
    }
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
    #[cfg(test)]
    pub fn reaction_job(&self) -> Option<(usize, (u64, u64))> {
        ReadyRun::default().pick(&self.reactions, reaction_order)
    }
    pub fn run_adoption(&mut self) -> Result<()> {
        let Some(Waiter::Adopter(promise, _)) = self.take_aside() else {
            return Err(full("out of memory for another waiting job"));
        };
        let (next, forwarding, handled) = match &promise.borrow().state {
            PromiseState::Adopt {
                next,
                forwarding,
                handled,
            } => (next.clone(), *forwarding, *handled),
            _ => return Ok(()),
        };
        let order = self.next_order();
        if !forwarding {
            next.borrow_mut().mark_handled();
            if let PromiseState::Adopt { forwarding, .. } = &mut promise.borrow_mut().state { *forwarding = true; }
            let waiter = Waiter::Adopter(promise.clone(), order);
            let ready = next.borrow().ready();
            if self.clock.try_wait_for((!ready).then_some(&*next), waiter) {
                return Ok(());
            }
        }
        // The adopted payload belongs to the source, but observation
        // belongs to the adopting Promise. A failed link is terminal too.
        let state = if forwarding {
            let mut state = next.borrow().state.clone();
            state.set_handled(handled);
            state
        } else {
            self.clock.reservation_failure(handled)
        };
        if matches!(state, PromiseState::Rejected { handled: false, .. }) { self.clock.rejected.set(true); }
        self.clock.charge(&state);
        let mut promise = promise.borrow_mut();
        promise.state = state;
        let chain = std::mem::replace(&mut promise.order, order) as u32;
        if chain != 0 { self.clock.wake(chain); }
        Ok(())
    }
    // A checkpoint may be the last one for a long time, so it sweeps more.
    pub fn rejected(&mut self) -> Option<Value> {
        self.swept_for += 7 * SHARE;
        self.prune_promises();
        if !self.clock.rejected.get() { return None; }
        for p in &self.promises {
            let promise = p.borrow();
            if let PromiseState::Rejected {
                value,
                handled: false,
            } = &promise.state
            {
                let reason = value.clone();
                drop(promise);
                p.borrow_mut().mark_handled();
                return Some(reason);
            }
        }
        self.clock.rejected.set(false);
        None
    }
}
pub(super) fn settlement(p: &Rc<RefCell<Promise>>) -> Settlement {
    match &p.borrow().state {
        PromiseState::Pending { .. } | PromiseState::Adopt { .. } => Settlement::Pending,
        PromiseState::Number { value, .. } => Settlement::Fulfilled(Value::Number(*value)),
        PromiseState::Bool { value, .. } => Settlement::Fulfilled(Value::Bool(*value)),
        PromiseState::Primitive { value, .. } => Settlement::Fulfilled(Value::primitive(*value)),
        PromiseState::Empty { null, .. } => Settlement::Fulfilled(if *null { Value::Null } else { Value::Undefined }),
        PromiseState::String { value, .. } => Settlement::Fulfilled(Value::String(value.clone())),
        PromiseState::Buffer { value, .. } => Settlement::Fulfilled(Value::Buffer(value.clone())),
        PromiseState::Array { value, .. } => Settlement::Fulfilled(Value::Array(value.clone())),
        PromiseState::Object { value, .. } => Settlement::Fulfilled(Value::Object(value.clone())),
        PromiseState::Fulfilled { value, .. } => Settlement::Fulfilled(value.clone()),
        PromiseState::Rejected { value, .. } => Settlement::Rejected(value.clone()),
    }
}
// Every fulfillment, including a value produced by a typed adapter, must
// advance the same queue clock and inherit this promise's observation bit.
fn settle_with(
    p: &Rc<RefCell<Promise>>,
    state: impl FnOnce(&QueueClock, bool) -> PromiseState,
) {
    let pending = p.borrow();
    let PromiseState::Pending {
        clock: Some(clock),
        handled,
    } = &pending.state
    else {
        return;
    };
    let state = state(clock, *handled);
    if matches!(state, PromiseState::Rejected { handled: false, .. }) { clock.rejected.set(true); }
    clock.charge(&state);
    let order = clock.get().saturating_add(1);
    clock.set(order);
    // Its waiters stay with a Promise that follows another one.
    let chain = if matches!(state, PromiseState::Adopt { .. }) { None } else { Some(pending.order as u32) };
    if let Some(chain @ 1..) = chain { clock.wake(chain); }
    drop(pending);
    let mut promise = p.borrow_mut();
    if chain.is_some() { promise.order = order; }
    promise.state = state;
}

// Escaping async calls also use this path in images without reactions.
fn scalar_fulfillment(result: super::aot::RawScalar, handled: bool) -> PromiseState {
    // invoke_raw_scalar_kernel checked both the tag and the canonical bits.
    match result.tag {
        11 => PromiseState::Number { value: f64::from_bits(result.bits), handled },
        12 => PromiseState::Bool { value: result.bits != 0, handled },
        _ => PromiseState::Primitive {
            value: super::primitives::Primitive { kind: result.tag as u8, bits: result.bits },
            handled,
        },
    }
}

pub(super) fn settle_scalar(p: &Rc<RefCell<Promise>>, result: super::aot::RawScalar) {
    settle_with(p, |_, handled| scalar_fulfillment(result, handled));
}

#[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
impl Scheduler {
    pub(super) fn settled_scalar(&mut self, result: super::aot::RawScalar) -> Result<Rc<RefCell<Promise>>> {
        self.register_promise(scalar_fulfillment(result, false))
    }
}

// Pass-through reactions copy only the settled payload. Each Promise
// keeps its own handled flag and its own queue position.
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
pub(super) fn forward_settlement(completion: &Rc<RefCell<Promise>>, source: &Promise) {
    debug_assert!(source.ready());
    settle_with(completion, |_, handled| {
        let mut state = source.state.clone();
        state.set_handled(handled);
        state
    });
}

pub(super) fn adopt(p: &Rc<RefCell<Promise>>, next: Rc<RefCell<Promise>>) {
    settle_with(p, |clock, handled| {
        if Rc::ptr_eq(p, &next) {
            PromiseState::Rejected {
                value: Value::Error(Rc::new(super::ErrorValue {
                    name: "TypeError",
                    message: "Promise cannot resolve to itself".into(),
                    errors: None,
                })),
                handled,
            }
        } else {
            let waiter = Waiter::Adopter(p.clone(), clock.get().saturating_add(1));
            if !clock.try_wait_for(None, waiter) {
                // The forwarding job will never run to observe this source.
                next.borrow_mut().mark_handled();
                return clock.reservation_failure(handled);
            }
            PromiseState::Adopt {
                next,
                forwarding: false,
                handled,
            }
        }
    });
}

pub(super) fn settle(p: &Rc<RefCell<Promise>>, value: Value, reject: bool) {
    if reject {
        settle_with(p, |_, handled| PromiseState::Rejected { value, handled });
    } else if let Value::Promise(next) = value {
        adopt(p, next);
    } else {
        settle_with(p, |_, handled| PromiseState::fulfilled(value, handled));
    }
}
impl Drop for Scheduler {
    fn drop(&mut self) {
        // Root every live cell before severing captures, so cleanup of a deep
        // captured-cell chain does not recursively cascade through its owners.
        let cells: Vec<_> = self.cells.iter().filter_map(CellRef::upgrade).collect();
        for cell in &cells {
            *cell.borrow_mut() = Value::Null;
        }
        for p in &self.promises {
            p.borrow_mut().clear();
        }
        self.tasks.clear();
        self.clear_jobs();
    }
}

pub(super) fn adoption_order(promise: &Promise, order: u64) -> Option<(u64, u64)> {
    // A collection or the teardown can have cleared the Promise.
    let PromiseState::Adopt { next, forwarding, .. } = &promise.state else { return Some((order, order)) };
    if !forwarding { return Some((order, order)); }
    let next = next.borrow();
    next.ready().then_some((order.max(next.order), order))
}

/// One checkpoint-local FIFO for the ready jobs of both queues. Each
/// two-bit tag selects the next element of a proven run. Payloads stay
/// in their typed owner queues; no extra Rc, heap allocation or per-job
/// index is needed. The cursor is discarded at the end of the turn.
#[derive(Default)]
pub(super) struct Microtasks {
    tasks: ReadyRun,
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
    reactions: ReadyRun,
    bits: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Job {
    // The index in the queue, or `waiters::ASIDE`.
    Resume(usize),
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
    Reaction(usize),
    Adopt,
    LostWaiter,
}

type Candidate = (usize, (u64, u64));

impl Microtasks {
    const RESUME: u32 = 1;
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
    const REACTION: u32 = 2;

    // Equal keys, including a saturated clock, preserve the original
    // task-before-reaction order.
    #[inline]
    fn earliest(task: Option<Candidate>, reaction: Option<Candidate>) -> Option<Job> {
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
        if let Some((i, key)) = reaction {
            if task.is_none_or(|(_, t)| key < t) { return Some(Job::Reaction(i)); }
        }
        let _ = reaction;
        task.map(|(i, _)| Job::Resume(i))
    }

    #[inline]
    pub fn take(&mut self, owner: &Scheduler) -> Option<Job> {
        if self.bits != 0 {
            // A callback can lose a waiter even in a previously proven run.
            if owner.clock.aside.get() == u32::MAX { return Some(Job::LostWaiter); }
            return Some(self.front());
        }
        // The last job in a reaction chain needs no merge or order
        // comparison. A cached run is already ordered against newer
        // settlements, including those appended while draining it.
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
        if owner.tasks.is_empty() && !owner.reactions.is_empty() && !owner.has_aside() {
            if self.reactions.remaining != 0 {
                return Some(Job::Reaction(self.reactions.pop()));
            }
            if owner.reactions.len() == 1 {
                let r = &owner.reactions[0];
                return (r.ready_order != 0 || r.waiting.borrow().ready()).then_some(Job::Reaction(0));
            }
        }
        // Sole owners need no cursor, merge or registry scan. An
        // existing run still needs to be consumed before this path.
        if self.tasks.remaining == 0 && owner.tasks.len() <= 2
            && !owner.has_reactions() && !owner.has_aside()
        {
            let first = owner.tasks.front()?;
            // The most common nested suspension queues a ready
            // child followed by its blocked caller. Neither a run
            // nor a merge is needed for one eligible job.
            let Some(second) = owner.tasks.get(1) else {
                return ready_order(first).map(|_| Job::Resume(0));
            };
            if second.ready_order == 0 && second.waiting.is_none() {
                return ready_order(first).map(|_| Job::Resume(0));
            }
            if first.ready_order == 0 && first.waiting.is_none() {
                return ready_order(second).map(|_| Job::Resume(1));
            }
        }
        self.select(owner)
    }

    #[inline(never)]
    fn select(&mut self, owner: &Scheduler) -> Option<Job> {
        // Both single-queue shortcuts above already require an empty aside.
        // Report failure before advancing a cached cursor or consuming a job.
        if owner.clock.aside.get() == u32::MAX { return Some(Job::LostWaiter); }
        // Settlements and new waits always sort after cached unsaturated jobs.
        let mut task = self.tasks.pick(&owner.tasks, ready_order);
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
        let mut reaction = self.reactions.pick(&owner.reactions, reaction_order);
        #[cfg(all(target_os = "espidf", feature = "fixed-no-reactions"))]
        let reaction = None;
        let aside = if owner.has_aside() { owner.clock.waiters.borrow().first() } else { None };
        if let Some((job, key)) = aside {
            if [task, reaction].iter().flatten().all(|(_, queued)| key < *queued) { return Some(job); }
        }
        let first = Self::earliest(task, reaction)?;

        // Homogeneous runs fit in a single repeated bit pattern. No
        // second walk to reread all the already-proven order keys. A waiter
        // outside of the queues can stand between any two of these jobs.
        match first {
            Job::Resume(_) if reaction.is_none() || aside.is_some() =>
                return Some(self.batch(first, Self::RESUME, self.tasks.remaining, aside.is_some())),
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
            Job::Reaction(_) if task.is_none() || aside.is_some() =>
                return Some(self.batch(first, Self::REACTION, self.reactions.remaining, aside.is_some())),
            _ => {}
        }
        let mut ti = self.tasks.start as usize;
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
        let mut ri = self.reactions.start as usize;
        let mut winner = first;
        for shift in (0..32).step_by(2) {
            // Stop on exhaustion of any selected run. Its unexamined
            // tail might win before another source's next element.
            match winner {
                Job::Resume(_) => {
                    if self.tasks.remaining == 0 { break; }
                    self.bits |= Self::RESUME << shift;
                    if ti == self.tasks.last() { break; }
                    ti += 1;
                    task = ready_order(&owner.tasks[ti]).map(|key| (ti, key));
                }
                #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
                Job::Reaction(_) => {
                    if self.reactions.remaining == 0 { break; }
                    self.bits |= Self::REACTION << shift;
                    if ri == self.reactions.last() { break; }
                    ri += 1;
                    reaction = reaction_order(&owner.reactions[ri]).map(|key| (ri, key));
                }
                Job::Adopt | Job::LostWaiter => unreachable!(),
            }
            winner = Self::earliest(task, reaction).unwrap();
        }
        if self.bits == 0 { Some(first) } else { Some(self.front()) }
    }

    #[inline]
    fn batch(&mut self, first: Job, kind: u32, count: u16, alone: bool) -> Job {
        if count == 0 { return first; }
        let count = count.min(if alone { 1 } else { 16 });
        self.bits = (kind * 0x5555_5555) & (u32::MAX >> (32 - 2 * count));
        self.front()
    }

    #[inline]
    fn front(&mut self) -> Job {
        let kind = self.bits & 3;
        self.bits >>= 2;
        match kind {
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
            Self::REACTION => Job::Reaction(self.reactions.pop()),
            _ => Job::Resume(self.tasks.pop()),
        }
    }
}

// Each typed queue has at most MAX_ASYNC elements. A blocked prefix can stay
// in place while a later run drains. New settlements cannot jump ahead of any
// remaining unsaturated key.
const _: () = assert!(MAX_ASYNC <= u16::MAX as usize);
#[derive(Default)]
struct ReadyRun {
    start: u16,
    remaining: u16,
}

impl ReadyRun {
    fn pick<T>(&mut self, queue: &VecDeque<T>, order: impl Fn(&T) -> Option<(u64, u64)>)
        -> Option<Candidate>
    {
        if self.remaining != 0 || queue.len() <= 1 {
            let i = if self.remaining != 0 { self.start as usize } else { 0 };
            return order(queue.get(i)?).map(|key| (i, key));
        }
        self.scan(queue, order)
    }

    // The run starts at the earliest job and ends before the first one that
    // has an earlier job somewhere else in the queue.
    fn scan<T>(&mut self, queue: &VecDeque<T>, order: impl Fn(&T) -> Option<(u64, u64)>) -> Option<Candidate> {
        const NEVER: (u64, u64) = (u64::MAX, 0);
        let (mut first, mut last, mut outside) = (None, NEVER, NEVER);
        for (i, job) in queue.iter().enumerate() {
            let Some(key) = order(job) else { continue };
            match first {
                Some((_, start)) if key >= start => {
                    if self.start as usize + self.remaining as usize == i && key >= last && key < NEVER {
                        self.remaining += 1;
                        last = key;
                    } else {
                        outside = outside.min(key);
                    }
                    continue;
                }
                Some((_, start)) => outside = outside.min(start),
                None => {}
            }
            first = Some((i, key));
            last = key;
            self.start = i as u16;
            self.remaining = u16::from(key < NEVER);
        }
        if outside < last && self.remaining != 0 {
            let start = self.start as usize;
            self.remaining = queue.range(start..start + self.remaining as usize)
                .take_while(|job| order(job).is_some_and(|key| key < outside)).count() as u16;
        }
        first
    }

    #[inline]
    fn last(&self) -> usize {
        self.start as usize + self.remaining as usize - 1
    }

    #[inline]
    fn pop(&mut self) -> usize {
        // Removing the chosen task/reaction shifts its successor left.
        self.remaining -= 1;
        self.start as usize
    }
}

#[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
pub(super) fn reaction_order(reaction: &Reaction) -> Option<(u64, u64)> {
    if reaction.ready_order != 0 {
        return Some((reaction.ready_order, reaction.registered_order));
    }
    let promise = reaction.waiting.borrow();
    promise.ready().then_some((promise.order, reaction.registered_order))
}

pub(super) fn ready_order(task: &Task) -> Option<(u64, u64)> {
    if task.ready_order != 0 {
        return Some((task.ready_order, task.registered_order));
    }
    let promise = task.waiting.as_ref()?.borrow();
    promise.ready().then_some((promise.order, task.registered_order))
}
// uVM async scheduler regression tests.
#[cfg(test)]
mod tests {
    use super::*;
    use crate::waiters::ASIDE;

    #[test]
    fn ready_prefix_matches_stable_selection_under_appends_and_out_of_order_settlements() {
        let mut run = ReadyRun::default();
        let mut queue = VecDeque::new();
        for i in 1..=32u64 {
            queue.push_back((i <= 12).then_some((i, i)));
        }
        for step in 0..64u64 {
            if step == 4 {
                queue[22] = Some((40, 27));
                queue[17] = Some((41, 22));
            }
            if step < 12 { queue.push_back(Some((50 + step, 50 + step))); }
            if step == 16 {
                for (i, key) in queue.iter_mut().enumerate() {
                    if key.is_none() { *key = Some((80, i as u64)); }
                }
            }
            if step == 47 { queue.extend([Some((u64::MAX, 7)), Some((u64::MAX, 2))]); }
            let expected = queue.iter().enumerate().filter_map(|(i, x)| x.map(|key| (i, key)))
                .min_by_key(|(_, key)| *key);
            let selected = run.pick(&queue, |job| *job);
            assert_eq!(selected, expected);
            // Losing to an adoption or reaction cannot advance this cursor.
            assert_eq!(run.pick(&queue, |job| *job), expected);
            if let Some((index, _)) = selected {
                queue.remove(index);
                if run.remaining != 0 { assert_eq!(run.pop(), index); }
            }
        }
        assert!(queue.is_empty());
    }



    #[test]
    fn async_child_inline_state_preserves_full_bits_and_uses_verified_live_slots() {
        use crate::aot::{scalar_parts, SuspendMask};
        let mut slots = vec![Some(Value::String("dead".into())); 32];
        let rows = [
            SuspendMask { pc: 3, first: 0, dead: u32::MAX },
            SuspendMask { pc: 4, first: 0, dead: 1 }, // later suspension must be ignored
        ];
        let empty = SavedRegisters::inline_child(&slots, &rows, 3, None).unwrap();
        assert_eq!(empty.restore().unwrap(), vec![None; 32]);
        for value in [
            Value::Number(-0.0), Value::Number(f64::from_bits(0x7ff8_0000_0000_1234)),
            restore_scalar(8, u64::MAX), restore_scalar(9, 0x8000_0000), Value::Bool(true),
        ] {
            let bits = scalar_parts(&value);
            slots[7] = Some(value);
            let saved = SavedRegisters::inline_child(&slots, &rows, 3, Some((31, 7))).unwrap();
            assert_eq!(saved.direct_bytes(), 0);
            assert_eq!(saved.ordinary_values().count(), 0);
            saved.visit_values::<()>(&mut |_| panic!("scalar traced as a root")).unwrap();
            let mut spare = Vec::with_capacity(32);
            let ptr = spare.as_ptr();
            let (mut restored, bytes) = saved.resume_into(&mut [], &mut spare).unwrap();
            assert_eq!((restored.as_ptr(), bytes, restored.len()), (ptr, 0, 32));
            assert_eq!(scalar_parts(&restored[31].take().unwrap()), bits);
            assert!(restored.iter().all(Option::is_none));
        }
        // Two disjoint words, including live register 31 and a shifted mask.
        let rows = [SuspendMask { pc: 2, first: 1, dead: 0x3fff_ffff }];
        slots[0] = Some(restore_scalar(6, 0xffff_fffe));
        slots[31] = Some(restore_scalar(9, 0x7fc0_1234));
        let saved = SavedRegisters::inline_child(&slots, &rows, 2, None).unwrap();
        let restored = saved.restore().unwrap();
        for index in [0, 31] {
            assert_eq!(scalar_parts(restored[index].as_ref().unwrap()), scalar_parts(slots[index].as_ref().unwrap()));
        }
        slots[0] = Some(restore_scalar(8, u64::MAX));
        assert!(SavedRegisters::inline_child(&slots, &rows, 2, None).is_none());
        slots[0] = Some(Value::String("catch reads this".into()));
        assert!(SavedRegisters::inline_child(&slots, &rows, 2, None).is_none());
        assert!(SavedRegisters::inline_child(&slots, &[], 2, None).is_none());
        assert!(SavedRegisters::inline_child(&[None, None, None], &[], 2, None).is_none());
        assert!(SavedRegisters::inline_child(&vec![None; 33], &[], 2, None).is_none());
    }

    #[test]
    fn async_child_private_ready_inline_and_dense_declines_preserve_every_slot() {
        let mut slots = vec![None; 256];
        let nan = 0xfff8_0000_0000_1234;
        slots[255] = Some(Value::Number(f64::from_bits(nan)));
        let single = SavedRegisters::pack_ready(&mut slots, 0, true).unwrap();
        assert!(matches!(single, SavedRegisters::Single { index: 255, .. }));
        let restored = single.restore().unwrap();
        assert!(matches!(restored[255], Some(Value::Number(x)) if x.to_bits() == nan));
        assert!(restored[..255].iter().all(Option::is_none));
        slots[255] = Some(Value::String("resident".into()));
        // An owned ready frame has no reason to copy this owner out.
        assert!(SavedRegisters::pack_ready(&mut slots, 8, true).is_none());
        for i in 0..8 { slots[i] = Some(Value::Bool(i % 2 == 0)); }
        let before = slots.clone();
        assert!(SavedRegisters::pack_ready(&mut slots, 8, false).is_none());
        assert_eq!(slots, before);
        assert!(SavedRegisters::pack_ready(&mut slots[..8], 0, false).is_none());
        assert_eq!(slots, before);
        slots[7] = None;
        let saved = SavedRegisters::pack_ready(&mut slots, 8, false).unwrap();
        assert_eq!(saved.direct_bytes(), 8);
        let (restored, bytes) = saved.resume(&mut [(255, Value::Undefined)]).unwrap();
        assert_eq!(bytes, 0);
        assert_eq!(restored[255], Some(Value::Undefined));
        assert_eq!(restored[..7], before[..7]);
        assert!(restored[7..255].iter().all(Option::is_none));
    }

    #[test]
    fn async_child_suffix_packs_wide_words_and_moves_live_owners_once() {
        let mut slots = vec![None; 256];
        let bits = 0xfff8_1234_5678_9abcu64;
        slots[255] = Some(restore_scalar(8, bits));
        let single = SavedRegisters::pack_child(&mut slots, 0).unwrap();
        assert!(matches!(single, SavedRegisters::Single { index: 255, .. }));
        assert_eq!(single.restore().unwrap(), slots);
        let mut scheduler = Scheduler::default();
        let root = scheduler.promise().unwrap();
        let owners = Rc::strong_count(&root);
        slots[39] = Some(Value::String("kept".into()));
        slots[56] = Some(Value::Promise(root.clone()));
        slots[57] = Some(Value::Promise(root.clone()));
        let saved = SavedRegisters::pack_child(&mut slots, 4).unwrap();
        assert_eq!(saved.direct_bytes(), 4);
        assert!(matches!(saved, SavedRegisters::Sparse { .. }));
        assert!(slots[39].is_none() && slots[56].is_none() && slots[57].is_none());
        assert_eq!(Rc::strong_count(&root), owners + 2);
        let (frame, bytes) = saved.resume(&mut [(39, Value::Bool(false))]).unwrap();
        assert_eq!(bytes, 0);
        assert_eq!(frame[255], Some(restore_scalar(8, bits)));
        for index in [56, 57] {
            assert!(matches!(&frame[index], Some(Value::Promise(p)) if Rc::ptr_eq(p, &root)));
        }
        drop(frame);
        assert_eq!(Rc::strong_count(&root), owners);
        let mut dense = vec![Some(Value::String("x".into())); 16];
        assert!(SavedRegisters::pack_child(&mut dense, 16).is_none());
        assert!(dense.iter().all(Option::is_some));
    }

    #[test]
    fn async_child_inline_state_keeps_holes_and_both_await_outcomes() {
        let slots = [Some(Value::Null), Some(Value::Undefined)];
        for dst in [0, 1] {
            let saved = SavedRegisters::inline_child(&slots, &[], 0, None).unwrap();
            let (restored, bytes) = saved.resume(&mut [(dst, Value::String("ok".into()))]).unwrap();
            assert_eq!(bytes, 2);
            assert_eq!(restored[1 - dst], slots[1 - dst]);
            assert_eq!(restored[dst], Some(Value::String("ok".into())));
        }
        let saved = SavedRegisters::inline_child(&[None, Some(Value::Undefined)], &[], 0, None).unwrap();
        assert_eq!(saved.restore().unwrap(), vec![None, Some(Value::Undefined)]);
        let saved = SavedRegisters::inline_child(&slots, &[], 0, Some((1, 0))).unwrap();
        assert_eq!(saved.restore().unwrap(), vec![Some(Value::Null), Some(Value::Null)]);
    }

    #[test]
    fn scalar_closures_keep_exact_bits_distinct_identity_and_the_live_quota() {
        let mut owner = Scheduler::default();
        for value in [
            Value::Number(-0.0),
            Value::Number(f64::from_bits(0x7ff8_0000_0000_1234)),
            Value::Bool(true),
            Value::primitive(crate::primitives::Primitive::new(8, u64::MAX).unwrap()),
        ] {
            let expected = crate::aot::scalar_parts(&value);
            let closure = Callable::closure(7, &[Some(value)]);
            assert!(matches!(closure, Callable::Scalar { .. }));
            let mut slot = [const { Value::Undefined }; 2];
            let (function, captures) = closure.function(&mut slot).unwrap();
            assert_eq!((*function, captures.len()), (7, 1));
            assert_eq!(crate::aot::scalar_parts(&captures[0]), expected);
        }
        for (x, y) in [(6, 9), (1, 2), (3, 5), (9, 9), (12, 6)] {
            let pair = [Some(restore_scalar(x, if x == 12 { 1 } else { 0xff })),
                Some(restore_scalar(y, if y == 2 { 0xfe } else { 0x8000_0000 }))];
            let closure = Callable::closure(3, &pair);
            assert!(matches!(closure, Callable::Scalar { .. }));
            let mut slots = [const { Value::Undefined }; 2];
            let (function, captures) = closure.function(&mut slots).unwrap();
            assert_eq!((*function, captures.len()), (3, 2));
            for (value, input) in captures.iter().zip(pair) {
                assert_eq!(crate::aot::scalar_parts(value), crate::aot::scalar_parts(&input.unwrap()));
            }
        }
        let wide = [Some(restore_scalar(8, u64::MAX)), Some(Value::Bool(false))];
        assert!(matches!(Callable::closure(1, &wide), Callable::Function { .. }));
        let empty = Callable::closure(2, &[]);
        assert!(matches!(&empty, Callable::Function { captures, .. } if captures.capacity() == 0));
        let cell = CellRef::new(Value::Bool(false));
        let shared = Callable::closure(2, &[Some(Value::Cell(cell.clone()))]);
        assert!(matches!(&shared, Callable::Cells { first, second: None, .. } if CellRef::ptr_eq(first, &cell)));
        assert_eq!(shared.signature(), Some((2, 1)));
        let pair = Callable::closure(3, &[Some(Value::Cell(cell.clone())), Some(Value::Cell(cell.clone()))]);
        assert_eq!(pair.signature(), Some((3, 2)));
        let mut slots = [const { Value::Undefined }; 2];
        let (_, captures) = pair.function(&mut slots).unwrap();
        *cell.borrow_mut() = Value::Bool(true);
        for capture in captures {
            assert!(matches!(capture, Value::Cell(c) if CellRef::ptr_eq(c, &cell) && *c.borrow() == Value::Bool(true)));
        }
        // A closure of another function, and an index past the last capture, supply nothing.
        for closure in [&empty, &shared, &pair, &Callable::closure(1, &wide), &Callable::closure(4, &[Some(Value::Number(2.))])] {
            let (id, count) = closure.signature().unwrap();
            assert!(closure.is_closure_of(id) && !closure.is_closure_of(id + 1));
            assert!((0..count).all(|index| closure.capture(id, index).is_some() && closure.capture(id + 1, index).is_none()));
            assert!(closure.capture(id, count).is_none());
        }
        assert!(matches!(pair.capture(3, 1), Some(Value::Cell(c)) if CellRef::ptr_eq(&c, &cell)));
        assert_eq!(Callable::closure(1, &wide).capture(1, 1), Some(Value::Bool(false)));
        let make = || Callable::closure(2, &[Some(Value::Number(42.))]);
        let mut roots: Vec<_> = (0..MAX_ASYNC).map(|_| owner.callable(make()).unwrap()).collect();
        assert_ne!(roots[0], roots[1]);
        assert_eq!(owner.storage_bytes(), 0);
        assert!(owner.callable(make()).unwrap_err().contains("live callback limit"));
        roots.pop();
        assert_ne!(owner.callable(make()).unwrap(), roots[0]);
        assert_eq!(owner.allocations, MAX_ASYNC as u64 + 1);
    }

    #[test]
    fn sparse_frames_retain_aliases_and_distinguish_holes_from_undefined() {
        let cell = CellRef::new(Value::Null);
        let mut registers = vec![None; 256];
        registers[0] = Some(Value::Cell(cell.clone()));
        registers[1] = Some(Value::Cell(cell.clone()));
        registers[2..87].fill(Some(Value::Undefined));
        registers[88] = Some(Value::String("saved".into()));
        registers[254..].fill(Some(Value::Undefined));
        let saved = SavedRegisters::save(registers, true);
        let SavedRegisters::Sparse { last, bytes, slots } = &saved else {
            panic!("expected sparse frame")
        };
        assert_eq!((*last, *bytes, slots.len()), (255, 5, 4));
        assert!(matches!(&slots[0], SavedSlot::Cell(0, _)));
        assert_eq!(CellRef::strong_count(&cell), 3);
        assert_eq!(saved.ordinary_values().map(Value::string_bytes).sum::<usize>(), 5);
        let restored = saved.restore().unwrap();
        assert_eq!(restored.len(), 256);
        for (i, slot) in restored.iter().enumerate() {
            match i {
                0 | 1 => assert!(matches!(slot, Some(Value::Cell(c)) if CellRef::ptr_eq(c, &cell))),
                2..=86 | 254..=255 => assert!(matches!(slot, Some(Value::Undefined))),
                88 => assert!(matches!(slot, Some(Value::String(s)) if s == "saved")),
                _ => assert!(slot.is_none()),
            }
        }
        drop(restored);
        assert_eq!(CellRef::strong_count(&cell), 1);
    }

    #[test]
    fn numeric_lanes_restore_exact_tags_bits_holes_and_roots() {
        use crate::primitives::Primitive;
        let mut registers = vec![None; 256];
        let cell = CellRef::new(Value::Null);
        registers[0] = Some(Value::Cell(cell.clone()));
        registers[1..10].fill(Some(Value::Bool(false)));
        registers[2] = Some(Value::Bool(true));
        registers[10..20].fill(Some(Value::Number(-0.0)));
        registers[12] = Some(Value::Number(f64::from_bits(0x7ff8_0000_0000_1234)));
        for (i, high) in [
            0xff, 0x80, 0xffff, 0x8000, 0xffff_ffff, 0x8000_0000, u64::MAX,
            1 << 63, 0x7fc0_4321, 0xfff8_0000_0000_1234,
        ].into_iter().enumerate() {
            let start = 20 + 10 * i;
            for (index, slot) in registers[start..start + 10].iter_mut().enumerate() {
                let bits = if index % 2 == 0 { high } else { index as u64 };
                *slot = Some(Value::primitive(Primitive::new((i + 1) as u8, bits).unwrap()));
            }
        }
        // An out-of-contract internal value cannot silently narrow.
        registers[120..122].fill(Some(Value::primitive(Primitive { kind: 1, bits: 256 })));
        registers[123..180].fill(Some(Value::Undefined));
        registers[180] = Some(Value::String("saved".into()));
        registers[181] = Some(Value::Cell(cell.clone()));
        registers[251..].fill(Some(Value::Number(f64::INFINITY)));
        registers[255] = Some(Value::Number(f64::NEG_INFINITY));

        let saved = SavedRegisters::save(registers.clone(), true);
        let SavedRegisters::Sparse { slots, .. } = &saved else { panic!("expected lanes") };
        assert!(slots.iter().any(|s| matches!(s, SavedSlot::U8(..))));
        assert!(slots.iter().any(|s| matches!(s, SavedSlot::U16(..))));
        assert!(slots.iter().any(|s| matches!(s, SavedSlot::U32(..))));
        assert!(slots.iter().any(|s| matches!(s, SavedSlot::U64(..))));
        assert_eq!(saved.ordinary_values().map(Value::string_bytes).sum::<usize>(), 5);
        assert_eq!(saved.ordinary_values().filter(|v| matches!(v, Value::Cell(_))).count(), 2);
        assert_eq!(CellRef::strong_count(&cell), 5);
        let restored = saved.restore().unwrap();
        assert_eq!(restored.len(), registers.len());
        for (index, (a, b)) in registers.iter().zip(&restored).enumerate() {
            match (a, b) {
                (Some(Value::Cell(a)), Some(Value::Cell(b))) => assert!(CellRef::ptr_eq(a, b)),
                (Some(a), Some(b)) if crate::aot::scalar_parts(a).0 != 0 => {
                    assert_eq!(crate::aot::scalar_parts(a), crate::aot::scalar_parts(b), "r{index}");
                }
                _ => assert_eq!(a, b, "r{index}"),
            }
        }
    }

    #[test]
    fn numeric_suspension_is_bounded_and_hot_paths_reuse_the_vector() {
        for bits in [1, 8, 16, 32, 64] {
            let value = match bits {
                1 => Value::Bool(true),
                8 => Value::primitive(crate::primitives::Primitive::new(1, 255).unwrap()),
                16 => Value::primitive(crate::primitives::Primitive::new(3, 65535).unwrap()),
                32 => Value::primitive(crate::primitives::Primitive::new(9, 1 << 31).unwrap()),
                _ => Value::Number(42.0),
            };
            let registers = vec![Some(value); 96];
            let dense_bytes = std::mem::size_of_val(registers.as_slice());
            let per_slot = LANE_BYTES / (bits / 8).max(1);
            let retained = registers.len().div_ceil(per_slot) * std::mem::size_of::<SavedSlot>();
            let saved = SavedRegisters::save(registers.clone(), true);
            match &saved {
                SavedRegisters::Sparse { slots, .. } => {
                    eprintln!("96 x {bits} bits: {dense_bytes} dense bytes, {retained} suspended bytes");
                    assert_eq!(std::mem::size_of_val(slots.as_ref()), retained);
                    assert!(2 * retained <= dense_bytes);
                }
                SavedRegisters::Words { data, .. } => {
                    assert!(2 * retained > dense_bytes);
                    assert!(2 * std::mem::size_of_val(data.as_ref()) <= dense_bytes);
                }
                SavedRegisters::Dense(..) => assert!(2 * retained > dense_bytes),
                SavedRegisters::Inline { .. } | SavedRegisters::Single { .. } => panic!("only a nested await can inline"),
            }
            assert_eq!(saved.restore().unwrap(), registers);
            let ptr = registers.as_ptr();
            let hot = SavedRegisters::save(registers, false);
            let restored = hot.restore().unwrap();
            assert_eq!(restored.as_ptr(), ptr);
        }
    }

    #[test]
    fn async_mixed_word_frames_keep_tags_bits_and_reject_any_owned_slot() {
        use crate::primitives::Primitive;
        // Language-level equality rejects even a bit-identical NaN.
        fn identical(actual: &[Option<Value>], expected: &[Option<Value>]) {
            assert_eq!(actual.len(), expected.len());
            for (a, b) in actual.iter().zip(expected) {
                match (a, b) {
                    (Some(a @ Value::Primitive(..)), Some(b @ Value::Primitive(..))) =>
                        assert_eq!(crate::aot::scalar_parts(a), crate::aot::scalar_parts(b)),
                    _ => assert_eq!(a, b),
                }
            }
        }
        for len in [16, 31, 93, 255, 256] {
            let mut slots = (0..len).map(|i| match i % 8 {
                0 => None,
                1 => Some(Value::Undefined),
                2 => Some(Value::Bool(i % 16 == 2)),
                3 => Some(restore_scalar(6, 0xffff_ffff)),
                4 => Some(restore_scalar(9, 0xffc0_0123)),
                5 => Some(restore_scalar(9, 0x8000_0000)),
                6 => Some(restore_scalar(1, 255)),
                _ => Some(restore_scalar(4, 65535)),
            }).collect::<Vec<_>>();
            let saved = SavedRegisters::save(slots.clone(), true);
            let SavedRegisters::Words { data, .. } = &saved else { panic!("expected mixed words") };
            assert!(2 * std::mem::size_of_val(data.as_ref()) <= std::mem::size_of_val(slots.as_slice()));
            assert_eq!(saved.direct_bytes(), 0);
            assert_eq!(saved.ordinary_values().count(), 0);
            identical(&saved.restore().unwrap(), &slots);
            let mut scratch = Vec::with_capacity(len);
            let ptr = scratch.as_ptr();
            let saved = SavedRegisters::pack_child(&mut slots, 0).unwrap();
            let (resumed, charge) = saved.resume_into(&mut [(2, Value::String("ok".into()))], &mut scratch).unwrap();
            slots[2] = Some(Value::String("ok".into()));
            assert_eq!(charge, 2);
            assert_eq!(resumed.as_ptr(), ptr);
            identical(&resumed, &slots);
            slots[2] = Some(Value::Bool(false));
            let owner = CellRef::new(Value::Undefined);
            for other in [Value::Cell(owner.clone()), Value::String("owned".into()), Value::Null,
                restore_scalar(7, 0), Value::primitive(Primitive { kind: 1, bits: 256 })]
            {
                slots[len - 1] = Some(other);
                assert!(SavedRegisters::try_words(&slots).is_none());
                identical(&SavedRegisters::save(slots.clone(), true).restore().unwrap(), &slots);
            }
            assert_eq!(crate::variable::CellRef::strong_count(&owner), 1);
        }
    }

    #[test]
    fn frames_reuse_dense_storage_and_bound_sparse_payloads() {
        for (registers, may_pack) in [
            (vec![None; 15], true),
            (vec![None; 96], false),
            (vec![Some(Value::Null); 256], true),
            // Adjacent scalar widths match, but losing the tags would be unsafe.
            ((0..96).map(|i| Some(if i % 2 == 0 {
                Value::Number(1.0)
            } else {
                Value::primitive(crate::primitives::Primitive::new(7, 1).unwrap())
            })).collect(), true),
        ] {
            let ptr = registers.as_ptr();
            let saved = SavedRegisters::save(registers, may_pack);
            assert!(matches!(&saved, SavedRegisters::Dense(..)));
            let restored = saved.restore().unwrap();
            assert_eq!(restored.as_ptr(), ptr);
        }
        for fill in [None, Some(Value::Undefined)] {
            let saved = SavedRegisters::save(vec![fill.clone(); 256], true);
            assert!(matches!(&saved, SavedRegisters::Sparse { slots, .. } if slots.len() <= 1));
            let restored = saved.restore().unwrap();
            assert_eq!(restored.len(), 256);
            assert!(restored.iter().all(|v| v.is_some() == fill.is_some()));
        }
    }

    // Independent graph-walk oracle for the original quota semantics. Keep it
    // deliberately different from the production registry scan: aliases and
    // cycles are deduplicated by identity, while copied scalar payloads count
    // at every owning location.
    fn graph_storage_bytes(s: &Scheduler) -> usize {
        use std::collections::HashSet;
        let mut roots = Vec::new();
        roots.extend(s.cells.iter().filter_map(CellRef::upgrade).map(Value::Cell));
        roots.extend(
            s.closures
                .iter()
                .filter_map(Weak::upgrade)
                .map(Value::Callable),
        );
        roots.extend(s.promises.iter().cloned().map(Value::Promise));
        for task in &s.tasks {
            task.registers.visit_values(&mut |value| {
                roots.push(value.clone());
                Ok::<(), ()>(())
            }).unwrap();
        }
        for reaction in &s.reactions {
            roots.push(Value::Promise(reaction.waiting.clone()));
            match &reaction.action {
                ReactionAction::Then {
                    fulfilled,
                    rejected,
                    completion,
                } => {
                    roots.extend([
                        fulfilled.clone(),
                        rejected.clone(),
                        Value::Promise(completion.clone()),
                    ]);
                }
                ReactionAction::Finally {
                    callback,
                    completion,
                } => {
                    roots.extend([callback.clone(), Value::Promise(completion.clone())]);
                }
                ReactionAction::Preserve {
                    value, completion, ..
                } => {
                    roots.extend([value.clone(), Value::Promise(completion.clone())]);
                }
                ReactionAction::Collect { group, .. } => {
                    let group = group.borrow();
                    roots.extend([
                        group.values.clone(),
                        Value::Promise(group.completion.clone()),
                    ]);
                }
            }
        }
        let mut seen = HashSet::new();
        let mut bytes = 0;
        while let Some(value) = roots.pop() {
            match value {
                Value::Cell(cell) => {
                    if seen.insert((0, CellRef::as_ptr(&cell) as usize)) {
                        roots.push(cell.borrow().clone());
                    }
                }
                Value::Callable(callable) => {
                    if seen.insert((1, Rc::as_ptr(&callable) as usize)) {
                        match &*callable {
                            Callable::GeneratorMethod(_) | Callable::IteratorMethod(_) | Callable::Scalar { .. } => {}
                            Callable::Cells { first, second, .. } => {
                                roots.push(Value::Cell(first.clone()));
                                if let Some(cell) = second { roots.push(Value::Cell(cell.clone())); }
                            }
                            Callable::Function { captures, .. } => {
                                roots.extend(captures.iter().cloned())
                            }
                            Callable::Resolver { promise, .. } => {
                                roots.push(Value::Promise(promise.clone()))
                            }
                        }
                    }
                }
                Value::Promise(promise) => {
                    if seen.insert((2, Rc::as_ptr(&promise) as usize)) {
                        match &promise.borrow().state {
                            PromiseState::Fulfilled { value, .. }
                            | PromiseState::Rejected { value, .. } => roots.push(value.clone()),
                            PromiseState::Adopt { next, .. } => {
                                roots.push(Value::Promise(next.clone()))
                            }
                            PromiseState::String { value, .. } => roots.push(Value::String(value.clone())),
                            PromiseState::Buffer { value, .. } => roots.push(Value::Buffer(value.clone())),
                            PromiseState::Array { value, .. } => roots.push(Value::Array(value.clone())),
                            PromiseState::Object { value, .. } => roots.push(Value::Object(value.clone())),
                            PromiseState::Pending { .. }
                            | PromiseState::Empty { .. }
                            | PromiseState::Number { .. }
                            | PromiseState::Bool { .. }
                            | PromiseState::Primitive { .. } => {}
                        }
                    }
                }
                other => bytes += other.string_bytes(),
            }
        }
        bytes
    }

    fn assert_storage(s: &Scheduler, expected: usize) {
        assert_eq!(s.storage_bytes(), expected);
        assert_eq!(s.storage_bytes(), graph_storage_bytes(s));
    }

    #[test]
    fn registry_accounting_matches_graph_with_shared_cycles_and_all_reaction_kinds() {
        let mut s = Scheduler::default();
        let cell = s.cell(Value::String("cell".into())).unwrap();
        let cycle = s.cell(Value::Null).unwrap();
        let buffer = Value::Buffer(Rc::from(&b"bytes"[..]));
        let callback = s
            .callable(Callable::Function {
                function: 0,
                captures: vec![
                    cell.clone(),
                    cell.clone(),
                    cycle.clone(),
                    Value::String("capture".into()),
                    buffer.clone(),
                    buffer.clone(),
                ],
            })
            .unwrap();
        let Value::Cell(cycle_ref) = &cycle else {
            unreachable!()
        };
        *cycle_ref.borrow_mut() = callback.clone();
        let waiting = s.promise().unwrap();
        let completion = s.promise().unwrap();
        let adopted = s.promise().unwrap();
        settle(&adopted, Value::String("settled".into()), false);
        settle(&completion, Value::Promise(adopted.clone()), false);
        let mut registers = vec![None; 96];
        registers[0] = Some(callback.clone());
        registers[4] = Some(cell.clone());
        registers[7] = Some(Value::Promise(adopted.clone()));
        registers[95] = Some(Value::String("task".into()));
        s.tasks.push_back(Task {
            function: 0,
            registers: SavedRegisters::save(registers, true),
            pc: 0,
            await_pc: 0,
            destination: 0,
            ready_order: 0,
            registered_order: 0,
            waiting: Some(waiting.clone()),
            completion: completion.clone(),
        });
        s.reaction(
            waiting.clone(),
            ReactionAction::Then {
                fulfilled: callback.clone(),
                rejected: Value::String("then".into()),
                completion: completion.clone(),
            },
        )
        .unwrap();
        s.reaction(
            waiting.clone(),
            ReactionAction::Finally {
                callback: callback.clone(),
                completion: completion.clone(),
            },
        )
        .unwrap();
        s.reaction(
            waiting.clone(),
            ReactionAction::Preserve {
                value: Value::String("preserve".into()),
                rejected: true,
                completion: completion.clone(),
            },
        )
        .unwrap();
        let group = Rc::new(RefCell::new(Aggregate {
            kind: 0,
            remaining: 2,
            values: buffer,
            completion: completion.clone(),
            blocked: Vec::new(),
        }));
        for index in 0..2 {
            s.reaction(
                waiting.clone(),
                ReactionAction::Collect {
                    group: group.clone(),
                    index,
                },
            )
            .unwrap();
        }
        // Timers retain registered callbacks; they do not create a second
        // payload charge for aliases to an existing callback.
        s.timers.add(callback.clone(), 1000.0, false).unwrap();
        assert_storage(&s, 4 + 7 + 10 + 7 + 4 + 4 + 8 + 10);
        let Value::Cell(cell_ref) = &cell else {
            unreachable!()
        };
        *cell_ref.borrow_mut() = Value::String("changed payload".into());
        assert_storage(&s, 15 + 7 + 10 + 7 + 4 + 4 + 8 + 10);
        s.run_adoption().unwrap();
        s.run_adoption().unwrap();
        // Once adoption copies the settled string, both promises own payload.
        assert_storage(&s, 15 + 7 + 10 + 14 + 4 + 4 + 8 + 10);
        s.tasks.clear();
        s.reactions.clear();
        s.timers.clear();
        drop(callback);
        drop(cell);
        drop(cycle);
        drop(group);
        drop(waiting);
        drop(completion);
        drop(adopted);
        s.prune_promises();
        // The closure/cell cycle remains live and charged until reset.
        assert_storage(&s, 15 + 7 + 10);
    }

    #[test]
    fn registry_accounting_tracks_resolver_ownership_pruning_and_dead_weak_entries() {
        let mut s = Scheduler::default();
        let promise = s.promise().unwrap();
        settle(&promise, Value::String("resolver retained".into()), false);
        let resolver = s
            .callable(Callable::Resolver {
                promise: promise.clone(),
                reject: false,
            })
            .unwrap();
        drop(promise);
        s.prune_promises();
        assert_storage(&s, 17);
        drop(resolver);
        s.prune_promises();
        assert_storage(&s, 0);
        let value = s.cell(Value::String("temporary".into())).unwrap();
        assert_storage(&s, 9);
        drop(value);
        assert_storage(&s, 0);
        let rejected = s.promise().unwrap();
        settle(&rejected, Value::String("unhandled".into()), true);
        drop(rejected);
        s.prune_promises();
        assert_storage(&s, 9);
        assert_eq!(s.rejected(), Some(Value::String("unhandled".into())));
        s.prune_promises();
        assert_storage(&s, 0);
    }

    #[test]
    fn registry_accounting_preserves_combined_quota_for_repeated_buffer_payloads() {
        let mut s = Scheduler::default();
        let bytes = Value::Buffer(Rc::from(vec![0; 65536]));
        let mut keep = Vec::new();
        for count in 1..=65 {
            keep.push(s.cell(bytes.clone()).unwrap());
            assert_storage(&s, count * 65536);
            assert_eq!(s.check_storage().is_ok(), count <= 64);
        }
        keep.clear();
        assert_storage(&s, 0);
    }

    #[test]
    fn one_microtask_fifo_merges_awaits_and_reactions_across_word_boundaries() {
        let mut owner = Scheduler::default();
        let done = owner.promise().unwrap();
        let ready = owner.settled_promise(Value::Number(4.0), false).unwrap();
        let pending = owner.promise().unwrap();
        for _ in 0..41 {
            let order = owner.register_private_wait().unwrap();
            owner.tasks.push_back(Task {
                function: 0, registers: SavedRegisters::default(),
                pc: 1, await_pc: 0, destination: 0, registered_order: order,
                ready_order: order, waiting: None, completion: done.clone(),
            });
            owner.reaction(ready.clone(), ReactionAction::Then {
                fulfilled: Value::Undefined, rejected: Value::Undefined, completion: done.clone(),
            }).unwrap();
        }
        owner.reaction(pending.clone(), ReactionAction::Then {
            fulfilled: Value::Undefined, rejected: Value::Undefined, completion: done.clone(),
        }).unwrap();
        let mut jobs = Microtasks::default();
        for i in 0..41 {
            assert!(matches!(jobs.take(&owner), Some(Job::Resume(0))));
            owner.tasks.pop_front().unwrap();
            if i == 1 {
                settle(&pending, Value::Number(1.0), false);
            }
            assert!(matches!(jobs.take(&owner), Some(Job::Reaction(0))));
            assert!(Rc::ptr_eq(&owner.reactions.pop_front().unwrap().waiting, &ready));
        }
        // The blocked one stood behind a long queue.
        assert_eq!(jobs.take(&owner), Some(Job::Reaction(ASIDE)));
        assert!(matches!(owner.take_aside(), Some(Waiter::Reaction(r)) if Rc::ptr_eq(&r.waiting, &pending)));
        assert!(jobs.take(&owner).is_none());
    }

    // A fresh stable selection from all owner queues is the order oracle.
    // Never consume a ready run in this reference implementation.
    fn uncached_job(s: &Scheduler) -> Option<(Job, (u64, u64))> {
        let tasks = s.tasks.iter().enumerate().filter_map(|(i, t)|
            ready_order(t).map(|k| (Job::Resume(i), k)));
        let reactions = s.reactions.iter().enumerate().filter_map(|(i, r)|
            reaction_order(r).map(|k| (Job::Reaction(i), k)));
        let waiters = s.clock.waiters.borrow();
        let aside = waiters.iter().filter_map(|w| w.key().map(|k| (w.job(), k)));
        tasks.chain(reactions).chain(aside).min_by_key(|(_, key)| *key)
    }

    fn take_checked(s: &mut Scheduler, jobs: &mut Microtasks) -> Option<Job> {
        let expected = uncached_job(s);
        let selected = jobs.take(s);
        assert_eq!(selected, expected.map(|(job, _)| job));
        match selected? {
            Job::LostWaiter => panic!("unexpected waiter allocation failure"),
            Job::Resume(ASIDE) | Job::Reaction(ASIDE) =>
                assert_eq!(s.take_aside().unwrap().key(), expected.map(|(_, key)| key)),
            Job::Resume(i) => { s.tasks.remove(i).unwrap(); }
            Job::Reaction(i) => { s.reactions.remove(i).unwrap(); }
            Job::Adopt => {
                assert_eq!(s.adoption_job(), expected.map(|(_, key)| key));
                s.run_adoption().unwrap();
            }
        }
        selected
    }

    fn await_and_react(s: &mut Scheduler, source: &Rc<RefCell<Promise>>, done: &Rc<RefCell<Promise>>) {
        let (registered_order, ready_order) = s.register_wait(source);
        s.tasks.push_back(Task {
            function: 0, registers: SavedRegisters::default(),
            pc: 1, await_pc: 0, destination: 0, registered_order,
            ready_order, waiting: Some(source.clone()), completion: done.clone(),
        });
        s.reaction(source.clone(), ReactionAction::Then {
            fulfilled: Value::Undefined, rejected: Value::Undefined, completion: done.clone(),
        }).unwrap();
    }

    #[test]
    fn dense_pair_charges_both_waits_only_for_the_correct_owner() {
        let mut s = Scheduler::default();
        let owner = s.promise().unwrap();
        assert!(s.register_dense_pair(&owner, true).is_none());
        assert!(s.start_private(&owner));
        let other = Scheduler::default().promise().unwrap();
        let before = (s.clock.get(), s.allocations);
        assert!(s.register_dense_pair(&other, true).is_none());
        assert!(s.register_dense_pair(&owner, false).is_none());
        assert_eq!((s.clock.get(), s.allocations), before);
        let (registered_order, ready_order) = s.register_dense_pair(&owner, true).unwrap();
        assert_eq!(registered_order, before.0 + 2);
        assert_eq!(ready_order, registered_order);
        s.enqueue_await(Task {
            function: 1, registers: SavedRegisters::Dense(vec![None; 40].into_boxed_slice(), 0),
            pc: 1, await_pc: 0, destination: 2, registered_order, ready_order,
            waiting: None, completion: owner.clone(),
        });
        assert!(s.register_dense_pair(&owner, true).is_none());
        s.join_private();
        assert!(s.register_dense_pair(&owner, true).is_none());
        assert_eq!(s.register_dense_pair(&owner, false), Some((registered_order + 1, 0)));
        assert!(s.register_dense_pair(&owner, false).is_none());
        assert_eq!((s.clock.get(), s.allocations), (before.0 + 3, before.1));
    }

    #[test]
    fn reaction_forwarding_keeps_one_job_and_its_direct_payload_charge() {
        let mut s = Scheduler::default();
        let mut jobs = Microtasks::default();
        let source = s.promise().unwrap();
        let done = s.promise().unwrap();
        s.reaction(source.clone(), ReactionAction::Then {
            fulfilled: Value::Undefined, rejected: Value::Undefined, completion: done.clone(),
        }).unwrap();
        assert!(jobs.take(&s).is_none());
        settle(&source, Value::String("abc".into()), false);
        assert_eq!(s.storage_bytes(), 3);
        let before = s.clock.get();
        assert_eq!(jobs.take(&s), Some(Job::Reaction(0)));
        let reaction = s.reactions.pop_front().unwrap();
        assert!(s.forward_without_callback(&reaction));
        assert_eq!(s.clock.get(), before + 1);
        assert!(matches!(settlement(&done), Settlement::Fulfilled(Value::String(_))));
        assert_eq!(s.clock.payload.get(), 6);
        assert_eq!(s.storage_bytes(), 6);
        let reason = s.promise().unwrap();
        let failed = s.promise().unwrap();
        let forwarded = s.promise().unwrap();
        s.reaction(failed.clone(), ReactionAction::Finally {
            callback: Value::Undefined, completion: forwarded.clone(),
        }).unwrap();
        settle(&failed, Value::Promise(reason.clone()), true);
        assert_eq!(jobs.take(&s), Some(Job::Reaction(0)));
        let reaction = s.reactions.pop_front().unwrap();
        assert!(s.forward_without_callback(&reaction));
        assert!(matches!(settlement(&forwarded), Settlement::Rejected(Value::Promise(p))
            if Rc::ptr_eq(&p, &reason)));
        assert!(jobs.take(&s).is_none());
    }

    #[test]
    fn reaction_run_preserves_order_across_a_newly_ready_predecessor() {
        let mut s = Scheduler::default();
        let mut jobs = Microtasks::default();
        let pending = s.promise().unwrap();
        let ready = s.settled_promise(Value::Null, false).unwrap();
        let done = s.promise().unwrap();
        for i in 0..40 {
            s.reaction(if i == 0 { pending.clone() } else { ready.clone() },
                ReactionAction::Finally { callback: Value::Undefined, completion: done.clone() }).unwrap();
        }
        assert_eq!(take_checked(&mut s, &mut jobs), Some(Job::Reaction(1)));
        settle(&pending, Value::Null, false);
        for _ in 0..38 {
            assert_eq!(take_checked(&mut s, &mut jobs), Some(Job::Reaction(1)));
        }
        assert_eq!(take_checked(&mut s, &mut jobs), Some(Job::Reaction(0)));
        assert!(take_checked(&mut s, &mut jobs).is_none());
    }

    #[test]
    fn microtask_fifo_merges_three_sources_behind_blocked_waiters() {
        let mut s = Scheduler::default();
        let mut jobs = Microtasks::default();
        let done = s.promise().unwrap();
        let pending = s.promise().unwrap();
        let ready = s.settled_promise(Value::Number(4.), false).unwrap();
        await_and_react(&mut s, &pending, &done);
        let adopters: Vec<_> = (0..41).map(|_| s.promise().unwrap()).collect();
        for p in &adopters {
            await_and_react(&mut s, &ready, &done);
            settle(p, Value::Promise(ready.clone()), false);
        }
        assert_eq!(take_checked(&mut s, &mut jobs), Some(Job::Resume(1)));
        // The earlier registrations become ready after the queued prefix.
        // Two pending pairs share a settlement and sort by registration.
        await_and_react(&mut s, &pending, &done);
        settle(&pending, Value::Number(2.), false);
        await_and_react(&mut s, &ready, &done);
        for _ in 1..(41 * 4 + 6) {
            assert!(take_checked(&mut s, &mut jobs).is_some());
        }
        assert!(take_checked(&mut s, &mut jobs).is_none());
        assert!(adopters.iter().all(|p| p.borrow().ready()));
        assert_eq!(s.clock.aside.get(), 0);
    }

    fn assert_reservation_failure(p: &Rc<RefCell<Promise>>) {
        assert!(matches!(settlement(p), Settlement::Rejected(Value::Error(error))
            if error.name == "OutOfMemoryError" && error.message.is_empty()));
    }

    #[test]
    fn failed_adoption_observes_the_rejected_source_without_a_forwarding_job() {
        let mut s = Scheduler::default();
        assert!(s.clock.reservation_error.get().is_none());
        let source = s.settled_promise(Value::Null, true).unwrap();
        let completion = s.promise().unwrap();
        completion.borrow_mut().mark_handled();
        s.clock.waiters.borrow_mut().fail_next = true;
        adopt(&completion, source);
        assert_reservation_failure(&completion);
        assert!(s.rejected().is_none());
        assert_eq!(s.clock.waiters.borrow().count, 0);
    }

    #[test]
    fn failed_adoption_reservation_wakes_existing_observers_in_order() {
        for forwarding in [false, true] {
            let mut s = Scheduler::default();
            let completion = s.promise().unwrap();
            let source = s.promise().unwrap();
            let previous = s.promise().unwrap();
            let observer = s.promise().unwrap();
            await_and_react(&mut s, &completion, &observer);
            adopt(&previous, source.clone());
            if forwarding {
                adopt(&completion, source.clone());
                s.run_adoption().unwrap();
            }
            s.clock.waiters.borrow_mut().fail_next = true;
            if forwarding {
                s.run_adoption().unwrap();
            } else {
                adopt(&completion, source.clone());
                s.run_adoption().unwrap();
            }
            assert_reservation_failure(&completion);
            assert!(s.rejected().is_none());
            let mut jobs = Microtasks::default();
            assert_eq!(take_checked(&mut s, &mut jobs), Some(Job::Resume(0)));
            assert_eq!(take_checked(&mut s, &mut jobs), Some(Job::Reaction(0)));
            settle(&source, Value::Null, false);
            s.run_adoption().unwrap();
            assert!(matches!(settlement(&previous), Settlement::Fulfilled(Value::Null)));
            assert_eq!(take_checked(&mut s, &mut jobs), None);
            assert_eq!(s.storage_bytes(), 0);
        }
    }

    #[test]
    fn failed_group_reservation_unlinks_only_the_partial_group() {
        for kind in [2, 3, 4, 5] {
            let mut s = Scheduler::default();
            let pending = s.promise().unwrap();
            let earlier = s.promise().unwrap();
            for _ in 0..SHORT {
                s.reaction(pending.clone(), ReactionAction::Finally {
                    callback: Value::Undefined, completion: earlier.clone(),
                }).unwrap();
            }
            let before = s.reactions.len();
            s.reaction(pending.clone(), ReactionAction::Finally {
                callback: Value::Undefined, completion: earlier.clone(),
            }).unwrap();
            let ready = s.settled_promise(Value::Null, false).unwrap();
            for _ in 0..200 {
                let completion = s.promise().unwrap();
                let group = Rc::new(RefCell::new(Aggregate {
                    kind, remaining: 4, values: Value::String("payload".into()),
                    completion: completion.clone(), blocked: vec![],
                }));
                let collect = |index| ReactionAction::Collect { group: group.clone(), index };
                assert!(s.try_reaction(ready.clone(), collect(0)).unwrap());
                assert!(s.try_reaction(pending.clone(), collect(1)).unwrap());
                assert!(s.try_reaction(pending.clone(), collect(2)).unwrap());
                s.clock.waiters.borrow_mut().fail_next = true;
                assert!(!s.try_reaction(pending.clone(), collect(3)).unwrap());
                s.rollback_group(&group, before);
                assert_reservation_failure(&completion);
                assert!(s.rejected().is_some());
                assert!(s.rejected().is_none());
                assert_eq!(Rc::strong_count(&group), 1);
                assert_eq!(s.reaction_count(), before + 1);
                assert_eq!(s.storage_bytes(), 0);
            }
            settle(&pending, Value::Null, false);
            let mut jobs = Microtasks::default();
            for _ in 0..=before { assert!(matches!(take_checked(&mut s, &mut jobs), Some(Job::Reaction(_)))); }
            assert_eq!(take_checked(&mut s, &mut jobs), None);
            assert_eq!(s.clock.waiters.borrow().count, 0);
        }
    }

    #[test]
    fn failed_reservation_cannot_skip_an_exception_handler_or_reject_a_shared_parent() {
        for private in [false, true] {
            let mut s = Scheduler::default();
            let completion = s.promise().unwrap();
            if private { assert!(s.start_private(&completion)); }
            s.failed_await(&completion, !private);
            assert!(matches!(settlement(&completion), Settlement::Pending));
            assert_eq!(Microtasks::default().take(&s), Some(Job::LostWaiter));
        }
    }

    // Simulate the failure of try_reserve without exhausting the test process.
    fn lose_waiter(s: &Scheduler) {
        let mut waiters = s.clock.waiters.borrow_mut();
        waiters.lost = true;
        s.clock.update_waiters(&waiters);
    }

    #[test]
    fn lost_waiter_does_not_consume_a_ready_adoption() {
        let mut s = Scheduler::default();
        let source = s.settled_promise(Value::Null, false).unwrap();
        let child = s.promise().unwrap();
        adopt(&child, source);
        let job = s.adoption_job().unwrap();
        let order = s.clock.get();
        lose_waiter(&s);
        assert_eq!(Microtasks::default().take(&s), Some(Job::LostWaiter));
        assert_eq!(s.run_adoption().unwrap_err(), "out of memory for another waiting job");
        assert_eq!(s.adoption_job(), Some(job));
        assert_eq!(s.clock.get(), order);
        assert!(matches!(child.borrow().state, PromiseState::Adopt { forwarding: false, .. }));
    }

    #[test]
    fn lost_waiter_preempts_a_cached_run_and_revokes_idle_checkpoint() {
        let mut s = Scheduler::default();
        let mut jobs = Microtasks::default();
        let source = s.settled_promise(Value::Null, false).unwrap();
        let done = s.promise().unwrap();
        for _ in 0..4 {
            s.reaction(source.clone(), ReactionAction::Finally {
                callback: Value::Undefined, completion: done.clone(),
            }).unwrap();
        }
        assert_eq!(take_checked(&mut s, &mut jobs), Some(Job::Reaction(0)));
        let cached = jobs.bits;
        assert_ne!(cached, 0);
        lose_waiter(&s);
        assert_eq!(jobs.take(&s), Some(Job::LostWaiter));
        assert_eq!(jobs.bits, cached);
        assert_eq!(s.reactions.len(), 3);

        let idle = Scheduler::default();
        idle.next_order();
        idle.clock.remember_idle(Checkpoint::Stable);
        assert!(idle.stable_checkpoint());
        lose_waiter(&idle);
        assert!(!idle.stable_checkpoint());
        assert!(idle.has_ready_microtask());
        assert_eq!(Microtasks::default().take(&idle), Some(Job::LostWaiter));
    }

    // Every operation of a scheduler in a random order, with far more waiters
    // than a queue keeps. The oracle reads the keys of all waiting jobs.
    #[test]
    fn long_queues_run_every_job_in_the_order_of_settlements() {
        let mut seed = 0x1234_5678u32;
        let mut random = |n: usize| {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            (seed >> 8) as usize % n
        };
        let mut longest = 0;
        for round in 0..60 {
            let mut s = Scheduler::default();
            let mut jobs = Microtasks::default();
            let done = s.promise().unwrap();
            let sources: Vec<_> = (0..1 + round).map(|_| s.promise().unwrap()).collect();
            let (mut waiting, mut run) = (0, 0);
            for _ in 0..600 {
                let source = &sources[random(sources.len())];
                match random(8) {
                    0..=2 => {
                        let (registered_order, ready_order) = s.register_wait(source);
                        s.push_task(Task {
                            function: 0, registers: SavedRegisters::default(), pc: 1, await_pc: 0, destination: 0,
                            registered_order, ready_order, waiting: Some(source.clone()), completion: done.clone(),
                        });
                        waiting += 1;
                    }
                    3 | 4 => {
                        s.reaction(source.clone(), ReactionAction::Finally {
                            callback: Value::Undefined, completion: done.clone(),
                        }).unwrap();
                        waiting += 1;
                    }
                    5 => settle(source, Value::Null, false),
                    6 if random(3) == 0 => settle(source, Value::Promise(sources[random(sources.len())].clone()), false),
                    _ => {
                        // The host starts a new checkpoint now and then.
                        if random(4) == 0 { jobs = Microtasks::default(); }
                        let ready = uncached_job(&s).is_some();
                        assert_eq!(s.has_ready_microtask(), ready);
                        run += usize::from(matches!(take_checked(&mut s, &mut jobs), Some(Job::Resume(_) | Job::Reaction(_))));
                    }
                }
                longest = longest.max(s.clock.aside.get());
                assert_eq!(waiting, run + s.tasks.len() + s.reactions.len() + s.clock.waiters.borrow().iter()
                    .filter(|w| !matches!(w, Waiter::Adopter(..))).count());
            }
            // A cycle of adoptions can never settle.
            for source in &sources { settle(source, Value::Null, false); }
            jobs = Microtasks::default();
            while let Some(job) = take_checked(&mut s, &mut jobs) { run += usize::from(job != Job::Adopt); }
            if sources.iter().all(|p| p.borrow().ready()) {
                assert_eq!((waiting, s.clock.aside.get()), (run, 0));
            }
        }
        assert!(longest > 200, "{longest}");
    }

    #[test]
    fn adoptions_keep_their_order_when_the_registry_changes() {
        let mut s = Scheduler::default();
        let mut jobs = Microtasks::default();
        let old = s.settled_promise(Value::Number(1.), false).unwrap();
        let ready = s.settled_promise(Value::Number(4.), false).unwrap();
        let adopters: Vec<_> = (0..6).map(|_| s.promise().unwrap()).collect();
        for p in &adopters { settle(p, Value::Promise(ready.clone()), false); }
        assert_eq!(take_checked(&mut s, &mut jobs), Some(Job::Adopt));
        drop(old);
        let extra = s.promise().unwrap();
        settle(&extra, Value::Promise(ready.clone()), false);
        s.promises.swap(1, 4);
        while take_checked(&mut s, &mut jobs).is_some() {}
        let orders: Vec<_> = adopters.iter().chain([&extra]).map(|p| p.borrow().order).collect();
        assert!(orders.is_sorted(), "{orders:?}");
        assert!(extra.borrow().ready());
        assert_eq!(s.clock.aside.get(), 0);
    }

    #[test]
    fn immediate_private_result_respects_peer_jobs_registration_and_saturation() {
        for peer in [false, true] {
            for base in [0, u64::MAX - 2, u64::MAX] {
                let mut s = Scheduler::default();
                let parent = s.promise().unwrap();
                s.clock.set(base);
                let before = s.allocations;
                assert!(s.start_private(&parent));
                assert!(!s.finish_immediate(&Value::String("payload".into())));
                assert!(!s.finish_immediate(&Value::Promise(parent.clone())));
                let task = |order| Task {
                    function: 1, registers: SavedRegisters::default(), pc: 1, await_pc: 0,
                    destination: 0, registered_order: order, ready_order: order,
                    waiting: None, completion: parent.clone(),
                };
                if peer {
                    let completion = s.promise().unwrap();
                    let order = s.register_private_wait().unwrap();
                    s.tasks.push_back(Task { completion, ..task(order) });
                }
                let old = s.clock.get();
                let bits = 0xfff8_0000_1234_5678;
                assert!(s.finish_immediate(&restore_scalar(11, bits)));
                assert_eq!(s.clock.get(), old.saturating_add(1));
                assert_eq!(s.promises.len(), 1 + usize::from(peer));
                assert_eq!(s.promise_count(), 2 + usize::from(peer));
                let value = if peer {
                    assert!(s.consume_immediate().is_none());
                    assert_eq!(s.clock.get(), old.saturating_add(1));
                    let (registered, ready) = s.register_private_parent();
                    assert_eq!(registered, ready);
                    let mut waiter = task(registered);
                    waiter.function = 0;
                    s.tasks.push_back(waiter);
                    let mut fifo = Microtasks::default();
                    assert_eq!(fifo.take(&s), Some(Job::Resume(0)));
                    let other = s.tasks.pop_front().unwrap();
                    assert!(s.take_private_result(&other).is_none());
                    assert_eq!(fifo.take(&s), Some(Job::Resume(0)));
                    let waiter = s.tasks.pop_front().unwrap();
                    s.take_private_result(&waiter)
                } else {
                    s.consume_immediate()
                };
                assert_eq!(crate::aot::scalar_parts(&value.unwrap()), (11, bits));
                assert_eq!(s.promise_count(), 1 + usize::from(peer));
                // Only the peer's completion is a managed node.
                assert_eq!(s.allocations, before + u64::from(peer));
                assert_eq!(s.clock.get(), old.saturating_add(2));
            }
        }
    }

    #[test]
    fn microtask_fifo_picks_a_private_child_before_and_after_its_blocked_parent() {
        let mut s = Scheduler::default();
        let mut jobs = Microtasks::default();
        let parent = s.promise().unwrap();
        assert!(s.start_private(&parent));
        let enqueue_child = |s: &mut Scheduler| {
            let order = s.register_private_wait().unwrap();
            s.tasks.push_back(Task {
                function: 1, registers: SavedRegisters::default(), pc: 1, await_pc: 0,
                destination: 0, registered_order: order, ready_order: order,
                waiting: None, completion: parent.clone(),
            });
        };
        enqueue_child(&mut s);
        s.join_private();
        let (registered_order, ready_order) = s.register_private_parent();
        assert_eq!(ready_order, 0);
        s.tasks.push_back(Task {
            function: 0, registers: SavedRegisters::default(), pc: 1, await_pc: 0,
            destination: 0, registered_order, ready_order: 0,
            waiting: None, completion: parent.clone(),
        });
        assert_eq!(take_checked(&mut s, &mut jobs), Some(Job::Resume(0)));
        assert_eq!(take_checked(&mut s, &mut jobs), None);
        enqueue_child(&mut s);
        assert_eq!(take_checked(&mut s, &mut jobs), Some(Job::Resume(1)));
        s.finish_job(&parent, Value::Bool(true), false);
        assert_eq!(jobs.take(&s), Some(Job::Resume(0)));
        let task = s.tasks.pop_front().unwrap();
        assert!(matches!(s.take_private_result(&task), Some(Value::Bool(true))));
        assert_eq!(jobs.take(&s), None);
    }

    #[test]
    fn microtask_fifo_keeps_adoptions_in_order_after_private_child_materializes() {
        let mut s = Scheduler::default();
        let mut jobs = Microtasks::default();
        let parent = s.promise().unwrap();
        assert!(s.start_private(&parent));
        let source = s.settled_promise(Value::Number(1.), false).unwrap();
        let child_order = s.register_private_wait().unwrap();
        s.tasks.push_back(Task {
            function: 1, registers: SavedRegisters::default(), pc: 1, await_pc: 0,
            destination: 0, registered_order: child_order, ready_order: child_order,
            waiting: None, completion: parent.clone(),
        });
        s.join_private();
        let (registered_order, ready_order) = s.register_private_parent();
        assert_eq!(ready_order, 0);
        s.tasks.push_back(Task {
            function: 0, registers: SavedRegisters::default(), pc: 1, await_pc: 0,
            destination: 0, registered_order, ready_order: 0,
            waiting: None, completion: parent.clone(),
        });
        let adopters = [s.promise().unwrap(), s.promise().unwrap()];
        for p in &adopters { settle(p, Value::Promise(source.clone()), false); }

        assert_eq!(take_checked(&mut s, &mut jobs), Some(Job::Resume(0)));
        // The child returns a promise. Its place in the registry must not
        // move it ahead of the older adopters.
        let count = s.promise_count();
        s.finish_job(&parent, Value::Promise(source), false);
        assert_eq!(s.promise_count(), count);
        assert!(Rc::ptr_eq(s.tasks[0].waiting.as_ref().unwrap(), &s.promises[1]));
        for _ in 0..6 { assert_eq!(take_checked(&mut s, &mut jobs), Some(Job::Adopt)); }
        assert!(adopters[1].borrow().order < s.promises[1].borrow().order);
        assert_eq!(take_checked(&mut s, &mut jobs), Some(Job::Resume(0)));
        assert!(take_checked(&mut s, &mut jobs).is_none());
    }

    #[test]
    fn microtask_fifo_does_not_cache_saturated_keys_or_reorder_ties() {
        let mut s = Scheduler::default();
        let mut jobs = Microtasks::default();
        let done = s.promise().unwrap();
        let ready = s.settled_promise(Value::Number(4.), false).unwrap();
        let a = s.promise().unwrap();
        let b = s.promise().unwrap();
        s.clock.set(u64::MAX - 3);
        await_and_react(&mut s, &ready, &done);
        settle(&a, Value::Promise(ready.clone()), false);
        settle(&b, Value::Promise(ready.clone()), false);
        // These tasks were registered later, but tie and win on kind.
        await_and_react(&mut s, &ready, &done);
        assert_eq!(take_checked(&mut s, &mut jobs), Some(Job::Resume(0)));
        assert_eq!(take_checked(&mut s, &mut jobs), Some(Job::Reaction(0)));
        for expected in [Job::Resume(0), Job::Reaction(0), Job::Adopt] {
            assert_eq!(take_checked(&mut s, &mut jobs), Some(expected));
            assert_eq!(jobs.bits, 0);
        }
        await_and_react(&mut s, &ready, &done);
        assert_eq!(take_checked(&mut s, &mut jobs), Some(Job::Resume(0)));
        while take_checked(&mut s, &mut jobs).is_some() {
            assert_eq!(jobs.bits, 0);
        }
        assert!(a.borrow().ready() && b.borrow().ready());
    }

    #[test]
    fn reactions_observe_rejections_immediately_and_use_registration_order() {
        let mut s = Scheduler::default();
        let source = s.promise().unwrap();
        let one = s.promise().unwrap();
        let two = s.promise().unwrap();
        let action = |completion| ReactionAction::Then {
            fulfilled: Value::Undefined,
            rejected: Value::Undefined,
            completion,
        };
        s.reaction(source.clone(), action(one)).unwrap();
        s.reaction(source.clone(), action(two)).unwrap();
        assert!(matches!(
            source.borrow().state,
            PromiseState::Pending { handled: true, .. }
        ));
        assert!(s.reaction_job().is_none());
        settle(&source, Value::Number(7.0), true);
        assert!(s.rejected().is_none());
        assert_eq!(s.reaction_job().unwrap().0, 0);
        let first = s.reactions.remove(0).unwrap();
        let second = s.reactions.remove(0).unwrap();
        assert!(first.registered_order < second.registered_order);
        assert_eq!(first.ready_order, 0);
        assert_eq!(second.ready_order, 0);
        let three = s.promise().unwrap();
        s.reaction(source, action(three)).unwrap();
        assert!(s.reactions[0].ready_order > second.registered_order);
    }
    #[test]
    fn reaction_limit_bounds_callbacks_even_for_a_never_settled_promise() {
        let mut s = Scheduler::default();
        let waiting = s.promise().unwrap();
        let completion = s.promise().unwrap();
        for _ in 0..MAX_ASYNC {
            s.reaction(
                waiting.clone(),
                ReactionAction::Finally {
                    callback: Value::Undefined,
                    completion: completion.clone(),
                },
            )
            .unwrap();
        }
        assert!(s
            .reaction(
                waiting,
                ReactionAction::Finally {
                    callback: Value::Undefined,
                    completion
                }
            )
            .unwrap_err()
            .contains("limit"));
    }
    #[test]
    fn immediate_promises_keep_identity_order_and_one_shot_rejections() {
        let mut s = Scheduler::default();
        let ready = s.settled_promise(Value::Number(-0.0), false).unwrap();
        assert_eq!(ready.borrow().order, 1);
        assert!(ready.borrow().ready());
        assert!(matches!(&ready.borrow().state,
            PromiseState::Number { value, handled: false } if value.to_bits() == (-0.0f64).to_bits()));
        let same = s
            .settled_promise(Value::Promise(ready.clone()), false)
            .unwrap();
        assert!(Rc::ptr_eq(&ready, &same));
        assert_eq!(s.allocations, 1);
        assert_eq!(s.register_wait(&ready), (2, 2));
        assert!(matches!(
            ready.borrow().state,
            PromiseState::Number { handled: true, .. }
        ));

        // Reject does not adopt an existing promise. An unhandled rejection
        // remains reportable even after dropping the last application owner.
        let rejected = s
            .settled_promise(Value::Promise(ready.clone()), true)
            .unwrap();
        assert_eq!(rejected.borrow().order, 3);
        drop(rejected);
        let adopted = s.promise().unwrap();
        assert_eq!(adopted.borrow().order, 0);
        assert!(matches!(s.rejected(), Some(Value::Promise(p)) if Rc::ptr_eq(&p, &ready)));
        assert!(s.rejected().is_none());
        settle(&adopted, Value::Promise(ready.clone()), false);
        assert_eq!(s.register_wait(&adopted), (5, 0));
        assert!(!adopted.borrow().ready());
        for expected in [false, true] {
            assert!(s.adoption_job().is_some());
            s.run_adoption().unwrap();
            assert_eq!(adopted.borrow().ready(), expected);
        }
        assert_eq!(adopted.borrow().order, 7);
    }

    #[test]
    fn typed_reference_lanes_move_all_roots_without_changing_identity_or_charges() {
        let mut native = crate::NativeState::default();
        let cell = native.asynchronous.cell(Value::String("x".into())).unwrap();
        let object = native.values.new_object(None, 0).unwrap();
        let array = native.values.new_array(Vec::new(), 0).unwrap();
        let callback = native.asynchronous.callable(Callable::Function {
            function: 0, captures: vec![cell.clone()],
        }).unwrap();
        let promise = Value::Promise(native.asynchronous.promise().unwrap());
        let mut registers = vec![None; 96];
        for (i, root) in [cell, object, array, callback, promise].into_iter().enumerate() {
            registers[i * LANE_REFS..(i + 1) * LANE_REFS].fill(Some(root));
        }
        let saved = SavedRegisters::save(registers.clone(), true);
        let SavedRegisters::Sparse { slots, .. } = &saved else { panic!() };
        assert_eq!(slots.len(), 5);
        assert_eq!(saved.ordinary_values().count(), 0);
        let mut observed = Vec::new();
        saved.visit_values(&mut |value| {
            observed.push(value.clone());
            Ok::<(), ()>(())
        }).unwrap();
        assert_eq!(observed.len(), 5 * LANE_REFS);
        assert!(observed.iter().eq(registers.iter().flatten()));
        assert_eq!(saved.restore().unwrap(), registers);
    }

    #[test]
    fn typed_promise_references_preserve_identity_and_direct_charges_through_adoption() {
        let mut native = crate::NativeState::default();
        let inputs = [
            Value::Undefined, Value::Null, Value::String("é".into()),
            Value::Buffer(Rc::from([1u8, 2, 3])),
            native.values.new_object(None, 0).unwrap(),
            native.values.new_array(Vec::new(), 0).unwrap(),
        ];
        let scheduler = &mut native.asynchronous;
        for input in inputs {
            let source = scheduler.settled_promise(input.clone(), false).unwrap();
            let adopted = scheduler.promise().unwrap();
            settle(&adopted, Value::Promise(source.clone()), false);
            for _ in 0..2 {
                assert!(scheduler.adoption_job().is_some());
                scheduler.run_adoption().unwrap();
            }
            for p in [&source, &adopted] {
                assert!(!matches!(p.borrow().state, PromiseState::Fulfilled { .. }));
                let Settlement::Fulfilled(value) = settlement(p) else { panic!() };
                assert_eq!(value, input);
            }
            assert_storage(scheduler, 2 * input.string_bytes());
        }
    }

    #[test]
    fn typed_promise_slots_preserve_scalar_bits_and_release_the_pending_clock() {
        use super::super::primitives::Primitive;
        let mut scheduler = Scheduler::default();
        let inputs = [
            Value::Number(f64::from_bits(0x7ff8_0123_4567_89ab)),
            Value::Number(-0.0),
            Value::Bool(false),
            Value::Bool(true),
            Value::primitive(Primitive {
                kind: 7,
                bits: u64::MAX,
            }),
            Value::primitive(Primitive {
                kind: 9,
                bits: 0x8000_0000,
            }),
        ];
        for input in inputs {
            let direct = scheduler.settled_promise(input.clone(), false).unwrap();
            assert_eq!(Rc::strong_count(&scheduler.clock), 1);
            let deferred = scheduler.promise().unwrap();
            assert_eq!(Rc::strong_count(&scheduler.clock), 2);
            scheduler.register_wait(&deferred);
            settle(&deferred, input.clone(), false);
            assert_eq!(Rc::strong_count(&scheduler.clock), 1);
            let forwarded = scheduler.promise().unwrap();
            settle(&forwarded, Value::Promise(deferred.clone()), false);
            assert_eq!(Rc::strong_count(&scheduler.clock), 1);
            for _ in 0..2 {
                assert!(scheduler.adoption_job().is_some());
                scheduler.run_adoption().unwrap();
            }
            for promise in [&direct, &deferred, &forwarded] {
                let before = scheduler.clock.get();
                settle(promise, Value::String("ignored".into()), true);
                assert_eq!(scheduler.clock.get(), before);
                assert!(matches!(
                    promise.borrow().state,
                    PromiseState::Number { .. }
                        | PromiseState::Bool { .. }
                        | PromiseState::Primitive { .. }
                ));
                let Settlement::Fulfilled(observed) = settlement(promise) else {
                    panic!()
                };
                match (&input, observed) {
                    (Value::Number(a), Value::Number(b)) => assert_eq!(a.to_bits(), b.to_bits()),
                    (Value::Bool(a), Value::Bool(b)) => assert_eq!(*a, b),
                    (Value::Primitive(ka, a), Value::Primitive(kb, b)) => {
                        assert_eq!((*ka, a.0), (kb, b.0))
                    }
                    _ => panic!("settlement changed the scalar type"),
                }
            }
            assert_storage(&scheduler, 0);
        }
    }

    #[test]
    fn forwarded_rejection_keeps_the_adopters_own_handled_status() {
        for registered in [None, Some(0), Some(1), Some(2)] {
            let mut s = Scheduler::default();
            let source = s
                .settled_promise(Value::String("bad".into()), true)
                .unwrap();
            let adopted = s.promise().unwrap();
            if registered == Some(0) {
                s.register_wait(&adopted);
            }
            settle(&adopted, Value::Promise(source.clone()), false);
            for stage in 1..=2 {
                if registered == Some(stage) {
                    s.register_wait(&adopted);
                }
                assert!(s.adoption_job().is_some());
                s.run_adoption().unwrap();
                assert_eq!(adopted.borrow().ready(), stage == 2);
            }
            assert_storage(&s, 6);
            assert_eq!(
                s.rejected(),
                registered.is_none().then(|| Value::String("bad".into()))
            );
            assert!(s.rejected().is_none());
        }
    }

    #[test]
    fn scalar_promise_reuse_is_exclusive_and_keeps_heap_charges() {
        let mut s = Scheduler::default();
        let first = s.settled_promise(Value::Bool(true), false).unwrap();
        let live = s.settled_promise(Value::Number(2.0), false).unwrap();
        assert!(!Rc::ptr_eq(&first, &live));
        s.register_wait(&first);
        let address = Rc::as_ptr(&first);
        drop(first);
        assert_eq!(s.storage_bound(), 0);
        let replacement = s.settled_promise(Value::String("é".into()), false).unwrap();
        assert_eq!(Rc::as_ptr(&replacement), address);
        assert!(matches!(
            replacement.borrow().state,
            PromiseState::String { handled: false, .. }
        ));
        assert_eq!(replacement.borrow().order, 4);
        assert_eq!(s.allocations, 3);
        assert_eq!(s.storage_bound(), 2);
        assert_storage(&s, 2);
        assert!(Rc::ptr_eq(&s.promises[0], &live));
        assert!(Rc::ptr_eq(&s.promises[1], &replacement));

        // Even a weak observer must see the old promise disappear.
        let weak = Rc::downgrade(&live);
        drop(live);
        let pending = s.promise().unwrap();
        assert!(weak.upgrade().is_none());
        assert!(!pending.borrow().ready());
        assert_eq!(pending.borrow().order, 0);
        assert_eq!(s.promises.len(), 2);
    }

    #[test]
    fn private_await_recycled_typed_promise_releases_children_in_registry_order() {
        let mut native = crate::NativeState::default();
        let s = &mut native.asynchronous;
        let parent = s.promise().unwrap();
        let child = s.settled_promise(Value::String("held".into()), false).unwrap();
        let weak_child = Rc::downgrade(&child);
        let array = native.values.new_array(vec![Some(Value::Promise(child))], 0).unwrap();
        settle(&parent, array, false);
        let address = Rc::as_ptr(&parent);
        assert_eq!(s.storage_bytes(), 4);
        drop(parent);

        // The child's only strong owners were the array and the registry.
        // Delaying array release until the end of retain would leave it alive.
        let spare = s.reclaim_promises(true).expect("sole typed owner is reusable");
        assert_eq!(Rc::as_ptr(&spare), address);
        assert!(!spare.borrow().ready());
        assert!(weak_child.upgrade().is_none());
        assert!(s.promises.is_empty());
        assert_eq!(s.storage_bytes(), 0);

        let observed = s.settled_promise(Value::Buffer(Rc::from([1u8, 2])), false).unwrap();
        let weak = Rc::downgrade(&observed);
        drop(observed);
        assert!(s.reclaim_promises(true).is_none());
        assert!(weak.upgrade().is_none());
    }

    #[test]
    fn initial_child_registration_clears_idle_and_still_reclaims_unowned_promises() {
        let mut s = Scheduler::default();
        let owner = s.promise().unwrap();
        assert!(s.consume_lone_await(&owner));
        assert!(s.stable_checkpoint());
        let order = s.register_private_wait().unwrap();
        assert_eq!((order, s.allocations), (4, 1));
        assert!(!s.idle_checkpoint());
        assert_eq!(s.promises.len(), 1);
        let weak = Rc::downgrade(&owner);
        drop(owner);
        assert_eq!(s.register_private_wait().unwrap(), 6);
        assert!(weak.upgrade().is_none());
        assert!(s.promises.is_empty());
    }

    #[test]
    fn queued_scalars_consume_promise_capacity_until_resume_or_disposal() {
        let mut s = Scheduler::default();
        let mut keep = (0..MAX_ASYNC - 1).map(|_| s.promise().unwrap()).collect::<Vec<_>>();
        let order = s.register_private_wait().unwrap();
        s.tasks.push_back(Task {
            function: 0, registers: SavedRegisters::save(vec![Some(Value::Bool(true))], false),
            pc: 1, await_pc: 0, destination: 0, registered_order: order, ready_order: order,
            waiting: None, completion: keep[0].clone(),
        });
        assert_eq!(order, 2);
        assert_eq!(ready_order(&s.tasks[0]), Some((order, order)));
        assert!(s.has_ready_microtask());
        assert!(s.promise().unwrap_err().contains("live promise limit"));
        assert!(s.register_private_wait().unwrap_err().contains("live promise limit"));
        assert!(s.settled_promise(Value::Bool(false), false).is_err());
        let same = s.settled_promise(Value::Promise(keep[1].clone()), false).unwrap();
        assert!(Rc::ptr_eq(&same, &keep[1]));
        assert_eq!(s.clock.get(), order);
        assert_eq!(s.allocations, MAX_ASYNC as u64 - 1);
        keep.pop();
        let next = s.promise().unwrap();
        assert!(s.promise().is_err());
        s.tasks.pop_front();
        assert!(s.promise().is_ok());
        assert!(!next.borrow().ready());
    }

    #[test]
    fn full_registry_preserves_direct_resolution_and_rejects_new_jobs_before_ticking() {
        let mut s = Scheduler::default();
        let mut live = (0..MAX_ASYNC)
            .map(|i| s.settled_promise(Value::Number(i as f64), false).unwrap())
            .collect::<Vec<_>>();
        assert!(s.settled_promise(Value::Undefined, true).is_err());
        let same = s
            .settled_promise(Value::Promise(live[0].clone()), false)
            .unwrap();
        assert!(Rc::ptr_eq(&live[0], &same));
        assert_eq!(s.allocations, MAX_ASYNC as u64);
        assert_eq!(s.clock.get(), MAX_ASYNC as u64);
        // One Promise without an owner makes room before the next one fails.
        drop(live.remove(17));
        let pending = s.promise().unwrap();
        assert!(matches!(
            pending.borrow().state,
            PromiseState::Pending { clock: Some(_), .. }
        ));
        assert_eq!(s.promises.len(), MAX_ASYNC);
        assert_eq!(s.allocations, MAX_ASYNC as u64 + 1);
        settle(&pending, Value::Number(9.0), false);
        assert_eq!(pending.borrow().order, MAX_ASYNC as u64 + 1);
    }

    #[test]
    fn a_long_registry_keeps_few_settled_promises_and_releases_them_when_idle() {
        let mut s = Scheduler::default();
        let live: Vec<_> = (0..500).map(|_| s.promise().unwrap()).collect();
        let text = Rc::new(crate::ErrorValue { name: "Error", message: "payload".into(), errors: None });
        let owners = || Rc::strong_count(&text) - 1;
        for i in 0..2000 {
            let first = s.settled_promise(Value::Error(text.clone()), false).unwrap();
            let last = s.settled_promise(Value::Error(text.clone()), false).unwrap();
            drop(last);
            assert!(owners() <= 500 / (SHARE - 1) + 2, "{} at {i}", owners());
            drop(first);
        }
        // The next call reuses the newest one at once.
        let newest = Rc::as_ptr(&s.settled_promise(Value::Null, false).unwrap());
        assert_eq!(Rc::as_ptr(&s.promise().unwrap()), newest);
        // An idle owner has nothing to register, so its checkpoints sweep.
        for _ in 0..500 / (8 * SHARE) + 1 { assert!(s.rejected().is_none()); }
        assert_eq!((s.promises.len(), owners()), (live.len(), 0));
    }

    #[test]
    fn settled_promises_are_reclaimed_but_unhandled_rejections_are_retained() {
        let mut s = Scheduler::default();
        for i in 0..2000 {
            let p = s.promise().unwrap();
            settle(&p, Value::Number(i as f64), false);
        }
        assert!(s.promises.len() < 3);
        let p = s.promise().unwrap();
        settle(&p, Value::String("unhandled".into()), true);
        drop(p);
        assert_eq!(s.rejected(), Some(Value::String("unhandled".into())));
        assert!(s.rejected().is_none());
    }
    #[test]
    fn reset_breaks_closure_cell_and_promise_cycles() {
        let mut s = Scheduler::default();
        let Value::Cell(c) = s.cell(Value::Null).unwrap() else {
            unreachable!()
        };
        let weak = crate::variable::CellRef::downgrade(&c);
        let callback = s
            .callable(Callable::Function {
                function: 0,
                captures: vec![Value::Cell(c.clone())],
            })
            .unwrap();
        *c.borrow_mut() = callback;
        drop(c);
        let a = s.promise().unwrap();
        let b = s.promise().unwrap();
        settle(&a, Value::Promise(b.clone()), false);
        settle(&b, Value::Promise(a.clone()), false);
        let wa = Rc::downgrade(&a);
        drop(a);
        drop(b);
        drop(s);
        assert!(weak.upgrade().is_none());
        assert!(wa.upgrade().is_none());
    }
    #[test]
    fn captured_values_share_a_bounded_heap() {
        let mut s = Scheduler::default();
        let mut keep = Vec::new();
        for _ in 0..65 {
            keep.push(s.cell(Value::String("x".repeat(65536).into())).unwrap());
        }
        assert_eq!(s.storage_bytes(), 65 * 65536);
        assert!(s.check_storage().unwrap_err().contains("4 MiB"));
    }
    #[test]
    fn pending_awaiters_follow_resolution_order() {
        let mut s = Scheduler::default();
        let a = s.promise().unwrap();
        let b = s.promise().unwrap();
        let completion = s.promise().unwrap();
        let task = |waiting| Task {
            function: 0,
            registers: SavedRegisters::default(),
            pc: 0,
            await_pc: 0,
            destination: 0,
            ready_order: 0,
            registered_order: 0,
            waiting: Some(waiting),
            completion: completion.clone(),
        };
        let ta = task(a.clone());
        let tb = task(b.clone());
        settle(&b, Value::Null, false);
        settle(&a, Value::Null, false);
        assert!(ready_order(&tb) < ready_order(&ta));
    }
    #[test]
    fn awaiting_settled_promise_queues_at_await_time() {
        let mut s = Scheduler::default();
        let early = s.promise().unwrap();
        settle(&early, Value::Null, false);
        let later = s.promise().unwrap();
        let completion = s.promise().unwrap();
        let a = Task {
            function: 0,
            registers: SavedRegisters::default(),
            pc: 0,
            await_pc: 0,
            destination: 0,
            ready_order: 0,
            registered_order: 0,
            waiting: Some(later.clone()),
            completion: completion.clone(),
        };
        settle(&later, Value::Null, false);
        let b = Task {
            function: 0,
            registers: SavedRegisters::default(),
            pc: 0,
            await_pc: 0,
            destination: 0,
            ready_order: s.next_order(),
            registered_order: 0,
            waiting: Some(early),
            completion,
        };
        assert!(ready_order(&a) < ready_order(&b));
    }

    #[test]
    fn sparse_resume_reuses_only_a_fitting_empty_spare_and_keeps_exact_charges() {
        for (pack, capacity, occupied) in [(true, 32, false), (true, 8, false),
            (true, 32, true), (false, 32, false)]
        {
            let mut spare = Vec::with_capacity(capacity);
            if occupied { spare.push(Some(Value::Bool(true))); }
            let address = spare.as_ptr();
            let mut original = vec![None; 24];
            original[3] = Some(Value::String("old".into()));
            original[21] = Some(Value::from(u64::MAX));
            let saved = SavedRegisters::suspend(original, pack, 3);
            let (registers, bytes) = saved.resume_into(
                &mut [(3, Value::String("catch".into()))], &mut spare,
            ).unwrap();
            let reused = pack && capacity >= 24 && !occupied;
            assert_eq!(registers.as_ptr() == address, reused);
            assert_eq!(spare.capacity() == 0, reused);
            if occupied { assert_eq!(spare, [Some(Value::Bool(true))]); }
            assert_eq!(bytes, 5);
            assert_eq!(registers.len(), 24);
            assert_eq!(registers[3], Some(Value::String("catch".into())));
            assert_eq!(registers[21], Some(Value::from(u64::MAX)));
            assert_eq!(registers.iter().flatten().count(), 2);
        }
    }

    #[test]
    fn resume_charges_overwrites_and_oversized_or_dead_payloads() {
        for size in [1, 65530, 65531, 65534, 65535, 65536] {
            for may_pack in [false, true] {
                let mut registers = vec![None; 24];
                registers[2] = Some(Value::String("x".repeat(size).into()));
                registers[15] = Some(Value::String("gone".into()));
                let saved = SavedRegisters::suspend(registers, may_pack, size + 99);
                assert_eq!(saved.direct_bytes(), size + 4);
                assert_eq!(matches!(saved, SavedRegisters::Sparse { .. }), may_pack);
                if let SavedRegisters::Sparse { bytes, .. } = &saved {
                    assert_eq!(*bytes, u16::try_from(size + 4).unwrap_or(u16::MAX));
                }
                let (_, bytes) = saved.resume(&mut [
                    (2, Value::String("first".into())),
                    (2, Value::String("second".into())),
                    (15, Value::Number(7.0)),
                ]).unwrap();
                assert_eq!(bytes, 6);
            }
        }
    }

    #[test]
    fn lone_await_requires_the_running_owner_and_no_peers() {
        let mut s = Scheduler::default();
        let owner = s.promise().unwrap();
        let foreign = Scheduler::default().promise().unwrap();
        let before = (s.allocations, s.clock.get());
        assert!(!s.consume_lone_await(&foreign));
        s.tasks.push_back(Task {
            function: 0, registers: SavedRegisters::default(), pc: 1, await_pc: 0,
            destination: 0, registered_order: 1, ready_order: 1,
            waiting: None, completion: owner.clone(),
        });
        assert!(!s.consume_lone_await(&owner));
        s.tasks.clear();
        s.clock.aside.set(1);
        assert!(!s.consume_lone_await(&owner));
        s.clock.aside.set(0);
        assert_eq!((s.allocations, s.clock.get()), before);
        s.reaction(owner.clone(), ReactionAction::Finally {
            callback: Value::Undefined, completion: owner.clone(),
        }).unwrap();
        let registered = s.clock.get();
        assert!(!s.consume_lone_await(&owner));
        assert_eq!((s.allocations, s.clock.get()), (before.0, registered));
        s.reactions.clear();
        assert!(s.consume_lone_await(&owner));
        assert_eq!((s.allocations, s.clock.get()), (before.0, registered + 2));
        assert!(s.repeat_ready());
        // A second entry needs the ordinary ordered sweep even if it
        // is already dead and will leave exactly one registered Promise.
        drop(s.promise().unwrap());
        assert!(!s.consume_lone_await(&owner));
        assert!(!s.repeat_ready());
        assert!(s.consume_ready_await(None).unwrap());
        assert_eq!(s.promises.len(), 1);
        s.clock.set(u64::MAX - 1);
        assert!(s.consume_lone_await(&owner));
        assert_eq!(s.clock.get(), u64::MAX);
        assert!(!s.repeat_ready());
    }

    #[test]
    fn private_resume_proves_only_an_idle_parent_child_pair() {
        fn pair() -> (Scheduler, Rc<RefCell<Promise>>) {
            let mut s = Scheduler::default();
            let completion = s.promise().unwrap();
            let child = s.promise().unwrap();
            s.register_private_wait().unwrap();
            let (registered_order, ready_order) = s.register_wait(&child);
            s.tasks.push_back(Task {
                function: 0, registers: SavedRegisters::default(), pc: 1, await_pc: 0,
                destination: 0, registered_order, ready_order, waiting: Some(child.clone()), completion,
            });
            (s, child)
        }

        let (mut s, child) = pair();
        let before = (s.allocations, s.clock.get());
        s.note_private_resume(&child);
        assert!(s.repeat_ready());
        assert_eq!((s.allocations, s.clock.get()), before);
        s.consume_stable_repeat();
        assert_eq!((s.allocations, s.clock.get()), (before.0, before.1 + 2));
        settle(&child, Value::Bool(true), false);
        assert!(!s.repeat_ready());
        assert!(s.has_ready_microtask());
        s.note_private_resume(&child);
        assert!(!s.repeat_ready());

        let (mut s, child) = pair();
        let outer = s.tasks[0].completion.clone();
        s.tasks[0].waiting = Some(outer.clone());
        s.note_private_resume(&child);
        assert!(!s.repeat_ready());
        s.tasks[0].waiting = Some(child.clone());
        s.tasks[0].ready_order = 1;
        s.note_private_resume(&child);
        assert!(!s.repeat_ready());
        s.tasks[0].ready_order = 0;
        s.reaction(child.clone(), ReactionAction::Finally {
            callback: Value::Undefined, completion: outer,
        }).unwrap();
        s.note_private_resume(&child);
        assert!(!s.repeat_ready());
        s.reactions.clear();
        s.clock.aside.set(1);
        s.note_private_resume(&child);
        assert!(!s.repeat_ready());
        s.clock.aside.set(0);
        drop(s.promise().unwrap());
        s.note_private_resume(&child);
        assert!(!s.repeat_ready());
        assert!(s.consume_repeated_discard().unwrap());
        assert_eq!(s.promises.len(), 2);
        assert!(!s.repeat_ready()); // The real sweep removed a dead owner.

        let (mut s, child) = pair();
        s.clock.set(u64::MAX);
        s.note_private_resume(&child);
        assert!(!s.repeat_ready());
    }

    #[test]
    fn repeat_gate_needs_a_stable_idle_checkpoint_and_spare_capacity() {
        let mut s = Scheduler::default();
        assert!(!s.repeat_ready());
        let keep = (0..MAX_ASYNC - 1).map(|_| s.promise().unwrap()).collect::<Vec<_>>();
        assert!(s.consume_ready_await(None).unwrap());
        assert!(!s.repeat_ready());
        // Only a pass over the whole registry proves that nothing is left.
        let waits = (0..).find(|_| s.consume_repeated_discard().unwrap() && s.repeat_ready()).unwrap();
        assert!(waits <= MAX_ASYNC / SHARE);
        let before = (s.allocations, s.clock.get());
        assert!(s.repeat_ready());
        assert_eq!((s.allocations, s.clock.get()), before);
        s.consume_stable_repeat();
        assert_eq!((s.allocations, s.clock.get()), (before.0, before.1 + 2));
        // A pending task would fit only after scanning the queue.
        s.tasks.push_back(Task {
            function: 0, registers: SavedRegisters::default(), pc: 1, await_pc: 0,
            destination: 0, registered_order: s.clock.get(), ready_order: 0,
            waiting: Some(keep[0].clone()), completion: keep[1].clone(),
        });
        assert!(!s.repeat_ready());
        assert!(s.consume_repeated_discard().unwrap());
        s.tasks.pop_front();
        assert!(s.repeat_ready());
        s.next_order();
        assert!(!s.repeat_ready());
        s.clock.set(u64::MAX - 1);
        s.clock.remember_idle(Checkpoint::Stable);
        s.allocations = u64::MAX;
        assert!(s.repeat_ready());
        s.consume_stable_repeat();
        assert_eq!((s.allocations, s.clock.get()), (u64::MAX, u64::MAX));
        assert!(!s.repeat_ready());
    }

    #[test]
    fn external_settlement_revokes_stable_repeats_before_the_next_probe() {
        let mut s = Scheduler::default();
        let waiting = s.promise().unwrap();
        let completion = s.promise().unwrap();
        s.reaction(waiting.clone(), ReactionAction::Finally {
            callback: Value::Undefined, completion,
        }).unwrap();
        assert!(s.consume_scalar_transition().unwrap());
        assert!(s.repeat_ready());
        s.consume_stable_repeat();
        s.forget_discard_proof();
        assert!(s.idle_checkpoint() && !s.stable_checkpoint());
        assert!(s.consume_scalar_transition().unwrap());
        assert!(s.repeat_ready());

        // Settling via the Promise only touches the shared clock. Its
        // reaction must run before another in-place continuation.
        settle(&waiting, Value::Null, false);
        let before = (s.allocations, s.clock.get());
        assert!(!s.idle_checkpoint() && !s.stable_checkpoint());
        assert!(s.has_ready_microtask());
        assert!(!s.consume_repeated_discard().unwrap());
        assert_eq!((s.allocations, s.clock.get()), before);
    }

    #[test]
    fn repeat_counters_match_private_wait_through_word_carry_and_saturation() {
        let low_max = u64::from(u32::MAX);
        let counts = [0, 1, low_max - 3, low_max - 2, low_max - 1, low_max,
            low_max + 1, (5 << 32) + 7, u64::MAX - 3, u64::MAX - 2, u64::MAX - 1, u64::MAX];
        for order in counts {
            let mut s = Scheduler::default();
            // The first private wait is also the admission check when
            // the clock has already saturated.
            s.clock.set(order);
            assert!(s.consume_scalar_transition().unwrap());
            // A timer owner can start at zero without an earlier
            // checkpoint. Its compact admission must match the full
            // private wait, including a carry.
            let mut lone = Scheduler::default();
            let owner = lone.promise().unwrap();
            lone.clock.set(order);
            assert!(lone.consume_lone_await(&owner));
            let mut expected = order.saturating_add(2);
            for _ in 0..4 {
                assert_eq!((s.allocations, s.clock.get()), (0, expected));
                assert_eq!(s.idle_checkpoint(), expected != u64::MAX);
                assert_eq!(s.repeat_ready(), expected != u64::MAX);
                assert_eq!((lone.allocations, lone.clock.get()), (1, expected));
                assert_eq!(lone.idle_checkpoint(), s.idle_checkpoint());
                assert_eq!(lone.repeat_ready(), s.repeat_ready());
                if !s.repeat_ready() { break; }
                s.consume_stable_repeat();
                lone.consume_stable_repeat();
                expected = expected.saturating_add(2);
            }
        }
    }

    #[test]
    fn repeated_discards_prune_transitive_drops_and_recheck_after_collection() {
        let mut s = Scheduler::default();
        let earlier = s.promise().unwrap();
        let later = s.settled_promise(Value::Promise(earlier), true).unwrap();
        later.borrow_mut().mark_handled();
        drop(later);
        assert!(s.consume_repeated_discard().unwrap());
        assert_eq!(s.promises.len(), 1);
        assert!(!s.stable_checkpoint());
        assert!(s.consume_repeated_discard().unwrap());
        assert!(s.promises.is_empty());
        let live = s.promise().unwrap();
        assert!(s.consume_repeated_discard().unwrap());
        assert!(s.stable_checkpoint());
        let before = (s.allocations, s.clock.get());
        assert!(s.consume_repeated_discard().unwrap());
        assert_eq!((s.allocations, s.clock.get()), (before.0, before.1 + 2));
        drop(live);
        s.forget_discard_proof();
        assert!(s.consume_repeated_discard().unwrap());
        assert!(s.promises.is_empty());
    }

    #[test]
    fn enqueue_transfers_only_a_current_bound_and_charges_wrapper_and_live_roots() {
        let mut s = Scheduler::default();
        let cell = s.cell(Value::String("before".into())).unwrap();
        let completion = s.promise().unwrap();
        assert_eq!(s.storage_bytes(), 6);
        let Value::Cell(cell) = &cell else { unreachable!() };
        *cell.borrow_mut() = Value::Null;
        let input = Value::String("wrapper".into());
        let waiting = s.settled_promise(input, false).unwrap();
        let (registered_order, ready_order) = s.register_wait(&waiting);
        s.enqueue_await(Task {
            function: 0, pc: 1, await_pc: 0, destination: 0,
            registers: SavedRegisters::save(vec![Some(Value::String("saved".into()))], false),
            ready_order, registered_order, waiting: Some(waiting), completion: completion.clone(),
        });
        assert_eq!(s.storage_bound(), 6 + 7 + 5); // Kept the old conservative charge.
        assert_eq!(s.storage_bytes(), 7 + 5);
        settle(&completion, Value::String("new".into()), false);
        assert_eq!(s.storage_bound(), 7 + 5 + 3);
    }

    #[test]
    fn every_adoption_is_counted_until_it_settles_or_the_owner_ends() {
        let mut native = crate::NativeState::default();
        let s = &mut native.asynchronous;
        let a = s.promise().unwrap();
        let b = s.promise().unwrap();
        settle(&a, Value::Promise(b.clone()), false);
        settle(&b, Value::Promise(a.clone()), false);
        let probe = Rc::downgrade(&a);
        drop((a, b));
        // The collector preserves these scheduler obligations.
        native.collect_cycles();
        let s = &mut native.asynchronous;
        assert_eq!(s.clock.aside.get(), 2);
        assert!(s.has_ready_microtask());
        for p in &s.promises { p.borrow_mut().clear(); }
        s.promises.clear();
        s.clear_jobs();
        assert_eq!((s.clock.aside.get(), probe.strong_count()), (0, 0));

        let mut seed = 1234u32;
        for _ in 0..32 {
            let roots: Vec<_> = (0..16).map(|_| s.promise().unwrap()).collect();
            for _ in 0..96 {
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                let p = &roots[(seed >> 28) as usize];
                match (seed >> 16) % 5 {
                    0 => settle(p, Value::Null, false),
                    1 => settle(p, Value::Promise(roots[(seed as usize >> 8) & 15].clone()), false),
                    2 => if s.adoption_job().is_some() { s.run_adoption().unwrap(); },
                    _ => { let _ = s.consume_ready_await(None); },
                }
                let mut actual = 0;
                let mut ready = false;
                for promise in &s.promises {
                    if let PromiseState::Adopt { next, forwarding, .. } = &promise.borrow().state {
                        actual += 1;
                        ready |= !*forwarding || next.borrow().ready();
                    }
                }
                assert_eq!(s.clock.aside.get(), actual);
                assert_eq!(s.has_ready_microtask(), ready);
                assert_eq!(s.adoption_job().is_some(), ready);
            }
            for p in &roots { p.borrow_mut().clear(); }
            s.clear_jobs();
            drop(roots);
            s.prune_promises();
        }
    }

    #[test]
    fn an_empty_microtask_checkpoint_expires_when_new_work_becomes_ready() {
        let mut s = Scheduler::default();
        let waiting = s.promise().unwrap();
        let pending = s.promise().unwrap();
        let completion = s.promise().unwrap();
        s.reaction(waiting.clone(), ReactionAction::Finally {
            callback: Value::Undefined, completion: completion.clone(),
        }).unwrap();
        let before = s.clock.get();
        for _ in 0..8 {
            assert!(s.consume_ready_await(None).unwrap());
        }
        assert_eq!(s.clock.get(), before + 16);
        assert!(!s.pending());
        settle(&waiting, Value::Number(2.0), false);
        let ready = s.clock.get();
        assert!(s.ready() && s.pending());
        assert!(!s.consume_ready_await(Some(&waiting)).unwrap());
        assert_eq!(s.clock.get(), ready);
        s.reactions.clear();
        assert!(s.consume_ready_await(Some(&waiting)).unwrap());
        settle(&completion, Value::Promise(pending.clone()), false);
        assert!(!s.consume_ready_await(None).unwrap());
        s.run_adoption().unwrap();
        assert!(s.consume_ready_await(None).unwrap());
        settle(&pending, Value::Null, false);
        assert!(s.has_ready_microtask());
        s.run_adoption().unwrap();
        assert!(s.consume_ready_await(None).unwrap());
        s.clock.set(u64::MAX);
        assert!(s.consume_ready_await(None).unwrap());
        let target = s.promise().unwrap();
        s.reaction(waiting, ReactionAction::Finally {
            callback: Value::Undefined, completion: target,
        }).unwrap();
        assert!(s.has_ready_microtask());
    }

    #[test]
    fn storage_bound_is_rescanned_after_growth() {
        let mut scheduler = Scheduler::default();
        let cell = scheduler.cell(Value::String("abc".into())).unwrap();
        assert_eq!(scheduler.storage_bytes(), 3);
        assert_eq!(scheduler.storage_bound(), 3);
        // A cell store moves the figure by the exact difference, as the
        // cell-store opcode does.
        let Value::Cell(slot) = &cell else { unreachable!() };
        *slot.borrow_mut() = Value::String("abcdef".into());
        scheduler.replace_cell_payload(3, 6);
        assert_eq!(scheduler.clock.payload.get(), 6);
        assert_eq!(scheduler.storage_bound(), 6);
        // Creating a promise counts an allocation; settling it advances the clock.
        let promise = scheduler.promise().unwrap();
        assert_eq!(scheduler.storage_bound(), 6);
        settle(&promise, Value::String("xy".into()), false);
        assert_eq!(scheduler.storage_bound(), 8);
        *slot.borrow_mut() = Value::Undefined;
        scheduler.replace_cell_payload(6, 0);
        assert_eq!(scheduler.storage_bound(), 2);
        assert_eq!(scheduler.storage_bytes(), 2);
        // An invalid figure stays invalid instead of moving from an old total.
        scheduler.forget_storage_bound();
        scheduler.replace_cell_payload(0, 5);
        assert_eq!(scheduler.clock.payload.get(), usize::MAX);
    }

    #[test]
    fn registrations_extend_a_current_bound_and_keep_it_above_the_exact_total() {
        let mut s = Scheduler::default();
        assert_eq!(s.storage_bytes(), 0);
        let cell = s.cell(Value::String("abc".into())).unwrap();
        assert_eq!(s.clock.payload.get(), 3);
        let closure = s.callable(Callable::Function {
            function: 0, captures: vec![cell.clone(), Value::String("four".into())].into(),
        }).unwrap();
        assert_eq!(s.clock.payload.get(), 7);
        assert_eq!(s.scan_storage_bytes(), 7);
        // Dropped owners leave a conservative figure until the next scan.
        drop((cell, closure));
        assert_eq!(s.scan_storage_bytes(), 0);
        assert_eq!(s.storage_bound(), 7);
        assert_eq!(s.storage_bytes(), 0);
    }

    // Settlements, copies through adoptions and reactions, suspended frames
    // and captured values all add their text. The end of one is only seen by
    // a scan.
    #[test]
    fn every_new_payload_extends_the_bound() {
        let mut seed = 77u32;
        let mut random = |n: usize| {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            (seed >> 8) as usize % n
        };
        for _ in 0..40 {
            let mut s = Scheduler::default();
            let mut promises: Vec<_> = (0..12).map(|_| s.promise().unwrap()).collect();
            let mut kept = Vec::new();
            for _ in 0..300 {
                let text = Value::String("x".repeat(random(50)).into());
                let i = random(promises.len());
                let p = promises[i].clone();
                match random(12) {
                    0 | 1 => settle(&p, text, random(4) == 0),
                    2 => settle(&p, Value::Promise(promises[random(12)].clone()), false),
                    3 => promises[i] = s.promise().unwrap(),
                    4 => promises[i] = s.settled_promise(text, false).unwrap(),
                    5 => kept.push(s.cell(text).unwrap()),
                    6 => kept.push(s.callable(Callable::Function { function: 0, captures: vec![text].into() }).unwrap()),
                    7 => s.reaction(p, ReactionAction::Preserve {
                        value: text, rejected: false, completion: promises[random(12)].clone(),
                    }).unwrap(),
                    8 => s.reaction(p, ReactionAction::Finally {
                        callback: Value::Undefined, completion: promises[random(12)].clone(),
                    }).unwrap(),
                    9 => {
                        let (registered_order, ready_order) = s.register_wait(&p);
                        s.enqueue_await(Task {
                            function: 0, pc: 1, await_pc: 0, destination: 0,
                            registers: SavedRegisters::save(vec![Some(text)], false),
                            ready_order, registered_order, waiting: Some(p), completion: promises[random(12)].clone(),
                        });
                    }
                    10 => { kept.pop(); }
                    _ => match Microtasks::default().take(&s) {
                        Some(Job::LostWaiter) => panic!("unexpected waiter allocation failure"),
                        Some(Job::Adopt) => s.run_adoption().unwrap(),
                        Some(Job::Reaction(i)) => {
                            let reaction = s.reactions.remove(i).or_else(|| match s.take_aside() {
                                Some(Waiter::Reaction(reaction)) => Some(reaction),
                                _ => None,
                            }).unwrap();
                            s.forward_without_callback(&reaction);
                        }
                        Some(Job::Resume(i)) => if s.tasks.remove(i).is_none() { s.take_aside().unwrap(); },
                        None => {}
                    },
                }
                let exact = s.scan_storage_bytes();
                assert!(s.clock.payload.get() >= exact);
                if random(20) == 0 { assert_eq!((s.storage_bytes(), s.clock.payload.get()), (exact, exact)); }
            }
        }
    }

    #[test]
    fn settled_values_do_not_wait_for_the_end_of_a_share() {
        let mut s = Scheduler::default();
        let mut waiting: Vec<_> = (0..4000).map(|_| s.promise().unwrap()).collect();
        let mut most = 0;
        for _ in 0..200 {
            drop(s.settled_promise(Value::String("x".repeat(10_000).into()), false).unwrap());
            // A live Promise in between hides the settled one from the tail.
            waiting.push(s.promise().unwrap());
            most = most.max(s.scan_storage_bytes());
        }
        assert!(most <= SETTLED_BYTES + 10_000, "{most}");
        assert_eq!(waiting.len(), 4200);
    }
}
