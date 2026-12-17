// SilicTS floating-point operand fences. Project license not selected.
use super::{bitwise, primitive, writes, Constant, Function, Kind, Operation, Program};
use std::fmt::Write;

// Unary operations with the same bit-level meaning at both precisions.
// Wide integers have a checked Number boundary and must stay on that path.
pub(super) fn unary_result(selector: usize, input: Kind, machine_numbers: bool) -> Kind {
    match input {
        Kind::Bottom => Kind::Bottom,
        Kind::Primitive(5) if selector == 111 && machine_numbers => Kind::Primitive(6),
        Kind::Number | Kind::Primitive(9 | 10) => match selector {
            96 | 104 => Kind::Number,
            112 | 113 => Kind::Bool,
            _ => Kind::Dynamic,
        },
        _ => Kind::Dynamic,
    }
}

// The source register is already proven. IEEE magnitude ordering makes
// ±0, infinities and NaNs distinguishable without software float comparisons.
// UVM38 exposes a Number result, so widen a single only at that boundary.
pub(super) fn emit_unary(out: &mut String, selector: usize, input: Kind, pc: usize) -> String {
    if selector == 111 {
        // Coercion to u32 happened before the call. Zero has 32
        // leading zeros, so the intrinsic must define its zero case.
        debug_assert!(input == Kind::Primitive(5));
        writeln!(out, "  %math_result_{pc} = call i32 @llvm.ctlz.i32(i32 %left_{pc}, i1 false)").unwrap();
        return format!("%math_result_{pc}");
    }
    let (bits, magnitude, infinity, one) = match input {
        Kind::Primitive(9) => (32, i32::MAX as u64, f32::INFINITY.to_bits() as u64, 1f32.to_bits() as u64),
        Kind::Primitive(10) | Kind::Number => (64, i64::MAX as u64, f64::INFINITY.to_bits(), 1f64.to_bits()),
        _ => unreachable!("unverified floating operand"),
    };
    let ty = input.llvm();
    writeln!(out, "  %math_bits_{pc} = bitcast {ty} %left_{pc} to i{bits}").unwrap();
    writeln!(out, "  %math_abs_{pc} = and i{bits} %math_bits_{pc}, {magnitude}").unwrap();
    if matches!(selector, 112 | 113) {
        let condition = if selector == 112 { "ult" } else { "ugt" };
        writeln!(out, "  %math_test_{pc} = icmp {condition} i{bits} %math_abs_{pc}, {infinity}").unwrap();
        return format!("%math_test_{pc}");
    }
    let result = if selector == 104 {
        // Subtract modulo 2^N. Only nonzero magnitudes up to and
        // including infinity select ±1. Keep the original zero or NaN.
        let sign = magnitude + 1;
        writeln!(out, "  %math_bias_{pc} = sub i{bits} %math_abs_{pc}, 1").unwrap();
        writeln!(out, "  %math_nonzero_{pc} = icmp ult i{bits} %math_bias_{pc}, {infinity}").unwrap();
        writeln!(out, "  %math_sign_{pc} = and i{bits} %math_bits_{pc}, {sign}").unwrap();
        writeln!(out, "  %math_unit_{pc} = or i{bits} %math_sign_{pc}, {one}").unwrap();
        writeln!(out, "  %math_select_{pc} = select i1 %math_nonzero_{pc}, i{bits} %math_unit_{pc}, i{bits} %math_bits_{pc}").unwrap();
        format!("%math_select_{pc}")
    } else {
        debug_assert_eq!(selector, 96);
        format!("%math_abs_{pc}")
    };
    writeln!(out, "  %math_result_{pc} = bitcast i{bits} {result} to {ty}").unwrap();
    if bits == 32 {
        writeln!(out, "  %math_wide_{pc} = fpext float %math_result_{pc} to double").unwrap();
        return format!("%math_wide_{pc}");
    }
    format!("%math_result_{pc}")
}

// This analysis only selects identities to protect from constant folding.
// It never substitutes a value or justifies dropping a type or safety check.
// Keep derived integers conservative instead of duplicating wrapping and
// signed division semantics here.
#[derive(Clone, Copy)]
enum Source {
    Runtime,
    Literal(f64),
    Derived,
}

impl Source {
    fn identity(self) -> bool {
        match self {
            Self::Literal(n) => n == 0.0 || n.abs() == 1.0,
            Self::Runtime => false,
            Self::Derived => true,
        }
    }

    fn map(self, convert: impl FnOnce(f64) -> f64) -> Self {
        match self {
            Self::Literal(n) => Self::Literal(convert(n)),
            other => other,
        }
    }

    fn binary(self, rhs: Self, op: u8, kind: u8) -> Self {
        use Source::*;
        if matches!(self, Runtime) || matches!(rhs, Runtime) {
            return Runtime;
        }
        let (Literal(a), Literal(b)) = (self, rhs) else {
            return Derived;
        };
        macro_rules! eval {
            ($a:expr, $b:expr) => {
                match op {
                    1 => $a + $b,
                    2 => $a - $b,
                    3 => $a * $b,
                    4 => $a / $b,
                    5 => $a % $b,
                    _ => return Derived,
                }
            };
        }
        match kind {
            9 => Literal(eval!(a as f32, b as f32) as f64),
            10 => Literal(eval!(a, b)),
            _ => Derived,
        }
    }
}

