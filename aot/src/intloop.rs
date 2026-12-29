// SilicTS integer loop nest analysis (stage NG1). Project license not selected.
//! Integer versions of counted loop nests in fast native bodies.
//!
//! A nest qualifies when every Number value that its integer version keeps
//! in `i32`/`i64` is an exact integer without -0 whose interval (derived
//! from the trip counts) stays within its width and within +-(2^53 - 1), so
//! `sitofp` at every use and exit yields the identical binary64 value. For
//! each nest the analysis derives:
//!
//! - the counted loops: induction variable, normalized test, step and trip
//!   count (`integer::trip_count`, shared with the unsigned-slot proofs);
//! - an interval for every kept register, as nodes of a guard DAG over
//!   preheader leaves that is constant-folded at compile time;
//! - the class: `Static` (every condition folds to true, so only the
//!   integer loop is emitted), `Guarded` (a preheader guard selects the
//!   integer copy or the untouched binary64 loop), or a rejection with its
//!   first reason.
//!
//! The integer version keeps the original blocks, charges, checkpoints and
//! position stores and changes only the representation of the kept
//! registers. It is a native region of the registered body, never a strict
//! continuation (decision D1; out/ng1/design.md). `loopemit` lowers it.
use std::collections::HashMap;
use std::fmt::Write as _;

use crate::integer::{self, MAX_EXACT};
use crate::ir::{Function, Operation, Program};
use crate::values::{reads, successors, writes};
use uvm_runtime::aot::Constant;

const I32_MIN: i64 = i32::MIN as i64;
const I32_MAX: i64 = i32::MAX as i64;
/// Largest trip count of one loop per nest entry.
pub(crate) const MAX_TRIP: i64 = I32_MAX;
/// Relational tests tracked per loop pass (two fact bits each).
const MAX_TESTS: usize = 32;
/// Contradictory path facts: the path is infeasible.
const ALL: u64 = u64::MAX;
const EVEN: u64 = 0x5555_5555_5555_5555;
/// View kinds accepted by `uvm_aot_byte_window` (Uint8Array,
/// Uint8ClampedArray, DataView, Buffer).
pub(crate) const BYTE_VIEWS: u16 = 1 << 1 | 1 << 2 | 1 << 9 | 1 << 10;

type Bits = [u64; 4];

fn has(bits: &Bits, register: usize) -> bool {
    register < 256 && bits[register >> 6] >> (register & 63) & 1 != 0
}

fn put(bits: &mut Bits, register: usize) {
    if register < 256 {
        bits[register >> 6] |= 1 << (register & 63);
    }
}

/// The emitter's representation of a register (scalar `Kind`), flow-insensitive.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Rep {
    /// Native binary64 local: the only candidate for an integer shadow.
    Number,
    /// Native unsigned 32-bit local (`integer::unsigned_registers`).
    UInt32,
    Bool,
    /// Managed or other native kinds; never an integer operand.
    Other,
}

// A verified scalar producer, including a checked typed view read, may
// supply an exact f64 conversion. Take only the proven integer value range.
// Never hoist the read, its checks, or any assumptions about an aliased view.
// No 64-bit source is admitted here: conversion could round past 2^53.
fn widened_range(tag: Option<u8>) -> Option<(i64, i64)> {
    match tag? {
        6 => Some((0, u8::MAX as i64)),
        7 => Some((i8::MIN as i64, i8::MAX as i64)),
        8 => Some((0, u16::MAX as i64)),
        9 => Some((i16::MIN as i64, i16::MAX as i64)),
        10 => Some((0, u32::MAX as i64)),
        11 => Some((I32_MIN, I32_MAX)),
        _ => None,
    }
}

/// Which operations a versioned nest may contain.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Policy {
    /// The NG1 brief's list: pure scalar operations, verified scalar kernel
    /// calls, element reads and native scalar field access.
    Kernels,
    /// Any operation that cannot suspend or reach an application handler.
    /// Kept registers are converted exactly where the operation reads them.
    Effects,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Options {
    /// `--no-integer-loops` clears this (board A/B control).
    pub(crate) enabled: bool,
    pub(crate) policy: Policy,
    /// Largest guarded nest (instructions duplicated for its integer copy).
    pub(crate) max_nest_instructions: usize,
    /// One share of the duplicated instructions of a function.
    pub(crate) max_function_duplicate: usize,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            enabled: true,
            policy: Policy::Effects,
            max_nest_instructions: 512,
            max_function_duplicate: 1024,
        }
    }
}

/// Decode verified binary64 PRIMITIVE values into the arithmetic operations
/// used by this proof. The package, PCs, instruction charges, reads, writes
/// and fallback stay untouched. In particular, *never* reinterpret wrapping
/// machine integers, f32, mixed comparisons or numeric conversions this way.
pub(crate) fn number_operation(op: Operation) -> Operation {
    let Operation::Value { opcode: 60, a, b, c } = op else {
        return op;
    };
    let (0, selector, rhs) = crate::primitive::decode(c) else {
        return op;
    };
    let opcode = match selector {
        1..=3 => selector + 3,   // ADD, SUB, MUL
        6 if rhs == 0 => 13,     // NEG
        12..=14 => selector - 3, // EQ, LT, LE
        _ => return op,
    };
    Operation::Value { opcode, a, b, c: rhs }
}

/// One function body exactly as the fast-only emitter lowers it.
pub(crate) struct Input<'a> {
    pub(crate) program: &'a Program,
    pub(crate) function: &'a Function,
    pub(crate) reps: &'a [Rep],
    /// Per function id: a verified scalar kernel (an effect-free call).
    pub(crate) kernels: &'a [bool],
    /// The emitted body keeps a strict continuation.
    pub(crate) strict: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Reason {
    Disabled,
    StrictContinuation,
    BackwardBranch,
    Overlapping,
    MultipleEntry,
    CatchInNest,
    Suspension,
    ManagedEffect,
    BoxedFillCost,
    SizeCap,
    NoCountedTest,
    ManagedWrite,
    DynamicInduction,
    ZeroStep,
    BoundWritten,
    VariantInnerBound,
    VariantStep,
    StepBeforeTest,
    NotEqualStep,
    NotEqualUnreachable,
    UnknownBegin,
    TripOverflow,
    InductionRange,
    GuardAlwaysFails,
    NoNumberValues,
    /// Emission: a byte-window leaf over other view kinds (no query helper).
    WindowKind,
    /// Emission: the lowered text of the nest has a shape the integer copy
    /// cannot rewrite exactly (an outside reference into the nest, an
    /// unconvertible native use or an unknown exit).
    EmitShape,
    /// Emission: the function's integer copies exceed the IR byte cap.
    ByteCap,
    /// Emission: the body is not a verified typed single body.
    UntypedBody,
    /// Emission: the integer copy would still add, subtract or compare in
    /// binary64, or convert more values than `Version::conversions`.
    Binary64Remains,
}

impl Reason {
    pub(crate) fn slug(self) -> &'static str {
        match self {
            Self::Disabled => "disabled",
            Self::StrictContinuation => "strict-continuation",
            Self::BackwardBranch => "backward-branch",
            Self::Overlapping => "overlapping-loops",
            Self::MultipleEntry => "multiple-entry",
            Self::CatchInNest => "catch-in-nest",
            Self::Suspension => "suspension",
            Self::ManagedEffect => "managed-effect",
            Self::BoxedFillCost => "boxed-fill-cost",
            Self::SizeCap => "size-cap",
            Self::NoCountedTest => "no-counted-test",
            Self::ManagedWrite => "managed-write",
            Self::DynamicInduction => "dynamic-induction",
            Self::ZeroStep => "zero-step",
            Self::BoundWritten => "bound-written",
            Self::VariantInnerBound => "variant-inner-bound",
            Self::VariantStep => "variant-step",
            Self::StepBeforeTest => "step-before-test",
            Self::NotEqualStep => "not-equal-step",
            Self::NotEqualUnreachable => "not-equal-unreachable",
            Self::UnknownBegin => "unknown-begin",
            Self::TripOverflow => "trip-overflow",
            Self::InductionRange => "induction-range",
            Self::GuardAlwaysFails => "guard-always-fails",
            Self::NoNumberValues => "no-number-values",
            Self::WindowKind => "window-kind",
            Self::EmitShape => "emit-shape",
            Self::ByteCap => "byte-cap",
            Self::UntypedBody => "untyped-body",
            Self::Binary64Remains => "binary64-remains",
        }
    }
}

// ---------------------------------------------------------------------------
// Guard leaves: bit-level references of the emitted preheader checks.

/// Sign, integer part of |v| and whether a fraction remains, for a finite
/// |v| < 2^53. None for NaN, infinities and larger magnitudes. Integer
/// operations only, as the emitted guard (no soft-float calls).
fn split(bits: u64) -> Option<(bool, u64, bool)> {
    let negative = bits >> 63 != 0;
    let exponent = (bits >> 52 & 0x7ff) as i64;
    let mantissa = bits & ((1 << 52) - 1);
    if exponent == 0x7ff {
        return None;
    }
    if exponent == 0 {
        // +-0 and subnormals.
        return Some((negative, 0, mantissa != 0));
    }
    let significand = mantissa | 1 << 52;
    let shift = 1075 - exponent;
    if shift < 0 {
        return None;
    }
    if shift == 0 {
        return Some((negative, significand, false));
    }
    if shift > 52 {
        return Some((negative, 0, true));
    }
    Some((
        negative,
        significand >> shift,
        significand & ((1 << shift) - 1) != 0,
    ))
}

fn signed(negative: bool, magnitude: u64) -> Option<i64> {
    (magnitude <= MAX_EXACT as u64).then(|| {
        if negative {
            -(magnitude as i64)
        } else {
            magnitude as i64
        }
    })
}

/// `Leaf::Integer`: finite, integral, not -0, |v| <= 2^53 - 1.
pub(crate) fn integer_bits(bits: u64) -> Option<i64> {
    let (negative, magnitude, fraction) = split(bits)?;
    if fraction || negative && magnitude == 0 {
        return None;
    }
    signed(negative, magnitude)
}

/// `Leaf::Ceil`: exact ceiling of a finite |v| < 2^53 (-0 gives 0). For an
/// integer x, `x < v` iff `x < ceil(v)` and `x >= v` iff `x >= ceil(v)`.
pub(crate) fn ceil_bits(bits: u64) -> Option<i64> {
    let (negative, magnitude, fraction) = split(bits)?;
    if negative {
        signed(true, magnitude)
    } else {
        signed(false, magnitude + u64::from(fraction))
    }
}

/// `Leaf::Floor`: exact floor of a finite |v| < 2^53. For an integer x,
/// `x <= v` iff `x <= floor(v)` and `x > v` iff `x > floor(v)`.
pub(crate) fn floor_bits(bits: u64) -> Option<i64> {
    let (negative, magnitude, fraction) = split(bits)?;
    if negative {
        signed(true, magnitude + u64::from(fraction))
    } else {
        signed(false, magnitude)
    }
}

/// Integer element ranges of runtime/src/buffers.rs `read_number`.
pub(crate) fn kind_range(kind: u8) -> Option<(i64, i64)> {
    match kind {
        0 => Some((-128, 127)),
        1 | 2 | 10 => Some((0, 255)),
        3 => Some((-32768, 32767)),
        4 => Some((0, 65535)),
        5 => Some((I32_MIN, I32_MAX)),
        6 => Some((0, u32::MAX as i64)),
        _ => None,
    }
}

/// `Leaf::Window`: the receiver's view kind is in the mask.
#[cfg_attr(not(test), allow(dead_code))] // Reference for the guard emitter.
pub(crate) fn window_allows(kinds: u16, view_kind: u8) -> bool {
    view_kind < 16 && kinds >> view_kind & 1 != 0
}

fn mask_range(kinds: u16) -> Option<(i64, i64)> {
    let mut range: Option<(i64, i64)> = None;
    for kind in 0..16u8 {
        if kinds >> kind & 1 == 0 {
            continue;
        }
        // A DataView element read traps; it produces no value.
        if kind == 9 {
            continue;
        }
        let (lo, hi) = kind_range(kind)?;
        range = Some(range.map_or((lo, hi), |(a, b)| (a.min(lo), b.max(hi))));
    }
    range
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Leaf {
    /// `integer_bits` of a binary64 register at nest entry.
    Integer(usize),
    /// `ceil_bits`/`floor_bits`: only for a bound read by compares.
    Ceil(usize),
    Floor(usize),
    /// A native UInt32 register: always valid, zero-extended.
    Unsigned(usize),
    /// The receiver's view kind is in the mask (`uvm_aot_byte_window` or
    /// `uvm_aot_packed_window` returns a window). Its value is 0.
    Window {
        register: usize,
        kinds: u16,
    },
}

// ---------------------------------------------------------------------------
// Guard DAG: i64 expressions with checked arithmetic; overflow fails.

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(crate) struct NodeId(u32);

impl NodeId {
    /// Position in `Guard::nodes`; operands always precede their users.
    pub(crate) fn index(self) -> usize {
        self.0 as usize
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Node {
    Const(i64),
    /// Constant folding overflowed: every condition using it fails.
    Fail,
    Leaf(u16),
    Add(NodeId, NodeId),
    Sub(NodeId, NodeId),
    Mul(NodeId, NodeId),
    Min(NodeId, NodeId),
    Max(NodeId, NodeId),
    /// `integer::trip_count(begin, 0, limit, false, step)`; fails unless
    /// step >= 1.
    Trip {
        begin: NodeId,
        limit: NodeId,
        step: NodeId,
    },
}

/// Conditions are conjoined. `Any` is a disjunction of `left <= right`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Cond {
    Le(NodeId, NodeId),
    Any(Vec<(NodeId, NodeId)>),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Fold {
    True,
    False,
    Runtime,
}

impl Fold {
    fn and(self, other: Self) -> Self {
        match (self, other) {
            (Self::False, _) | (_, Self::False) => Self::False,
            (Self::Runtime, _) | (_, Self::Runtime) => Self::Runtime,
            _ => Self::True,
        }
    }
}

/// A node's mathematical value range, or None when unknown.
type Range = Option<(i128, i128)>;

/// The values a leaf can take when its check passes.
fn leaf_range(leaf: Leaf) -> (i128, i128) {
    match leaf {
        Leaf::Integer(_) | Leaf::Ceil(_) | Leaf::Floor(_) => {
            (-i128::from(MAX_EXACT), i128::from(MAX_EXACT))
        }
        Leaf::Unsigned(_) => (0, i128::from(u32::MAX)),
        Leaf::Window { .. } => (0, 0),
    }
}

/// `trip_value` in i128, for step >= 1: monotone (increasing in the limit,
/// decreasing in the begin value and the step).
fn trip_range(begin: i128, limit: i128, step: i128) -> Option<i128> {
    let distance = limit.checked_sub(begin)?;
    if distance <= 0 {
        Some(0)
    } else {
        Some(distance.checked_add(step - 1)? / step)
    }
}

#[derive(Clone, Debug, Default)]
pub(crate) struct Guard {
    pub(crate) leaves: Vec<Leaf>,
    pub(crate) nodes: Vec<Node>,
    pub(crate) conditions: Vec<Cond>,
    interned: HashMap<Node, NodeId>,
    /// Per node: its range from the leaves' domains alone, and whether it
    /// can fail for a reason other than i64 overflow (a trip count whose
    /// step may be below 1). Such a node never folds a condition to True.
    ranges: Vec<Range>,
    fallible: Vec<bool>,
    /// Leaves of conditions that folded to True or were dropped as implied:
    /// a leaf's own check (an integral value, a view kind) is a fact the
    /// nest relies on, so the guard keeps checking it.
    pinned: Vec<u16>,
}

impl Guard {
    fn intern(&mut self, node: Node) -> NodeId {
        if let Some(id) = self.interned.get(&node) {
            return *id;
        }
        let id = NodeId(self.nodes.len() as u32);
        let (range, fallible) = self.derive(node, &self.ranges, &self.fallible);
        self.nodes.push(node);
        self.ranges.push(range);
        self.fallible.push(fallible);
        self.interned.insert(node, id);
        id
    }

    /// The mathematical range of `node` (every value it takes when it does
    /// not fail) from its operands' ranges, and whether it can fail other
    /// than by i64 overflow.
    fn derive(&self, node: Node, ranges: &[Range], fallible: &[bool]) -> (Range, bool) {
        let range = |id: NodeId| ranges[id.index()];
        let fails = |id: NodeId| fallible[id.index()];
        let pair = |a: NodeId, b: NodeId| range(a).zip(range(b));
        match node {
            Node::Const(value) => (Some((value.into(), value.into())), false),
            Node::Fail => (None, true),
            Node::Leaf(index) => (Some(leaf_range(self.leaves[index as usize])), false),
            Node::Add(a, b) => (
                pair(a, b).and_then(|((al, ah), (bl, bh))| {
                    Some((al.checked_add(bl)?, ah.checked_add(bh)?))
                }),
                fails(a) || fails(b),
            ),
            Node::Sub(a, b) => (
                pair(a, b).and_then(|((al, ah), (bl, bh))| {
                    Some((al.checked_sub(bh)?, ah.checked_sub(bl)?))
                }),
                fails(a) || fails(b),
            ),
            // A square is never negative.
            Node::Mul(a, b) if a == b => (
                range(a).and_then(|(lo, hi)| {
                    let (small, large) = (lo.checked_mul(lo)?, hi.checked_mul(hi)?);
                    Some(if lo >= 0 {
                        (small, large)
                    } else if hi <= 0 {
                        (large, small)
                    } else {
                        (0, small.max(large))
                    })
                }),
                fails(a),
            ),
            Node::Mul(a, b) => (
                pair(a, b).and_then(|((al, ah), (bl, bh))| {
                    let products = [
                        al.checked_mul(bl)?,
                        al.checked_mul(bh)?,
                        ah.checked_mul(bl)?,
                        ah.checked_mul(bh)?,
                    ];
                    Some((*products.iter().min()?, *products.iter().max()?))
                }),
                fails(a) || fails(b),
            ),
            Node::Min(a, b) => (
                pair(a, b).map(|((al, ah), (bl, bh))| (al.min(bl), ah.min(bh))),
                fails(a) || fails(b),
            ),
            Node::Max(a, b) => (
                pair(a, b).map(|((al, ah), (bl, bh))| (al.max(bl), ah.max(bh))),
                fails(a) || fails(b),
            ),
            Node::Trip { begin, limit, step } => {
                // The value exists only for step >= 1.
                let fallible = fails(begin)
                    || fails(limit)
                    || fails(step)
                    || range(step).is_none_or(|(lo, _)| lo < 1);
                let value = match (range(begin), range(limit), range(step)) {
                    (Some((bl, bh)), Some((ll, lh)), Some((sl, sh))) if sh >= 1 => {
                        trip_range(bh, ll, sh).zip(trip_range(bl, lh, sl.max(1)))
                    }
                    _ => None,
                };
                (value, fallible)
            }
        }
    }

    /// Node ranges assuming `conds` hold: each node's derived range, cut by
    /// the conditions that compare it with a constant. Valid for the
    /// mathematical values whenever every one of `conds` holds.
    fn refined<'a>(&self, conds: impl Iterator<Item = &'a Cond>) -> (Vec<Range>, Vec<bool>) {
        let mut bounds = vec![(None, None); self.nodes.len()];
        for cond in conds {
            if let Cond::Le(a, b) = *cond {
                match (self.value(a), self.value(b)) {
                    (None, Some(k)) => {
                        let hi: &mut Option<i128> = &mut bounds[a.index()].1;
                        *hi = Some(hi.map_or(k.into(), |hi| hi.min(k.into())));
                    }
                    (Some(k), None) => {
                        let lo: &mut Option<i128> = &mut bounds[b.index()].0;
                        *lo = Some(lo.map_or(k.into(), |lo| lo.max(k.into())));
                    }
                    _ => {}
                }
            }
        }
        let mut ranges: Vec<Range> = Vec::with_capacity(self.nodes.len());
        let mut fallible = Vec::with_capacity(self.nodes.len());
        for (index, node) in self.nodes.iter().enumerate() {
            let (range, fails) = self.derive(*node, &ranges, &fallible);
            let range = match (range, bounds[index]) {
                (Some((lo, hi)), (low, high)) => Some((
                    low.map_or(lo, |low| lo.max(low)),
                    high.map_or(hi, |high| hi.min(high)),
                )),
                (None, (Some(low), Some(high))) => Some((low, high)),
                (None, _) => None,
            };
            ranges.push(range);
            fallible.push(fails);
        }
        (ranges, fallible)
    }

    /// Drop every condition that the kept ones imply. Conditions are tried
    /// one at a time against the conditions still kept, so the final set
    /// implies each dropped one (by induction in removal order).
    fn reduce(&mut self) {
        let mut order: Vec<usize> = (0..self.conditions.len()).collect();
        // The most complex conditions first: their nodes are interned last.
        let cost = |cond: &Cond| match cond {
            Cond::Le(a, b) => a.max(b).index(),
            Cond::Any(terms) => terms
                .iter()
                .map(|(a, b)| a.max(b).index())
                .max()
                .unwrap_or(0),
        };
        order.sort_by_key(|&index| std::cmp::Reverse(cost(&self.conditions[index])));
        let mut keep = vec![true; self.conditions.len()];
        for index in order {
            keep[index] = false;
            let kept = self
                .conditions
                .iter()
                .zip(&keep)
                .filter(|(_, kept)| **kept)
                .map(|(cond, _)| cond);
            let (ranges, fallible) = self.refined(kept);
            if self.fold_with(&self.conditions[index], &ranges, &fallible) != Fold::True {
                keep[index] = true;
            }
        }
        let dropped: Vec<Cond> = self
            .conditions
            .iter()
            .zip(&keep)
            .filter(|(_, kept)| !**kept)
            .map(|(cond, _)| cond.clone())
            .collect();
        for cond in &dropped {
            self.pin(cond);
        }
        let mut kept = keep.into_iter();
        self.conditions.retain(|_| kept.next().unwrap_or(true));
    }

    /// Per node, whether its own arithmetic cannot leave i64 once every
    /// condition holds: the range derived from its operands' refined
    /// ranges (never from bounds on the node itself) fits. If the guard
    /// passes, every operand that a condition uses is exact (by induction
    /// in node order), so the emitted guard may omit that overflow check.
    pub(crate) fn exact(&self) -> Vec<bool> {
        let (ranges, fallible) = self.refined(self.conditions.iter());
        let fits = |range: Range| {
            range.is_some_and(|(lo, hi)| lo >= i128::from(i64::MIN) && hi <= i128::from(i64::MAX))
        };
        self.nodes
            .iter()
            .map(|node| match *node {
                Node::Add(..) | Node::Sub(..) | Node::Mul(..) => {
                    fits(self.derive(*node, &ranges, &fallible).0)
                }
                Node::Trip { begin, limit, .. } => {
                    fits(self.derive(Node::Sub(limit, begin), &ranges, &fallible).0)
                }
                _ => true,
            })
            .collect()
    }

    pub(crate) fn node(&self, id: NodeId) -> Node {
        self.nodes[id.0 as usize]
    }

    pub(crate) fn value(&self, id: NodeId) -> Option<i64> {
        match self.node(id) {
            Node::Const(value) => Some(value),
            _ => None,
        }
    }

    fn failed(&self, id: NodeId) -> bool {
        self.node(id) == Node::Fail
    }

    fn constant(&mut self, value: i64) -> NodeId {
        self.intern(Node::Const(value))
    }

    fn leaf(&mut self, leaf: Leaf) -> NodeId {
        let index = match self.leaves.iter().position(|known| *known == leaf) {
            Some(index) => index,
            None => {
                self.leaves.push(leaf);
                self.leaves.len() - 1
            }
        };
        self.intern(Node::Leaf(index as u16))
    }

    fn folded(&mut self, value: Option<i64>) -> NodeId {
        match value {
            Some(value) => self.constant(value),
            None => self.intern(Node::Fail),
        }
    }

    fn add(&mut self, a: NodeId, b: NodeId) -> NodeId {
        if self.failed(a) || self.failed(b) {
            return self.intern(Node::Fail);
        }
        match (self.value(a), self.value(b)) {
            (Some(x), Some(y)) => self.folded(x.checked_add(y)),
            (Some(0), None) => b,
            (None, Some(0)) => a,
            (Some(c), None) => self.add_offset(b, c),
            (None, Some(c)) => self.add_offset(a, c),
            _ => self.intern(Node::Add(a.min(b), a.max(b))),
        }
    }

    /// `x + c`, folding `(y + d) + c` to `y + (d + c)`: the exact bound
    /// without the intermediate (folding never loses a failure that the
    /// mathematical bound would have).
    fn add_offset(&mut self, x: NodeId, c: i64) -> NodeId {
        if let Node::Add(p, q) = self.node(x) {
            let (inner, d) = match (self.value(p), self.value(q)) {
                (_, Some(d)) => (p, d),
                (Some(d), _) => (q, d),
                _ => (x, 0),
            };
            if inner != x {
                return match c.checked_add(d) {
                    Some(0) => inner,
                    Some(e) => {
                        let k = self.constant(e);
                        self.intern(Node::Add(inner.min(k), inner.max(k)))
                    }
                    None => self.intern(Node::Fail),
                };
            }
        }
        let k = self.constant(c);
        self.intern(Node::Add(x.min(k), x.max(k)))
    }

    fn sub(&mut self, a: NodeId, b: NodeId) -> NodeId {
        if self.failed(a) || self.failed(b) {
            return self.intern(Node::Fail);
        }
        match (self.value(a), self.value(b)) {
            (Some(x), Some(y)) => self.folded(x.checked_sub(y)),
            (None, Some(0)) => a,
            (None, Some(c)) => match c.checked_neg() {
                Some(c) => self.add_offset(a, c),
                None => self.intern(Node::Fail),
            },
            _ if a == b => self.constant(0),
            _ => self.intern(Node::Sub(a, b)),
        }
    }

    fn mul(&mut self, a: NodeId, b: NodeId) -> NodeId {
        if self.failed(a) || self.failed(b) {
            return self.intern(Node::Fail);
        }
        match (self.value(a), self.value(b)) {
            (Some(x), Some(y)) => self.folded(x.checked_mul(y)),
            (Some(0), None) | (None, Some(0)) => self.constant(0),
            (Some(1), None) => b,
            (None, Some(1)) => a,
            _ => self.intern(Node::Mul(a.min(b), a.max(b))),
        }
    }

    fn offset(&mut self, a: NodeId, value: i64) -> NodeId {
        let b = self.constant(value);
        self.add(a, b)
    }

    fn negate(&mut self, a: NodeId) -> NodeId {
        let zero = self.constant(0);
        self.sub(zero, a)
    }

    fn min(&mut self, a: NodeId, b: NodeId) -> NodeId {
        if self.failed(a) || self.failed(b) {
            return self.intern(Node::Fail);
        }
        match (self.value(a), self.value(b)) {
            (Some(x), Some(y)) => self.constant(x.min(y)),
            _ if a == b => a,
            _ => self.intern(Node::Min(a.min(b), a.max(b))),
        }
    }

    fn max(&mut self, a: NodeId, b: NodeId) -> NodeId {
        if self.failed(a) || self.failed(b) {
            return self.intern(Node::Fail);
        }
        match (self.value(a), self.value(b)) {
            (Some(x), Some(y)) => self.constant(x.max(y)),
            _ if a == b => a,
            _ => self.intern(Node::Max(a.min(b), a.max(b))),
        }
    }

    fn trip(&mut self, begin: NodeId, limit: NodeId, step: NodeId) -> NodeId {
        if self.failed(begin) || self.failed(limit) || self.failed(step) {
            return self.intern(Node::Fail);
        }
        match (self.value(begin), self.value(limit), self.value(step)) {
            (Some(b), Some(l), Some(s)) => self.folded(trip_value(b, l, s)),
            _ => self.intern(Node::Trip { begin, limit, step }),
        }
    }

    fn fold_le(&self, a: NodeId, b: NodeId, ranges: &[Range], fallible: &[bool]) -> Fold {
        if self.failed(a) || self.failed(b) {
            return Fold::False;
        }
        let total = !fallible[a.index()] && !fallible[b.index()];
        match (self.value(a), self.value(b)) {
            (Some(x), Some(y)) => {
                if x <= y {
                    Fold::True
                } else {
                    Fold::False
                }
            }
            _ if a == b && total => Fold::True,
            _ => match (ranges[a.index()], ranges[b.index()]) {
                // Always holds, and neither side can fail (a guard failure
                // on i64 overflow is only conservative).
                (Some((_, high)), Some((low, _))) if high <= low && total => Fold::True,
                // Fails whenever it is evaluated.
                (Some((low, _)), Some((_, high))) if low > high => Fold::False,
                _ => Fold::Runtime,
            },
        }
    }

    pub(crate) fn fold(&self, cond: &Cond) -> Fold {
        self.fold_with(cond, &self.ranges, &self.fallible)
    }

    fn fold_with(&self, cond: &Cond, ranges: &[Range], fallible: &[bool]) -> Fold {
        match cond {
            Cond::Le(a, b) => self.fold_le(*a, *b, ranges, fallible),
            Cond::Any(options) => {
                let mut result = Fold::False;
                for (a, b) in options {
                    match self.fold_le(*a, *b, ranges, fallible) {
                        Fold::True => return Fold::True,
                        Fold::Runtime => result = Fold::Runtime,
                        Fold::False => {}
                    }
                }
                result
            }
        }
    }

    /// Split `max(a, b) <= c` and `c <= min(a, b)` into simpler parts.
    fn parts(&self, cond: &Cond, out: &mut Vec<Cond>) {
        match cond {
            Cond::Le(a, b) => match (self.node(*a), self.node(*b)) {
                (Node::Max(x, y), _) => {
                    self.parts(&Cond::Le(x, *b), out);
                    self.parts(&Cond::Le(y, *b), out);
                }
                (_, Node::Min(x, y)) => {
                    self.parts(&Cond::Le(*a, x), out);
                    self.parts(&Cond::Le(*a, y), out);
                }
                _ => out.push(cond.clone()),
            },
            Cond::Any(_) => out.push(cond.clone()),
        }
    }

    /// Fold without recording anything.
    pub(crate) fn check(&self, conds: &[Cond]) -> Fold {
        let mut parts = Vec::new();
        for cond in conds {
            self.parts(cond, &mut parts);
        }
        parts
            .iter()
            .fold(Fold::True, |result, cond| result.and(self.fold(cond)))
    }

    /// Record the runtime parts of the conditions; returns their fold.
    pub(crate) fn require(&mut self, conds: &[Cond]) -> Fold {
        let mut parts = Vec::new();
        for cond in conds {
            self.parts(cond, &mut parts);
        }
        let mut result = Fold::True;
        for cond in parts {
            let fold = self.fold(&cond);
            result = result.and(fold);
            if fold == Fold::Runtime && !self.conditions.contains(&cond) {
                self.conditions.push(cond);
            } else if fold == Fold::True {
                self.pin(&cond);
            }
        }
        result
    }

    /// Keep checking the leaves of a condition that needs no runtime test.
    fn pin(&mut self, cond: &Cond) {
        let mut stack: Vec<NodeId> = match cond {
            Cond::Le(a, b) => vec![*a, *b],
            Cond::Any(terms) => terms.iter().flat_map(|(a, b)| [*a, *b]).collect(),
        };
        while let Some(id) = stack.pop() {
            match self.node(id) {
                Node::Leaf(index) => {
                    if !self.pinned.contains(&index) {
                        self.pinned.push(index);
                    }
                }
                Node::Add(a, b)
                | Node::Sub(a, b)
                | Node::Mul(a, b)
                | Node::Min(a, b)
                | Node::Max(a, b) => stack.extend([a, b]),
                Node::Trip { begin, limit, step } => stack.extend([begin, limit, step]),
                Node::Const(_) | Node::Fail => {}
            }
        }
    }

    #[cfg_attr(not(test), allow(dead_code))] // Reference for the guard emitter.
    /// Evaluate the guard as the emitted preheader does: every leaf value
    /// (None when its check fails) and every node in checked i64
    /// arithmetic. False on any failure.
    pub(crate) fn evaluate(&self, leaves: &[Option<i64>]) -> bool {
        let mut memo: Vec<Option<Option<i64>>> = vec![None; self.nodes.len()];
        let le = |a: NodeId, b: NodeId, memo: &mut Vec<Option<Option<i64>>>| match (
            self.eval(a, leaves, memo),
            self.eval(b, leaves, memo),
        ) {
            (Some(x), Some(y)) => Some(x <= y),
            _ => None,
        };
        for cond in &self.conditions {
            let holds = match cond {
                Cond::Le(a, b) => le(*a, *b, &mut memo) == Some(true),
                Cond::Any(options) => {
                    // Every term must be computable, as in the emitted code.
                    let mut any = false;
                    for (a, b) in options {
                        match le(*a, *b, &mut memo) {
                            Some(true) => any = true,
                            Some(false) => {}
                            None => return false,
                        }
                    }
                    any
                }
            };
            if !holds {
                return false;
            }
        }
        // Leaves referenced only by sources and entry values still fail.
        leaves.iter().take(self.leaves.len()).all(Option::is_some)
    }

    #[cfg_attr(not(test), allow(dead_code))]
    fn eval(
        &self,
        id: NodeId,
        leaves: &[Option<i64>],
        memo: &mut Vec<Option<Option<i64>>>,
    ) -> Option<i64> {
        if let Some(value) = memo[id.0 as usize] {
            return value;
        }
        let value = match self.node(id) {
            Node::Const(value) => Some(value),
            Node::Fail => None,
            Node::Leaf(index) => leaves.get(index as usize).copied().flatten(),
            Node::Add(a, b) => self
                .eval(a, leaves, memo)
                .zip(self.eval(b, leaves, memo))
                .and_then(|(x, y)| x.checked_add(y)),
            Node::Sub(a, b) => self
                .eval(a, leaves, memo)
                .zip(self.eval(b, leaves, memo))
                .and_then(|(x, y)| x.checked_sub(y)),
            Node::Mul(a, b) => self
                .eval(a, leaves, memo)
                .zip(self.eval(b, leaves, memo))
                .and_then(|(x, y)| x.checked_mul(y)),
            Node::Min(a, b) => self
                .eval(a, leaves, memo)
                .zip(self.eval(b, leaves, memo))
                .map(|(x, y)| x.min(y)),
            Node::Max(a, b) => self
                .eval(a, leaves, memo)
                .zip(self.eval(b, leaves, memo))
                .map(|(x, y)| x.max(y)),
            Node::Trip { begin, limit, step } => {
                let b = self.eval(begin, leaves, memo);
                let l = self.eval(limit, leaves, memo);
                let s = self.eval(step, leaves, memo);
                match (b, l, s) {
                    (Some(b), Some(l), Some(s)) => trip_value(b, l, s),
                    _ => None,
                }
            }
        };
        memo[id.0 as usize] = Some(value);
        value
    }

    /// Copy the nodes reachable from the conditions and the given leaves.
    /// Returns the new guard and the old-to-new leaf index map.
    fn compact(&self, keep: &[u16]) -> (Guard, Vec<Option<u16>>) {
        let mut out = Guard::default();
        let mut nodes: Vec<Option<NodeId>> = vec![None; self.nodes.len()];
        let mut leaves: Vec<Option<u16>> = vec![None; self.leaves.len()];
        for index in keep.iter().chain(&self.pinned) {
            let id = out.leaf(self.leaves[*index as usize]);
            if let Node::Leaf(new) = out.node(id) {
                leaves[*index as usize] = Some(new);
            }
        }
        for cond in &self.conditions {
            let copied = match cond {
                Cond::Le(a, b) => Cond::Le(
                    self.copy(*a, &mut out, &mut nodes, &mut leaves),
                    self.copy(*b, &mut out, &mut nodes, &mut leaves),
                ),
                Cond::Any(options) => Cond::Any(
                    options
                        .iter()
                        .map(|(a, b)| {
                            (
                                self.copy(*a, &mut out, &mut nodes, &mut leaves),
                                self.copy(*b, &mut out, &mut nodes, &mut leaves),
                            )
                        })
                        .collect(),
                ),
            };
            out.conditions.push(copied);
        }
        (out, leaves)
    }

    fn copy(
        &self,
        id: NodeId,
        out: &mut Guard,
        nodes: &mut Vec<Option<NodeId>>,
        leaves: &mut Vec<Option<u16>>,
    ) -> NodeId {
        if let Some(copied) = nodes[id.0 as usize] {
            return copied;
        }
        let copied = match self.node(id) {
            Node::Const(value) => out.constant(value),
            Node::Fail => out.intern(Node::Fail),
            Node::Leaf(index) => {
                let id = out.leaf(self.leaves[index as usize]);
                if let Node::Leaf(new) = out.node(id) {
                    leaves[index as usize] = Some(new);
                }
                id
            }
            Node::Add(a, b) => {
                let (a, b) = (
                    self.copy(a, out, nodes, leaves),
                    self.copy(b, out, nodes, leaves),
                );
                out.intern(Node::Add(a, b))
            }
            Node::Sub(a, b) => {
                let (a, b) = (
                    self.copy(a, out, nodes, leaves),
                    self.copy(b, out, nodes, leaves),
                );
                out.intern(Node::Sub(a, b))
            }
            Node::Mul(a, b) => {
                let (a, b) = (
                    self.copy(a, out, nodes, leaves),
                    self.copy(b, out, nodes, leaves),
                );
                out.intern(Node::Mul(a, b))
            }
            Node::Min(a, b) => {
                let (a, b) = (
                    self.copy(a, out, nodes, leaves),
                    self.copy(b, out, nodes, leaves),
                );
                out.intern(Node::Min(a, b))
            }
            Node::Max(a, b) => {
                let (a, b) = (
                    self.copy(a, out, nodes, leaves),
                    self.copy(b, out, nodes, leaves),
                );
                out.intern(Node::Max(a, b))
            }
            Node::Trip { begin, limit, step } => {
                let begin = self.copy(begin, out, nodes, leaves);
                let limit = self.copy(limit, out, nodes, leaves);
                let step = self.copy(step, out, nodes, leaves);
                out.intern(Node::Trip { begin, limit, step })
            }
        };
        nodes[id.0 as usize] = Some(copied);
        copied
    }

    pub(crate) fn describe(&self, id: NodeId) -> String {
        match self.node(id) {
            Node::Const(value) => value.to_string(),
            Node::Fail => "fail".into(),
            Node::Leaf(index) => self.describe_leaf(self.leaves[index as usize]),
            Node::Add(a, b) => format!("({} + {})", self.describe(a), self.describe(b)),
            Node::Sub(a, b) => format!("({} - {})", self.describe(a), self.describe(b)),
            Node::Mul(a, b) => format!("({} * {})", self.describe(a), self.describe(b)),
            Node::Min(a, b) => format!("min({}, {})", self.describe(a), self.describe(b)),
            Node::Max(a, b) => format!("max({}, {})", self.describe(a), self.describe(b)),
            Node::Trip { begin, limit, step } => {
                format!(
                    "trip({}, {}, {})",
                    self.describe(begin),
                    self.describe(limit),
                    self.describe(step)
                )
            }
        }
    }

    pub(crate) fn describe_cond(&self, cond: &Cond) -> String {
        match cond {
            Cond::Le(a, b) => format!("{} <= {}", self.describe(*a), self.describe(*b)),
            Cond::Any(options) => options
                .iter()
                .map(|(a, b)| format!("{} <= {}", self.describe(*a), self.describe(*b)))
                .collect::<Vec<_>>()
                .join(" || "),
        }
    }

    pub(crate) fn describe_leaf(&self, leaf: Leaf) -> String {
        match leaf {
            Leaf::Integer(r) => format!("integer(r{r})"),
            Leaf::Ceil(r) => format!("ceil(r{r})"),
            Leaf::Floor(r) => format!("floor(r{r})"),
            Leaf::Unsigned(r) => format!("u32(r{r})"),
            Leaf::Window { register, kinds } => format!("window(r{register},0x{kinds:x})"),
        }
    }
}

/// Passing tests of a normalized ascending counter (see `integer::trip_count`).
fn trip_value(begin: i64, limit: i64, step: i64) -> Option<i64> {
    if step < 1 {
        return None;
    }
    let trips = integer::trip_count(
        i128::from(begin),
        0,
        i128::from(limit),
        false,
        i128::from(step),
    );
    i64::try_from(trips).ok()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Span {
    lo: NodeId,
    hi: NodeId,
}

fn point(node: NodeId) -> Span {
    Span { lo: node, hi: node }
}

fn width_conds(guard: &mut Guard, span: Span, width: Width) -> [Cond; 2] {
    let (lo, hi) = match width {
        Width::I32 => (I32_MIN, I32_MAX),
        Width::I64 => (-MAX_EXACT, MAX_EXACT),
    };
    let lo = guard.constant(lo);
    let hi = guard.constant(hi);
    [Cond::Le(lo, span.lo), Cond::Le(span.hi, hi)]
}

// ---------------------------------------------------------------------------
// Emitter interface.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Width {
    I32,
    I64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Class {
    /// Every condition folds to true: emit only the integer loop.
    Static,
    /// The preheader guard selects the integer copy or the binary64 loop.
    Guarded,
}

/// An exact integer operand of the integer version.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Source {
    /// A kept register's integer shadow.
    Shadow(usize),
    /// A native UInt32 local, zero-extended.
    Unsigned(usize),
    /// A guard leaf's value, computed once at the preheader.
    Leaf(u16),
    Const(i64),
}

/// Lowering of one original instruction in the integer version. Every
/// other instruction keeps its lowering (charges, checkpoints, position
/// stores, helpers); a kept register it reads natively is converted with
/// `sitofp` at that use, which is exact.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum IntOp {
    Move {
        to: usize,
        from: Source,
    },
    /// ADD, SUB or MUL in the destination's width; intervals prove no overflow.
    Arith {
        opcode: u8,
        to: usize,
        left: Source,
        right: Source,
    },
    Negate {
        to: usize,
        from: Source,
    },
    /// EQ, LT or LE on integers; the Bool destination is unchanged.
    Compare {
        opcode: u8,
        left: Source,
        right: Source,
        /// Width and signedness of the integer compare (`compare_mode`).
        mode: CompareMode,
    },
    /// The original element read and checks; the loaded integer (or the
    /// helper's exactly integral result) goes into the shadow.
    Read {
        to: usize,
    },
}

/// How an integer compare is emitted. Every operand value fits the mode:
/// `U32` compares native UInt32 locals and non-negative literals unsigned,
/// `I32` needs a guard condition for each leaf operand (`analyze`), and
/// `I64` holds every exact operand.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CompareMode {
    U32,
    I32,
    I64,
}

