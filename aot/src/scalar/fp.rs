// SilicTS floating-point operand fences. Project license not selected.
use super::{bitwise, primitive, writes, Constant, Function, Operation, Program};
use std::fmt::Write;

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
        // Xtensa can contract fmul + fadd/fsub even without fast math.
        // Fence the operands, including products only discovered by LLVM.
        // An exact f32 reciprocal can also change a NaN payload on Xtensa.
        let split = kind == 9 && matches!(op, 1 | 2);
        Self {
            left: split || left.identity(),
            right: split || right.identity() || (kind == 9 && op == 4),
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