#[derive(Clone, Copy, Default)]
pub(super) struct Fences {
    left: bool,
    right: bool,
}

impl Fences {
    fn for_operation(kind: u8, op: u8, left: Source, right: Source) -> Self {
        let mut fences = Self::runtime(kind, op);
        fences.left |= left.identity();
        fences.right |= right.identity();
        fences
    }

    pub(super) fn runtime(kind: u8, op: u8) -> Self {
        // Xtensa can contract fmul + fadd/fsub even without fast math.
        // Fence the operands, including products only discovered by LLVM.
        // An exact f32 reciprocal can also change a NaN payload on Xtensa.
        let split = kind == 9 && matches!(op, 1 | 2);
        Self {
            left: split,
            right: split || (kind == 9 && op == 4),
        }
    }

    pub(super) fn apply(
        self,
        out: &mut String,
        kind: u8,
        pc: usize,
        left: &mut String,
        right: &mut String,
    ) {
        for (enable, name, operand) in [(self.left, "left", left), (self.right, "right", right)] {
            if enable {
                let ty = primitive::llvm(kind);
                let width = primitive::width(kind);
                let dest = format!("%fence_{name}_{pc}");
                writeln!(
                    out,
                    "  {dest} = call {ty} @llvm.arithmetic.fence.f{width}({ty} {operand})"
                )
                .unwrap();
                *operand = dest;
            }
        }
    }
}

// Follow scalar definitions in emission order. At joins keep a possible
// identity from any reaching constant, even if the other arm is dynamic.
// A back edge can only make a first-iteration literal less certain. LLVM
// deriving new constants from induction is outside this local analysis.
pub(super) fn plan(program: &Program, function: &Function) -> Vec<Fences> {
    use Source::*;
    let mut values = vec![Runtime; function.registers];
    let mut choices = vec![Fences::default(); function.blocks.len()];
    let mut incoming = std::collections::BTreeMap::<usize, Vec<Source>>::new();
    for block in &function.blocks {
        let pc = block.pc;
        if let Some(other) = incoming.remove(&pc) {
            merge(&mut values, &other);
        }
        let mut branch = |target: usize| {
            if target > pc {
                incoming
                    .entry(target)
                    .and_modify(|other| merge(other, &values))
                    .or_insert_with(|| values.clone());
            }
        };
        if let Some(catch) = block.catch {
            branch(catch.block);
        }
        match block.operation {
            Operation::Branch { when_false, .. } => branch(when_false),
            Operation::Jump { target } => branch(target),
            _ => {}
        }
        let mut binary = |kind: u8, op: u8, b: usize, c: usize| {
            let (left, right) = (values[b], values[c]);
            if !primitive::integer(kind) {
                choices[pc] = Fences::for_operation(kind, op, left, right);
            }
            left.binary(right, op, kind)
        };
        let value = match bitwise::decode(block.operation) {
            Operation::Value { opcode, b, c, .. } => match opcode {
                0 => match program.constants.get(b) {
                    Some(Constant::Number(n)) => Literal(*n),
                    Some(Constant::Primitive { kind: 9, bits }) => {
                        Literal(f32::from_bits(*bits as u32) as f64)
                    }
                    Some(Constant::Primitive { kind: 10, bits }) => Literal(f64::from_bits(*bits)),
                    Some(Constant::Primitive { .. } | Constant::Bool(_)) => Derived,
                    _ => Runtime,
                },
                3 => values[b],
                4..=8 => binary(10, opcode - 3, b, c),
                13 => values[b].map(|n| -n),
                55 if b == 35 && c >> 16 == 1 => values[c & 0xffff],
                60 => {
                    let (kind, op, right) = primitive::decode(c);
                    let kind = if kind == 0 { 10 } else { kind };
                    match (kind, op) {
                        (9, 0) => values[b].map(|n| (n as f32) as f64),
                        (10, 0) => values[b],
                        (9 | 10, 6) => values[b].map(|n| -n),
                        (_, 1..=5 | 7..=11) => binary(kind, op, b, right),
                        _ if !matches!(values[b], Runtime) => Derived,
                        _ => Runtime,
                    }
                }
                93 if !matches!(values[b], Runtime) => Derived,
                90..=92 | 94..=96 => values[b].binary(values[c], opcode, 0),
                _ => Runtime,
            },
            _ => Runtime,
        };
        for reg in writes(block.operation).into_iter().flatten() {
            values[reg] = value;
        }
    }
    choices
}

fn merge(into: &mut [Source], from: &[Source]) {
    use Source::*;
    for (a, b) in into.iter_mut().zip(from) {
        *a = match (*a, *b) {
            (Runtime, Runtime) => Runtime,
            (Literal(x), Literal(y)) if x.to_bits() == y.to_bits() => Literal(x),
            _ => Derived,
        };
    }
}