/// The narrowest compare that holds both operands exactly. A leaf counts
/// as narrow: the analysis adds the condition that it lies in i32.
pub(crate) fn compare_mode(left: Source, right: Source, shadows: &[Option<Width>]) -> CompareMode {
    let unsigned = |source: Source| match source {
        Source::Unsigned(_) => true,
        Source::Const(value) => (0..=i64::from(u32::MAX)).contains(&value),
        _ => false,
    };
    let narrow = |source: Source| match source {
        Source::Shadow(r) => shadows.get(r).copied().flatten() == Some(Width::I32),
        Source::Const(value) => (I32_MIN..=I32_MAX).contains(&value),
        Source::Leaf(_) => true,
        Source::Unsigned(_) => false,
    };
    if unsigned(left) && unsigned(right) {
        CompareMode::U32
    } else if narrow(left) && narrow(right) {
        CompareMode::I32
    } else {
        CompareMode::I64
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Relation {
    Lt,
    Le,
    Gt,
    Ge,
    Ne,
}

impl Relation {
    fn text(self) -> &'static str {
        match self {
            Self::Lt => "<",
            Self::Le => "<=",
            Self::Gt => ">",
            Self::Ge => ">=",
            Self::Ne => "!==",
        }
    }

    fn mirror(self) -> Self {
        match self {
            Self::Lt => Self::Gt,
            Self::Le => Self::Ge,
            Self::Gt => Self::Lt,
            Self::Ge => Self::Le,
            Self::Ne => Self::Ne,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Step {
    /// Signed per-iteration deltas, all of one sign.
    Const { min: i64, max: i64 },
    /// `scale` times an invariant register on every path.
    Register { register: usize, scale: i64 },
}

#[derive(Clone, Debug)]
pub(crate) struct CountedLoop {
    pub(crate) header: usize,
    pub(crate) end: usize,
    pub(crate) test: usize,
    pub(crate) induction: usize,
    /// `induction + offset RELATION bound` holds on every path to a latch.
    pub(crate) relation: Relation,
    pub(crate) offset: i64,
    pub(crate) step: Step,
    /// Static trip count per entry, when it folds.
    pub(crate) trip: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Exit {
    pub(crate) from: usize,
    pub(crate) to: usize,
    /// The register of the handler at `to`, if an error takes this exit.
    pub(crate) caught: Option<usize>,
    /// Kept registers live at `to`: `sitofp` into their binary64 locals.
    pub(crate) materialize: Vec<usize>,
}

#[derive(Clone, Debug)]
pub(crate) struct Version {
    pub(crate) header: usize,
    pub(crate) end: usize,
    pub(crate) class: Class,
    pub(crate) loops: Vec<CountedLoop>,
    pub(crate) shadows: Vec<(usize, Width)>,
    /// Kept registers live at the header: their entry values.
    pub(crate) entry: Vec<(usize, Source)>,
    /// Empty conditions and leaves for `Class::Static`.
    pub(crate) guard: Guard,
    pub(crate) ops: Vec<(usize, IntOp)>,
    pub(crate) exits: Vec<Exit>,
    /// Native reads of kept registers by unchanged operations (sitofp each)
    /// that every iteration can run, and the values that a THROW writes back
    /// for a handler of the nest.
    pub(crate) conversions: usize,
    /// Which instructions from the header on every iteration can run.
    pub(crate) repeated: Vec<bool>,
    /// Instructions duplicated for the integer copy (0 when static).
    pub(crate) duplicated: usize,
    /// Also eligible under `Policy::Kernels`.
    pub(crate) kernels_only: bool,
}

/// Which instructions of `first..=last` lie on a cycle that stays between
/// these two. The way out of a loop runs once, so its cost does not count.
fn repeated(function: &Function, first: usize, last: usize) -> Vec<bool> {
    let count = last + 1 - first;
    let (mut next, mut previous) = (vec![Vec::new(); count], vec![Vec::new(); count]);
    let mut heads = std::collections::BTreeSet::new();
    for pc in first..=last {
        let mut edge = |target: usize| {
            if (first..=last).contains(&target) {
                next[pc - first].push(target - first);
                previous[target - first].push(pc - first);
                if target <= pc {
                    heads.insert(target - first);
                }
            }
        };
        successors(function, pc, &mut edge);
        if let Some(catch) = function.blocks[pc].catch {
            edge(catch.block);
        }
    }
    let reach = |from: usize, edges: &[Vec<usize>]| {
        let mut seen = vec![false; count];
        let mut work = vec![from];
        while let Some(at) = work.pop() {
            for &to in &edges[at] {
                if !std::mem::replace(&mut seen[to], true) {
                    work.push(to);
                }
            }
        }
        seen
    };
    let mut result = vec![false; count];
    // Every cycle has an edge that leads back and so passes its target.
    for head in heads {
        let (after, before) = (reach(head, &next), reach(head, &previous));
        for (at, on) in result.iter_mut().enumerate() {
            *on |= after[at] && before[at];
        }
    }
    result
}

#[derive(Clone, Debug)]
pub(crate) enum Outcome {
    Versioned(Version),
    Rejected {
        header: usize,
        end: usize,
        pc: usize,
        reason: Reason,
    },
}

#[cfg_attr(not(test), allow(dead_code))]
impl Outcome {
    pub(crate) fn reason(&self) -> Option<Reason> {
        match self {
            Self::Rejected { reason, .. } => Some(*reason),
            Self::Versioned(_) => None,
        }
    }

    pub(crate) fn version(&self) -> Option<&Version> {
        match self {
            Self::Versioned(version) => Some(version),
            Self::Rejected { .. } => None,
        }
    }
}

// ---------------------------------------------------------------------------
// Loop discovery.

#[derive(Clone, Debug)]
struct Loop {
    header: usize,
    end: usize,
    parent: Option<usize>,
    children: Vec<usize>,
    broken: Option<Reason>,
}

/// Back-edge intervals, properly nested. A backward branch or overlapping
/// intervals mark the loops involved.
fn find_loops(function: &Function) -> Vec<Loop> {
    let mut loops: Vec<Loop> = Vec::new();
    for block in &function.blocks {
        let (target, broken) = match block.operation {
            Operation::Jump { target } if target <= block.pc => (target, None),
            Operation::Branch { when_false, .. } if when_false <= block.pc => {
                (when_false, Some(Reason::BackwardBranch))
            }
            _ => continue,
        };
        match loops.iter_mut().find(|known| known.header == target) {
            Some(known) => {
                known.end = known.end.max(block.pc);
                known.broken = known.broken.or(broken);
            }
            None => loops.push(Loop {
                header: target,
                end: block.pc,
                parent: None,
                children: Vec::new(),
                broken,
            }),
        }
    }
    loops.sort_by(|a, b| a.header.cmp(&b.header).then(b.end.cmp(&a.end)));
    for i in 0..loops.len() {
        for j in 0..loops.len() {
            let (a, b) = (&loops[i], &loops[j]);
            if a.header < b.header && b.header <= a.end && a.end < b.end {
                loops[i].broken = Some(Reason::Overlapping);
                loops[j].broken = Some(Reason::Overlapping);
            }
        }
    }
    for i in 0..loops.len() {
        let parent = (0..loops.len())
            .filter(|&j| {
                j != i
                    && loops[j].header <= loops[i].header
                    && loops[i].end <= loops[j].end
                    && (loops[j].header, loops[j].end) != (loops[i].header, loops[i].end)
            })
            .min_by_key(|&j| loops[j].end - loops[j].header);
        loops[i].parent = parent;
        if let Some(parent) = parent {
            loops[parent].children.push(i);
        }
    }
    loops
}

/// Registers live before each instruction, including handler edges.
fn liveness(function: &Function) -> Vec<Bits> {
    let count = function.blocks.len();
    let mut live = vec![[0u64; 4]; count];
    for _ in 0..1024 {
        let mut changed = false;
        for pc in (0..count).rev() {
            let block = &function.blocks[pc];
            let mut out = [0u64; 4];
            successors(function, pc, |target| {
                for (word, bits) in out.iter_mut().zip(live[target]) {
                    *word |= bits;
                }
            });
            for register in writes(block.operation).into_iter().flatten() {
                if register < 256 {
                    out[register >> 6] &= !(1 << (register & 63));
                }
            }
            reads(block.operation, |register| put(&mut out, register));
            if let Some(catch) = block.catch {
                if catch.block < count {
                    for (word, bits) in out.iter_mut().zip(live[catch.block]) {
                        *word |= bits;
                    }
                }
            }
            if out != live[pc] {
                live[pc] = out;
                changed = true;
            }
        }
        if !changed {
            return live;
        }
    }
    vec![[u64::MAX; 4]; count]
}

// ---------------------------------------------------------------------------
// Per-loop symbolic pass.

/// A register value relative to the analyzed loop's header.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Sym {
    Unknown,
    /// A number literal that is not an exact integer (bits).
    Real(u64),
    /// header(base) + [lo, hi] + scale * header(step register).
    Lin {
        base: Option<usize>,
        lo: i64,
        hi: i64,
        step: Option<(usize, i64)>,
    },
}

impl Sym {
    fn exact(base: Option<usize>, value: i64) -> Self {
        Self::Lin {
            base,
            lo: value,
            hi: value,
            step: None,
        }
    }

    fn constant(self) -> Option<i64> {
        match self {
            Self::Lin {
                base: None,
                lo,
                hi,
                step: None,
            } if lo == hi => Some(lo),
            _ => None,
        }
    }

    /// `header(x) + c` exactly.
    fn register(self) -> Option<(usize, i64)> {
        match self {
            Self::Lin {
                base: Some(x),
                lo,
                hi,
                step: None,
            } if lo == hi => Some((x, lo)),
            _ => None,
        }
    }
}

fn shift(sym: Sym, lo: i64, hi: i64) -> Sym {
    match sym {
        Sym::Lin {
            base,
            lo: a,
            hi: b,
            step,
        } => match (a.checked_add(lo), b.checked_add(hi)) {
            (Some(lo), Some(hi)) if lo >= -MAX_EXACT && hi <= MAX_EXACT => {
                Sym::Lin { base, lo, hi, step }
            }
            _ => Sym::Unknown,
        },
        _ => Sym::Unknown,
    }
}

fn add_sym(x: Sym, y: Sym, written: &Bits, sign: i64) -> Sym {
    match (x, y) {
        (
            _,
            Sym::Lin {
                base: None,
                lo,
                hi,
                step: None,
            },
        ) => {
            if sign > 0 {
                shift(x, lo, hi)
            } else {
                shift(x, -hi, -lo)
            }
        }
        (
            Sym::Lin {
                base: None,
                lo,
                hi,
                step: None,
            },
            _,
        ) if sign > 0 => shift(y, lo, hi),
        (
            Sym::Lin { base, lo, hi, step },
            Sym::Lin {
                base: Some(s),
                lo: 0,
                hi: 0,
                step: None,
            },
        ) if !has(written, s) && base != Some(s) => {
            let step = match step {
                None => Some((s, sign)),
                Some((t, k)) if t == s => Some((s, k + sign)),
                Some(_) => return Sym::Unknown,
            };
            let step = step.filter(|(_, k)| *k != 0);
            Sym::Lin { base, lo, hi, step }
        }
        (
            Sym::Lin {
                base: Some(s),
                lo: 0,
                hi: 0,
                step: None,
            },
            Sym::Lin { base, lo, hi, step },
        ) if sign > 0 && !has(written, s) && base != Some(s) && step.is_none() => Sym::Lin {
            base,
            lo,
            hi,
            step: Some((s, 1)),
        },
        _ => Sym::Unknown,
    }
}

fn join_sym(a: Sym, b: Sym) -> Sym {
    if a == b {
        return a;
    }
    match (a, b) {
        (
            Sym::Lin { base, lo, hi, step },
            Sym::Lin {
                base: base2,
                lo: lo2,
                hi: hi2,
                step: step2,
            },
        ) if base == base2 && step == step2 => Sym::Lin {
            base,
            lo: lo.min(lo2),
            hi: hi.max(hi2),
            step,
        },
        _ => Sym::Unknown,
    }
}

fn normalize(facts: u64) -> u64 {
    if facts & (facts >> 1) & EVEN != 0 {
        ALL
    } else {
        facts
    }
}

#[derive(Clone, Debug)]
struct State {
    path: u64,
    sym: Vec<Sym>,
    /// Facts implied by the register holding true, false.
    imp: Vec<(u64, u64)>,
}

impl State {
    fn join(&mut self, other: &State) {
        for r in 0..self.sym.len() {
            let (ta, fa) = self.imp[r];
            let (tb, fb) = other.imp[r];
            self.imp[r] = (
                normalize(self.path | ta) & normalize(other.path | tb),
                normalize(self.path | fa) & normalize(other.path | fb),
            );
            self.sym[r] = join_sym(self.sym[r], other.sym[r]);
        }
        self.path &= other.path;
    }
}

#[derive(Clone, Copy, Debug)]
struct Site {
    /// Values of the b and c operands before the instruction.
    left: Sym,
    right: Sym,
    /// For buffer numeric reads (selector 26): the element kind operand.
    kind: Sym,
    /// The written value.
    value: Sym,
}

#[derive(Clone, Copy, Debug)]
struct Test {
    pc: usize,
    opcode: u8,
    left: Sym,
    right: Sym,
}

#[derive(Clone, Debug)]
struct Pass {
    header: usize,
    tests: Vec<Test>,
    /// Path facts on entry per pc - header; inside a child loop, the
    /// child's entry facts. None: unreachable from the header.
    facts: Vec<Option<u64>>,
    sites: Vec<Option<Site>>,
    latches: Vec<State>,
    children: Vec<(usize, State)>,
}

impl Pass {
    fn facts_at(&self, pc: usize) -> Option<u64> {
        pc.checked_sub(self.header)
            .and_then(|i| self.facts.get(i).copied().flatten())
    }

    fn site(&self, pc: usize) -> Option<&Site> {
        pc.checked_sub(self.header)
            .and_then(|i| self.sites.get(i))
            .and_then(Option::as_ref)
    }
}

struct Ctx<'a> {
    program: &'a Program,
    function: &'a Function,
    reps: &'a [Rep],
    kernels: &'a [bool],
    loops: Vec<Loop>,
    written: Vec<Bits>,
    passes: Vec<Option<Pass>>,
    live: Vec<Bits>,
}

impl<'a> Ctx<'a> {
    fn new(input: &Input<'a>) -> Self {
        let function = input.function;
        let loops = find_loops(function);
        let written = loops
            .iter()
            .map(|l| {
                let mut bits = [0u64; 4];
                for block in &function.blocks[l.header..=l.end] {
                    for register in block.defines() {
                        put(&mut bits, register);
                    }
                }
                bits
            })
            .collect();
        let mut ctx = Self {
            program: input.program,
            function,
            reps: input.reps,
            kernels: input.kernels,
            loops,
            written,
            passes: Vec::new(),
            live: if function.blocks.is_empty() {
                Vec::new()
            } else {
                liveness(function)
            },
        };
        ctx.passes = (0..ctx.loops.len()).map(|id| ctx.pass(id)).collect();
        ctx
    }

    fn rep(&self, register: usize) -> Rep {
        self.reps.get(register).copied().unwrap_or(Rep::Other)
    }

    fn literal(&self, index: usize) -> Sym {
        match self.program.constants.get(index) {
            Some(Constant::Number(value)) => match integer::exact_literal(self.program, index) {
                Some(value) => Sym::exact(None, value),
                None => Sym::Real(value.to_bits()),
            },
            _ => Sym::Unknown,
        }
    }

    /// Forward symbolic pass over one loop. Inner loops are summarized:
    /// registers they write become unknown and facts are kept.
    fn pass(&self, id: usize) -> Option<Pass> {
        let l = &self.loops[id];
        if l.broken.is_some() {
            return None;
        }
        let function = self.function;
        let (h, e) = (l.header, l.end);
        let registers = function.registers;
        let mut pass = Pass {
            header: h,
            tests: Vec::new(),
            facts: vec![None; e - h + 1],
            sites: vec![None; e - h + 1],
            latches: Vec::new(),
            children: Vec::new(),
        };
        let mut inputs: Vec<Option<State>> = vec![None; e - h + 1];
        inputs[0] = Some(State {
            path: 0,
            sym: (0..registers).map(|r| Sym::exact(Some(r), 0)).collect(),
            imp: vec![(0, 0); registers],
        });
        let mut pc = h;
        let mut error = false;
        while pc <= e {
            let Some(mut state) = inputs[pc - h].take() else {
                pc += 1;
                continue;
            };
            pass.facts[pc - h] = Some(state.path);
            let child = (pc != h)
                .then(|| {
                    l.children
                        .iter()
                        .copied()
                        .find(|&c| self.loops[c].header == pc)
                })
                .flatten();
            let mut send = |target: usize,
                            from: usize,
                            state: State,
                            inputs: &mut Vec<Option<State>>,
                            pass: &mut Pass| {
                if target == h {
                    pass.latches.push(state);
                } else if target > from && target <= e {
                    match &mut inputs[target - h] {
                        Some(known) => known.join(&state),
                        slot => *slot = Some(state),
                    }
                } else if target >= h && target <= e {
                    error = true;
                }
            };
            if let Some(child) = child {
                let c = &self.loops[child];
                if c.broken.is_some() || c.end > e {
                    return None;
                }
                for q in c.header..=c.end {
                    pass.facts[q - h] = Some(state.path);
                }
                pass.children.push((child, state.clone()));
                for r in 0..registers {
                    if has(&self.written[child], r) {
                        state.sym[r] = Sym::Unknown;
                        state.imp[r] = (0, 0);
                    }
                }
                for q in c.header..=c.end {
                    let mut targets = Vec::new();
                    successors(function, q, |t| targets.push(t));
                    targets.extend(function.blocks[q].catch.map(|catch| catch.block));
                    for t in targets {
                        if t < c.header || t > c.end {
                            send(t, c.end, state.clone(), &mut inputs, &mut pass);
                        }
                    }
                }
                pc = c.end + 1;
                continue;
            }
            // An operation that fails has not written its result.
            if let Some(catch) = function.blocks[pc].catch {
                let mut caught = state.clone();
                caught.sym[catch.register] = Sym::Unknown;
                caught.imp[catch.register] = (0, 0);
                send(catch.block, pc, caught, &mut inputs, &mut pass);
            }
            let operation = number_operation(function.blocks[pc].operation);
            match operation {
                Operation::Branch {
                    register,
                    when_false,
                } => {
                    let (t, f) = state.imp[register];
                    let taken = normalize(state.path | t);
                    let not_taken = normalize(state.path | f);
                    if not_taken != ALL {
                        let mut s = state.clone();
                        s.path = not_taken;
                        send(when_false, pc, s, &mut inputs, &mut pass);
                    }
                    if taken != ALL {
                        state.path = taken;
                        send(pc + 1, pc, state, &mut inputs, &mut pass);
                    }
                }
                Operation::Jump { target } => send(target, pc, state, &mut inputs, &mut pass),
                Operation::Return { .. } | Operation::Throw { .. } | Operation::Panic { .. } => {}
                _ => {
                    let site = self.transfer(
                        pc,
                        operation,
                        &mut state,
                        &self.written[id],
                        &mut pass.tests,
                    );
                    pass.sites[pc - h] = Some(site);
                    let mut targets = Vec::new();
                    successors(function, pc, |t| targets.push(t));
                    for t in targets {
                        send(t, pc, state.clone(), &mut inputs, &mut pass);
                    }
                }
            }
            pc += 1;
        }
        (!error).then_some(pass)
    }

    fn transfer(
        &self,
        pc: usize,
        operation: Operation,
        state: &mut State,
        written: &Bits,
        tests: &mut Vec<Test>,
    ) -> Site {
        let read = |r: usize| state.sym.get(r).copied().unwrap_or(Sym::Unknown);
        let mut site = Site {
            left: Sym::Unknown,
            right: Sym::Unknown,
            kind: Sym::Unknown,
            value: Sym::Unknown,
        };
        match operation {
            Operation::Value { opcode, b, c, .. } => {
                if b < state.sym.len() {
                    site.left = read(b);
                }
                if c < state.sym.len() {
                    site.right = read(c);
                }
                let mut imp = (0, 0);
                let value = match opcode {
                    0 => {
                        if let Some(Constant::Bool(value)) = self.program.constants.get(b) {
                            imp = if *value { (0, ALL) } else { (ALL, 0) };
                        }
                        self.literal(b)
                    }
                    3 => {
                        imp = state.imp[b];
                        read(b)
                    }
                    4 => add_sym(read(b), read(c), written, 1),
                    5 => add_sym(read(b), read(c), written, -1),
                    // The compiler emits a negative literal (`i > -10`) as a
                    // literal and NEG. Negating a nonzero integer is exact; a
                    // zero would become -0, which is no integer value.
                    13 => match read(b) {
                        Sym::Lin {
                            base: None,
                            lo,
                            hi,
                            step: None,
                        } if lo == hi && lo != 0 => Sym::exact(None, -lo),
                        Sym::Real(bits) if bits << 1 != 0 => Sym::Real(bits ^ 1 << 63),
                        _ => Sym::Unknown,
                    },
                    9..=11 => {
                        if tests.len() < MAX_TESTS {
                            let id = tests.len();
                            tests.push(Test {
                                pc,
                                opcode,
                                left: read(b),
                                right: read(c),
                            });
                            imp = (1 << (2 * id), 1 << (2 * id + 1));
                        }
                        Sym::Unknown
                    }
                    12 => {
                        let (t, f) = state.imp[b];
                        imp = (f, t);
                        Sym::Unknown
                    }
                    54 if b == 26 => {
                        site.kind = read((c & 0xffff) + 1);
                        Sym::Unknown
                    }
                    _ => Sym::Unknown,
                };
                site.value = value;
                let [first, second] = writes(operation);
                if let Some(r) = first {
                    state.sym[r] = value;
                    state.imp[r] = imp;
                }
                if let Some(r) = second {
                    state.sym[r] = Sym::Unknown;
                    state.imp[r] = (0, 0);
                }
            }
            Operation::KnownTagTest {
                destination,
                result,
            } => {
                state.sym[destination] = Sym::Unknown;
                state.imp[destination] = if result { (0, ALL) } else { (ALL, 0) };
            }
            Operation::Call { destination, .. } => {
                state.sym[destination] = Sym::Unknown;
                state.imp[destination] = (0, 0);
            }
            _ => {}
        }
        site
    }
}

// ---------------------------------------------------------------------------
// Accumulator increments: `r := r + term` / `r := r - term` sites.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Val {
    None,
    /// A copy of register r at version v.
    Cur(usize, u32),
    /// r@v + term or r@v - term (negated): up to two candidate pairs.
    Inc([Option<(usize, u32, usize, bool)>; 2]),
}

#[derive(Clone, Debug, Default)]
struct Writes {
    increments: Vec<(usize, usize, bool)>,
    resets: Vec<usize>,
}

/// Classify the writes of every register in [h, e]. Loop headers start
/// fresh versions, so a pattern never spans a back edge.
fn classify_writes(
    function: &Function,
    h: usize,
    e: usize,
    headers: &[usize],
) -> HashMap<usize, Writes> {
    let registers = function.registers;
    let mut next = 1u32;
    let mut fresh = || {
        next += 1;
        next
    };
    let mut inputs: Vec<Option<(Vec<u32>, Vec<Val>)>> = vec![None; e - h + 1];
    let mut result: HashMap<usize, Writes> = HashMap::new();
    for pc in h..=e {
        let (mut ver, mut val) = if headers.contains(&pc) {
            (
                (0..registers).map(|_| fresh()).collect::<Vec<_>>(),
                vec![Val::None; registers],
            )
        } else {
            match inputs[pc - h].take() {
                Some(state) => state,
                None => continue,
            }
        };
        let operation = number_operation(function.blocks[pc].operation);
        let view = |r: usize, ver: &[u32], val: &[Val]| match val[r] {
            Val::None => Val::Cur(r, ver[r]),
            other => other,
        };
        // An error leaves with the values before the instruction.
        let caught = function.blocks[pc].catch.map(|catch| {
            let (mut ver, mut val) = (ver.clone(), val.clone());
            result.entry(catch.register).or_default().resets.push(pc);
            ver[catch.register] = fresh();
            val[catch.register] = Val::None;
            (catch.block, ver, val)
        });
        let [first, second] = writes(operation);
        if let Some(a) = first {
            let value = match operation {
                Operation::Value { opcode: 3, b, .. } => view(b, &ver, &val),
                Operation::Value {
                    opcode: 4, b, c, ..
                } => {
                    let left = match view(b, &ver, &val) {
                        Val::Cur(x, v) => Some((x, v, c, false)),
                        _ => None,
                    };
                    let right = match view(c, &ver, &val) {
                        Val::Cur(y, w) => Some((y, w, b, false)),
                        _ => None,
                    };
                    if left.is_some() || right.is_some() {
                        Val::Inc([left, right])
                    } else {
                        Val::None
                    }
                }
                Operation::Value {
                    opcode: 5, b, c, ..
                } => match view(b, &ver, &val) {
                    Val::Cur(x, v) => Val::Inc([Some((x, v, c, true)), None]),
                    _ => Val::None,
                },
                _ => Val::None,
            };
            let entry = result.entry(a).or_default();
            match value {
                Val::Inc(pairs) => match pairs
                    .iter()
                    .flatten()
                    .find(|(x, v, _, _)| *x == a && *v == ver[a])
                {
                    Some((_, _, term, negated)) => entry.increments.push((pc, *term, *negated)),
                    None => entry.resets.push(pc),
                },
                // A copy of its own current value changes nothing.
                Val::Cur(x, v) if x == a && v == ver[a] => {}
                _ => entry.resets.push(pc),
            }
            ver[a] = fresh();
            val[a] = value;
        }
        if let Some(a) = second {
            result.entry(a).or_default().resets.push(pc);
            ver[a] = fresh();
            val[a] = Val::None;
        }
        let mut targets = Vec::from_iter(caught);
        successors(function, pc, |t| targets.push((t, ver.clone(), val.clone())));
        for (t, ver, val) in targets {
            if t <= pc || t > e || headers.contains(&t) {
                continue;
            }
            match &mut inputs[t - h] {
                Some((known_ver, known_val)) => {
                    for r in 0..registers {
                        if known_ver[r] != ver[r] {
                            known_ver[r] = fresh();
                        }
                        if known_val[r] != val[r] {
                            known_val[r] = Val::None;
                        }
                    }
                }
                slot => *slot = Some((ver, val)),
            }
        }
    }
    result
}

// ---------------------------------------------------------------------------
// Nest analysis.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    Integer,
    Ceil,
    Floor,
}

/// Rounding that keeps an integer comparison exact when a non-integral
/// operand of LT/LE is on the left or right.
fn rounding(opcode: u8, on_left: bool) -> Mode {
    match (opcode, on_left) {
        (10, false) | (11, true) => Mode::Ceil,
        (10, true) | (11, false) => Mode::Floor,
        _ => Mode::Integer,
    }
}

fn rounded(bits: u64, mode: Mode) -> Option<i64> {
    match mode {
        Mode::Integer => integer_bits(bits),
        Mode::Ceil => ceil_bits(bits),
        Mode::Floor => floor_bits(bits),
    }
}

#[derive(Clone, Copy, Debug)]
enum Bound {
    Const(i64),
    Real(u64),
    Register(usize, i64),
}

#[derive(Clone, Copy, Debug)]
struct Counted {
    loop_id: usize,
    induction: usize,
    pc: usize,
    stay: u64,
    opcode: u8,
    bound_on_left: bool,
    relation: Relation,
    offset: i64,
    bound: Bound,
    step: Step,
    ascending: bool,
}

#[derive(Clone, Copy, Debug)]
struct Shape {
    counted: Counted,
    /// Last passing header value (ascending: maximum; descending: minimum).
    passing: NodeId,
    header_span: Span,
    trip: NodeId,
}

#[derive(Clone, Debug)]
struct Fact {
    span: Span,
    /// Conditions this register's own instructions need (-0, windows).
    needs: Vec<Cond>,
    /// Prefers i32 (counters, element reads and their sums).
    narrow: bool,
}

#[derive(Clone, Debug)]
enum Memo {
    Fresh,
    Busy,
    Done(Option<Fact>),
}

struct Nest<'c, 'a> {
    ctx: &'c Ctx<'a>,
    options: &'c Options,
    root: usize,
    h: usize,
    e: usize,
    members: Vec<usize>,
    written: Bits,
    guard: Guard,
    modes: HashMap<usize, Mode>,
    entry: Vec<Option<i64>>,
    shapes: Vec<Shape>,
    /// Registers counted by some loop of the nest.
    inductions: Vec<usize>,
    writes: HashMap<usize, Writes>,
    accumulators: Vec<usize>,
    memo: Vec<Memo>,
}

type Rejection = (usize, Reason);

impl<'c, 'a> Nest<'c, 'a> {
    fn new(ctx: &'c Ctx<'a>, options: &'c Options, root: usize) -> Self {
        let l = &ctx.loops[root];
        let mut members = vec![root];
        let mut i = 0;
        while i < members.len() {
            let children = ctx.loops[members[i]].children.clone();
            members.extend(children);
            i += 1;
        }
        let registers = ctx.function.registers;
        Self {
            ctx,
            options,
            root,
            h: l.header,
            e: l.end,
            members,
            written: ctx.written[root],
            guard: Guard::default(),
            modes: HashMap::new(),
            entry: vec![None; registers],
            shapes: Vec::new(),
            inductions: Vec::new(),
            writes: HashMap::new(),
            accumulators: Vec::new(),
            memo: vec![Memo::Fresh; registers],
        }
    }

    fn pass(&self, id: usize) -> &Pass {
        self.ctx.passes[id].as_ref().expect("checked pass")
    }

    /// Innermost nest loop containing pc.
    fn innermost(&self, pc: usize) -> usize {
        let mut best = self.root;
        for &id in &self.members {
            let l = &self.ctx.loops[id];
            if l.header <= pc
                && pc <= l.end
                && l.end - l.header <= self.ctx.loops[best].end - self.ctx.loops[best].header
            {
                best = id;
            }
        }
        best
    }

    fn site(&self, pc: usize) -> Option<Site> {
        self.pass(self.innermost(pc)).site(pc).copied()
    }

    fn contains(&self, id: usize, pc: usize) -> bool {
        let l = &self.ctx.loops[id];
        l.header <= pc && pc <= l.end
    }

    fn after_test(&self, shape: &Shape, pc: usize) -> bool {
        self.pass(shape.counted.loop_id)
            .facts_at(pc)
            .is_some_and(|facts| facts != ALL && facts & shape.counted.stay != 0)
    }

    fn mode(&mut self, register: usize, wanted: Mode) -> Mode {
        let mode = match self.modes.get(&register) {
            Some(known) if *known != wanted => Mode::Integer,
            _ => wanted,
        };
        self.modes.insert(register, mode);
        mode
    }

    fn leaf_for(&mut self, register: usize, mode: Mode) -> Option<NodeId> {
        if let Some(value) = self.entry[register] {
            return Some(self.guard.constant(value));
        }
        match (self.ctx.rep(register), mode) {
            (Rep::UInt32, _) => Some(self.guard.leaf(Leaf::Unsigned(register))),
            (Rep::Number, Mode::Integer) => Some(self.guard.leaf(Leaf::Integer(register))),
            (Rep::Number, Mode::Ceil) => Some(self.guard.leaf(Leaf::Ceil(register))),
            (Rep::Number, Mode::Floor) => Some(self.guard.leaf(Leaf::Floor(register))),
            _ => None,
        }
    }

    /// An invariant register's exact value, only when its leaf is exact.
    fn invariant_span(&mut self, register: usize) -> Option<Span> {
        if let Some(value) = self.entry[register] {
            return Some(point(self.guard.constant(value)));
        }
        match self.ctx.rep(register) {
            Rep::UInt32 => Some(point(self.guard.leaf(Leaf::Unsigned(register)))),
            Rep::Number if self.modes.get(&register) == Some(&Mode::Integer) => {
                Some(point(self.guard.leaf(Leaf::Integer(register))))
            }
            _ => None,
        }
    }

    /// The value at nest entry of a register written in the nest.
    fn entry_node(&mut self, register: usize) -> Option<NodeId> {
        if let Some(value) = self.entry[register] {
            return Some(self.guard.constant(value));
        }
        match self.ctx.rep(register) {
            Rep::UInt32 => Some(self.guard.leaf(Leaf::Unsigned(register))),
            Rep::Number => Some(self.guard.leaf(Leaf::Integer(register))),
            _ => None,
        }
    }

    fn live_in(&self, register: usize) -> bool {
        self.ctx
            .live
            .get(self.h)
            .is_some_and(|bits| has(bits, register))
    }

    fn hull(&mut self, a: Span, b: Span) -> Span {
        Span {
            lo: self.guard.min(a.lo, b.lo),
            hi: self.guard.max(a.hi, b.hi),
        }
    }

    fn shift_span(&mut self, span: Span, lo: i64, hi: i64) -> Span {
        Span {
            lo: self.guard.offset(span.lo, lo),
            hi: self.guard.offset(span.hi, hi),
        }
    }

    fn structure(&self) -> Result<bool, Rejection> {
        let ctx = self.ctx;
        let function = ctx.function;
        let (h, e) = (self.h, self.e);
        for &id in &self.members {
            if let Some(reason) = ctx.loops[id].broken {
                return Err((ctx.loops[id].header, reason));
            }
        }
        for block in &function.blocks {
            let pc = block.pc;
            let mut targets = Vec::new();
            successors(function, pc, |t| targets.push(t));
            if let Some(catch) = block.catch {
                targets.push(catch.block);
            }
            for &id in &self.members {
                let l = &ctx.loops[id];
                if l.header <= pc && pc <= l.end {
                    continue;
                }
                if targets.iter().any(|&t| l.header < t && t <= l.end) {
                    return Err((pc, Reason::MultipleEntry));
                }
            }
        }
        let mut kernels_only = true;
        for pc in h..=e {
            let block = &function.blocks[pc];
            // An error leaves the nest or goes on further down in it.
            if block.catch.is_some_and(|catch| (h..=pc).contains(&catch.block)) {
                return Err((pc, Reason::CatchInNest));
            }
            if matches!(
                block.operation,
                Operation::Value {
                    opcode: 42 | 62 | 63 | 64,
                    ..
                }
            ) {
                return Err((pc, Reason::Suspension));
            }
            if !kernel_operation(number_operation(block.operation), ctx.kernels) {
                if self.options.policy == Policy::Kernels {
                    return Err((pc, Reason::ManagedEffect));
                }
                kernels_only = false;
            }
        }
        for &id in &self.members {
            if ctx.passes[id].is_none() {
                return Err((ctx.loops[id].header, Reason::BackwardBranch));
            }
        }
        Ok(kernels_only)
    }

    fn entry_values(&mut self) {
        let ctx = self.ctx;
        match ctx.loops[self.root].parent {
            None => {
                if let Some(values) = integer::entry_constants(ctx.program, ctx.function, self.h) {
                    for (r, value) in values.into_iter().enumerate().take(self.entry.len()) {
                        self.entry[r] = value;
                    }
                }
            }
            Some(parent) => {
                if let Some(pass) = &ctx.passes[parent] {
                    if let Some((_, state)) = pass.children.iter().find(|(c, _)| *c == self.root) {
                        for r in 0..self.entry.len() {
                            self.entry[r] = state.sym[r].constant();
                        }
                    }
                }
            }
        }
        // Registers written in the nest take their entry value from these
        // constants; invariant registers keep them for the whole nest.
    }

    /// Integer mode for invariant registers read by arithmetic.
    fn arithmetic_modes(&mut self) {
        for pc in self.h..=self.e {
            let Operation::Value {
                opcode: opcode @ (4..=6 | 13),
                b,
                c,
                ..
            } = number_operation(self.ctx.function.blocks[pc].operation)
            else {
                continue;
            };
            let Some(site) = self.site(pc) else { continue };
            let mut operands = vec![(b, site.left)];
            if opcode != 13 {
                operands.push((c, site.right));
            }
            for (register, sym) in operands {
                if register < self.entry.len()
                    && !has(&self.written, register)
                    && self.ctx.rep(register) == Rep::Number
                {
                    self.mode(register, Mode::Integer);
                }
                if let Sym::Lin { base, step, .. } = sym {
                    for x in base.into_iter().chain(step.map(|(s, _)| s)) {
                        if !has(&self.written, x) && self.ctx.rep(x) == Rep::Number {
                            self.mode(x, Mode::Integer);
                        }
                    }
                }
            }
        }
    }

    fn counted(&self, id: usize) -> Result<Counted, Rejection> {
        let ctx = self.ctx;
        let l = &ctx.loops[id];
        let pass = self.pass(id);
        let written = &ctx.written[id];
        if pass.latches.is_empty() {
            return Err((l.header, Reason::NoCountedTest));
        }
        // Per-iteration deltas of every register written in the loop.
        let delta = |r: usize| -> Option<(i64, i64, Option<(usize, i64)>)> {
            let mut result: Option<(i64, i64, Option<(usize, i64)>)> = None;
            for latch in &pass.latches {
                let Sym::Lin {
                    base: Some(base),
                    lo,
                    hi,
                    step,
                } = latch.sym[r]
                else {
                    return None;
                };
                if base != r {
                    return None;
                }
                result = match result {
                    None => Some((lo, hi, step)),
                    Some((a, b, s)) if s == step => Some((a.min(lo), b.max(hi), s)),
                    Some(_) => return None,
                };
            }
            result
        };
        let mut reason: Option<Rejection> = None;
        let note = |reason: &mut Option<Rejection>, pc: usize, why: Reason| {
            if reason.is_none() {
                *reason = Some((pc, why));
            }
        };
        for (index, test) in pass.tests.iter().enumerate() {
            let (yes, no) = (1u64 << (2 * index), 1u64 << (2 * index + 1));
            let polarity = if pass.latches.iter().all(|s| s.path & yes != 0) {
                true
            } else if pass.latches.iter().all(|s| s.path & no != 0) {
                false
            } else {
                continue;
            };
            let relation = match (test.opcode, polarity) {
                (10, true) => Relation::Lt,
                (10, false) => Relation::Ge,
                (11, true) => Relation::Le,
                (11, false) => Relation::Gt,
                (9, false) => Relation::Ne,
                _ => continue,
            };
            let candidate = |sym: Sym| match sym {
                Sym::Lin {
                    base: Some(v),
                    lo,
                    hi,
                    step,
                } if has(written, v) => Some((v, lo, hi, step)),
                _ => None,
            };
            let (iv, lo, hi, step_at_test, bound_sym, relation, bound_on_left) =
                match (candidate(test.left), candidate(test.right)) {
                    (Some((v, lo, hi, s)), _)
                        if delta(v).is_some() || candidate(test.right).is_none() =>
                    {
                        (v, lo, hi, s, test.right, relation, false)
                    }
                    (_, Some((v, lo, hi, s))) => (v, lo, hi, s, test.left, relation.mirror(), true),
                    _ => {
                        note(&mut reason, test.pc, Reason::NoCountedTest);
                        continue;
                    }
                };
            if step_at_test.is_some() {
                note(&mut reason, test.pc, Reason::StepBeforeTest);
                continue;
            }
            if lo != hi {
                note(&mut reason, test.pc, Reason::NoCountedTest);
                continue;
            }
            match ctx.rep(iv) {
                Rep::Number | Rep::UInt32 => {}
                _ => {
                    note(&mut reason, test.pc, Reason::DynamicInduction);
                    continue;
                }
            }
            let Some((dlo, dhi, dstep)) = delta(iv) else {
                let managed = (l.header..=l.end).any(|pc| {
                    let operation = number_operation(ctx.function.blocks[pc].operation);
                    writes(operation).contains(&Some(iv))
                        && !matches!(
                            operation,
                            Operation::Value {
                                opcode: 0 | 3 | 4 | 5,
                                ..
                            }
                        )
                });
                note(
                    &mut reason,
                    test.pc,
                    if managed {
                        Reason::ManagedWrite
                    } else {
                        Reason::NoCountedTest
                    },
                );
                continue;
            };
            let bound = match bound_sym {
                Sym::Real(bits) => Bound::Real(bits),
                sym => match (sym.constant(), sym.register()) {
                    (Some(value), _) => Bound::Const(value),
                    (_, Some((x, c))) if x != iv => {
                        if has(written, x) {
                            note(&mut reason, test.pc, Reason::BoundWritten);
                            continue;
                        }
                        if has(&self.written, x) {
                            note(&mut reason, test.pc, Reason::VariantInnerBound);
                            continue;
                        }
                        Bound::Register(x, c)
                    }
                    _ => {
                        note(
                            &mut reason,
                            test.pc,
                            if matches!(sym, Sym::Lin { base: Some(x), .. } if has(written, x)) {
                                Reason::BoundWritten
                            } else {
                                Reason::NoCountedTest
                            },
                        );
                        continue;
                    }
                },
            };
            let (step, ascending) = match dstep {
                Some((s, scale)) => {
                    if dlo != 0 || dhi != 0 {
                        note(&mut reason, test.pc, Reason::NoCountedTest);
                        continue;
                    }
                    if relation == Relation::Ne {
                        note(&mut reason, test.pc, Reason::NotEqualStep);
                        continue;
                    }
                    if has(&self.written, s) {
                        note(&mut reason, test.pc, Reason::VariantStep);
                        continue;
                    }
                    (
                        Step::Register { register: s, scale },
                        matches!(relation, Relation::Lt | Relation::Le),
                    )
                }
                None => {
                    if dlo <= 0 && dhi >= 0 {
                        note(&mut reason, test.pc, Reason::ZeroStep);
                        continue;
                    }
                    let ascending = dlo > 0;
                    let fits = match relation {
                        Relation::Lt | Relation::Le => ascending,
                        Relation::Gt | Relation::Ge => !ascending,
                        Relation::Ne => true,
                    };
                    if !fits {
                        note(&mut reason, test.pc, Reason::NoCountedTest);
                        continue;
                    }
                    if relation == Relation::Ne && !(dlo == dhi && dlo.abs() == 1) {
                        note(&mut reason, test.pc, Reason::NotEqualStep);
                        continue;
                    }
                    (Step::Const { min: dlo, max: dhi }, ascending)
                }
            };
            return Ok(Counted {
                loop_id: id,
                induction: iv,
                pc: test.pc,
                stay: if polarity { yes } else { no },
                opcode: test.opcode,
                bound_on_left,
                relation,
                offset: lo,
                bound,
                step,
                ascending,
            });
        }
        Err(reason.unwrap_or((l.header, Reason::NoCountedTest)))
    }

    /// The register's value at a loop's entry, from its parent's pass.
    fn begin(&mut self, counted: &Counted) -> Result<Span, Rejection> {
        let id = counted.loop_id;
        let l_header = self.ctx.loops[id].header;
        let iv = counted.induction;
        if id == self.root {
            let node = self
                .entry_node(iv)
                .ok_or((l_header, Reason::UnknownBegin))?;
            return Ok(point(node));
        }
        let parent = self.ctx.loops[id].parent.expect("nested member");
        let state = self
            .pass(parent)
            .children
            .iter()
            .find(|(c, _)| *c == id)
            .map(|(_, s)| s.sym[iv])
            .ok_or((l_header, Reason::UnknownBegin))?;
        match state {
            Sym::Lin {
                base: None,
                lo,
                hi,
                step: None,
            } => {
                let (lo, hi) = (self.guard.constant(lo), self.guard.constant(hi));
                Ok(Span { lo, hi })
            }
            Sym::Lin {
                base: Some(x),
                lo,
                hi,
                step: None,
            } => {
                if !has(&self.written, x) {
                    self.mode(x, Mode::Integer);
                    let node = self
                        .leaf_for(x, Mode::Integer)
                        .ok_or((l_header, Reason::UnknownBegin))?;
                    return Ok(self.shift_span(point(node), lo, hi));
                }
                // The symbolic value is relative to the parent's header: an
                // enclosing counter (already shaped, parents first) or a
                // value the parent receives from further out.
                let (span, _) = self
                    .base_at(parent, l_header, x)
                    .ok_or((l_header, Reason::UnknownBegin))?;
                Ok(self.shift_span(span, lo, hi))
            }
            _ => Err((l_header, Reason::UnknownBegin)),
        }
    }

    fn refined(&self, shape: &Shape) -> Span {
        if shape.counted.ascending {
            Span {
                lo: shape.header_span.lo,
                hi: shape.passing,
            }
        } else {
            Span {
                lo: shape.passing,
                hi: shape.header_span.hi,
            }
        }
    }

    fn shape(&mut self, counted: Counted) -> Result<Shape, Rejection> {
        let header = self.ctx.loops[counted.loop_id].header;
        let begin = self.begin(&counted)?;
        let bound = match counted.bound {
            Bound::Const(value) => self.guard.constant(value),
            Bound::Real(bits) => {
                let mode = if counted.relation == Relation::Ne {
                    Mode::Integer
                } else {
                    rounding(counted.opcode, counted.bound_on_left)
                };
                match rounded(bits, mode) {
                    Some(value) => self.guard.constant(value),
                    None => return Err((counted.pc, Reason::GuardAlwaysFails)),
                }
            }
            Bound::Register(x, c) => {
                let wanted = if c != 0 || counted.relation == Relation::Ne {
                    Mode::Integer
                } else {
                    rounding(counted.opcode, counted.bound_on_left)
                };
                let mode = self.mode(x, wanted);
                let node = self
                    .leaf_for(x, mode)
                    .ok_or((counted.pc, Reason::NoCountedTest))?;
                if c != 0 {
                    // The binary64 code adds c first: exact within 2^53.
                    let sum = self.guard.offset(node, c);
                    let limit = self.guard.constant(MAX_EXACT);
                    let floor = self.guard.constant(-MAX_EXACT);
                    if self
                        .guard
                        .require(&[Cond::Le(floor, sum), Cond::Le(sum, limit)])
                        == Fold::False
                    {
                        return Err((counted.pc, Reason::GuardAlwaysFails));
                    }
                    sum
                } else {
                    node
                }
            }
        };
        // Step magnitudes (smallest, largest) and their conditions.
        let (smin, smax) = match counted.step {
            Step::Const { min, max } => {
                if counted.ascending {
                    (self.guard.constant(min), self.guard.constant(max))
                } else {
                    (self.guard.constant(-max), self.guard.constant(-min))
                }
            }
            Step::Register { register, scale } => {
                self.mode(register, Mode::Integer);
                let leaf = self
                    .leaf_for(register, Mode::Integer)
                    .ok_or((counted.pc, Reason::VariantStep))?;
                let k = self.guard.constant(scale);
                let step = self.guard.mul(k, leaf);
                let one = self.guard.constant(1);
                let minus = self.guard.constant(-1);
                let (cond, magnitude) = if counted.ascending {
                    (Cond::Le(one, step), step)
                } else {
                    (Cond::Le(step, minus), self.guard.negate(step))
                };
                if self.guard.require(&[cond]) == Fold::False {
                    return Err((counted.pc, Reason::ZeroStep));
                }
                (magnitude, magnitude)
            }
        };
        let off = counted.offset;
        // Last passing header value.
        let passing = match (counted.ascending, counted.relation) {
            (true, Relation::Le) => self.guard.offset(bound, -off),
            (true, _) => {
                let t = self.guard.offset(bound, -off);
                self.guard.offset(t, -1)
            }
            (false, Relation::Ge) => self.guard.offset(bound, -off),
            (false, _) => {
                let t = self.guard.offset(bound, -off);
                self.guard.offset(t, 1)
            }
        };
        if counted.relation == Relation::Ne {
            // The counter must start on the bound's side, or it never meets it.
            let cond = if counted.ascending {
                let start = self.guard.offset(begin.hi, off);
                Cond::Le(start, bound)
            } else {
                let start = self.guard.offset(begin.lo, off);
                Cond::Le(bound, start)
            };
            if self.guard.require(&[cond]) == Fold::False {
                return Err((counted.pc, Reason::NotEqualUnreachable));
            }
        }
        let (header_span, trip) = if counted.ascending {
            let last = self.guard.add(passing, smax);
            let hi = self.guard.max(begin.hi, last);
            let limit = self.guard.offset(passing, 1);
            let trip = self.guard.trip(begin.lo, limit, smin);
            (Span { lo: begin.lo, hi }, trip)
        } else {
            let last = self.guard.sub(passing, smax);
            let lo = self.guard.min(begin.lo, last);
            let negated = self.guard.negate(passing);
            let limit = self.guard.offset(negated, 1);
            let start = self.guard.negate(begin.hi);
            let trip = self.guard.trip(start, limit, smin);
            (Span { lo, hi: begin.hi }, trip)
        };
        let max_trip = self.guard.constant(MAX_TRIP);
        if self.guard.require(&[Cond::Le(trip, max_trip)]) == Fold::False {
            return Err((header, Reason::TripOverflow));
        }
        Ok(Shape {
            counted,
            passing,
            header_span,
            trip,
        })
    }

    /// Executions of pc per nest entry: the product over enclosing loops of
    /// T (after the loop's test) or T + 1 (header region), checked.
    fn executions(&mut self, pc: usize) -> NodeId {
        let mut product = self.guard.constant(1);
        for shape in self.shapes.clone() {
            if !self.contains(shape.counted.loop_id, pc) {
                continue;
            }
            let count = if self.after_test(&shape, pc) {
                shape.trip
            } else {
                self.guard.offset(shape.trip, 1)
            };
            product = self.guard.mul(product, count);
        }
        product
    }

    /// Range (and the i32 preference) of `sym` at pc inside nest loop `l`.
    /// A pass describes registers relative to the header of the innermost
    /// loop containing pc (`site`), so `l` is `innermost(pc)` for site values.
    fn sym_fact_in(&mut self, l: usize, pc: usize, sym: Sym) -> Option<(Span, bool)> {
        match sym {
            Sym::Lin {
                base: None,
                lo,
                hi,
                step: None,
            } => {
                let (lo, hi) = (self.guard.constant(lo), self.guard.constant(hi));
                Some((Span { lo, hi }, true))
            }
            Sym::Lin {
                base: Some(x),
                lo,
                hi,
                step,
            } => {
                let (base, narrow) = self.base_at(l, pc, x)?;
                let mut span = self.shift_span(base, lo, hi);
                if let Some((s, scale)) = step {
                    if has(&self.written, s) {
                        return None;
                    }
                    let leaf = self.invariant_span(s)?.lo;
                    let k = self.guard.constant(scale);
                    let term = self.guard.mul(k, leaf);
                    span = Span {
                        lo: self.guard.add(span.lo, term),
                        hi: self.guard.add(span.hi, term),
                    };
                }
                Some((span, narrow))
            }
            _ => None,
        }
    }

    /// Range of register `x` at the header of nest loop `l`, seen from pc
    /// inside `l`: the counter span of `l` itself (up to the last passing
    /// value once pc follows the test), otherwise `x`'s value at the entry
    /// of `l` from the enclosing loop's pass when `l` does not write `x`,
    /// otherwise every value `x` takes in the nest (`range`).
    fn base_at(&mut self, l: usize, pc: usize, x: usize) -> Option<(Span, bool)> {
        if !has(&self.written, x) {
            return self.invariant_span(x).map(|span| (span, true));
        }
        let own = self
            .shapes
            .iter()
            .find(|s| s.counted.loop_id == l && s.counted.induction == x)
            .copied();
        if let Some(shape) = own {
            let span = if self.after_test(&shape, pc) {
                self.refined(&shape)
            } else {
                shape.header_span
            };
            return Some((span, true));
        }
        if l != self.root && !has(&self.ctx.written[l], x) {
            let parent = self.ctx.loops[l].parent?;
            let header = self.ctx.loops[l].header;
            let sym = self
                .pass(parent)
                .children
                .iter()
                .find(|(c, _)| *c == l)
                .map(|(_, state)| state.sym[x])?;
            return self.sym_fact_in(parent, header, sym);
        }
        let fact = self.range(x)?;
        Some((fact.span, fact.narrow))
    }

    /// Range of the value one write site gives `register`.
    fn site_fact(&mut self, pc: usize) -> Option<Fact> {
        let operation = number_operation(self.ctx.function.blocks[pc].operation);
        let site = self.site(pc);
        if let Some(site) = site {
            let l = self.innermost(pc);
            if let Some((span, narrow)) = self.sym_fact_in(l, pc, site.value) {
                return Some(Fact {
                    span,
                    needs: Vec::new(),
                    narrow,
                });
            }
        }
        match operation {
            Operation::Value { opcode: 0, b, .. } => {
                let value = integer::exact_literal(self.ctx.program, b)?;
                Some(Fact {
                    span: point(self.guard.constant(value)),
                    needs: Vec::new(),
                    narrow: true,
                })
            }
            Operation::Value {
                opcode: 3 | 70, b, ..
            } => {
                let fact = self.range(b)?;
                Some(Fact {
                    needs: Vec::new(),
                    ..fact
                })
            }
            Operation::Value {
                opcode: opcode @ 4..=6,
                b,
                c,
                ..
            } => {
                let x = self.operand(pc, b, site.map(|s| s.left))?;
                let y = self.operand(pc, c, site.map(|s| s.right))?;
                let narrow = x.narrow && y.narrow && opcode != 6;
                let (span, needs) = match opcode {
                    4 => (
                        Span {
                            lo: self.guard.add(x.span.lo, y.span.lo),
                            hi: self.guard.add(x.span.hi, y.span.hi),
                        },
                        Vec::new(),
                    ),
                    5 => (
                        Span {
                            lo: self.guard.sub(x.span.lo, y.span.hi),
                            hi: self.guard.sub(x.span.hi, y.span.lo),
                        },
                        Vec::new(),
                    ),
                    _ => self.mul_span(x.span, y.span),
                };
                Some(Fact {
                    span,
                    needs,
                    narrow,
                })
            }
            Operation::Value { opcode: 13, b, .. } => {
                let x = self.operand(pc, b, site.map(|s| s.left))?;
                let one = self.guard.constant(1);
                let minus = self.guard.constant(-1);
                // -0 when the operand is 0.
                let needs = vec![Cond::Any(vec![(one, x.span.lo), (x.span.hi, minus)])];
                let span = Span {
                    lo: self.guard.negate(x.span.hi),
                    hi: self.guard.negate(x.span.lo),
                };
                Some(Fact {
                    span,
                    needs,
                    narrow: x.narrow,
                })
            }
            Operation::Value { opcode: 60, b, c: 0, .. } => {
                let tag = self.ctx.function.verified_tags.get(b).copied().flatten();
                let (lo, hi) = widened_range(tag)?;
                Some(Fact {
                    span: Span {
                        lo: self.guard.constant(lo),
                        hi: self.guard.constant(hi),
                    },
                    needs: Vec::new(),
                    narrow: true,
                })
            }
            Operation::Value {
                opcode: 54,
                b: selector,
                c,
                ..
            } => {
                let receiver = c & 0xffff;
                let (kinds, window) = match selector {
                    36 => (BYTE_VIEWS, true),
                    38..=44 => (1u16 << (selector - 38), true),
                    26 => {
                        let kind = site.and_then(|s| s.kind.constant())?;
                        if !matches!(kind, 0 | 1 | 3..=6) {
                            return None;
                        }
                        (1u16 << kind, false)
                    }
                    _ => return None,
                };
                let (lo, hi) = mask_range(kinds)?;
                let mut needs = Vec::new();
                if window {
                    let source = self.invariant_source(receiver)?;
                    let leaf = self.guard.leaf(Leaf::Window {
                        register: source,
                        kinds,
                    });
                    let zero = self.guard.constant(0);
                    needs.push(Cond::Le(leaf, zero));
                }
                let span = Span {
                    lo: self.guard.constant(lo),
                    hi: self.guard.constant(hi),
                };
                Some(Fact {
                    span,
                    needs,
                    narrow: true,
                })
            }
            _ => None,
        }
    }

    /// Range of an operand read at pc: the counter range that holds at pc
    /// for values linear in a counter (after its test: up to the last
    /// passing value), otherwise the register's range over the nest.
    fn operand(&mut self, pc: usize, register: usize, sym: Option<Sym>) -> Option<Fact> {
        if let Some(sym @ Sym::Lin { base: Some(_), .. }) = sym {
            if matches!(self.ctx.rep(register), Rep::Number | Rep::UInt32) {
                let l = self.innermost(pc);
                if let Some((span, narrow)) = self.sym_fact_in(l, pc, sym) {
                    return Some(Fact {
                        span,
                        needs: Vec::new(),
                        narrow,
                    });
                }
            }
        }
        self.range(register)
    }

    fn mul_span(&mut self, a: Span, b: Span) -> (Span, Vec<Cond>) {
        let g = &mut self.guard;
        let p1 = g.mul(a.lo, b.lo);
        let p2 = g.mul(a.lo, b.hi);
        let p3 = g.mul(a.hi, b.lo);
        let p4 = g.mul(a.hi, b.hi);
        let lo12 = g.min(p1, p2);
        let lo34 = g.min(p3, p4);
        let hi12 = g.max(p1, p2);
        let hi34 = g.max(p3, p4);
        let span = Span {
            lo: g.min(lo12, lo34),
            hi: g.max(hi12, hi34),
        };
        let zero = g.constant(0);
        let one = g.constant(1);
        let minus = g.constant(-1);
        // x * y is -0 iff one operand is 0 and the other negative.
        let needs = vec![
            Cond::Any(vec![(one, a.lo), (a.hi, minus), (zero, b.lo)]),
            Cond::Any(vec![(one, b.lo), (b.hi, minus), (zero, a.lo)]),
        ];
        (span, needs)
    }

    /// The nest-invariant register a receiver is copied from. A receiver
    /// the nest writes is followed only when every write is a MOVE from one
    /// register and the receiver is dead at the nest header: a live one could
    /// hold its entry value when read (on the first iteration, before the
    /// MOVE), so the window guard would check a different register.
    fn invariant_source(&self, register: usize) -> Option<usize> {
        let mut current = register;
        for _ in 0..8 {
            if !has(&self.written, current) {
                return Some(current);
            }
            if self.live_in(current) {
                return None;
            }
            let mut source = None;
            for pc in self.h..=self.e {
                let operation = number_operation(self.ctx.function.blocks[pc].operation);
                if !writes(operation).contains(&Some(current)) {
                    continue;
                }
                let Operation::Value { opcode: 3, b, .. } = operation else {
                    return None;
                };
                if source.is_some_and(|known| known != b) {
                    return None;
                }
                source = Some(b);
            }
            current = source?;
        }
        None
    }

    fn range(&mut self, register: usize) -> Option<Fact> {
        if register >= self.memo.len() {
            return None;
        }
        match &self.memo[register] {
            Memo::Done(fact) => return fact.clone(),
            Memo::Busy => return None,
            Memo::Fresh => {}
        }
        self.memo[register] = Memo::Busy;
        let fact = self.compute(register);
        let fact = match (fact, self.ctx.rep(register)) {
            (Some(fact), Rep::UInt32) => {
                let zero = self.guard.constant(0);
                let top = self.guard.constant(u32::MAX as i64);
                let span = Span {
                    lo: self.guard.max(fact.span.lo, zero),
                    hi: self.guard.min(fact.span.hi, top),
                };
                Some(Fact { span, ..fact })
            }
            (fact, _) => fact,
        };
        self.memo[register] = Memo::Done(fact.clone());
        fact
    }

    fn compute(&mut self, register: usize) -> Option<Fact> {
        if !matches!(self.ctx.rep(register), Rep::Number | Rep::UInt32) {
            return None;
        }
        if !has(&self.written, register) {
            let span = self.invariant_span(register)?;
            return Some(Fact {
                span,
                needs: Vec::new(),
                narrow: true,
            });
        }
        if self.accumulators.contains(&register) {
            return self.accumulator(register);
        }
        // Every value the register takes in the nest: its entry value, the
        // value of every write site, and for a counter also its header
        // spans (implied by the writes; kept as a floor). A counter's own
        // update, exit-path and temporary writes, and an update that runs
        // before the failing test, are write sites like any other.
        let mut result: Option<Fact> = if self.live_in(register) {
            let node = self.entry_node(register)?;
            Some(Fact {
                span: point(node),
                needs: Vec::new(),
                narrow: true,
            })
        } else {
            None
        };
        if self.inductions.contains(&register) {
            for shape in self.shapes.clone() {
                if shape.counted.induction != register {
                    continue;
                }
                let span = match &result {
                    Some(known) => self.hull(known.span, shape.header_span),
                    None => shape.header_span,
                };
                result = Some(Fact {
                    span,
                    needs: result.map(|known| known.needs).unwrap_or_default(),
                    narrow: true,
                });
            }
        }
        for pc in self.h..=self.e {
            let block = &self.ctx.function.blocks[pc];
            let [first, second] = writes(block.operation);
            if second == Some(register) || block.catch.is_some_and(|catch| catch.register == register) {
                return None;
            }
            if first != Some(register) {
                continue;
            }
            let fact = self.site_fact(pc)?;
            result = Some(match result {
                None => fact,
                Some(known) => {
                    let span = self.hull(known.span, fact.span);
                    let mut needs = known.needs;
                    needs.extend(fact.needs);
                    Fact {
                        span,
                        needs,
                        narrow: known.narrow && fact.narrow,
                    }
                }
            });
        }
        result
    }

    fn accumulator(&mut self, register: usize) -> Option<Fact> {
        let writes = self.writes.get(&register).cloned()?;
        let mut base: Option<Span> = if self.live_in(register) {
            Some(point(self.entry_node(register)?))
        } else {
            None
        };
        let mut needs = Vec::new();
        for pc in writes.resets {
            let fact = self.site_fact(pc)?;
            needs.extend(fact.needs);
            base = Some(match base {
                None => fact.span,
                Some(known) => self.hull(known, fact.span),
            });
        }
        let base = base?;
        let (mut lo, mut hi) = (base.lo, base.hi);
        let zero = self.guard.constant(0);
        for (pc, term, negated) in writes.increments {
            let t = self.range(term)?.span;
            let (tlo, thi) = if negated {
                (self.guard.negate(t.hi), self.guard.negate(t.lo))
            } else {
                (t.lo, t.hi)
            };
            let n = self.executions(pc);
            let down = self.guard.min(zero, tlo);
            let up = self.guard.max(zero, thi);
            let down = self.guard.mul(n, down);
            let up = self.guard.mul(n, up);
            lo = self.guard.add(lo, down);
            hi = self.guard.add(hi, up);
        }
        Some(Fact {
            span: Span { lo, hi },
            needs,
            narrow: false,
        })
    }

    /// The integer operand for a register read at pc, if any.
    fn source(&mut self, register: usize, sym: Sym, shadows: &[Option<Width>]) -> Option<Source> {
        if shadows.get(register).copied().flatten().is_some() {
            return Some(Source::Shadow(register));
        }
        if self.ctx.rep(register) == Rep::UInt32 {
            return Some(Source::Unsigned(register));
        }
        if let Some(value) = sym.constant() {
            return Some(Source::Const(value));
        }
        let x = match sym.register() {
            Some((x, 0)) if !has(&self.written, x) => x,
            _ if !has(&self.written, register) => register,
            _ => return None,
        };
        if let Some(value) = self.entry[x] {
            return Some(Source::Const(value));
        }
        if self.ctx.rep(x) == Rep::Number && self.modes.get(&x) == Some(&Mode::Integer) {
            return Some(Source::Leaf(self.leaf_index(Leaf::Integer(x))));
        }
        None
    }

    /// Compare operand: like `source`, also a rounded leaf or literal.
    fn compare_source(
        &mut self,
        register: usize,
        sym: Sym,
        shadows: &[Option<Width>],
        mode: Mode,
        add_leaves: bool,
    ) -> Option<Source> {
        if let Some(source) = self.source(register, sym, shadows) {
            return Some(source);
        }
        if let Sym::Real(bits) = sym {
            return rounded(bits, mode)
                .filter(|_| mode != Mode::Integer)
                .map(Source::Const);
        }
        let x = match sym.register() {
            Some((x, 0)) if !has(&self.written, x) => x,
            _ => return None,
        };
        if self.ctx.rep(x) != Rep::Number {
            return None;
        }
        let known = self.modes.get(&x).copied();
        let mode = match known {
            Some(Mode::Integer) => Mode::Integer,
            Some(known) if known == mode => mode,
            Some(_) => return None,
            None if add_leaves => {
                self.modes.insert(x, mode);
                mode
            }
            None => return None,
        };
        let leaf = match mode {
            Mode::Integer => Leaf::Integer(x),
            Mode::Ceil => Leaf::Ceil(x),
            Mode::Floor => Leaf::Floor(x),
        };
        Some(Source::Leaf(self.leaf_index(leaf)))
    }

    /// A Number compare (EQ, LT, LE) with a kept or native integer operand.
    fn integer_compare(&mut self, pc: usize, shadows: &[Option<Width>]) -> bool {
        let Operation::Value {
            opcode: 9..=11,
            b,
            c,
            ..
        } = number_operation(self.ctx.function.blocks[pc].operation)
        else {
            return false;
        };
        let Some(site) = self.site(pc) else {
            return false;
        };
        [(b, site.left), (c, site.right)]
            .into_iter()
            .any(|(r, sym)| {
                matches!(
                    self.source(r, sym, shadows),
                    Some(Source::Shadow(_) | Source::Unsigned(_))
                )
            })
    }

    fn leaf_index(&mut self, leaf: Leaf) -> u16 {
        let id = self.guard.leaf(leaf);
        match self.guard.node(id) {
            Node::Leaf(index) => index,
            _ => unreachable!(),
        }
    }

    /// The integer lowering of pc, given the current shadows. Err when a
    /// kept destination cannot be computed exactly from integers.
    fn op(
        &mut self,
        pc: usize,
        shadows: &[Option<Width>],
        add_leaves: bool,
    ) -> Result<Option<IntOp>, usize> {
        let operation = number_operation(self.ctx.function.blocks[pc].operation);
        let site = self.site(pc).unwrap_or(Site {
            left: Sym::Unknown,
            right: Sym::Unknown,
            kind: Sym::Unknown,
            value: Sym::Unknown,
        });
        let kept = |r: usize| shadows.get(r).copied().flatten().is_some();
        let [first, second] = writes(operation);
        if let Some(r) = second.filter(|r| kept(*r)) {
            return Err(r);
        }
        let Some(to) = first.filter(|r| kept(*r)) else {
            if let Operation::Value {
                opcode: opcode @ 9..=11,
                b,
                c,
                ..
            } = operation
            {
                let left =
                    self.compare_source(b, site.left, shadows, rounding(opcode, true), add_leaves);
                let right = self.compare_source(
                    c,
                    site.right,
                    shadows,
                    rounding(opcode, false),
                    add_leaves,
                );
                if let (Some(left), Some(right)) = (left, right) {
                    // At least one side must be a kept or native integer.
                    if matches!(left, Source::Shadow(_) | Source::Unsigned(_))
                        || matches!(right, Source::Shadow(_) | Source::Unsigned(_))
                    {
                        return Ok(Some(IntOp::Compare {
                            opcode,
                            left,
                            right,
                            mode: compare_mode(left, right, shadows),
                        }));
                    }
                }
            }
            return Ok(None);
        };
        let op = match operation {
            Operation::Value { opcode: 0, b, .. } => integer::exact_literal(self.ctx.program, b)
                .map(|value| IntOp::Move {
                    to,
                    from: Source::Const(value),
                }),
            Operation::Value {
                opcode: 3 | 70, b, ..
            } => self
                .source(b, site.left, shadows)
                .map(|from| IntOp::Move { to, from }),
            Operation::Value {
                opcode: opcode @ 4..=6,
                b,
                c,
                ..
            } => {
                match (
                    self.source(b, site.left, shadows),
                    self.source(c, site.right, shadows),
                ) {
                    (Some(left), Some(right)) => Some(IntOp::Arith {
                        opcode,
                        to,
                        left,
                        right,
                    }),
                    _ => None,
                }
            }
            Operation::Value { opcode: 13, b, .. } => self
                .source(b, site.left, shadows)
                .map(|from| IntOp::Negate { to, from }),
            // The conversion still executes at the original PC. Only its
            // already-checked, exact result flows into the integer copy.
            Operation::Value { opcode: 60, b, c: 0, .. }
                if widened_range(self.ctx.function.verified_tags.get(b).copied().flatten()).is_some() =>
            {
                Some(IntOp::Read { to })
            }
            Operation::Value { opcode: 54, .. } => Some(IntOp::Read { to }),
            _ => None,
        };
        op.map(Some).ok_or(to)
    }

    /// Demote kept registers until every kept write is exact integer code
    /// and every kept register live at the header has an integer entry.
    fn settle(&mut self, shadows: &mut [Option<Width>]) {
        loop {
            let mut changed = false;
            for pc in self.h..=self.e {
                if let Err(r) = self.op(pc, shadows, false) {
                    shadows[r] = None;
                    changed = true;
                }
            }
            for r in 0..shadows.len() {
                if shadows[r].is_some() && self.live_in(r) && self.entry_node(r).is_none() {
                    shadows[r] = None;
                    changed = true;
                }
            }
            if !changed {
                break;
            }
        }
    }

    fn analyze(&mut self, kernels_only: bool, budget: &mut usize) -> Result<Version, Rejection> {
        self.entry_values();
        self.arithmetic_modes();
        // Counted loops, parents first.
        let members = self.members.clone();
        for &id in &members {
            let counted = self.counted(id)?;
            let shape = self.shape(counted)?;
            self.shapes.push(shape);
        }
        // Ranges computed while the shapes were incomplete may be missing
        // a counter: start over with every shape known.
        self.memo = vec![Memo::Fresh; self.ctx.function.registers];
        for shape in &self.shapes {
            if !self.inductions.contains(&shape.counted.induction) {
                self.inductions.push(shape.counted.induction);
            }
        }
        // Accumulators.
        let headers: Vec<usize> = members
            .iter()
            .map(|&id| self.ctx.loops[id].header)
            .collect();
        self.writes = classify_writes(self.ctx.function, self.h, self.e, &headers);
        self.accumulators = self
            .writes
            .iter()
            .filter(|(r, w)| !w.increments.is_empty() && !self.inductions.contains(r))
            .map(|(r, _)| *r)
            .collect();
        self.accumulators.sort_unstable();
        // Ranges and widths of every binary64 register written in the nest.
        let registers = self.ctx.function.registers;
        let mut shadows: Vec<Option<Width>> = vec![None; registers];
        let mut facts: Vec<Option<Fact>> = vec![None; registers];
        for r in 0..registers {
            if !has(&self.written, r) || self.ctx.rep(r) != Rep::Number {
                continue;
            }
            let Some(fact) = self.range(r) else {
                if self.inductions.contains(&r) {
                    return Err((self.h, Reason::InductionRange));
                }
                continue;
            };
            if self.guard.check(&fact.needs) == Fold::False {
                continue;
            }
            let narrow = width_conds(&mut self.guard, fact.span, Width::I32);
            let wide = width_conds(&mut self.guard, fact.span, Width::I64);
            let (narrow, wide) = (self.guard.check(&narrow), self.guard.check(&wide));
            let width = if fact.narrow {
                if narrow != Fold::False {
                    Some(Width::I32)
                } else if wide != Fold::False {
                    Some(Width::I64)
                } else {
                    None
                }
            } else if narrow == Fold::True {
                Some(Width::I32)
            } else if wide != Fold::False {
                Some(Width::I64)
            } else {
                None
            };
            if width.is_none() && self.inductions.contains(&r) {
                return Err((self.h, Reason::InductionRange));
            }
            shadows[r] = width;
            facts[r] = Some(fact);
        }
        // Keep only registers whose every write is exact integer code, and
        // whose entry value (if live at the header) is an exact integer.
        self.settle(&mut shadows);
        // Then only those integer code needs: counters, accumulators,
        // results of integer arithmetic, operands of integer arithmetic or
        // compares, and the copies feeding them. A copy or constant that
        // nothing reads as an integer stays binary64 (no guard leaf).
        let mut useful = vec![false; registers];
        for shape in &self.shapes {
            useful[shape.counted.induction] = true;
        }
        for &r in &self.accumulators {
            useful[r] = true;
        }
        // A compare of an integer value with an invariant Number register
        // (`i === n`, `bytes[i] === value`) takes that register as a guard
        // leaf here, so the copies feeding it stay integer; otherwise the
        // compare would remain binary64 and the emitter rejects the nest.
        let mut current: Vec<IntOp> = Vec::new();
        for pc in self.h..=self.e {
            let mut op = self.op(pc, &shadows, false).ok().flatten();
            if op.is_none() && self.integer_compare(pc, &shadows) {
                op = self.op(pc, &shadows, true).ok().flatten();
            }
            current.extend(op);
        }
        let mark = |source: Source, useful: &mut Vec<bool>| {
            if let Source::Shadow(r) = source {
                useful[r] = true;
            }
        };
        for op in &current {
            match *op {
                IntOp::Arith {
                    to, left, right, ..
                } => {
                    useful[to] = true;
                    mark(left, &mut useful);
                    mark(right, &mut useful);
                }
                IntOp::Negate { to, from } => {
                    useful[to] = true;
                    mark(from, &mut useful);
                }
                IntOp::Compare { left, right, .. } => {
                    mark(left, &mut useful);
                    mark(right, &mut useful);
                }
                IntOp::Move { .. } | IntOp::Read { .. } => {}
            }
        }
        loop {
            let mut changed = false;
            for op in &current {
                if let IntOp::Move {
                    to,
                    from: Source::Shadow(r),
                } = *op
                {
                    if useful[to] && !useful[r] {
                        useful[r] = true;
                        changed = true;
                    }
                }
            }
            if !changed {
                break;
            }
        }
        for r in 0..registers {
            if !useful[r] {
                shadows[r] = None;
            }
        }
        self.settle(&mut shadows);
        for shape in &self.shapes {
            let iv = shape.counted.induction;
            if self.ctx.rep(iv) == Rep::Number && shadows[iv].is_none() {
                return Err((shape.counted.pc, Reason::InductionRange));
            }
        }
        let mut ops = Vec::new();
        for pc in self.h..=self.e {
            if let Ok(Some(op)) = self.op(pc, &shadows, true) {
                ops.push((pc, op));
            }
        }
        // Commit the kept registers' conditions.
        let mut kept = Vec::new();
        for r in 0..registers {
            let Some(width) = shadows[r] else { continue };
            let fact = facts[r].clone().expect("kept register fact");
            let conds = width_conds(&mut self.guard, fact.span, width);
            if self
                .guard
                .require(&fact.needs)
                .and(self.guard.require(&conds))
                == Fold::False
            {
                return Err((self.h, Reason::GuardAlwaysFails));
            }
            kept.push((r, width));
        }
        // Never narrow without a proof: independently of how a register's
        // range was summarized, the value at every write site (and at nest
        // entry) of a kept register must lie in its width, so a Move or an
        // operand truncated to i32 is exact. These are the conditions the
        // register's own range split into, so they add no guard code.
        // Accumulators are bounded by their execution counts instead
        // (`accumulator`), which a single write site cannot show.
        for &(r, width) in &kept {
            if self.accumulators.contains(&r) {
                continue;
            }
            let mut spans: Vec<(usize, Fact)> = Vec::new();
            if self.live_in(r) {
                let node = self.entry_node(r).ok_or((self.h, Reason::InductionRange))?;
                spans.push((
                    self.h,
                    Fact {
                        span: point(node),
                        needs: Vec::new(),
                        narrow: true,
                    },
                ));
            }
            for pc in self.h..=self.e {
                if !writes(self.ctx.function.blocks[pc].operation).contains(&Some(r)) {
                    continue;
                }
                let fact = self.site_fact(pc).ok_or((pc, Reason::InductionRange))?;
                spans.push((pc, fact));
            }
            for (pc, fact) in spans {
                let conds = width_conds(&mut self.guard, fact.span, width);
                if self
                    .guard
                    .require(&fact.needs)
                    .and(self.guard.require(&conds))
                    == Fold::False
                {
                    return Err((pc, Reason::InductionRange));
                }
            }
        }
        // An i32 compare against a guard leaf needs the leaf in i32: an
        // integer counter compared with a wider bound uses i64 instead.
        for (_, op) in &ops {
            let IntOp::Compare {
                left,
                right,
                mode: CompareMode::I32,
                ..
            } = *op
            else {
                continue;
            };
            for source in [left, right] {
                if let Source::Leaf(index) = source {
                    let leaf = self.guard.intern(Node::Leaf(index));
                    let conds = width_conds(&mut self.guard, point(leaf), Width::I32);
                    if self.guard.require(&conds) == Fold::False {
                        return Err((self.h, Reason::GuardAlwaysFails));
                    }
                }
            }
        }
        // Native UInt32 counters with literal bounds are integers already.
        let converts = ops.iter().any(|(_, op)| {
            matches!(op, IntOp::Compare { left, right, .. } if matches!(left, Source::Leaf(_)) || matches!(right, Source::Leaf(_)))
        });
        if kept.is_empty() && !converts {
            return Err((self.h, Reason::NoNumberValues));
        }
        let mut entry = Vec::new();
        for &(r, _) in &kept {
            if self.live_in(r) {
                let source = match self.entry[r] {
                    Some(value) => Source::Const(value),
                    None => Source::Leaf(self.leaf_index(Leaf::Integer(r))),
                };
                entry.push((r, source));
            }
        }
        // Compact the guard to what the version uses.
        let mut used: Vec<u16> = Vec::new();
        let note_source = |source: &Source, used: &mut Vec<u16>| {
            if let Source::Leaf(index) = source {
                if !used.contains(index) {
                    used.push(*index);
                }
            }
        };
        for (_, op) in &ops {
            match op {
                IntOp::Move { from, .. } | IntOp::Negate { from, .. } => {
                    note_source(from, &mut used)
                }
                IntOp::Arith { left, right, .. } | IntOp::Compare { left, right, .. } => {
                    note_source(left, &mut used);
                    note_source(right, &mut used);
                }
                IntOp::Read { .. } => {}
            }
        }
        for (_, source) in &entry {
            note_source(source, &mut used);
        }
        self.guard.reduce();
        let (guard, map) = self.guard.compact(&used);
        let remap = |source: Source| match source {
            Source::Leaf(index) => Source::Leaf(map[index as usize].expect("kept leaf")),
            other => other,
        };
        let ops: Vec<(usize, IntOp)> = ops
            .into_iter()
            .map(|(pc, op)| {
                (
                    pc,
                    match op {
                        IntOp::Move { to, from } => IntOp::Move {
                            to,
                            from: remap(from),
                        },
                        IntOp::Negate { to, from } => IntOp::Negate {
                            to,
                            from: remap(from),
                        },
                        IntOp::Arith {
                            opcode,
                            to,
                            left,
                            right,
                        } => IntOp::Arith {
                            opcode,
                            to,
                            left: remap(left),
                            right: remap(right),
                        },
                        IntOp::Compare {
                            opcode,
                            left,
                            right,
                            mode,
                        } => IntOp::Compare {
                            opcode,
                            left: remap(left),
                            right: remap(right),
                            mode,
                        },
                        read @ IntOp::Read { .. } => read,
                    },
                )
            })
            .collect();
        let entry: Vec<(usize, Source)> = entry.into_iter().map(|(r, s)| (r, remap(s))).collect();
        let class = if guard.leaves.is_empty() && guard.conditions.is_empty() {
            Class::Static
        } else {
            Class::Guarded
        };
        let length = self.e - self.h + 1;
        let duplicated = if class == Class::Guarded { length } else { 0 };
        if duplicated > self.options.max_nest_instructions || duplicated > *budget {
            return Err((self.h, Reason::SizeCap));
        }
        // Exits and conversions.
        let mut exits = Vec::new();
        let mut conversions = 0;
        let function = self.ctx.function;
        let is_kept = |r: usize| shadows.get(r).copied().flatten().is_some();
        let repeated = repeated(function, self.h, self.e);
        for pc in self.h..=self.e {
            let operation = number_operation(function.blocks[pc].operation);
            let mut targets = Vec::new();
            successors(function, pc, |t| targets.push((t, None)));
            targets.extend(function.blocks[pc].catch.map(|catch| (catch.block, Some(catch.register))));
            for (t, caught) in targets {
                if t >= self.h && t <= self.e {
                    continue;
                }
                let materialize: Vec<usize> = kept
                    .iter()
                    .map(|(r, _)| *r)
                    .filter(|&r| has(&self.ctx.live[t], r) && caught != Some(r))
                    .collect();
                exits.push(Exit {
                    from: pc,
                    to: t,
                    caught,
                    materialize,
                });
            }
            if !repeated[pc - self.h] || ops.iter().any(|(at, _)| *at == pc) {
                continue;
            }
            if let (Operation::Throw { .. }, Some(catch)) = (operation, function.blocks[pc].catch) {
                conversions += kept
                    .iter()
                    .filter(|&&(r, _)| has(&self.ctx.live[catch.block], r) && r != catch.register)
                    .count();
            }
            reads(operation, |r| {
                if is_kept(r) && !matches!(operation, Operation::Branch { .. }) {
                    conversions += 1;
                }
            });
        }
        // A simple Map/Set fill still publishes the key/value as numbers on
        // every trip. A second body and entry guard can cost more than the
        // counter arithmetic they replace. Keep static copies and reductions.
        if class == Class::Guarded
            && conversions != 0
            && self.shapes.len() == 1
            && self.accumulators.is_empty()
            && boxed_fill(&function.blocks[self.h..=self.e])
        {
            return Err((self.h, Reason::BoxedFillCost));
        }
        *budget -= duplicated;
        let loops = self
            .shapes
            .iter()
            .map(|shape| CountedLoop {
                header: self.ctx.loops[shape.counted.loop_id].header,
                end: self.ctx.loops[shape.counted.loop_id].end,
                test: shape.counted.pc,
                induction: shape.counted.induction,
                relation: shape.counted.relation,
                offset: shape.counted.offset,
                step: shape.counted.step,
                trip: self.guard.value(shape.trip),
            })
            .collect();
        Ok(Version {
            header: self.h,
            end: self.e,
            class,
            loops,
            shadows: kept,
            entry,
            guard,
            ops,
            exits,
            conversions,
            repeated,
            duplicated,
            kernels_only,
        })
    }
}

/// A single insertion, the counter step and at most one additional add.
fn boxed_fill(blocks: &[crate::ir::Block]) -> bool {
    let (mut writes, mut adds, mut tests) = (0, 0, 0);
    for block in blocks {
        match number_operation(block.operation) {
            Operation::Value {
                opcode: 55,
                b: 162 | 168,
                ..
            } => writes += 1,
            Operation::Value { opcode: 4, .. } => adds += 1,
            Operation::Branch { .. } => tests += 1,
            Operation::Value {
                opcode: 0 | 3 | 9..=12,
                ..
            }
            | Operation::Poll
            | Operation::Jump { .. } => {}
            _ => return false,
        }
    }
    writes == 1 && adds <= 2 && tests == 1
}

/// Operations allowed by `Policy::Kernels`.
fn kernel_operation(operation: Operation, kernels: &[bool]) -> bool {
    match operation {
        Operation::Value {
            opcode: 0 | 3..=13 | 70 | 73 | 74 | 90..=96,
            ..
        } => true,
        Operation::Value { opcode: 54, b, .. } => matches!(b, 3 | 26 | 36 | 38..=46),
        Operation::Call { target, .. } => kernels.get(target).copied().unwrap_or(false),
        Operation::Value { .. } => false,
        _ => true,
    }
}

/// Analyze every outermost loop nest of one function. A rejected nest's
/// child loops are tried as nests of their own.
pub(crate) fn analyze(input: &Input, options: &Options) -> Vec<Outcome> {
    analyze_with(input, options, |_| Ok(()))
}

/// Like `analyze`. `accept` can refuse a version. The loops inside of that
/// nest then get their own analysis.
pub(crate) fn analyze_with(
    input: &Input,
    options: &Options,
    mut accept: impl FnMut(&Version) -> Result<(), Reason>,
) -> Vec<Outcome> {
    let ctx = Ctx::new(input);
    let mut outcomes = Vec::new();
    // All copies share one limit. A nest that an error can leave mostly runs
    // calls and gains less, and one that only an error can enter seldom runs.
    let mut usual = vec![false; input.function.blocks.len()];
    let mut work = vec![0];
    while let Some(pc) = work.pop() {
        if !std::mem::replace(&mut usual[pc], true) {
            crate::values::successors(input.function, pc, |next| work.push(next));
        }
    }
    let mut roots: Vec<_> = (0..ctx.loops.len())
        .filter(|&id| ctx.loops[id].parent.is_none())
        .collect();
    roots.sort_by_key(|&id| {
        let Loop { header, end, .. } = ctx.loops[id];
        let blocks = &input.function.blocks[header..=end];
        (!usual[header], blocks.iter().any(|block| block.catch.is_some()))
    });
    let mut queue = std::collections::VecDeque::from(roots);
    let mut budget = input.function.share(options.max_function_duplicate);
    while let Some(root) = queue.pop_front() {
        let l = &ctx.loops[root];
        let result = if !options.enabled {
            Err((l.header, Reason::Disabled))
        } else if input.strict {
            Err((l.header, Reason::StrictContinuation))
        } else {
            let mut nest = Nest::new(&ctx, options, root);
            nest.structure()
                .and_then(|kernels_only| nest.analyze(kernels_only, &mut budget))
                .and_then(|version| match accept(&version) {
                    Ok(()) => Ok(version),
                    Err(reason) => {
                        budget += version.duplicated;
                        Err((version.header, reason))
                    }
                })
        };
        match result {
            Ok(version) => outcomes.push(Outcome::Versioned(version)),
            Err((pc, reason)) => {
                outcomes.push(Outcome::Rejected {
                    header: l.header,
                    end: l.end,
                    pc,
                    reason,
                });
                if options.enabled && !input.strict {
                    for &child in l.children.iter().rev() {
                        queue.push_front(child);
                    }
                }
            }
        }
    }
    outcomes.sort_by_key(|outcome| match outcome {
        Outcome::Versioned(version) => version.header,
        Outcome::Rejected { header, .. } => *header,
    });
    outcomes
}

// ---------------------------------------------------------------------------
// Coverage report (silicts-loop-coverage-v1).

pub(crate) struct Report {
    fingerprint: u64,
    options: Options,
    pub(crate) specialized: bool,
    functions: Vec<(usize, String, Vec<Outcome>)>,
}

impl Report {
    pub(crate) fn new(program: &Program, options: Options) -> Self {
        Self {
            fingerprint: program.fingerprint,
            options,
            specialized: true,
            functions: Vec::new(),
        }
    }

    /// Analyze one function on its own (tests; the emitter records
    /// applied outcomes with `record`).
    #[cfg(test)]
    pub(crate) fn function(&mut self, input: &Input, id: usize) {
        if !input
            .function
            .blocks
            .iter()
            .any(|b| matches!(b.operation, Operation::Jump { target } if target <= b.pc))
        {
            return;
        }
        let outcomes = analyze(input, &self.options);
        self.functions
            .push((id, input.function.name.clone(), outcomes));
    }

    /// Record the outcomes of one function as the emitter applied them
    /// (`loopemit::apply`), including its emission-level rejections.
    pub(crate) fn record(&mut self, function: &Function, id: usize, outcomes: Vec<Outcome>) {
        if outcomes.is_empty() {
            return;
        }
        self.functions.push((id, function.name.clone(), outcomes));
    }

    pub(crate) fn to_json(&self) -> String {
        let mut counts = [0usize; 3];
        let mut duplicated = 0;
        for (_, _, outcomes) in &self.functions {
            for outcome in outcomes {
                match outcome {
                    Outcome::Versioned(v) if v.class == Class::Static => counts[0] += 1,
                    Outcome::Versioned(v) => {
                        counts[1] += 1;
                        duplicated += v.duplicated;
                    }
                    Outcome::Rejected { .. } => counts[2] += 1,
                }
            }
        }
        let mut out = String::new();
        let _ = write!(
            out,
            "{{\n\t\"format\": \"silicts-loop-coverage-v1\",\n\t\"fingerprint\": \"{:016x}\",\n\t\"integerLoops\": {},\n\t\"specialized\": {},\n\t\"policy\": \"{}\",\n\t\"summary\": {{\"static\": {}, \"guarded\": {}, \"rejected\": {}, \"duplicatedInstructions\": {}}},\n\t\"functions\": [",
            self.fingerprint,
            self.options.enabled,
            self.specialized,
            if self.options.policy == Policy::Kernels { "kernels" } else { "effects" },
            counts[0],
            counts[1],
            counts[2],
            duplicated
        );
        for (index, (id, name, outcomes)) in self.functions.iter().enumerate() {
            let _ = write!(
                out,
                "{}\n\t\t{{\"id\": {id}, \"name\": \"{}\", \"nests\": [",
                if index == 0 { "" } else { "," },
                escape(name)
            );
            for (n, outcome) in outcomes.iter().enumerate() {
                out.push_str(if n == 0 { "\n\t\t\t" } else { ",\n\t\t\t" });
                match outcome {
                    Outcome::Rejected {
                        header,
                        end,
                        pc,
                        reason,
                    } => {
                        let _ = write!(out, "{{\"header\": {header}, \"end\": {end}, \"class\": \"rejected\", \"pc\": {pc}, \"reason\": \"{}\"}}", reason.slug());
                    }
                    Outcome::Versioned(v) => {
                        let class = if v.class == Class::Static {
                            "static"
                        } else {
                            "guarded"
                        };
                        let _ = write!(
                            out,
                            "{{\"header\": {}, \"end\": {}, \"class\": \"{class}\", \"loops\": [",
                            v.header, v.end
                        );
                        for (i, l) in v.loops.iter().enumerate() {
                            let step = match l.step {
                                Step::Const { min, max } if min == max => format!("{min}"),
                                Step::Const { min, max } => format!("{min}..{max}"),
                                Step::Register { register, scale } => {
                                    format!("{scale}*r{register}")
                                }
                            };
                            let trip = l.trip.map_or("null".to_string(), |t| t.to_string());
                            let _ = write!(
                                out,
                                "{}{{\"header\": {}, \"end\": {}, \"test\": {}, \"induction\": {}, \"relation\": \"{}\", \"offset\": {}, \"step\": \"{step}\", \"trip\": {trip}}}",
                                if i == 0 { "" } else { ", " },
                                l.header,
                                l.end,
                                l.test,
                                l.induction,
                                l.relation.text(),
                                l.offset
                            );
                        }
                        out.push_str("], \"shadows\": [");
                        for (i, (r, w)) in v.shadows.iter().enumerate() {
                            let _ = write!(
                                out,
                                "{}\"r{r}:{}\"",
                                if i == 0 { "" } else { ", " },
                                if *w == Width::I32 { "i32" } else { "i64" }
                            );
                        }
                        out.push_str("], \"leaves\": [");
                        for (i, leaf) in v.guard.leaves.iter().enumerate() {
                            let _ = write!(
                                out,
                                "{}\"{}\"",
                                if i == 0 { "" } else { ", " },
                                v.guard.describe_leaf(*leaf)
                            );
                        }
                        let _ = write!(
                            out,
                            "], \"entryLeaves\": {}, \"conditions\": {}, \"integerOps\": {}, \"conversions\": {}, \"exits\": {}, \"duplicated\": {}, \"kernelsOnly\": {}}}",
                            v.entry.iter().filter(|(_, s)| matches!(s, Source::Leaf(_))).count(),
                            v.guard.conditions.len(),
                            v.ops.len(),
                            v.conversions,
                            v.exits.len(),
                            v.duplicated,
                            v.kernels_only
                        );
                        out.truncate(out.len() - 1);
                        out.push_str(", \"guard\": [");
                        for (i, cond) in v.guard.conditions.iter().enumerate() {
                            let _ = write!(
                                out,
                                "{}\"{}\"",
                                if i == 0 { "" } else { ", " },
                                escape(&v.guard.describe_cond(cond))
                            );
                        }
                        out.push_str("]}");
                    }
                }
            }
            out.push_str(if outcomes.is_empty() {
                "]}"
            } else {
                "\n\t\t]}"
            });
        }
        out.push_str(if self.functions.is_empty() {
            "]\n}\n"
        } else {
            "\n\t]\n}\n"
        });
        out
    }
}

fn escape(text: &str) -> String {
    let mut out = String::new();
    for ch in text.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ir::Block;

    // -- Builders -----------------------------------------------------------

    #[test]
    fn machine_loop_proofs_distinguish_binary64_from_mixed_and_wrapping_operations() {
        for (selector, code) in [(1, 4), (2, 5), (3, 6), (12, 9), (13, 10), (14, 11)] {
            let word = selector << 8 | 7 << 16;
            assert_eq!(number_operation(v(60, 2, 3, word)), v(code, 2, 3, 7));
            for kind in 1..=9 {
                let op = v(60, 2, 3, word | kind);
                assert_eq!(number_operation(op), op);
            }
        }
        assert_eq!(number_operation(v(60, 2, 3, 6 << 8)), v(13, 2, 3, 0));
        for selector in [0, 4, 5, 16, 17, 18, 23, 24, 25] {
            let op = v(60, 2, 3, selector << 8);
            assert_eq!(number_operation(op), op);
        }
        assert_eq!(widened_range(Some(6)), Some((0, 255)));
        assert_eq!(widened_range(Some(9)), Some((-32768, 32767)));
        assert_eq!(widened_range(Some(10)), Some((0, 4294967295)));
        for tag in [None, Some(1), Some(5), Some(12), Some(13), Some(14), Some(15)] {
            assert_eq!(widened_range(tag), None);
        }
    }

    fn v(opcode: u8, a: usize, b: usize, c: usize) -> Operation {
        Operation::Value { opcode, a, b, c }
    }

    fn br(register: usize, when_false: usize) -> Operation {
        Operation::Branch {
            register,
            when_false,
        }
    }

    fn jump(target: usize) -> Operation {
        Operation::Jump { target }
    }

    fn ret(register: usize) -> Operation {
        Operation::Return { register }
    }

    /// Constant pool index of a number (appended on first use).
    struct Pool(Vec<Constant>);

    impl Pool {
        fn n(&mut self, value: f64) -> usize {
            if let Some(index) = self
                .0
                .iter()
                .position(|c| matches!(c, Constant::Number(x) if x.to_bits() == value.to_bits()))
            {
                return index;
            }
            self.0.push(Constant::Number(value));
            self.0.len() - 1
        }
    }

    fn program(pool: Pool, operations: Vec<Operation>, registers: usize, arity: usize) -> Program {
        Program {
            fingerprint: 0,
            abi_version: uvm_runtime::aot::ABI_VERSION,
            constants: pool.0,
            functions: vec![Function {
                name: "test".into(),
                registers,
                arity,
                verified_tags: Vec::new(),
                suspensions: Vec::new(),
                releases: Vec::new(),
                bindings: Default::default(),
                captures: 0,
                is_async: false,
                is_generator: false,
                receives_this: false,
                rest_index: None,
                handlers: Vec::new(),
                blocks: operations
                    .into_iter()
                    .enumerate()
                    .map(|(pc, operation)| Block {
                        pc,
                        operation,
                        catch: None,
                    })
                    .collect(),
            }],
        }
    }

    /// Bool for compare and NOT destinations, Number otherwise.
    fn reps(program: &Program) -> Vec<Rep> {
        let f = &program.functions[0];
        let mut reps = vec![Rep::Number; f.registers];
        for block in &f.blocks {
            if let Operation::Value {
                opcode: 9..=12, a, ..
            } = block.operation
            {
                reps[a] = Rep::Bool;
            }
        }
        reps
    }

    fn run_with(program: &Program, reps: &[Rep], options: Options, strict: bool) -> Vec<Outcome> {
        let kernels = vec![false; program.functions.len()];
        analyze(
            &Input {
                program,
                function: &program.functions[0],
                reps,
                kernels: &kernels,
                strict,
            },
            &options,
        )
    }

    fn run(program: &Program) -> Vec<Outcome> {
        run_with(program, &reps(program), Options::default(), false)
    }

    fn first(program: &Program) -> Outcome {
        run(program).into_iter().next().expect("one nest")
    }

    fn versioned(program: &Program) -> Version {
        match first(program) {
            Outcome::Versioned(version) => version,
            Outcome::Rejected { pc, reason, .. } => panic!("rejected at {pc}: {reason:?}"),
        }
    }

    fn rejected(program: &Program) -> Reason {
        match first(program) {
            Outcome::Rejected { reason, .. } => reason,
            Outcome::Versioned(version) => panic!("unexpectedly versioned: {version:?}"),
        }
    }

    fn width(version: &Version, register: usize) -> Option<Width> {
        version
            .shadows
            .iter()
            .find(|(r, _)| *r == register)
            .map(|(_, w)| *w)
    }

    /// Guard result for the given register values at nest entry.
    fn passes(version: &Version, registers: &[f64]) -> bool {
        version.class == Class::Static
            || version
                .guard
                .evaluate(&leaf_values(&version.guard, registers, &[]))
    }

    #[derive(Clone, Copy)]
    enum Test {
        Lt,
        Le,
        /// `bound < i` (`i > bound`).
        Gt,
        /// `bound <= i` (`i >= bound`).
        Ge,
        /// `!(i === bound)`.
        Ne,
    }

    /// r0 = n (parameter); sum = 0; i = begin;
    /// while (i TEST bound) { sum += i; i += step } return sum
    /// `bound: None` reads the parameter r0.
    fn counted(begin: f64, bound: Option<f64>, test: Test, step: f64) -> Program {
        let mut pool = Pool(Vec::new());
        let zero = pool.n(0.0);
        let begin = pool.n(begin);
        let step = pool.n(step);
        let mut ops = vec![v(0, 1, zero, 0), v(0, 2, begin, 0), Operation::Poll];
        ops.push(match bound {
            Some(value) => v(0, 3, pool.n(value), 0),
            None => v(3, 3, 0, 0),
        });
        match test {
            Test::Lt => ops.push(v(10, 4, 2, 3)),
            Test::Le => ops.push(v(11, 4, 2, 3)),
            Test::Gt => ops.push(v(10, 4, 3, 2)),
            Test::Ge => ops.push(v(11, 4, 3, 2)),
            Test::Ne => {
                ops.push(v(9, 4, 2, 3));
                ops.push(v(12, 4, 4, 0));
            }
        }
        let exit = ops.len() + 6;
        ops.extend([
            br(4, exit),
            v(4, 1, 1, 2),
            v(0, 5, step, 0),
            v(4, 6, 2, 5),
            v(3, 2, 6, 0),
            jump(2),
            ret(1),
        ]);
        program(pool, ops, 7, 1)
    }

    // -- Reference interpreter ---------------------------------------------

    /// Leaf values as the emitted guard computes them.
    fn leaf_values(guard: &Guard, registers: &[f64], views: &[(usize, u8)]) -> Vec<Option<i64>> {
        guard
            .leaves
            .iter()
            .map(|leaf| match *leaf {
                Leaf::Integer(r) => integer_bits(registers[r].to_bits()),
                Leaf::Ceil(r) => ceil_bits(registers[r].to_bits()),
                Leaf::Floor(r) => floor_bits(registers[r].to_bits()),
                Leaf::Unsigned(r) => Some(registers[r] as i64),
                Leaf::Window { register, kinds } => {
                    let kind = views
                        .iter()
                        .find(|(r, _)| *r == register)
                        .map(|(_, k)| *k)?;
                    window_allows(kinds, kind).then_some(0)
                }
            })
            .collect()
    }

    fn source_value(source: Source, registers: &[f64], leaves: &[Option<i64>]) -> i64 {
        match source {
            Source::Shadow(r) | Source::Unsigned(r) => {
                let value = registers[r];
                assert!(value.fract() == 0.0, "integer source r{r} holds {value}");
                value as i64
            }
            Source::Leaf(index) => leaves[index as usize].expect("checked leaf"),
            Source::Const(value) => value,
        }
    }

    /// Execute in binary64 (the reference). Whenever the guard passes at a
    /// nest entry, check the version's claims on every step inside it:
    /// kept values are exact integers in their width, integer compares
    /// agree, entry values match. Returns (result, entries, guarded entries).
    fn simulate(program: &Program, version: &Version, args: &[f64]) -> (f64, usize, usize) {
        let f = &program.functions[0];
        let mut r = vec![f64::NAN; f.registers];
        r[..args.len()].copy_from_slice(args);
        let (h, e) = (version.header, version.end);
        let mut pc = 0;
        let mut previous = usize::MAX;
        let mut active = false;
        let mut leaves = Vec::new();
        let (mut entries, mut passed) = (0, 0);
        for _ in 0..50_000_000u64 {
            if pc == h && !(h..=e).contains(&previous) {
                entries += 1;
                leaves = leaf_values(&version.guard, &r, &[]);
                active = version.class == Class::Static || version.guard.evaluate(&leaves);
                if active {
                    passed += 1;
                    for (register, source) in &version.entry {
                        assert_eq!(
                            source_value(*source, &r, &leaves) as f64,
                            r[*register],
                            "entry value of r{register}"
                        );
                    }
                }
            }
            if !(h..=e).contains(&pc) {
                active = false;
            }
            previous = pc;
            let operation = f.blocks[pc].operation;
            if active {
                if let Some((
                    _,
                    IntOp::Compare {
                        opcode,
                        left,
                        right,
                        mode,
                    },
                )) = version.ops.iter().find(|(at, _)| *at == pc)
                {
                    let Operation::Value { b, c, .. } = operation else {
                        unreachable!()
                    };
                    let (x, y) = (
                        source_value(*left, &r, &leaves),
                        source_value(*right, &r, &leaves),
                    );
                    let fits = |value: i64| match mode {
                        CompareMode::U32 => (0..=i64::from(u32::MAX)).contains(&value),
                        CompareMode::I32 => (I32_MIN..=I32_MAX).contains(&value),
                        CompareMode::I64 => true,
                    };
                    assert!(
                        fits(x) && fits(y),
                        "{mode:?} compare at pc {pc}: {x} vs {y}"
                    );
                    let integer = match opcode {
                        9 => x == y,
                        10 => x < y,
                        _ => x <= y,
                    };
                    let binary = match opcode {
                        9 => r[b] == r[c],
                        10 => r[b] < r[c],
                        _ => r[b] <= r[c],
                    };
                    assert_eq!(
                        integer, binary,
                        "compare at pc {pc}: {x} vs {y} / {} vs {}",
                        r[b], r[c]
                    );
                }
            }
            let mut written = None;
            match operation {
                Operation::Value { opcode, a, b, c } => {
                    let value = match opcode {
                        0 => match program.constants[b] {
                            Constant::Number(x) => x,
                            Constant::Bool(x) => f64::from(u8::from(x)),
                            _ => f64::NAN,
                        },
                        3 | 70 => r[b],
                        4 => r[b] + r[c],
                        5 => r[b] - r[c],
                        6 => r[b] * r[c],
                        9 => f64::from(u8::from(r[b] == r[c])),
                        10 => f64::from(u8::from(r[b] < r[c])),
                        11 => f64::from(u8::from(r[b] <= r[c])),
                        12 => f64::from(u8::from(r[b] == 0.0)),
                        13 => -r[b],
                        _ => panic!("unsupported opcode {opcode} in the reference"),
                    };
                    r[a] = value;
                    written = Some(a);
                    pc += 1;
                }
                Operation::Poll => pc += 1,
                Operation::Jump { target } => pc = target,
                Operation::Branch {
                    register,
                    when_false,
                } => {
                    pc = if r[register] != 0.0 {
                        pc + 1
                    } else {
                        when_false
                    }
                }
                Operation::Return { register } => return (r[register], entries, passed),
                other => panic!("unsupported {other:?} in the reference"),
            }
            if let (true, Some(a)) = (active, written) {
                if let Some(w) = width(version, a) {
                    let value = r[a];
                    let (lo, hi) = if w == Width::I32 {
                        (I32_MIN, I32_MAX)
                    } else {
                        (-MAX_EXACT, MAX_EXACT)
                    };
                    assert!(
                        integer_bits(value.to_bits()).is_some_and(|x| (lo..=hi).contains(&x)),
                        "kept r{a} ({w:?}) took {value} at pc {previous}"
                    );
                }
            }
        }
        panic!("reference run did not finish");
    }

    // -- Guard leaves -------------------------------------------------------

    #[test]
    fn guard_leaf_truth_table() {
        let min_subnormal = f64::from_bits(1);
        let max_subnormal = f64::from_bits((1 << 52) - 1);
        let p31 = 2147483648.0;
        let p53 = 9007199254740992.0;
        // value, integer, ceil, floor
        let rows: [(f64, Option<i64>, Option<i64>, Option<i64>); 24] = [
            (0.0, Some(0), Some(0), Some(0)),
            (-0.0, None, Some(0), Some(0)),
            (f64::NAN, None, None, None),
            (-f64::NAN, None, None, None),
            (f64::INFINITY, None, None, None),
            (f64::NEG_INFINITY, None, None, None),
            (0.5, None, Some(1), Some(0)),
            (-0.5, None, Some(0), Some(-1)),
            (1.5, None, Some(2), Some(1)),
            (-1.5, None, Some(-1), Some(-2)),
            (min_subnormal, None, Some(1), Some(0)),
            (-min_subnormal, None, Some(0), Some(-1)),
            (max_subnormal, None, Some(1), Some(0)),
            (-max_subnormal, None, Some(0), Some(-1)),
            (p31 - 1.0, Some(I32_MAX), Some(I32_MAX), Some(I32_MAX)),
            (p31, Some(1 << 31), Some(1 << 31), Some(1 << 31)),
            (-p31, Some(I32_MIN), Some(I32_MIN), Some(I32_MIN)),
            (p53 - 1.0, Some(MAX_EXACT), Some(MAX_EXACT), Some(MAX_EXACT)),
            (
                -(p53 - 1.0),
                Some(-MAX_EXACT),
                Some(-MAX_EXACT),
                Some(-MAX_EXACT),
            ),
            (p53, None, None, None),
            (-p53, None, None, None),
            (
                4503599627370495.5,
                None,
                Some(4503599627370496),
                Some(4503599627370495),
            ),
            (
                -4503599627370495.5,
                None,
                Some(-4503599627370495),
                Some(-4503599627370496),
            ),
            (1e300, None, None, None),
        ];
        for (value, integer, ceil, floor) in rows {
            let bits = value.to_bits();
            assert_eq!(integer_bits(bits), integer, "integer {value:e}");
            assert_eq!(ceil_bits(bits), ceil, "ceil {value:e}");
            assert_eq!(floor_bits(bits), floor, "floor {value:e}");
        }
        // Every kept value converts back exactly (sitofp at uses and exits).
        for value in [I32_MAX, 1 << 31, I32_MIN, MAX_EXACT, -MAX_EXACT] {
            assert_eq!(value as f64 as i64, value);
            assert_eq!(integer_bits((value as f64).to_bits()), Some(value));
        }
    }

    #[test]
    fn guard_leaves_match_binary64_rounding() {
        // A deterministic sweep over magnitudes, fractions and signs.
        let mut state = 0x9e37_79b9_7f4a_7c15u64;
        for _ in 0..200_000 {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            for value in [
                f64::from_bits(state),
                f64::from_bits(state) % 1e17,
                (state >> 11) as f64 / 1024.0 - 4e12,
            ] {
                let bits = value.to_bits();
                let finite = value.is_finite() && value.abs() < 9007199254740992.0;
                let expect = |x: f64| finite.then_some(x as i64);
                assert_eq!(ceil_bits(bits), expect(value.ceil()), "{value:e}");
                assert_eq!(floor_bits(bits), expect(value.floor()), "{value:e}");
                let exact =
                    finite && value.fract() == 0.0 && !(value == 0.0 && value.is_sign_negative());
                assert_eq!(
                    integer_bits(bits),
                    exact.then_some(value as i64),
                    "{value:e}"
                );
            }
        }
        // Window masks.
        assert!(
            window_allows(BYTE_VIEWS, 1)
                && window_allows(BYTE_VIEWS, 10)
                && !window_allows(BYTE_VIEWS, 3)
        );
        assert_eq!(mask_range(BYTE_VIEWS), Some((0, 255)));
        assert_eq!(mask_range(1 << 3), Some((-32768, 32767)));
        assert_eq!(mask_range(1 << 7), None);
    }

    #[test]
    fn guard_ranges_fold_what_the_leaf_domains_decide() {
        let mut g = Guard::default();
        let x = g.leaf(Leaf::Integer(0));
        let floor = g.constant(-MAX_EXACT);
        let small = g.constant(I32_MAX);
        // Every integer leaf lies within +-(2^53 - 1).
        assert_eq!(g.check(&[Cond::Le(floor, x)]), Fold::True);
        // 1 + max(x, 2^31 - 1) is at least 2^31: the condition always fails.
        let top = g.max(x, small);
        let next = g.offset(top, 1);
        assert_eq!(g.check(&[Cond::Le(next, small)]), Fold::False);
        // A trip count with a literal step is bounded by its distance.
        let zero = g.constant(0);
        let one = g.constant(1);
        let bound = g.leaf(Leaf::Ceil(1));
        let trip = g.trip(zero, bound, one);
        let wide = g.constant(MAX_EXACT);
        assert_eq!(g.check(&[Cond::Le(trip, wide)]), Fold::True);
        assert_eq!(g.check(&[Cond::Le(trip, small)]), Fold::Runtime);
        // A register step may be below 1, when its trip count fails: no
        // bound on it folds away, not even trip <= trip.
        let step = g.leaf(Leaf::Integer(2));
        let stepped = g.trip(zero, bound, step);
        let huge = g.constant(i64::MAX);
        assert_eq!(g.check(&[Cond::Le(stepped, huge)]), Fold::Runtime);
        assert_eq!(g.check(&[Cond::Le(stepped, stepped)]), Fold::Runtime);
        let sum = g.add(stepped, one);
        assert_eq!(g.check(&[Cond::Le(sum, huge)]), Fold::Runtime);
        // A UInt32 leaf lies within u32, a window leaf is 0.
        let u = g.leaf(Leaf::Unsigned(3));
        let u32max = g.constant(u32::MAX.into());
        assert_eq!(g.check(&[Cond::Le(u, u32max)]), Fold::True);
        assert_eq!(g.check(&[Cond::Le(u, small)]), Fold::Runtime);
        let w = g.leaf(Leaf::Window {
            register: 4,
            kinds: BYTE_VIEWS,
        });
        assert_eq!(g.check(&[Cond::Le(w, zero)]), Fold::True);
        // A product of two leaves exceeds i128 only for larger DAGs; this
        // one is decided where its range allows.
        let product = g.mul(x, u);
        assert_eq!(g.check(&[Cond::Le(product, wide)]), Fold::Runtime);
    }

    #[test]
    fn leaves_of_folded_and_dropped_conditions_stay_checked() {
        // window(r) <= 0 and -(2^53 - 1) <= integer(r) always hold, but the
        // view kind and the integral value are facts the nest relies on.
        let mut g = Guard::default();
        let w = g.leaf(Leaf::Window {
            register: 4,
            kinds: BYTE_VIEWS,
        });
        let x = g.leaf(Leaf::Integer(0));
        let (zero, floor) = (g.constant(0), g.constant(-MAX_EXACT));
        assert_eq!(
            g.require(&[Cond::Le(w, zero), Cond::Le(floor, x)]),
            Fold::True
        );
        assert!(g.conditions.is_empty());
        let (compact, map) = g.compact(&[]);
        assert_eq!(compact.leaves.len(), 2);
        assert!(map.iter().all(Option::is_some));
        assert!(compact.evaluate(&[Some(0), Some(5)]));
        assert!(!compact.evaluate(&[None, Some(5)]));
        assert!(!compact.evaluate(&[Some(0), None]));
        // min(x, y) <= 5 follows from x <= 5 and is dropped; y stays checked.
        let mut g = Guard::default();
        let x = g.leaf(Leaf::Integer(0));
        let y = g.leaf(Leaf::Floor(1));
        let five = g.constant(5);
        let low = g.min(x, y);
        assert_eq!(
            g.require(&[Cond::Le(x, five), Cond::Le(low, five)]),
            Fold::Runtime
        );
        g.reduce();
        assert_eq!(g.conditions, vec![Cond::Le(x, five)]);
        let (compact, _) = g.compact(&[]);
        assert_eq!(compact.leaves, vec![Leaf::Floor(1), Leaf::Integer(0)]);
        assert!(!compact.evaluate(&[None, Some(1)]));
        assert!(compact.evaluate(&[Some(-7), Some(1)]));
    }

    #[test]
    fn implied_conditions_are_dropped() {
        let mut g = Guard::default();
        let one = g.constant(1);
        let bound = g.leaf(Leaf::Ceil(0));
        let start = g.leaf(Leaf::Integer(1));
        let trip = g.trip(start, bound, one);
        let (small, wide, low) = (
            g.constant(I32_MAX),
            g.constant(MAX_EXACT),
            g.constant(I32_MIN),
        );
        let less = g.offset(bound, -1);
        let next = g.offset(trip, 1);
        let product = g.mul(trip, trip);
        let square = g.mul(less, less);
        let floor = g.constant(-MAX_EXACT);
        for cond in [
            Cond::Le(trip, small),
            Cond::Le(bound, small),
            Cond::Le(low, bound),
            Cond::Le(trip, wide),
            Cond::Le(less, small),
            Cond::Le(next, wide),
            Cond::Le(product, wide),
        ] {
            assert_eq!(g.require(&[cond]), Fold::Runtime);
        }
        let original = g.clone();
        g.reduce();
        // A square is never negative.
        assert_eq!(g.check(&[Cond::Le(floor, square)]), Fold::True);
        // trip <= 2^53 - 1, bound - 1 <= 2^31 - 1 and trip + 1 <= 2^53 - 1
        // follow from the others; trip * trip <= 2^53 - 1 does not.
        assert_eq!(
            g.conditions,
            vec![
                Cond::Le(trip, small),
                Cond::Le(bound, small),
                Cond::Le(low, bound),
                Cond::Le(product, wide),
            ]
        );
        // trip <= 2^31 - 1 bounds trip * trip below 2^62: no overflow check.
        let exact = g.exact();
        assert!(exact[product.index()] && exact[next.index()] && exact[trip.index()]);
        let mut unbounded = g.clone();
        unbounded
            .conditions
            .retain(|cond| *cond != Cond::Le(trip, small));
        assert!(!unbounded.exact()[product.index()]);
        for value in [
            0.0,
            1.0,
            94906265.0,
            94906266.0,
            2147483647.0,
            2147483648.0,
            -5.0,
        ] {
            for begin in [0.0, -1.0, 5.0, -2147483648.0, -9007199254740991.0] {
                let leaves = [
                    ceil_bits(f64::to_bits(value)),
                    integer_bits(f64::to_bits(begin)),
                ];
                assert_eq!(
                    g.evaluate(&leaves),
                    original.evaluate(&leaves),
                    "{value} {begin}"
                );
            }
        }
    }

    /// Mathematical (i128) values of every node: None where a leaf or a
    /// trip count fails or i128 overflows.
    fn exact_values(guard: &Guard, leaves: &[Option<i64>]) -> Vec<Option<i128>> {
        let mut values: Vec<Option<i128>> = Vec::with_capacity(guard.nodes.len());
        for node in &guard.nodes {
            let get = |id: NodeId| values[id.index()];
            let value = match *node {
                Node::Const(value) => Some(i128::from(value)),
                Node::Fail => None,
                Node::Leaf(index) => leaves[index as usize].map(i128::from),
                Node::Add(a, b) => get(a).zip(get(b)).and_then(|(x, y)| x.checked_add(y)),
                Node::Sub(a, b) => get(a).zip(get(b)).and_then(|(x, y)| x.checked_sub(y)),
                Node::Mul(a, b) => get(a).zip(get(b)).and_then(|(x, y)| x.checked_mul(y)),
                Node::Min(a, b) => get(a).zip(get(b)).map(|(x, y)| x.min(y)),
                Node::Max(a, b) => get(a).zip(get(b)).map(|(x, y)| x.max(y)),
                Node::Trip { begin, limit, step } => match (get(begin), get(limit), get(step)) {
                    (Some(b), Some(l), Some(s)) if s >= 1 => trip_range(b, l, s),
                    _ => None,
                },
            };
            values.push(value);
        }
        values
    }

    /// Whether every condition holds for the mathematical values; None when
    /// one cannot be evaluated.
    fn conditions_hold(guard: &Guard, values: &[Option<i128>]) -> Option<bool> {
        let le = |a: NodeId, b: NodeId| Some(values[a.index()]? <= values[b.index()]?);
        let mut all = true;
        for cond in &guard.conditions {
            all &= match cond {
                Cond::Le(a, b) => le(*a, *b)?,
                Cond::Any(terms) => {
                    let mut any = false;
                    for (a, b) in terms {
                        any |= le(*a, *b)?;
                    }
                    any
                }
            };
        }
        Some(all)
    }

    /// Random guards over the four leaf kinds: dropping implied conditions
    /// never admits a value the original conditions reject, and the
    /// emitted guard, with its omitted overflow checks, agrees with the
    /// checked reference evaluator.
    #[test]
    fn reduced_guards_keep_their_meaning() {
        let mut state = 0x2545_f491_4f6c_dd1du64;
        let mut next = move || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };
        let constants = [
            0,
            1,
            -1,
            2,
            3,
            7,
            1000,
            65535,
            I32_MAX,
            I32_MIN,
            1 << 31,
            1 << 40,
            MAX_EXACT,
            -MAX_EXACT,
        ];
        let doubles = [
            0.0,
            -0.0,
            1.0,
            -1.0,
            0.5,
            -2.5,
            3.0,
            7.0,
            1000.0,
            65536.0,
            2147483647.0,
            2147483648.0,
            -2147483648.0,
            -2147483649.0,
            94906265.0,
            4294967296.0,
            -4294967296.0,
            1099511627776.0,
            -1099511627776.0,
            4503599627370496.0,
            9007199254740991.0,
            -9007199254740991.0,
            9007199254740992.0,
            f64::NAN,
            f64::INFINITY,
        ];
        let reps = [Rep::Number, Rep::Number, Rep::Number, Rep::UInt32];
        let (mut dropped, mut omitted, mut passed) = (0, 0, 0);
        for _ in 0..800 {
            let mut g = Guard::default();
            let mut nodes = vec![
                g.leaf(Leaf::Integer(0)),
                g.leaf(Leaf::Ceil(1)),
                g.leaf(Leaf::Floor(2)),
                g.leaf(Leaf::Unsigned(3)),
            ];
            for _ in 0..4 + next() % 8 {
                let a = nodes[(next() % nodes.len() as u64) as usize];
                let b = if next() % 3 == 0 {
                    g.constant(constants[(next() % constants.len() as u64) as usize])
                } else {
                    nodes[(next() % nodes.len() as u64) as usize]
                };
                let node = match next() % 7 {
                    0 | 1 => g.add(a, b),
                    2 => g.sub(a, b),
                    3 if next() % 3 == 0 => g.mul(a, a),
                    3 => g.mul(a, b),
                    4 => g.min(a, b),
                    5 => g.max(a, b),
                    _ => {
                        let step = if next() % 2 == 0 {
                            g.constant(1 + (next() % 4) as i64)
                        } else {
                            b
                        };
                        g.trip(a, nodes[(next() % nodes.len() as u64) as usize], step)
                    }
                };
                nodes.push(node);
            }
            for _ in 0..2 + next() % 7 {
                let node = nodes[(next() % nodes.len() as u64) as usize];
                let k = g.constant(constants[(next() % constants.len() as u64) as usize]);
                let other = nodes[(next() % nodes.len() as u64) as usize];
                let cond = match next() % 6 {
                    0 | 1 => Cond::Le(node, k),
                    2 => Cond::Le(k, node),
                    3 => Cond::Le(node, other),
                    4 => Cond::Any(vec![(node, k), (other, node)]),
                    _ => {
                        // Both bounds, as a width condition has: a node's own
                        // bounds must never excuse its own overflow check.
                        let (lo, hi) = [(I32_MIN, I32_MAX), (-MAX_EXACT, MAX_EXACT), (0, 1000)]
                            [(next() % 3) as usize];
                        let lo = g.constant(lo);
                        g.require(&[Cond::Le(lo, node)]);
                        Cond::Le(node, g.constant(hi))
                    }
                };
                g.require(&[cond]);
            }
            let original = g.clone();
            g.reduce();
            dropped += original.conditions.len() - g.conditions.len();
            let exact = g.exact();
            omitted += g
                .nodes
                .iter()
                .zip(&exact)
                .filter(|(node, exact)| {
                    **exact && matches!(node, Node::Add(..) | Node::Sub(..) | Node::Mul(..))
                })
                .count();
            let ir = guard_ir(&g, &reps);
            for _ in 0..60 {
                let mut registers = [0.0; 3];
                for register in &mut registers {
                    *register = if next() % 4 == 0 {
                        let magnitude = next() % 54;
                        let value = (next() >> (64 - magnitude.max(1))) as f64;
                        if next() % 2 == 0 {
                            -value
                        } else {
                            value
                        }
                    } else {
                        doubles[(next() % doubles.len() as u64) as usize]
                    };
                }
                let unsigned = next() >> (next() % 64) & 0xffff_ffff;
                let leaves = [
                    integer_bits(registers[0].to_bits()),
                    ceil_bits(registers[1].to_bits()),
                    floor_bits(registers[2].to_bits()),
                    Some(unsigned as i64),
                ];
                let reduced = g.evaluate(&leaves);
                // Dropping conditions only admits more values, and only
                // values that satisfy every original condition exactly.
                assert!(reduced || !original.evaluate(&leaves));
                if reduced {
                    passed += 1;
                    let values = exact_values(&original, &leaves);
                    assert_ne!(
                        conditions_hold(&original, &values),
                        Some(false),
                        "{:?} dropped from {:?} at {leaves:?}",
                        g.conditions,
                        original.conditions
                    );
                }
                let bits = [
                    registers[0].to_bits(),
                    registers[1].to_bits(),
                    registers[2].to_bits(),
                    unsigned,
                ];
                let (emitted, _) = emitted_guard(&ir, &bits, &[]);
                // The emitted product of two variables conservatively fails
                // at exactly i64::MIN; otherwise both agree.
                let values = exact_values(&g, &leaves);
                let minimum = g.nodes.iter().zip(&values).any(|(node, value)| {
                    matches!(node, Node::Mul(a, b) if g.value(*a).is_none() && g.value(*b).is_none())
                        && *value == Some(i128::from(i64::MIN))
                });
                if minimum {
                    assert!(!emitted || reduced);
                } else {
                    assert_eq!(emitted, reduced, "{:?} at {leaves:?}", g.conditions);
                }
            }
        }
        assert!(
            dropped > 100 && omitted > 300 && passed > 1000,
            "{dropped} {omitted} {passed}"
        );
    }

    #[test]
    fn guard_arithmetic_is_checked() {
        let mut g = Guard::default();
        let a = g.leaf(Leaf::Integer(0));
        let b = g.leaf(Leaf::Integer(1));
        let product = g.mul(a, b);
        let limit = g.constant(MAX_EXACT);
        assert_eq!(g.require(&[Cond::Le(product, limit)]), Fold::Runtime);
        assert!(g.evaluate(&[Some(1 << 26), Some(1 << 26)]));
        assert!(!g.evaluate(&[Some(1 << 27), Some(1 << 27)]));
        // i64 overflow fails instead of wrapping to a small value.
        assert!(!g.evaluate(&[Some(1 << 32), Some(1 << 32)]));
        assert!(!g.evaluate(&[Some(MAX_EXACT), Some(MAX_EXACT)]));
        // Constant folding overflow is a static failure.
        let big = g.constant(1 << 40);
        let folded = g.mul(big, big);
        assert_eq!(g.node(folded), Node::Fail);
        assert_eq!(g.check(&[Cond::Le(folded, limit)]), Fold::False);
        // Offsets fold: (x + -1) + 1 is x.
        let x = g.leaf(Leaf::Ceil(2));
        let less = g.offset(x, -1);
        assert_eq!(g.offset(less, 1), x);
        let one = g.constant(1);
        let two_less = g.offset(x, -2);
        assert_eq!(g.sub(less, one), two_less);
    }

    // -- Trip counts --------------------------------------------------------

    #[test]
    fn trip_counts_share_the_integer_formula() {
        // `i < 10` from 0 with step 1 or 3; `i <= 0` from 0 runs once.
        assert_eq!(integer::trip_count(0, 0, 10, false, 1), 10);
        assert_eq!(integer::trip_count(0, 0, 10, false, 3), 4);
        assert_eq!(integer::trip_count(0, 0, 0, true, 1), 1);
        assert_eq!(integer::trip_count(5, 0, 0, true, 1), 0);
        assert_eq!(integer::trip_count(0, 2, 10, false, 1), 8);
        // Normalized form used by the guard (limit = last passing + 1).
        assert_eq!(trip_value(0, 10, 1), Some(10));
        assert_eq!(trip_value(0, 1, 1), Some(1));
        assert_eq!(trip_value(-10, 1, 1), Some(11));
        assert_eq!(trip_value(0, 10, 0), None);
        assert_eq!(trip_value(i64::MIN, i64::MAX, 1), None);
    }

    #[test]
    fn inclusive_bound_from_its_own_value_runs_once() {
        let p = counted(0.0, Some(0.0), Test::Le, 1.0);
        let version = versioned(&p);
        assert_eq!(version.class, Class::Static);
        assert_eq!(version.loops[0].relation, Relation::Le);
        assert_eq!(version.loops[0].trip, Some(1));
        assert_eq!(simulate(&p, &version, &[0.0]).0, 0.0);
        let p = counted(0.0, Some(10.0), Test::Le, 1.0);
        let version = versioned(&p);
        assert_eq!(version.loops[0].trip, Some(11));
        assert_eq!(simulate(&p, &version, &[0.0]).0, 55.0);
    }

    #[test]
    fn final_induction_update_after_the_last_test() {
        // i <= 2^31 - 1 from 0: 2^31 passing tests exceed the trip limit.
        let p = counted(0.0, Some(2147483647.0), Test::Le, 1.0);
        assert_eq!(rejected(&p), Reason::TripOverflow);
        // From 1: 2^31 - 1 trips, and the final update makes i = 2^31,
        // which does not fit i32. The counter becomes i64 (exact at the
        // exit); the sum (about 2^61) exceeds 2^53 and stays binary64.
        let p = counted(1.0, Some(2147483647.0), Test::Le, 1.0);
        let version = versioned(&p);
        assert_eq!(version.loops[0].trip, Some(I32_MAX));
        assert_eq!(width(&version, 2), Some(Width::I64));
        assert_eq!(width(&version, 1), None);
        assert_eq!(version.class, Class::Static);
        // i < 2^31 - 1 from 0 keeps an i32 counter: its last value is 2^31 - 1.
        let p = counted(0.0, Some(2147483647.0), Test::Lt, 1.0);
        assert_eq!(width(&versioned(&p), 2), Some(Width::I32));
        // A runtime bound guards the i32 counter, so n = 2^31 - 1 falls back.
        let p = counted(1.0, None, Test::Le, 1.0);
        let version = versioned(&p);
        assert_eq!(version.class, Class::Guarded);
        assert_eq!(width(&version, 2), Some(Width::I32));
        assert!(passes(&version, &[1000.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]));
        assert!(!passes(
            &version,
            &[2147483647.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
        ));
        assert!(
            passes(&version, &[2147483646.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0])
                == width(&version, 1).is_none()
        );
        simulate(&p, &version, &[1000.0]);
    }

    #[test]
    fn descending_loops() {
        // for (i = 10; i >= 0; i--): 11 trips, last value -1.
        let p = counted(10.0, Some(0.0), Test::Ge, -1.0);
        let version = versioned(&p);
        assert_eq!(version.loops[0].relation, Relation::Ge);
        assert_eq!(version.loops[0].trip, Some(11));
        assert_eq!(version.class, Class::Static);
        assert_eq!(simulate(&p, &version, &[0.0]).0, 55.0);
        // for (i = 10; i > 0; i -= 3): 10, 7, 4, 1.
        let p = counted(10.0, Some(0.0), Test::Gt, -3.0);
        let version = versioned(&p);
        assert_eq!(version.loops[0].relation, Relation::Gt);
        assert_eq!(version.loops[0].trip, Some(4));
        assert_eq!(simulate(&p, &version, &[0.0]).0, 22.0);
        // Runtime fractional bound: i > n rounds n down, i >= n up.
        let p = counted(10.0, None, Test::Gt, -1.0);
        let version = versioned(&p);
        assert_eq!(version.guard.leaves, vec![Leaf::Floor(0)]);
        for n in [2.5, -2.5, 0.0, -0.0, 9.99, 10.0, 11.0, -1000.5] {
            let (result, _, passed) = simulate(&p, &version, &[n]);
            assert_eq!(passed, 1, "{n}");
            let mut expect = 0.0;
            let mut i = 10.0;
            while i > n {
                expect += i;
                i -= 1.0;
            }
            assert_eq!(result, expect, "{n}");
        }
        let p = counted(10.0, None, Test::Ge, -1.0);
        let version = versioned(&p);
        assert_eq!(version.guard.leaves, vec![Leaf::Ceil(0)]);
        for n in [2.5, -2.5, f64::NAN] {
            simulate(&p, &version, &[n]);
        }
        assert!(!passes(
            &version,
            &[f64::NEG_INFINITY, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
        ));
        // An ascending test does not bound a descending counter.
        assert_eq!(
            rejected(&counted(10.0, Some(0.0), Test::Lt, -1.0)),
            Reason::NoCountedTest
        );
    }

    #[test]
    fn fractional_and_non_finite_bounds() {
        let p = counted(0.0, None, Test::Lt, 1.0);
        let version = versioned(&p);
        assert_eq!(version.class, Class::Guarded);
        assert_eq!(version.guard.leaves, vec![Leaf::Ceil(0)]);
        for (n, ok) in [
            (100.5, true),
            (-0.0, true),
            (0.5, true),
            (-3.25, true),
            (f64::NAN, false),
            (f64::NEG_INFINITY, false),
        ] {
            let (result, entries, passed) = simulate(&p, &version, &[n]);
            assert_eq!((entries, passed), (1, usize::from(ok)), "{n}");
            if ok {
                let mut expect = 0.0;
                let mut i = 0.0;
                while i < n {
                    expect += i;
                    i += 1.0;
                }
                assert_eq!(result, expect, "{n}");
            }
        }
        for n in [f64::INFINITY, 1e10, 2147483648.5] {
            assert!(!passes(&version, &[n, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]), "{n}");
        }
        // A fractional literal bound folds statically.
        let p = counted(0.0, Some(2.5), Test::Lt, 1.0);
        let version = versioned(&p);
        assert_eq!(version.class, Class::Static);
        assert_eq!(version.loops[0].trip, Some(3));
        assert_eq!(simulate(&p, &version, &[0.0]).0, 3.0);
        assert_eq!(
            rejected(&counted(0.0, Some(f64::NAN), Test::Lt, 1.0)),
            Reason::GuardAlwaysFails
        );
    }

    #[test]
    fn not_equal_needs_unit_steps_and_a_reachable_bound() {
        let p = counted(0.0, Some(10.0), Test::Ne, 1.0);
        let version = versioned(&p);
        assert_eq!(version.loops[0].relation, Relation::Ne);
        assert_eq!(version.loops[0].trip, Some(10));
        assert_eq!(simulate(&p, &version, &[0.0]).0, 45.0);
        assert_eq!(
            versioned(&counted(10.0, Some(0.0), Test::Ne, -1.0)).loops[0].trip,
            Some(10)
        );
        // Step 2 can jump over the bound.
        assert_eq!(
            rejected(&counted(0.0, Some(10.0), Test::Ne, 2.0)),
            Reason::NotEqualStep
        );
        // The bound is behind the counter, so the test never fails.
        assert_eq!(
            rejected(&counted(10.0, Some(5.0), Test::Ne, 1.0)),
            Reason::NotEqualUnreachable
        );
        // A runtime bound must be an exact integer on the counter's side.
        let p = counted(0.0, None, Test::Ne, 1.0);
        let version = versioned(&p);
        assert_eq!(version.guard.leaves, vec![Leaf::Integer(0)]);
        let check = |n: f64| passes(&version, &[n, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]);
        assert!(check(10.0) && check(0.0));
        assert!(!check(-1.0) && !check(2.5) && !check(f64::NAN) && !check(-0.0));
        assert_eq!(simulate(&p, &version, &[7.0]).0, 21.0);
    }

    #[test]
    fn conditional_monotone_increments() {
        // while (i < n) { sum += i; if (flag) i += 1; else i += 2; }
        let mut pool = Pool(Vec::new());
        let (zero, one, two) = (pool.n(0.0), pool.n(1.0), pool.n(2.0));
        let ops = vec![
            v(0, 2, zero, 0),
            v(0, 3, zero, 0),
            Operation::Poll, // 2
            v(10, 4, 3, 0),
            br(4, 13),
            v(4, 2, 2, 3),
            br(1, 9),
            v(0, 5, one, 0),
            jump(10),
            v(0, 5, two, 0), // 9
            v(4, 6, 3, 5),   // 10
            v(3, 3, 6, 0),
            jump(2),
            ret(2), // 13
        ];
        let p = program(pool, ops, 7, 2);
        let mut reps = reps(&p);
        reps[1] = Rep::Bool;
        let version = run_with(&p, &reps, Options::default(), false)
            .remove(0)
            .version()
            .cloned()
            .expect("versioned");
        assert_eq!(version.loops[0].step, Step::Const { min: 1, max: 2 });
        assert!(passes(&version, &[1000.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0]));
        // The counter can end at n + 1: n = 2^31 - 2 is too large for i32.
        assert!(!passes(
            &version,
            &[2147483646.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0]
        ));
        for flag in [0.0, 1.0] {
            simulate(&p, &version, &[1001.5, flag]);
        }
        // A path that does not advance the counter is not counted.
        let mut pool = Pool(Vec::new());
        let (zero, one) = (pool.n(0.0), pool.n(1.0));
        let ops = vec![
            v(0, 2, zero, 0),
            v(0, 3, zero, 0),
            Operation::Poll,
            v(10, 4, 3, 0),
            br(4, 10),
            br(1, 9),
            v(0, 5, one, 0),
            v(4, 6, 3, 5),
            v(3, 3, 6, 0),
            jump(2), // 9
            ret(2),
        ];
        let p = program(pool, ops, 7, 2);
        assert_eq!(rejected(&p), Reason::ZeroStep);
    }

    #[test]
    fn short_circuit_scan_uses_path_facts() {
        // while (i < n && x === 32) i++: the counted test holds on every
        // path to the latch through the merged short-circuit value.
        let mut pool = Pool(Vec::new());
        let (zero, one, space) = (pool.n(0.0), pool.n(1.0), pool.n(32.0));
        let ops = vec![
            v(0, 3, zero, 0),
            Operation::Poll, // 1
            v(10, 4, 3, 0),
            v(3, 5, 4, 0),
            br(4, 7),
            v(0, 6, space, 0),
            v(9, 5, 1, 6),
            br(5, 12), // 7
            v(0, 7, one, 0),
            v(4, 8, 3, 7),
            v(3, 3, 8, 0),
            jump(1),
            ret(3), // 12
        ];
        let p = program(pool, ops, 9, 2);
        let version = versioned(&p);
        assert_eq!(version.loops[0].test, 2);
        assert_eq!(version.loops[0].relation, Relation::Lt);
        assert_eq!(simulate(&p, &version, &[100.0, 32.0]).0, 100.0);
        assert_eq!(simulate(&p, &version, &[100.0, 31.0]).0, 0.0);
        assert_eq!(simulate(&p, &version, &[99.5, 32.0]).0, 100.0);
    }

    #[test]
    fn invariant_register_steps() {
        // for (i = 0; i < n; i += step) sum += i * 2 (the stepped Int16 sum).
        let mut pool = Pool(Vec::new());
        let (zero, two) = (pool.n(0.0), pool.n(2.0));
        let ops = vec![
            v(0, 2, zero, 0),
            v(0, 3, zero, 0),
            Operation::Poll, // 2
            v(10, 4, 3, 0),
            br(4, 12),
            v(0, 5, two, 0),
            v(6, 6, 3, 5),
            v(4, 2, 2, 6),
            v(4, 7, 3, 1),
            v(3, 3, 7, 0),
            Operation::Poll,
            jump(2),
            ret(2), // 12
        ];
        let p = program(pool, ops.clone(), 8, 2);
        let version = versioned(&p);
        assert_eq!(
            version.loops[0].step,
            Step::Register {
                register: 1,
                scale: 1
            }
        );
        let check = |n: f64, step: f64| passes(&version, &[n, step, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]);
        assert!(check(1000.0, 3.0));
        assert!(!check(1000.0, 0.0) && !check(1000.0, -1.0) && !check(1000.0, 0.5));
        for (n, step) in [(1000.0, 3.0), (999.5, 7.0), (0.0, 1.0)] {
            simulate(&p, &version, &[n, step]);
        }
        // Adding the step before the test: the test sees header + step.
        let mut before = ops;
        before[3] = v(4, 7, 3, 1);
        before.insert(4, v(10, 4, 7, 0));
        before[5] = br(4, 13);
        before.remove(9);
        before.insert(5, v(3, 3, 7, 0));
        let mut pool = Pool(Vec::new());
        pool.n(0.0);
        pool.n(2.0);
        let q = program(pool, before, 8, 2);
        assert_eq!(rejected(&q), Reason::StepBeforeTest);
    }

    // -- Eligibility --------------------------------------------------------

    #[test]
    fn boxed_fill_cost_only_skips_simple_guarded_writes() {
        for (selector, count) in [(162, 3), (168, 2)] {
            let fill = |bound| {
                let mut p = counted(0.0, bound, Test::Lt, 1.0);
                p.functions[0].blocks[6].operation = v(55, 5, selector, (count << 16) | 1);
                p
            };
            assert_eq!(rejected(&fill(None)), Reason::BoxedFillCost);
            assert_eq!(versioned(&fill(Some(8.0))).class, Class::Static);
            let mut lookup = fill(None);
            lookup.functions[0].blocks[6].operation = v(55, 5, 161, (2 << 16) | 1);
            assert_eq!(versioned(&lookup).class, Class::Guarded);
        }
    }

    #[test]
    fn eligibility_rejections() {
        let base = counted(0.0, None, Test::Lt, 1.0);
        assert!(matches!(first(&base), Outcome::Versioned(_)));
        // An await inside the nest.
        let mut p = base.clone();
        p.functions[0].blocks[7].operation = v(42, 5, 5, 0);
        assert_eq!(rejected(&p), Reason::Suspension);
        // A managed helper (a field read) writes the counter.
        let mut p = base.clone();
        p.functions[0].blocks[9].operation = v(73, 2, 6, 0);
        assert_eq!(rejected(&p), Reason::ManagedWrite);
        // A managed helper call under the brief's kernel-only policy; the
        // default policy converts at the helper instead.
        let mut p = base.clone();
        p.functions[0].blocks[6].operation = v(55, 1, 0, 0);
        let options = Options {
            policy: Policy::Kernels,
            ..Options::default()
        };
        assert_eq!(
            run_with(&p, &reps(&p), options, false)[0].reason(),
            Some(Reason::ManagedEffect)
        );
        assert!(matches!(run(&p)[0], Outcome::Versioned(ref v) if !v.kernels_only));
        // Step 0.
        assert_eq!(
            rejected(&counted(0.0, None, Test::Lt, 0.0)),
            Reason::ZeroStep
        );
        // The bound is written in the loop (n += i).
        let mut p = base.clone();
        p.functions[0].blocks[6].operation = v(4, 0, 0, 2);
        assert_eq!(rejected(&p), Reason::BoundWritten);
        // !== with step 2.
        assert_eq!(
            rejected(&counted(0.0, Some(10.0), Test::Ne, 2.0)),
            Reason::NotEqualStep
        );
        // A backward conditional branch (do-while).
        let mut p = base.clone();
        p.functions[0].blocks[10].operation = br(4, 2);
        assert_eq!(rejected(&p), Reason::BackwardBranch);
        // A second entry into the loop body.
        let mut p = base.clone();
        p.functions[0].blocks[0].operation = jump(7);
        assert_eq!(rejected(&p), Reason::MultipleEntry);
        // A strict continuation in the emitted body, and the A/B switch.
        assert_eq!(
            run_with(&base, &reps(&base), Options::default(), true)[0].reason(),
            Some(Reason::StrictContinuation)
        );
        let off = Options {
            enabled: false,
            ..Options::default()
        };
        assert_eq!(
            run_with(&base, &reps(&base), off, false)[0].reason(),
            Some(Reason::Disabled)
        );
        // A managed counter.
        let mut dynamic = reps(&base);
        dynamic[2] = Rep::Other;
        assert_eq!(
            run_with(&base, &dynamic, Options::default(), false)[0].reason(),
            Some(Reason::DynamicInduction)
        );
        // The duplication cap applies to guarded nests only.
        let small = Options {
            max_nest_instructions: 4,
            ..Options::default()
        };
        assert_eq!(
            run_with(&base, &reps(&base), small, false)[0].reason(),
            Some(Reason::SizeCap)
        );
        let fixed = counted(0.0, Some(100.0), Test::Lt, 1.0);
        let outcome = run_with(&fixed, &reps(&fixed), small, false).remove(0);
        assert_eq!(
            outcome.version().map(|v| (v.class, v.duplicated)),
            Some((Class::Static, 0))
        );
    }

    #[test]
    fn the_last_copies_of_a_full_function_belong_to_the_loops_that_seldom_run() {
        let one = counted(0.0, None, Test::Lt, 1.0);
        let moved = |by: usize| one.functions[0].blocks.iter().map(move |block| match block.operation {
            Operation::Jump { target } => jump(target + by),
            Operation::Branch { register, when_false } => br(register, when_false + by),
            operation => operation,
        });
        // Only an error at the start leads to the first loop.
        let mut operations = vec![v(55, 5, 0, 0), jump(14)];
        operations.extend(moved(2));
        operations.extend(moved(14));
        let mut p = program(Pool(one.constants.clone()), operations, 8, 1);
        p.functions[0].blocks[0].catch = Some(crate::ir::CatchTarget { block: 2, register: 7 });
        let versions = |p: &Program, max_function_duplicate| {
            let options = Options { max_function_duplicate, ..Options::default() };
            run_with(p, &reps(p), options, false).iter().map(|outcome| outcome.version().is_some()).collect::<Vec<_>>()
        };
        assert_eq!(versions(&p, 1024), [true, true]);
        assert_eq!(versions(&p, 12), [false, true]);
        // The first loop runs as often as the second one.
        p.functions[0].blocks[0].operation = br(4, 2);
        assert_eq!(versions(&p, 12), [true, false]);
        // A loop that an error can leave comes last.
        p.functions[0].blocks[8].catch = Some(crate::ir::CatchTarget { block: 13, register: 7 });
        assert_eq!(versions(&p, 12), [false, true]);
    }

    #[test]
    fn an_error_leaves_the_nest_like_an_exit_or_goes_on_in_it() {
        let protect = |pc: usize, block, register| {
            let mut p = counted(0.0, Some(100.0), Test::Lt, 1.0);
            let f = &mut p.functions[0];
            f.registers = f.registers.max(8);
            f.blocks[pc].catch = Some(crate::ir::CatchTarget { block, register });
            p
        };
        let version = versioned(&protect(7, 11, 7));
        let error = Exit { from: 7, to: 11, caught: Some(7), materialize: vec![1] };
        assert!(version.exits.contains(&error), "{:?}", version.exits);
        assert_eq!(version.exits.len(), 2);
        // The handler further down in the round needs no exit. The sum then
        // still grows at most once per round.
        let version = versioned(&protect(6, 7, 7));
        assert_eq!(version.exits.len(), 1);
        assert_eq!(width(&version, 1), Some(Width::I32));
        // A handler at or before the instruction runs a part of the round again.
        for block in [2, 6, 7] {
            assert_eq!(rejected(&protect(7, block, 7)), Reason::CatchInNest, "{block}");
        }
        // The error overwrites the counter or skips its step.
        assert_eq!(rejected(&protect(6, 7, 2)), Reason::NoCountedTest);
        assert_eq!(rejected(&protect(7, 9, 7)), Reason::NoCountedTest);
        // The error overwrites the sum, so the sum stays out of the integers.
        for block in [7, 11] {
            match first(&protect(6, block, 1)) {
                Outcome::Versioned(version) => assert_eq!(width(&version, 1), None),
                Outcome::Rejected { .. } => {}
            }
        }
        // An error from outside enters only at the header.
        assert_eq!(rejected(&protect(1, 7, 7)), Reason::MultipleEntry);
    }

    #[test]
    fn static_nest_has_no_guard() {
        let p = counted(0.0, Some(100.0), Test::Lt, 1.0);
        let version = versioned(&p);
        assert_eq!(version.class, Class::Static);
        assert!(version.guard.leaves.is_empty() && version.guard.conditions.is_empty());
        assert_eq!(width(&version, 1), Some(Width::I32));
        assert_eq!(width(&version, 2), Some(Width::I32));
        // Exits convert only the live sum.
        assert_eq!(
            version.exits,
            vec![Exit {
                from: 5,
                to: 11,
                caught: None,
                materialize: vec![1]
            }]
        );
        assert_eq!(
            version.entry,
            vec![(1, Source::Const(0)), (2, Source::Const(0))]
        );
        assert_eq!(simulate(&p, &version, &[0.0]).0, 4950.0);
    }

    /// for (i < n0) for (j < n1) acc += term; `variant` bounds j by i.
    fn nested(n0: Option<f64>, n1: Option<f64>, term: f64, variant: bool) -> Program {
        let mut pool = Pool(Vec::new());
        let (zero, one, term) = (pool.n(0.0), pool.n(1.0), pool.n(term));
        let outer = match n0 {
            Some(n) => v(0, 8, pool.n(n), 0),
            None => v(3, 8, 0, 0),
        };
        let inner = match (variant, n1) {
            (true, _) => v(3, 8, 3, 0),
            (false, Some(n)) => v(0, 8, pool.n(n), 0),
            (false, None) => v(3, 8, 1, 0),
        };
        let ops = vec![
            v(0, 2, zero, 0),
            v(0, 3, zero, 0),
            Operation::Poll, // 2
            outer,
            v(10, 5, 3, 8),
            br(5, 20),
            v(0, 4, zero, 0),
            Operation::Poll, // 7
            inner,
            v(10, 5, 4, 8),
            br(5, 16),
            v(0, 9, term, 0),
            v(4, 2, 2, 9),
            v(0, 6, one, 0),
            v(4, 4, 4, 6),
            jump(7),
            v(0, 6, one, 0), // 16
            v(4, 7, 3, 6),
            v(3, 3, 7, 0),
            jump(2),
            ret(2), // 20
        ];
        program(pool, ops, 10, 2)
    }

    #[test]
    fn nests_multiply_trip_counts() {
        let p = nested(Some(100.0), Some(1000.0), 3.0, false);
        let version = versioned(&p);
        assert_eq!(version.class, Class::Static);
        assert_eq!(version.loops.len(), 2);
        assert_eq!(version.loops[1].trip, Some(1000));
        assert_eq!(width(&version, 2), Some(Width::I32));
        assert_eq!(simulate(&p, &version, &[0.0, 0.0]).0, 300000.0);
        // Runtime bounds: the accumulator bound is checked in i64.
        let p = nested(None, None, 1.0, false);
        let version = versioned(&p);
        assert_eq!(version.class, Class::Guarded);
        let check =
            |a: f64, b: f64| passes(&version, &[a, b, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]);
        assert!(check(1000.0, 1000.0));
        assert!(check(2147483646.0, 1.0));
        // 2^30 * 2^30 > 2^53: the accumulator could leave the exact range.
        assert!(!check(1073741824.0, 1073741824.0));
        assert_eq!(simulate(&p, &version, &[300.0, 70.5]).0, 300.0 * 71.0);
        // A variant inner bound rejects the nest; the inner loop alone is
        // then a nest of its own, bounded by the outer counter.
        let p = nested(None, None, 1.0, true);
        let outcomes = run(&p);
        assert_eq!(outcomes[0].reason(), Some(Reason::VariantInnerBound));
        assert!(outcomes[1].version().is_some_and(|v| v.header == 7));
    }

    #[test]
    fn nested_trip_product_overflow_is_checked() {
        // Three loops of 2^31 - 1 trips: the product overflows i64, so the
        // accumulator stays binary64 while the counters stay integers.
        let mut pool = Pool(Vec::new());
        let (zero, one, bound) = (pool.n(0.0), pool.n(1.0), pool.n(2147483647.0));
        let mut ops = vec![v(0, 0, zero, 0), v(0, 1, zero, 0)];
        // Loop headers 2, 7 and 12.
        ops.extend([
            Operation::Poll,
            v(0, 6, bound, 0),
            v(10, 4, 1, 6),
            br(4, 30),
            v(0, 2, zero, 0),
        ]);
        ops.extend([
            Operation::Poll,
            v(0, 6, bound, 0),
            v(10, 4, 2, 6),
            br(4, 26),
            v(0, 3, zero, 0),
        ]);
        ops.extend([
            Operation::Poll,
            v(0, 6, bound, 0),
            v(10, 4, 3, 6),
            br(4, 22),
        ]);
        ops.extend([
            v(0, 5, one, 0),
            v(4, 0, 0, 5),
            v(0, 5, one, 0),
            v(4, 7, 3, 5),
            v(3, 3, 7, 0),
            jump(12),
        ]);
        ops.extend([v(0, 5, one, 0), v(4, 7, 2, 5), v(3, 2, 7, 0), jump(7)]);
        ops.extend([
            v(0, 5, one, 0),
            v(4, 7, 1, 5),
            v(3, 1, 7, 0),
            jump(2),
            ret(0),
        ]);
        let p = program(pool, ops, 9, 0);
        let version = versioned(&p);
        assert_eq!(version.loops.len(), 3);
        assert_eq!(version.class, Class::Static);
        assert_eq!(width(&version, 0), None);
        for counter in 1..=3 {
            assert_eq!(width(&version, counter), Some(Width::I32));
        }
        // With 1000 trips each, the 10^9 accumulator fits i32.
        let mut small = p.clone();
        small.constants[2] = Constant::Number(1000.0);
        assert_eq!(width(&versioned(&small), 0), Some(Width::I32));
        // Runtime bounds: the guard multiplies in checked i64.
        let mut runtime = p.clone();
        for pc in [3, 8, 13] {
            runtime.functions[0].blocks[pc].operation = v(3, 6, 8, 0);
        }
        let version = versioned(&runtime);
        assert_eq!(version.class, Class::Guarded);
        let check = |n: f64| {
            let mut registers = vec![0.0; 9];
            registers[8] = n;
            passes(&version, &registers)
        };
        assert!(check(1000.0));
        assert!(!check(2097152.0)); // (2^21)^3 = 2^63 overflows i64
        assert!(!check(1e7));
    }

    #[test]
    fn every_intermediate_is_bounded() {
        // for (i < n) { t = i * 2^30; x = t - t }: t is kept only under a
        // guard proving i * 2^30 within 2^53 for the last passing i, and
        // x within 2^53 by interval arithmetic (though it is always 0).
        let mut pool = Pool(Vec::new());
        let (zero, one, scale) = (pool.n(0.0), pool.n(1.0), pool.n(1073741824.0));
        let ops = vec![
            v(0, 2, zero, 0),
            v(0, 3, zero, 0),
            Operation::Poll, // 2
            v(10, 4, 3, 0),
            br(4, 13),
            v(0, 5, scale, 0),
            v(6, 6, 3, 5),
            v(5, 7, 6, 6),
            v(3, 2, 7, 0),
            v(0, 5, one, 0),
            v(4, 8, 3, 5),
            v(3, 3, 8, 0),
            jump(2),
            ret(2), // 13
        ];
        let p = program(pool, ops, 9, 2);
        let version = versioned(&p);
        assert_eq!(width(&version, 6), Some(Width::I64));
        let check = |n: f64| passes(&version, &[n, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]);
        assert_eq!(width(&version, 7), Some(Width::I64));
        assert!(check(8388608.0)); // i <= 2^23 - 1: t <= 2^53 - 2^30
        assert!(!check(8388610.0));
        assert_eq!(simulate(&p, &version, &[1000.5]).0, 0.0);
        // -0: t = i * k with i reaching 0 needs k >= 0.
        let mut q = p.clone();
        q.functions[0].blocks[5].operation = v(3, 5, 1, 0);
        let version = versioned(&q);
        let check = |k: f64| passes(&version, &[100.0, k, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]);
        assert!(check(3.0) && check(0.0));
        assert!(!check(-1.0) && !check(-0.0) && !check(0.5));
        simulate(&q, &version, &[100.0, 3.0]);
        let (_, _, passed) = simulate(&q, &version, &[100.0, -1.0]);
        assert_eq!(passed, 0);
    }

    // -- Every write of a counter ------------------------------------------
    //
    // A counter's range covers every value it takes in the nest, not only
    // its header values and its own update: writes on exit paths, temporary
    // writes, and an update that runs before the test that fails. `simulate`
    // checks each kept write against its width, so a truncation fails here.

    /// i = 0; [r0 = bound]; for (; i < r0; i++) { if (i === 3) { i = value;
    /// break or return i } } return i
    fn exit_write(bound: Option<f64>, value: f64, returns: bool) -> Program {
        let mut pool = Pool(Vec::new());
        let (zero, one, three) = (pool.n(0.0), pool.n(1.0), pool.n(3.0));
        let value = pool.n(value);
        let prefix = match bound {
            Some(n) => v(0, 0, pool.n(n), 0),
            None => Operation::Poll,
        };
        let ops = vec![
            v(0, 1, zero, 0),
            prefix,
            Operation::Poll, // 2
            v(10, 2, 1, 0),
            br(2, 14),
            v(0, 3, three, 0),
            v(9, 4, 1, 3),
            br(4, 10),
            v(0, 1, value, 0),
            if returns { ret(1) } else { jump(14) },
            v(0, 5, one, 0), // 10
            v(4, 6, 1, 5),
            v(3, 1, 6, 0),
            jump(2),
            ret(1), // 14
        ];
        program(pool, ops, 7, 1)
    }

    #[test]
    fn counter_writes_on_exit_paths() {
        for returns in [false, true] {
            // Static: the break value does not fit i32, so the counter is i64.
            let p = exit_write(Some(10.0), 5000000000.0, returns);
            let version = versioned(&p);
            assert_eq!(version.class, Class::Static);
            assert_eq!(width(&version, 1), Some(Width::I64), "returns {returns}");
            assert_eq!(simulate(&p, &version, &[0.0]).0, 5000000000.0);
            let p = exit_write(Some(10.0), 4294967296.0, returns);
            assert_eq!(simulate(&p, &versioned(&p), &[0.0]).0, 4294967296.0);
            // Guarded: the same, with a runtime bound.
            let p = exit_write(None, 5000000000.0, returns);
            let version = versioned(&p);
            assert_eq!(version.class, Class::Guarded);
            assert_eq!(width(&version, 1), Some(Width::I64));
            for (n, expect) in [
                (10.0, 5000000000.0),
                (2.0, 2.0),
                (3.0, 3.0),
                (3.5, 5000000000.0),
            ] {
                let (result, _, passed) = simulate(&p, &version, &[n]);
                assert_eq!((result, passed), (expect, 1), "n = {n}");
            }
            // A value that fits keeps the i32 counter.
            let p = exit_write(Some(10.0), 7.0, returns);
            assert_eq!(width(&versioned(&p), 1), Some(Width::I32));
            // A value beyond 2^53 cannot be kept at all.
            let p = exit_write(Some(10.0), 2f64.powi(60), returns);
            assert_eq!(first(&p).reason(), Some(Reason::InductionRange));
        }
    }

    #[test]
    fn counter_takes_an_accumulated_value_on_break() {
        // for (i = 0; i < n; i++) { sum += 1e9; if (i === 4) { i = sum;
        // break } } return i
        let mut pool = Pool(Vec::new());
        let (zero, one, four, billion) = (pool.n(0.0), pool.n(1.0), pool.n(4.0), pool.n(1e9));
        let ops = vec![
            v(0, 1, zero, 0),
            v(0, 7, zero, 0),
            Operation::Poll, // 2
            v(10, 2, 1, 0),
            br(2, 16),
            v(0, 3, billion, 0),
            v(4, 7, 7, 3),
            v(0, 3, four, 0),
            v(9, 4, 1, 3),
            br(4, 12),
            v(3, 1, 7, 0),
            jump(16),
            v(0, 5, one, 0), // 12
            v(4, 6, 1, 5),
            v(3, 1, 6, 0),
            jump(2),
            ret(1), // 16
        ];
        let p = program(pool, ops, 8, 1);
        let version = versioned(&p);
        assert_ne!(width(&version, 1), Some(Width::I32));
        assert_eq!(simulate(&p, &version, &[10.0]).0, 5e9);
        assert_eq!(simulate(&p, &version, &[3.0]).0, 3.0);
    }

    #[test]
    fn temporary_counter_writes_on_the_latch_path() {
        // for (i = 0; i < n; i++) { t = i; i = 5e9; last = i; i = t }
        let mut pool = Pool(Vec::new());
        let (zero, one, big) = (pool.n(0.0), pool.n(1.0), pool.n(5e9));
        let ops = vec![
            v(0, 1, zero, 0),
            v(0, 9, zero, 0),
            Operation::Poll, // 2
            v(10, 4, 1, 0),
            br(4, 13),
            v(3, 5, 1, 0),
            v(0, 1, big, 0),
            v(3, 9, 1, 0),
            v(3, 1, 5, 0),
            v(0, 6, one, 0),
            v(4, 7, 1, 6),
            v(3, 1, 7, 0),
            jump(2),
            ret(9), // 13
        ];
        let p = program(pool, ops, 10, 1);
        let version = versioned(&p);
        assert_eq!(width(&version, 1), Some(Width::I64));
        assert_eq!(simulate(&p, &version, &[3.0]).0, 5e9);
        assert_eq!(simulate(&p, &version, &[0.0]).0, 0.0);
    }

    #[test]
    fn inner_counter_written_on_its_break_path() {
        // for (r = 0; r < n; r++) { for (c = 0; c < 8; c++) { if (c === r)
        // { c = 3e9; break } } total += c } return total
        let mut pool = Pool(Vec::new());
        let (zero, one, eight, big) = (pool.n(0.0), pool.n(1.0), pool.n(8.0), pool.n(3e9));
        let ops = vec![
            v(0, 1, zero, 0),
            v(0, 8, zero, 0),
            Operation::Poll, // 2
            v(10, 2, 1, 0),
            br(2, 23),
            v(0, 3, zero, 0),
            Operation::Poll, // 6
            v(0, 4, eight, 0),
            v(10, 5, 3, 4),
            br(5, 18),
            v(9, 6, 3, 1),
            br(6, 14),
            v(0, 3, big, 0),
            jump(18),
            v(0, 4, one, 0), // 14
            v(4, 7, 3, 4),
            v(3, 3, 7, 0),
            jump(6),
            v(4, 8, 8, 3), // 18
            v(0, 4, one, 0),
            v(4, 7, 1, 4),
            v(3, 1, 7, 0),
            jump(2),
            ret(8), // 23
        ];
        let p = program(pool, ops, 9, 1);
        let version = versioned(&p);
        assert_eq!(version.loops.len(), 2);
        assert_eq!(width(&version, 3), Some(Width::I64));
        assert_eq!(simulate(&p, &version, &[3.0]).0, 9e9);
        assert_eq!(simulate(&p, &version, &[10.0]).0, 24000000016.0);
    }

    /// i = start; [r0 = bound]; while (true) { i += step; if (!(i TEST r0))
    /// break; runs++ } return i: the update runs before every test,
    /// including the one that fails.
    fn update_first(start: f64, step: f64, bound: Option<f64>, test: Test) -> Program {
        let mut pool = Pool(Vec::new());
        let (zero, one) = (pool.n(0.0), pool.n(1.0));
        let (start, step) = (pool.n(start), pool.n(step));
        let prefix = match bound {
            Some(n) => v(0, 0, pool.n(n), 0),
            None => Operation::Poll,
        };
        let mut ops = vec![
            v(0, 1, start, 0),
            v(0, 2, zero, 0),
            prefix,
            Operation::Poll, // 3
            v(0, 3, step, 0),
            v(4, 4, 1, 3),
            v(3, 1, 4, 0),
        ];
        match test {
            Test::Lt => ops.push(v(10, 5, 1, 0)),
            Test::Le => ops.push(v(11, 5, 1, 0)),
            Test::Gt => ops.push(v(10, 5, 0, 1)),
            Test::Ge => ops.push(v(11, 5, 0, 1)),
            Test::Ne => {
                ops.push(v(9, 5, 1, 0));
                ops.push(v(12, 5, 5, 0));
            }
        }
        let exit = ops.len() + 5;
        ops.extend([
            br(5, exit),
            v(0, 3, one, 0),
            v(4, 6, 2, 3),
            v(3, 2, 6, 0),
            jump(3),
            ret(1),
        ]);
        program(pool, ops, 7, 1)
    }

    #[test]
    fn update_before_the_failing_test() {
        // (start, step, bound, test, final value): every exit value lies
        // one step past the last passing one, outside i32.
        let cases = [
            (-2147483640.0, -1.0, -2147483649.0, Test::Gt, -2147483649.0),
            (-2147483645.0, -1.0, -2147483648.0, Test::Ge, -2147483649.0),
            (-2147483640.0, -1.0, -2147483649.0, Test::Ne, -2147483649.0),
            (2147483640.0, 1.0, 2147483648.0, Test::Lt, 2147483648.0),
            (2147483640.0, 1.0, 2147483647.0, Test::Le, 2147483648.0),
            (2147483640.0, 1.0, 2147483648.0, Test::Ne, 2147483648.0),
            (-1000.0, 1000.0, 2147483647.0, Test::Le, 2147484000.0),
        ];
        for (start, step, bound, test, end) in cases {
            // Static: literal start, step and bound.
            let p = update_first(start, step, Some(bound), test);
            match first(&p) {
                Outcome::Versioned(version) => {
                    assert_eq!(version.class, Class::Static, "{start} {bound}");
                    assert_eq!(width(&version, 1), Some(Width::I64), "{start} {bound}");
                    assert_eq!(simulate(&p, &version, &[0.0]).0, end, "{start} {bound}");
                }
                // A native UInt32 counter (integer.rs) already avoids binary64.
                Outcome::Rejected { reason, .. } => {
                    assert_eq!(reason, Reason::NoNumberValues, "{start} {bound}")
                }
            }
            // Guarded: the bound is a parameter.
            let p = update_first(start, step, None, test);
            let version = versioned(&p);
            assert_eq!(version.class, Class::Guarded);
            for n in [bound, bound - step, start + 3.0 * step, start + step] {
                let (result, entries, _) = simulate(&p, &version, &[n]);
                assert_eq!(entries, 1);
                let mut i = start;
                loop {
                    i += step;
                    let stay = match test {
                        Test::Lt => i < n,
                        Test::Le => i <= n,
                        Test::Gt => i > n,
                        Test::Ge => i >= n,
                        Test::Ne => i != n,
                    };
                    if !stay {
                        break;
                    }
                }
                assert_eq!(result, i, "{start} {step} {n}");
            }
        }
    }

    #[test]
    fn enclosing_counter_advanced_before_an_inner_loop() {
        // for (i = 0; i < n;) { i++; for (j = 0; j < 2; j++) last = i * 2^30 }
        // Inside the inner loop i lies in [1, n], one past the outer test's
        // passing values: the symbolic value is relative to the inner header.
        let program_for = |bound: Option<f64>| {
            let mut pool = Pool(Vec::new());
            let (zero, one, two, k) = (pool.n(0.0), pool.n(1.0), pool.n(2.0), pool.n(1073741824.0));
            let prefix = match bound {
                Some(n) => v(0, 0, pool.n(n), 0),
                None => Operation::Poll,
            };
            let ops = vec![
                v(0, 1, zero, 0),
                v(0, 9, zero, 0),
                prefix,
                Operation::Poll, // 3
                v(10, 4, 1, 0),
                br(4, 21),
                v(0, 5, one, 0),
                v(4, 6, 1, 5),
                v(3, 1, 6, 0),
                v(0, 2, zero, 0),
                Operation::Poll, // 10
                v(0, 3, two, 0),
                v(10, 4, 2, 3),
                br(4, 20),
                v(0, 7, k, 0),
                v(6, 9, 1, 7),
                v(0, 5, one, 0),
                v(4, 8, 2, 5),
                v(3, 2, 8, 0),
                jump(10),
                jump(3), // 20
                ret(9),  // 21
            ];
            program(pool, ops, 10, 1)
        };
        let p = program_for(Some(2.0));
        let version = versioned(&p);
        assert_eq!(version.class, Class::Static);
        assert_eq!(width(&version, 9), Some(Width::I64));
        assert_eq!(simulate(&p, &version, &[0.0]).0, 2147483648.0);
        let p = program_for(None);
        let version = versioned(&p);
        for n in [2.0_f64, 1.0, 0.0, 3.0, 1.5] {
            let expect = n.ceil().max(0.0) * 1073741824.0;
            assert_eq!(simulate(&p, &version, &[n]).0, expect, "n = {n}");
        }
    }

    #[test]
    fn report_lists_versions_and_reasons() {
        let p = counted(0.0, None, Test::Lt, 1.0);
        let reps = reps(&p);
        let input = Input {
            program: &p,
            function: &p.functions[0],
            reps: &reps,
            kernels: &[false],
            strict: false,
        };
        let mut report = Report::new(&p, Options::default());
        report.function(&input, 0);
        let json = report.to_json();
        assert!(json.contains("\"format\": \"silicts-loop-coverage-v1\""));
        assert!(json.contains("\"class\": \"guarded\""));
        assert!(json.contains("\"leaves\": [\"ceil(r0)\"]"));
        assert!(json.contains("\"summary\": {\"static\": 0, \"guarded\": 1, \"rejected\": 0"));
        let mut report = Report::new(
            &p,
            Options {
                enabled: false,
                ..Options::default()
            },
        );
        report.function(&input, 0);
        assert!(report.to_json().contains("\"reason\": \"disabled\""));
    }

    #[test]
    fn loop_report_keeps_the_emitted_ir() {
        let p = counted(0.0, None, Test::Lt, 1.0);
        let triple = "x86_64-unknown-linux-gnu";
        let plain = crate::emit_fixed_llvm(&p, triple).expect("fixed IR");
        let (llvm, report) = crate::emit_fixed_llvm_with_loop_report(&p, triple, true)
            .expect("fixed IR with report");
        assert_eq!(plain, llvm);
        assert!(report.contains("\"functions\""));
        let (off, _) = crate::emit_fixed_llvm_with_loop_report(&p, triple, false).expect("A/B");
        assert_eq!(plain, off);
    }

    // -- Emitted guard (loopemit) ------------------------------------------

    /// The emitted guard text and the name of its result.
    fn guard_ir(guard: &Guard, reps: &[Rep]) -> (String, String) {
        let (mut text, mut allocas) = (String::new(), String::new());
        let result = crate::loopemit::guard_text(&mut text, &mut allocas, 0, guard, reps)
            .expect("guard text");
        (text, result)
    }

    /// The emitted guard's result and values for raw register bits.
    fn emitted_guard(
        (text, result): &(String, String),
        bits: &[u64],
        windows: &[bool],
    ) -> (bool, std::collections::HashMap<String, u64>) {
        let values = crate::loopemit::evaluate_guard(text, bits, windows);
        let ok = match result.strip_prefix('%') {
            Some(name) => values[name] == 1,
            None => result == "true",
        };
        (ok, values)
    }

    /// Doubles around every boundary of the leaf decompositions, and a
    /// deterministic pseudo-random sweep of bit patterns and near-integers.
    fn guard_samples() -> Vec<f64> {
        let mut samples = vec![
            0.0,
            -0.0,
            1.0,
            -1.0,
            0.5,
            -0.5,
            1.5,
            -1.5,
            2.5,
            -2.5,
            0.25,
            0.75,
            1e-300,
            -1e-300,
            f64::MIN_POSITIVE,
            -f64::MIN_POSITIVE,
            f64::from_bits(1),
            f64::from_bits(0x800f_ffff_ffff_ffff),
            f64::NAN,
            -f64::NAN,
            f64::from_bits(0x7ff0_0000_0000_0001),
            f64::INFINITY,
            f64::NEG_INFINITY,
            f64::MAX,
            f64::MIN,
            4503599627370495.5,
            4503599627370496.0,
            4503599627370497.0,
            9007199254740991.0,
            -9007199254740991.0,
            9007199254740992.0,
            -9007199254740992.0,
            9007199254740994.0,
            0.9999999999999999,
            -0.9999999999999999,
            7.999999999999999,
            2147483647.0,
            2147483648.0,
            -2147483648.0,
            -2147483649.0,
            2147483647.5,
            -2147483648.5,
            4294967295.0,
            4294967296.0,
            1e15 + 0.5,
            1e300,
            -1e300,
        ];
        let mut state = 0x9e37_79b9_7f4a_7c15u64;
        let mut next = || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };
        for _ in 0..1500 {
            samples.push(f64::from_bits(next()));
            let magnitude = (next() % 60) as i32;
            let integer = (next() >> (64 - magnitude.max(1))) as f64;
            let fraction = [0.0, 0.5, 0.25, 1e-9, 0.999][(next() % 5) as usize];
            let sign = if next() & 1 == 0 { 1.0 } else { -1.0 };
            samples.push(sign * (integer + fraction));
        }
        samples
    }

    #[test]
    fn emitted_guard_leaves_match_the_bit_references() {
        let mut g = Guard::default();
        g.leaf(Leaf::Integer(0));
        g.leaf(Leaf::Ceil(1));
        g.leaf(Leaf::Floor(2));
        g.leaf(Leaf::Unsigned(3));
        g.leaf(Leaf::Window {
            register: 4,
            kinds: BYTE_VIEWS,
        });
        let reps = [
            Rep::Number,
            Rep::Number,
            Rep::Number,
            Rep::UInt32,
            Rep::Other,
        ];
        let ir = guard_ir(&g, &reps);
        for (n, value) in guard_samples().into_iter().enumerate() {
            let bits = value.to_bits();
            let unsigned = bits >> (n % 33);
            let window = n % 3 == 0;
            let (ok, values) = emitted_guard(
                &ir,
                &[bits, bits, bits, unsigned & 0xffff_ffff, 0],
                &[false, false, false, false, window],
            );
            let leaf = |index: usize| {
                (values[&format!("ng1_lk0_{index}")] == 1)
                    .then(|| values[&format!("ng1_l0_{index}")] as i64)
            };
            assert_eq!(leaf(0), integer_bits(bits), "integer {value:e} ({bits:#x})");
            assert_eq!(leaf(1), ceil_bits(bits), "ceil {value:e} ({bits:#x})");
            assert_eq!(leaf(2), floor_bits(bits), "floor {value:e} ({bits:#x})");
            assert_eq!(leaf(3), Some((unsigned & 0xffff_ffff) as i64));
            assert_eq!(leaf(4), window.then_some(0));
            let all = [0, 1, 2, 4].iter().all(|&index| leaf(index).is_some());
            assert_eq!(ok, all, "{value:e}");
        }
    }

    #[test]
    fn emitted_guards_match_the_reference_evaluator() {
        let mut programs = Vec::new();
        for test in [Test::Lt, Test::Le, Test::Gt, Test::Ge, Test::Ne] {
            for step in [1.0, 2.0, 3.0] {
                programs.push((counted(0.0, None, test, step), None));
            }
        }
        programs.push((counted(-5.0, None, Test::Lt, 1.0), None));
        programs.push((nested(None, None, 1.0, false), None));
        programs.push((nested(None, Some(1000.0), 3.0, false), None));
        // t = i * 2^30, x = t - t; and t = i * k (the -0 condition).
        let mut pool = Pool(Vec::new());
        let (zero, one, scale) = (pool.n(0.0), pool.n(1.0), pool.n(1073741824.0));
        let ops = vec![
            v(0, 2, zero, 0),
            v(0, 3, zero, 0),
            Operation::Poll,
            v(10, 4, 3, 0),
            br(4, 13),
            v(0, 5, scale, 0),
            v(6, 6, 3, 5),
            v(5, 7, 6, 6),
            v(3, 2, 7, 0),
            v(0, 5, one, 0),
            v(4, 8, 3, 5),
            v(3, 3, 8, 0),
            jump(2),
            ret(2),
        ];
        let scaled = program(pool, ops, 9, 2);
        let mut product = scaled.clone();
        product.functions[0].blocks[5].operation = v(3, 5, 1, 0);
        programs.push((scaled, None));
        programs.push((product, None));
        let mut guards = 0;
        let samples = guard_samples();
        for (program, reps_override) in programs {
            let reps: Vec<Rep> = reps_override.unwrap_or_else(|| reps(&program));
            let Some(version) = run_with(&program, &reps, Options::default(), false)
                .into_iter()
                .find_map(|outcome| outcome.version().cloned())
            else {
                continue;
            };
            if version.class != Class::Guarded {
                continue;
            }
            guards += 1;
            let ir = guard_ir(&version.guard, &reps);
            let registers = program.functions[0].registers;
            for (n, &first) in samples.iter().enumerate().step_by(3) {
                let second = samples[(n * 7 + 1) % samples.len()];
                let mut values = vec![0.0; registers];
                values[0] = first;
                values[1] = if n % 2 == 0 { second } else { first.trunc() };
                let bits: Vec<u64> = values.iter().map(|value| value.to_bits()).collect();
                let reference = version
                    .guard
                    .evaluate(&leaf_values(&version.guard, &values, &[]));
                let (emitted, _) = emitted_guard(&ir, &bits, &[]);
                assert_eq!(
                    emitted, reference,
                    "{:?} with {values:?}",
                    version.guard.conditions
                );
            }
        }
        assert!(guards >= 12, "{guards} guarded versions");
    }

    /// for (i = 0; i > BOUND; i--) sum += i, where the compiler emits a
    /// negative literal bound as a literal and NEG inside the header.
    fn negated_bound(magnitude: f64) -> Program {
        let mut pool = Pool(Vec::new());
        let zero = pool.n(0.0);
        let magnitude = pool.n(magnitude);
        let minus_one = pool.n(-1.0);
        let ops = vec![
            v(0, 1, zero, 0),
            v(0, 2, zero, 0),
            Operation::Poll,
            v(0, 3, magnitude, 0),
            v(13, 4, 3, 0),
            v(10, 5, 4, 2),
            br(5, 12),
            v(4, 1, 1, 2),
            v(0, 6, minus_one, 0),
            v(4, 7, 2, 6),
            v(3, 2, 7, 0),
            jump(2),
            v(3, 8, 1, 0),
            ret(8),
        ];
        program(pool, ops, 9, 0)
    }

    #[test]
    fn negative_literal_bounds_fold_through_neg() {
        // i > -10 from 0 by -1: ten trips, exit value -10, all literal.
        let p = negated_bound(10.0);
        let version = versioned(&p);
        assert_eq!(version.class, Class::Static);
        assert_eq!(version.loops[0].relation, Relation::Gt);
        assert_eq!(version.loops[0].trip, Some(10));
        assert_eq!(width(&version, 2), Some(Width::I32));
        assert_eq!(simulate(&p, &version, &[]).0, -45.0);
        // i > -2147483647 runs 2^31 - 1 times and ends at -2147483647 (i32);
        // i > -2147483648 would run 2^31 times, beyond one loop's trip limit.
        let p = negated_bound(2147483647.0);
        let version = versioned(&p);
        assert_eq!(version.loops[0].trip, Some(I32_MAX));
        assert_eq!(width(&version, 2), Some(Width::I32));
        assert_eq!(rejected(&negated_bound(2147483648.0)), Reason::TripOverflow);
        // NEG 0 is -0, never folded to an integer: the bound stays unknown.
        assert_eq!(rejected(&negated_bound(0.0)), Reason::NoCountedTest);
        // A fractional literal keeps its bits with the sign flipped: i > -2.5
        // runs for 0, -1, -2.
        let p = negated_bound(2.5);
        let version = versioned(&p);
        assert_eq!(version.class, Class::Static);
        assert_eq!(version.loops[0].trip, Some(3));
        assert_eq!(simulate(&p, &version, &[]).0, -3.0);
    }

    /// sum = 0; for (i = -magnitude; i <= bound; i += 3) sum += i; return
    /// sum, with the start compiled as NEG of a literal (`i = -1`).
    fn negated_start(magnitude: f64, bound: f64) -> Program {
        let mut pool = Pool(Vec::new());
        let zero = pool.n(0.0);
        let magnitude = pool.n(magnitude);
        let twenty = pool.n(bound);
        let three = pool.n(3.0);
        let ops = vec![
            v(0, 1, zero, 0),
            v(0, 3, magnitude, 0),
            v(13, 2, 3, 0),
            Operation::Poll,
            v(0, 4, twenty, 0),
            v(11, 5, 2, 4),
            br(5, 12),
            v(4, 1, 1, 2),
            v(0, 6, three, 0),
            v(4, 7, 2, 6),
            v(3, 2, 7, 0),
            jump(3),
            ret(1),
        ];
        program(pool, ops, 8, 0)
    }

    #[test]
    fn negative_literal_starts_fold_through_neg() {
        // From -1: -1, 2, ..., 20 (8 trips), exit value 23, all literal, so
        // no guard and no binary64 copy.
        let p = negated_start(1.0, 20.0);
        let version = versioned(&p);
        assert_eq!(version.class, Class::Static);
        assert!(version.guard.leaves.is_empty());
        assert_eq!(version.loops[0].trip, Some(8));
        assert_eq!(width(&version, 2), Some(Width::I32));
        assert_eq!(simulate(&p, &version, &[]).0, 76.0);
        // From -2^31 to -2^31 + 48 (17 trips): the counter fits i32, the sum
        // needs i64; still proven.
        let p = negated_start(2147483648.0, -2147483600.0);
        let version = versioned(&p);
        assert_eq!(version.class, Class::Static);
        assert_eq!(version.loops[0].trip, Some(17));
        assert_eq!(width(&version, 2), Some(Width::I32));
        assert_eq!(width(&version, 1), Some(Width::I64));
        let mut expect = 0.0;
        let mut i = -2147483648.0;
        while i <= -2147483600.0 {
            expect += i;
            i += 3.0;
        }
        assert_eq!(simulate(&p, &version, &[]), (expect, 1, 1));
        // NEG 0 is -0, which no integer represents: the start stays unknown
        // at compile time, and only its guard could admit it (it never does).
        let version = versioned(&negated_start(0.0, 20.0));
        assert_eq!(version.class, Class::Guarded);
        assert!(version.guard.leaves.contains(&Leaf::Integer(2)));
        assert_eq!(
            simulate(&negated_start(0.0, 20.0), &version, &[]),
            (63.0, 1, 0)
        );
    }

    #[test]
    fn equality_with_an_invariant_parameter_is_an_integer_leaf() {
        // for (i = 0; i < 10; i++) { if (i === n) return i; sum += i; } return sum
        let mut pool = Pool(Vec::new());
        let zero = pool.n(0.0);
        let ten = pool.n(10.0);
        let one = pool.n(1.0);
        let ops = vec![
            v(0, 1, zero, 0),
            v(0, 2, zero, 0),
            Operation::Poll,
            v(0, 3, ten, 0),
            v(10, 4, 2, 3),
            br(4, 15),
            v(3, 5, 2, 0),
            v(9, 6, 5, 0),
            br(6, 10),
            ret(5),
            v(4, 1, 1, 2),
            v(0, 7, one, 0),
            v(4, 8, 2, 7),
            v(3, 2, 8, 0),
            jump(2),
            ret(1),
        ];
        let p = program(pool, ops, 9, 1);
        let version = versioned(&p);
        assert_eq!(version.class, Class::Guarded);
        assert_eq!(version.guard.leaves, vec![Leaf::Integer(0)]);
        // The copy feeding the compare stays integer, and so does the compare.
        assert!(width(&version, 5).is_some());
        assert!(version
            .ops
            .iter()
            .any(|(pc, op)| *pc == 7 && matches!(op, IntOp::Compare { opcode: 9, .. })));
        for (n, result, guarded) in [
            (4.0, 4.0, 1),
            (20.0, 45.0, 1),
            (0.0, 0.0, 1),
            (-3.0, 45.0, 1),
            (2.5, 45.0, 0),
            (-0.0, 0.0, 0),
            (f64::NAN, 45.0, 0),
            (f64::INFINITY, 45.0, 0),
            (4294967296.0, 45.0, 0),
        ] {
            assert_eq!(simulate(&p, &version, &[n]), (result, 1, guarded), "{n}");
        }
    }

    #[test]
    #[ignore]
    fn dump_package_loops() {
        let path = std::env::var("UVM_INTLOOP_DUMP").unwrap();
        let bytes = std::fs::read(path).unwrap();
        let package = uvm_runtime::Package::from_bytes(&bytes).unwrap();
        let program = crate::ir::Program::from_package(&package).unwrap();
        let only = std::env::var("UVM_INTLOOP_FN")
            .ok()
            .and_then(|v| v.parse::<usize>().ok());
        for (id, f) in program.functions.iter().enumerate() {
            if only.is_some_and(|o| o != id) {
                continue;
            }
            let has_loop = f
                .blocks
                .iter()
                .any(|b| matches!(b.operation, Operation::Jump { target } if target < b.pc));
            if !has_loop {
                continue;
            }
            println!(
                "== fn {id} {} arity {} regs {}",
                f.name, f.arity, f.registers
            );
            for b in &f.blocks {
                let tags = match b.operation {
                    Operation::Value { a, .. } => {
                        format!("tag(a)={:?}", f.verified_tags.get(a).copied().flatten())
                    }
                    _ => String::new(),
                };
                let constant = match b.operation {
                    Operation::Value {
                        opcode: 0,
                        b: index,
                        ..
                    } => format!(" = {:?}", program.constants.get(index)),
                    _ => String::new(),
                };
                println!(
                    "  {:3} {:?}{} {} catch={:?}",
                    b.pc, b.operation, constant, tags, b.catch
                );
            }
        }
    }
}

// Reduced, compacted and emitted guards (G1, G2): random guards evaluated
// exactly, where a trip count with a step below 1 or a failed leaf is
// undefined and fails the condition that reads it, rather than making the
// whole guard unknown. The compacted guard is the one production emits.
#[cfg(test)]
mod compacted_guards {
    use super::*;

    #[derive(Clone, Copy, Debug, PartialEq)]
    enum V {
        Val(i128),
        /// A trip count whose step is below 1, or a failed leaf.
        Undef,
        /// Beyond i128 (inconclusive).
        Big,
    }

    fn math(guard: &Guard, leaves: &[Option<i64>]) -> Vec<V> {
        let mut values: Vec<V> = Vec::with_capacity(guard.nodes.len());
        for node in &guard.nodes {
            let get = |id: NodeId| values[id.index()];
            let bin = |a: NodeId, b: NodeId, f: &dyn Fn(i128, i128) -> Option<i128>| match (
                get(a),
                get(b),
            ) {
                (V::Undef, _) | (_, V::Undef) => V::Undef,
                (V::Val(x), V::Val(y)) => f(x, y).map_or(V::Big, V::Val),
                _ => V::Big,
            };
            let value = match *node {
                Node::Const(value) => V::Val(value.into()),
                Node::Fail => V::Undef,
                Node::Leaf(index) => leaves[index as usize].map_or(V::Undef, |v| V::Val(v.into())),
                Node::Add(a, b) => bin(a, b, &|x, y| x.checked_add(y)),
                Node::Sub(a, b) => bin(a, b, &|x, y| x.checked_sub(y)),
                Node::Mul(a, b) => bin(a, b, &|x, y| x.checked_mul(y)),
                Node::Min(a, b) => bin(a, b, &|x, y| Some(x.min(y))),
                Node::Max(a, b) => bin(a, b, &|x, y| Some(x.max(y))),
                Node::Trip { begin, limit, step } => match (get(begin), get(limit), get(step)) {
                    (V::Undef, _, _) | (_, V::Undef, _) | (_, _, V::Undef) => V::Undef,
                    (_, _, V::Val(s)) if s < 1 => V::Undef,
                    (V::Val(b), V::Val(l), V::Val(s)) => trip_range(b, l, s).map_or(V::Big, V::Val),
                    _ => V::Big,
                },
            };
            values.push(value);
        }
        values
    }

    /// Some(true/false), None when inconclusive (i128 overflow).
    fn holds(guard: &Guard, values: &[V]) -> Option<bool> {
        let le = |a: NodeId, b: NodeId| match (values[a.index()], values[b.index()]) {
            (V::Val(x), V::Val(y)) => Some(x <= y),
            (V::Undef, _) | (_, V::Undef) => Some(false),
            _ => None,
        };
        let mut unknown = false;
        for cond in &guard.conditions {
            let truth = match cond {
                Cond::Le(a, b) => le(*a, *b),
                Cond::Any(terms) => {
                    let mut result = Some(false);
                    for (a, b) in terms {
                        match le(*a, *b) {
                            Some(true) => {
                                result = Some(true);
                                break;
                            }
                            None => result = None,
                            Some(false) => {}
                        }
                    }
                    result
                }
            };
            match truth {
                Some(false) => return Some(false),
                None => unknown = true,
                Some(true) => {}
            }
        }
        if unknown {
            None
        } else {
            Some(true)
        }
    }

    fn leaf_value(leaf: Leaf, bits: &[u64], windows: &[bool]) -> Option<i64> {
        match leaf {
            Leaf::Integer(r) => integer_bits(bits[r]),
            Leaf::Ceil(r) => ceil_bits(bits[r]),
            Leaf::Floor(r) => floor_bits(bits[r]),
            Leaf::Unsigned(r) => Some((bits[r] & 0xffff_ffff) as i64),
            Leaf::Window { register, .. } => windows[register].then_some(0),
        }
    }

    fn referenced(guard: &Guard, cond: &Cond, out: &mut Vec<u16>) {
        let mut stack: Vec<NodeId> = match cond {
            Cond::Le(a, b) => vec![*a, *b],
            Cond::Any(terms) => terms.iter().flat_map(|(a, b)| [*a, *b]).collect(),
        };
        while let Some(id) = stack.pop() {
            match guard.node(id) {
                Node::Leaf(index) => {
                    if !out.contains(&index) {
                        out.push(index)
                    }
                }
                Node::Add(a, b)
                | Node::Sub(a, b)
                | Node::Mul(a, b)
                | Node::Min(a, b)
                | Node::Max(a, b) => stack.extend([a, b]),
                Node::Trip { begin, limit, step } => stack.extend([begin, limit, step]),
                _ => {}
            }
        }
    }

    struct Rng(u64);
    impl Rng {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0
        }
        fn pick<T: Copy>(&mut self, items: &[T]) -> T {
            items[(self.next() % items.len() as u64) as usize]
        }
    }

    const CONSTS: [i64; 30] = [
        0,
        1,
        -1,
        2,
        -2,
        3,
        7,
        -7,
        1000,
        65535,
        46340,
        46341,
        94906265,
        94906266,
        3037000499,
        3037000500,
        I32_MAX,
        I32_MIN,
        1 << 31,
        1 << 32,
        1 << 40,
        1 << 62,
        -(1 << 62),
        MAX_EXACT,
        -MAX_EXACT,
        MAX_EXACT + 1,
        i64::MAX,
        i64::MIN,
        i64::MIN + 1,
        i64::MAX - 1,
    ];

    fn sample_double(rng: &mut Rng) -> f64 {
        let special = [
            0.0,
            -0.0,
            1.0,
            -1.0,
            0.5,
            -0.5,
            1.5,
            -1.5,
            -2.5,
            2.5,
            1e-310,
            -1e-310,
            f64::NAN,
            f64::INFINITY,
            f64::NEG_INFINITY,
            2147483647.0,
            2147483648.0,
            2147483646.0,
            -2147483648.0,
            -2147483649.0,
            -2147483647.0,
            2147483647.5,
            -2147483648.5,
            2147483646.5,
            4294967295.0,
            4294967296.0,
            46340.0,
            46341.0,
            -46341.0,
            94906265.0,
            94906266.0,
            3037000499.0,
            3037000500.0,
            -3037000500.0,
            9007199254740991.0,
            9007199254740992.0,
            -9007199254740991.0,
            4503599627370495.5,
            -4503599627370495.5,
            4503599627370496.0,
            1073741824.0,
            -1073741824.0,
            3.0,
            7.0,
            -7.0,
            1000.0,
            65535.0,
            65536.0,
            4611686018427387904.0,
            -4611686018427387904.0,
        ];
        match rng.next() % 5 {
            0 => {
                let magnitude = rng.next() % 54;
                let value = (rng.next() >> (64 - magnitude.max(1))) as f64;
                if rng.next() % 2 == 0 {
                    -value
                } else {
                    value
                }
            }
            1 => {
                let base = rng.pick(&special);
                let delta = (rng.next() % 7) as f64 - 3.0;
                let v = base + delta;
                if rng.next() % 4 == 0 {
                    v + 0.5
                } else {
                    v
                }
            }
            _ => rng.pick(&special),
        }
    }

    #[test]
    fn compacted_guards_keep_their_meaning() {
        let mut rng = Rng(0x9e37_79b9_7f4a_7c14);
        // 300 rounds take about half a minute in debug; round 221 fails
        // when a trip count with a possibly non-positive step is infallible.
        let rounds = 300;
        // r0, r4: Integer; r1: Ceil/Integer; r2: Floor/Integer; r3: UInt32; r5: Number; r6: window
        let reps = [
            Rep::Number,
            Rep::Number,
            Rep::Number,
            Rep::UInt32,
            Rep::Number,
            Rep::Number,
            Rep::Other,
        ];
        let (mut dropped, mut omitted, mut passed, mut checked_nodes) =
            (0usize, 0usize, 0usize, 0usize);
        for round in 0..rounds {
            let mut g = Guard::default();
            let mut nodes = vec![
                g.leaf(Leaf::Integer(0)),
                g.leaf(Leaf::Ceil(1)),
                g.leaf(Leaf::Floor(2)),
                g.leaf(Leaf::Unsigned(3)),
                g.leaf(Leaf::Integer(4)),
            ];
            if rng.next() % 3 == 0 {
                nodes.push(g.leaf(Leaf::Integer(1)));
            }
            if rng.next() % 3 == 0 {
                nodes.push(g.leaf(Leaf::Floor(1)));
            }
            if rng.next() % 4 == 0 {
                nodes.push(g.leaf(Leaf::Ceil(5)));
            }
            let mut steps: Vec<NodeId> = Vec::new();
            for _ in 0..3 + rng.next() % 10 {
                let a = rng.pick(&nodes);
                let b = if rng.next() % 3 == 0 {
                    g.constant(rng.pick(&CONSTS))
                } else {
                    rng.pick(&nodes)
                };
                let node = match rng.next() % 12 {
                    0 | 1 => g.add(a, b),
                    2 => g.sub(a, b),
                    3 => g.mul(a, a),
                    4 => g.mul(a, b),
                    5 => g.min(a, b),
                    6 => g.max(a, b),
                    7 => g.negate(a),
                    8 => {
                        let k = rng.pick(&[
                            1i64,
                            -1,
                            2,
                            -2,
                            3,
                            -3,
                            1 << 31,
                            -(1 << 31),
                            i64::MAX,
                            i64::MIN,
                            MAX_EXACT,
                        ]);
                        g.offset(a, k)
                    }
                    9 => {
                        // An analysis-like step: k * leaf, 1 <= step.
                        let k = g.constant(rng.pick(&[1i64, -1, 2, -2, 3, 4, -4]));
                        let leaf = rng.pick(&nodes);
                        let step = g.mul(k, leaf);
                        steps.push(step);
                        step
                    }
                    _ => {
                        let step = match rng.next() % 3 {
                            0 => g.constant(1 + (rng.next() % 5) as i64),
                            1 if !steps.is_empty() => rng.pick(&steps),
                            _ => b,
                        };
                        let limit = rng.pick(&nodes);
                        g.trip(a, limit, step)
                    }
                };
                nodes.push(node);
            }
            if rng.next() % 3 == 0 {
                let w = g.leaf(Leaf::Window {
                    register: 6,
                    kinds: BYTE_VIEWS,
                });
                let zero = g.constant(0);
                g.require(&[Cond::Le(w, zero)]);
            }
            for &step in &steps {
                if rng.next() % 2 == 0 {
                    let one = g.constant(1);
                    g.require(&[Cond::Le(one, step)]);
                }
            }
            for _ in 0..2 + rng.next() % 8 {
                let node = rng.pick(&nodes);
                let k = g.constant(rng.pick(&CONSTS));
                let other = rng.pick(&nodes);
                let third = rng.pick(&nodes);
                let cond = match rng.next() % 8 {
                    0 | 1 => Cond::Le(node, k),
                    2 => Cond::Le(k, node),
                    3 => Cond::Le(node, other),
                    4 => Cond::Any(vec![(node, k), (other, node)]),
                    5 => {
                        let (one, minus, zero) = (g.constant(1), g.constant(-1), g.constant(0));
                        Cond::Any(vec![(one, node), (other, minus), (zero, third)])
                    }
                    6 => {
                        let max_trip = g.constant(MAX_TRIP);
                        Cond::Le(node, max_trip)
                    }
                    _ => {
                        let (lo, hi) = [
                            (I32_MIN, I32_MAX),
                            (-MAX_EXACT, MAX_EXACT),
                            (0, 1000),
                            (0, u32::MAX as i64),
                        ][(rng.next() % 4) as usize];
                        let lo = g.constant(lo);
                        g.require(&[Cond::Le(lo, node)]);
                        Cond::Le(node, g.constant(hi))
                    }
                };
                g.require(&[cond]);
            }
            let original = g.clone();
            let mut relied: Vec<u16> = original.pinned.clone();
            for cond in &original.conditions {
                referenced(&original, cond, &mut relied);
            }
            // Leaves the version reads directly.
            let keep: Vec<u16> = (0..original.leaves.len() as u16)
                .filter(|_| rng.next() % 4 == 0)
                .collect();
            for index in &keep {
                if !relied.contains(index) {
                    relied.push(*index);
                }
            }
            g.reduce();
            dropped += original.conditions.len() - g.conditions.len();
            let (compact, _) = g.compact(&keep);
            let exact = compact.exact();
            omitted += compact
                .nodes
                .iter()
                .zip(&exact)
                .filter(|(node, exact)| {
                    **exact
                        && matches!(
                            node,
                            Node::Add(..) | Node::Sub(..) | Node::Mul(..) | Node::Trip { .. }
                        )
                })
                .count();
            let mut text = String::new();
            let mut allocas = String::new();
            let result = crate::loopemit::guard_text(&mut text, &mut allocas, 0, &compact, &reps)
                .expect("guard text");
            for _ in 0..120 {
                let mut bits = [0u64; 7];
                for r in [0usize, 1, 2, 4, 5] {
                    bits[r] = sample_double(&mut rng).to_bits();
                }
                bits[3] = match rng.next() % 4 {
                    0 => rng.next() & 0xffff_ffff,
                    1 => rng.pick(&[
                        0u64,
                        1,
                        2,
                        0x7fff_ffff,
                        0x8000_0000,
                        0xffff_ffff,
                        0xffff_fffe,
                        46341,
                        94906266 & 0xffff_ffff,
                    ]),
                    _ => rng.next() >> (rng.next() % 64) & 0xffff_ffff,
                };
                let windows = [
                    false,
                    false,
                    false,
                    false,
                    false,
                    false,
                    rng.next() % 4 != 0,
                ];
                let values = crate::loopemit::evaluate_guard(&text, &bits, &windows);
                let emitted = match result.strip_prefix('%') {
                    Some(name) => values[name] == 1,
                    None => result == "true",
                };
                if !emitted {
                    continue;
                }
                passed += 1;
                let leaves: Vec<Option<i64>> = original
                    .leaves
                    .iter()
                    .map(|leaf| leaf_value(*leaf, &bits, &windows))
                    .collect();
                for &index in &relied {
                    assert!(
                        leaves[index as usize].is_some(),
                        "round {round}: relied leaf {:?} fails but guard passes\noriginal {:?}\nreduced {:?}",
                        original.leaves[index as usize],
                        original.conditions.iter().map(|c| original.describe_cond(c)).collect::<Vec<_>>(),
                        compact.conditions.iter().map(|c| compact.describe_cond(c)).collect::<Vec<_>>()
                    );
                }
                let truth = holds(&original, &math(&original, &leaves));
                assert_ne!(
                    truth,
                    Some(false),
                    "round {round}: bits {:?}\nleaves {:?}\noriginal {:?}\nreduced {:?}",
                    bits.iter().map(|b| f64::from_bits(*b)).collect::<Vec<_>>(),
                    leaves,
                    original
                        .conditions
                        .iter()
                        .map(|c| original.describe_cond(c))
                        .collect::<Vec<_>>(),
                    compact
                        .conditions
                        .iter()
                        .map(|c| compact.describe_cond(c))
                        .collect::<Vec<_>>()
                );
                // Every emitted node value is its exact value.
                let compact_leaves: Vec<Option<i64>> = compact
                    .leaves
                    .iter()
                    .map(|leaf| leaf_value(*leaf, &bits, &windows))
                    .collect();
                let exact_values = math(&compact, &compact_leaves);
                for (index, node) in compact.nodes.iter().enumerate() {
                    if !matches!(
                        node,
                        Node::Add(..)
                            | Node::Sub(..)
                            | Node::Mul(..)
                            | Node::Min(..)
                            | Node::Max(..)
                            | Node::Trip { .. }
                    ) {
                        continue;
                    }
                    let Some(&raw) = values.get(&format!("ng1_n0_{index}")) else {
                        continue;
                    };
                    if let V::Val(x) = exact_values[index] {
                        checked_nodes += 1;
                        assert_eq!(
                            raw as i64 as i128,
                            x,
                            "round {round}: node {} wrong ({:?})",
                            compact.describe(NodeId(index as u32)),
                            exact[index]
                        );
                    } else {
                        panic!(
                            "round {round}: guard passed with node {} = {:?}",
                            compact.describe(NodeId(index as u32)),
                            exact_values[index]
                        );
                    }
                }
            }
        }
        assert!(
            dropped > 0 && omitted > 0 && passed > 0 && checked_nodes > 0,
            "{dropped} {omitted} {passed} {checked_nodes}"
        );
    }
}
