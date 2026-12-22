// SilicTS UVM40 native scalar operations. Project license not selected.
// Inputs are independently verified machine register codes (0 = binary64).
// This layer never loads a tagged value or falls back to the UVM38 ABI.
use super::{arithmetic, conversion, primitive, Kind};
use std::fmt::Write;

const BOOL: u8 = 12;

fn scalar(k: u8) -> Kind {
    if k == 0 {
        Kind::Number
    } else {
        Kind::Primitive(k)
    }
}

fn float(k: u8) -> bool {
    matches!(k, 0 | 9)
}

fn width(k: u8) -> u32 {
    if k == 0 {
        64
    } else {
        primitive::width(k)
    }
}

/// None means the operation still needs a check, or the incoming proof
/// disagrees with the instruction. In particular an unchecked narrowing
/// conversion must never take the place of a trapping conversion.
pub(crate) fn pure(c: usize, left: u8, right: Option<u8>, nonzero: bool) -> Option<u8> {
    let (k, op, reg) = primitive::decode(c);
    if c > u32::MAX as usize || k > 9 || left > 9 || right.is_some_and(|r| r > 9) {
        return None;
    }
    if right.is_none() && reg != 0 {
        return None;
    }
    let same = left == k;
    let accepted = match (op, right) {
        (0, None) => conversion::total(scalar(left), scalar(k)),
        (1..=3 | 12..=14 | 21 | 22, Some(r)) => same && r == k,
        (4 | 5, Some(r)) => same && r == k && (float(k) || nonzero),
        (6 | 20, None) => same,
        (7..=9, Some(r)) => same && !float(k) && r == k,
        (10 | 11, Some(r)) => same && !float(k) && !float(r),
        (15, None) => same && !float(k),
        (16 | 18 | 19, None) => !float(k),
        (17, None) => !float(k) && conversion::total(scalar(left), scalar(k)),
        (23..=25, Some(_)) => same,
        (26..=36, None) => same && float(k),
        (37, Some(r)) => same && float(k) && r == k,
        _ => false,
    };
    accepted.then_some(if matches!(op, 12..=14 | 19 | 23..=25) {
        BOOL
    } else {
        k
    })
}

const LIB: [(u8, &str); 6] = [
    (31, "sin"),
    (32, "cos"),
    (33, "tan"),
    (35, "exp"),
    (36, "log"),
    (37, "pow"),
];

/// The common scalar prelude already declares the arithmetic fences.
pub(crate) fn declarations(out: &mut String) {
    out.push_str("declare i32 @llvm.ctlz.i32(i32, i1 immarg)\n");
    for bits in [8, 16, 32, 64] {
        let t = format!("i{bits}");
        for op in ["smin", "smax", "umin", "umax"] {
            writeln!(out, "declare {t} @llvm.{op}.{t}({t}, {t})").unwrap();
        }
        writeln!(out, "declare {t} @llvm.abs.{t}({t}, i1 immarg)").unwrap();
        writeln!(out, "declare {t} @llvm.fshr.{t}({t}, {t}, {t})").unwrap();
        for (n, f) in [(32, "float"), (64, "double")] {
            for cast in ["fptosi", "fptoui"] {
                writeln!(out, "declare {t} @llvm.{cast}.sat.{t}.f{n}({f})").unwrap();
            }
        }
    }
    for (n, f) in [(32, "float"), (64, "double")] {
        for op in ["fabs", "sqrt", "trunc", "ceil", "floor"] {
            writeln!(out, "declare {f} @llvm.{op}.f{n}({f})").unwrap();
        }
        for op in ["minimum", "maximum", "copysign"] {
            writeln!(out, "declare {f} @llvm.{op}.f{n}({f}, {f})").unwrap();
        }
        for (op, name) in LIB {
            let args = if op == 37 {
                format!("{f}, {f}")
            } else {
                f.to_string()
            };
            writeln!(out, "declare {f} @uvm_machine_{name}_f{n}({args})").unwrap();
        }
    }
}

// SSA names are local to this operation, even if conversions or comparisons
// need several intermediate values. Never reuse a source after a store.
struct Ir<'a> {
    out: &'a mut String,
    pc: usize,
    seq: usize,
}

impl Ir<'_> {
    fn value(&mut self, expr: String) -> String {
        let name = format!("%machine_{}_{}", self.pc, self.seq);
        self.seq += 1;
        writeln!(self.out, "  {name} = {expr}").unwrap();
        name
    }

    fn resize(&mut self, x: &str, from: u8, to: u8) -> String {
        let code = if width(from) == width(to) {
            return x.to_owned();
        } else if width(from) > width(to) {
            "trunc"
        } else if primitive::signed(from) {
            "sext"
        } else {
            "zext"
        };
        self.value(format!(
            "{code} {} {x} to {}",
            primitive::llvm(from),
            primitive::llvm(to)
        ))
    }

    fn float_to_int(&mut self, x: &str, from: u8, to: u8) -> String {
        let cast = if primitive::signed(to) {
            "fptosi"
        } else {
            "fptoui"
        };
        let ty = primitive::llvm(to);
        let f = scalar(from).llvm();
        self.value(format!(
            "call {ty} @llvm.{cast}.sat.{ty}.f{}({f} {x})",
            width(from)
        ))
    }

    fn unary(&mut self, op: &str, k: u8, x: &str) -> String {
        let f = scalar(k).llvm();
        self.value(format!("call {f} @llvm.{op}.f{}({f} {x})", width(k)))
    }

    fn limit(&mut self, min: bool, k: u8, x: &str, y: &str) -> String {
        let t = scalar(k).llvm();
        let name = if float(k) {
            let op = if min { "minimum" } else { "maximum" };
            format!("{op}.f{}", width(k))
        } else {
            let prefix = if primitive::signed(k) { 's' } else { 'u' };
            let op = if min { "min" } else { "max" };
            format!("{prefix}{op}.{t}")
        };
        self.value(format!("call {t} @llvm.{name}({t} {x}, {t} {y})"))
    }
}

fn range(k: u8) -> (i128, i128) {
    let upper = 1i128 << (width(k) - u32::from(primitive::signed(k)));
    (if primitive::signed(k) { -upper } else { 0 }, upper - 1)
}

// All bounds are exact powers of two or zero. In particular the upper
// endpoint must be exclusive: converting u64::MAX to double gives 2^64.
fn float_bounds(k: u8) -> (String, String) {
    let (lo, hi) = range(k);
    let hex = |x: i128| format!("0x{:016X}", (x as f64).to_bits());
    (hex(lo), hex(hi + 1))
}

fn cast_integer(ir: &mut Ir, op: u8, from: u8, to: u8, x: &str) -> String {
    if op == 16 {
        return ir.resize(x, from, to);
    }
    let (min, max) = range(from);
    let (lo, hi) = range(to);
    let ty = primitive::llvm(from);
    let mut value = x.to_owned();
    let mut fits = None;
    for (upper, bound) in [(false, lo), (true, hi)] {
        if (upper && max <= hi) || (!upper && min >= lo) {
            continue;
        }
        if op == 19 {
            let test = match (upper, primitive::signed(from)) {
                (false, _) => "sge",
                (true, true) => "sle",
                (true, false) => "ule",
            };
            let cmp = ir.value(format!("icmp {test} {ty} {x}, {bound}"));
            fits = Some(match fits {
                Some(prev) => ir.value(format!("and i1 {prev}, {cmp}")),
                None => cmp,
            });
        } else {
            value = ir.limit(upper, from, &value, &bound.to_string());
        }
    }
    if op == 19 {
        fits.unwrap_or_else(|| "true".into())
    } else {
        ir.resize(&value, from, to)
    }
}

fn cast_real(ir: &mut Ir, op: u8, from: u8, to: u8, x: &str) -> String {
    let f = scalar(from).llvm();
    let i = primitive::llvm(to);
    match op {
        16 => {
            // Modulo a power of two is exact. Convert the magnitude before
            // restoring the sign, avoiding an out-of-range LLVM conversion.
            let unsigned = if primitive::signed(to) { to - 1 } else { to };
            let magnitude = ir.unary("fabs", from, x);
            let modulus = float_bounds(unsigned).1;
            let residue = ir.value(format!("frem {f} {magnitude}, {modulus}"));
            let low = ir.float_to_int(&residue, from, unsigned);
            let neg = ir.value(format!("sub {i} 0, {low}"));
            let negative = ir.value(format!("fcmp olt {f} {x}, 0.0"));
            ir.value(format!("select i1 {negative}, {i} {neg}, {i} {low}"))
        }
        18 => ir.float_to_int(x, from, to),
        19 => {
            let (lo, end) = float_bounds(to);
            let lower = ir.value(format!("fcmp oge {f} {x}, {lo}"));
            let upper = ir.value(format!("fcmp olt {f} {x}, {end}"));
            let inside = ir.value(format!("and i1 {lower}, {upper}"));
            let trunc = ir.unary("trunc", from, x);
            let exact = ir.value(format!("fcmp oeq {f} {x}, {trunc}"));
            ir.value(format!("and i1 {inside}, {exact}"))
        }
        _ => unreachable!(),
    }
}

/// Whether `%left_PC` converts to this integer type without a trap. A
/// truncating conversion may still accept a value that this test declines.
pub(super) fn checked_fits(out: &mut String, from: u8, to: u8, truncates: bool, pc: usize) -> String {
    let mut ir = Ir { out, pc, seq: 0 };
    let x = format!("%left_{pc}");
    if !float(from) {
        return cast_integer(&mut ir, 19, from, to, &x);
    }
    if !truncates {
        return cast_real(&mut ir, 19, from, to, &x);
    }
    let f = scalar(from).llvm();
    let (lo, end) = float_bounds(to);
    let lower = ir.value(format!("fcmp oge {f} {x}, {lo}"));
    let upper = ir.value(format!("fcmp olt {f} {x}, {end}"));
    ir.value(format!("and i1 {lower}, {upper}"))
}

/// The converted value, for code that `checked_fits` dominates.
pub(super) fn checked_value(out: &mut String, from: u8, to: u8, pc: usize) -> String {
    // Continue after the names of the test.
    let mut ir = Ir { out, pc, seq: 8 };
    let x = format!("%left_{pc}");
    if !float(from) {
        return ir.resize(&x, from, to);
    }
    let cast = if primitive::signed(to) { "fptosi" } else { "fptoui" };
    ir.value(format!("{cast} {} {x} to {}", scalar(from).llvm(), primitive::llvm(to)))
}

fn compare_int(ir: &mut Ir, op: u8, a: u8, b: u8, x: &str, y: &str) -> String {
    // Extend into the larger type. Equal widths with opposite signedness
    // need only a sign test in addition to the unsigned comparison.
    let signed_a = primitive::signed(a);
    let signed_b = primitive::signed(b);
    let k = if width(a) > width(b) || (width(a) == width(b) && !signed_a) {
        a
    } else {
        b
    };
    let t = primitive::llvm(k);
    let lhs = ir.resize(x, a, k);
    let rhs = ir.resize(y, b, k);
    let test = match (op, primitive::signed(k)) {
        (23, _) => "eq",
        (24, true) => "slt",
        (24, false) => "ult",
        (25, true) => "sle",
        (25, false) => "ule",
        _ => unreachable!(),
    };
    let cmp = ir.value(format!("icmp {test} {t} {lhs}, {rhs}"));
    if signed_a == signed_b || primitive::signed(k) {
        return cmp;
    }
    let signed = if signed_a { &lhs } else { &rhs };
    let negative = ir.value(format!("icmp slt {t} {signed}, 0"));
    let answer = signed_a && op != 23;
    ir.value(format!("select i1 {negative}, i1 {answer}, i1 {cmp}"))
}

fn compare_real(
    ir: &mut Ir, op: u8, a: u8, b: u8, x: &str, y: &str, proof: primitive::Proof,
) -> String {
    let pred = ["oeq", "olt", "ole"][usize::from(op - 23)];
    if float(a) && float(b) {
        let mut promote = |k, val: &str| {
            if k == 9 {
                ir.value(format!("fpext float {val} to double"))
            } else {
                val.to_owned()
            }
        };
        let lhs = promote(a, x);
        let rhs = promote(b, y);
        return ir.value(format!("fcmp {pred} double {lhs}, {rhs}"));
    }
    let reverse = float(a);
    let (ik, fk, int, real) = if reverse { (b, a, y, x) } else { (a, b, x, y) };
    let t = primitive::llvm(ik);
    let f = scalar(fk).llvm();
    let signed = primitive::signed(ik);
    let proven = proof == (primitive::Proof::ExactFloat { integer: ik, float: fk });
    if proven || width(ik) <= if fk == 9 { 24 } else { 53 } {
        let converted = if fk == 9 && width(ik) == 64 {
            // The proved interval lies within ±2^24. Even a u64 in
            // that interval fits a signed i32 and needs no soft i64 cast.
            let low = ir.value(format!("trunc i64 {int} to i32"));
            ir.value(format!("sitofp i32 {low} to float"))
        } else {
            let cast = if signed { "sitofp" } else { "uitofp" };
            ir.value(format!("{cast} {t} {int} to {f}"))
        };
        let (left, right) = if reverse {
            (real, converted.as_str())
        } else {
            (converted.as_str(), real)
        };
        return ir.value(format!("fcmp {pred} {f} {left}, {right}"));
    }
    // i < x is i < ceil(x), and i <= x is i <= floor(x). Swap
    // floor/ceil for x < i and x <= i. Account for saturation at either
    // endpoint and reject NaN with ordered comparisons. The integer
    // operand never passes through a floating representation.
    let rounded = if op == 23 {
        real.to_owned()
    } else if reverse == (op == 24) {
        ir.unary("floor", fk, real)
    } else {
        ir.unary("ceil", fk, real)
    };
    let q = ir.float_to_int(&rounded, fk, ik);
    if op == 23 {
        let fits = cast_real(ir, 19, fk, ik, real);
        let equal = ir.value(format!("icmp eq {t} {int}, {q}"));
        return ir.value(format!("and i1 {fits}, {equal}"));
    }
    let prefix = if signed { 's' } else { 'u' };
    let cmp = if op == 24 { "lt" } else { "le" };
    let (l, r) = if reverse {
        (q.as_str(), int)
    } else {
        (int, q.as_str())
    };
    let cmp = ir.value(format!("icmp {prefix}{cmp} {t} {l}, {r}"));
    let (lo, end) = float_bounds(ik);
    let valid = if reverse {
        ir.value(format!("fcmp olt {f} {real}, {end}"))
    } else {
        ir.value(format!("fcmp oge {f} {real}, {lo}"))
    };
    let within = ir.value(format!("and i1 {valid}, {cmp}"));
    if op == 25 {
        return within;
    }
    let beyond = if reverse {
        ir.value(format!("fcmp olt {f} {real}, {lo}"))
    } else {
        ir.value(format!("fcmp oge {f} {real}, {end}"))
    };
    ir.value(format!("or i1 {beyond}, {within}"))
}

fn real_math(ir: &mut Ir, op: u8, k: u8, x: &str, y: &str) -> String {
    let f = scalar(k).llvm();
    let n = width(k);
    match op {
        26 => ir.unary("floor", k, x),
        27 => ir.unary("ceil", k, x),
        28 => ir.unary("trunc", k, x),
        29 => {
            // Truncation keeps -0 for [-0.5,0). Adding 0.5 first would
            // round the predecessor of 0.5 up to 1 and lose negative zero.
            let input = if k == 9 {
                ir.unary("arithmetic.fence", k, x)
            } else {
                x.to_owned()
            };
            let whole = ir.unary("trunc", k, &input);
            let fraction = ir.value(format!("fsub {f} {input}, {whole}"));
            let up = ir.value(format!("fcmp oge {f} {fraction}, 0.5"));
            let down = ir.value(format!("fcmp olt {f} {fraction}, -0.5"));
            let plus = ir.value(format!("fadd {f} {whole}, 1.0"));
            let minus = ir.value(format!("fsub {f} {whole}, 1.0"));
            let other = ir.value(format!("select i1 {down}, {f} {minus}, {f} {whole}"));
            ir.value(format!("select i1 {up}, {f} {plus}, {f} {other}"))
        }
        30 => {
            let nz = ir.value(format!("fcmp one {f} {x}, 0.0"));
            let sign = ir.value(format!("call {f} @llvm.copysign.f{n}({f} 1.0, {f} {x})"));
            ir.value(format!("select i1 {nz}, {f} {sign}, {f} {x}"))
        }
        34 => ir.unary("sqrt", k, x),
        _ => {
            let (_, name) = LIB.iter().find(|(id, _)| *id == op).unwrap();
            let rhs = if op == 37 {
                format!(", {f} {y}")
            } else {
                String::new()
            };
            ir.value(format!("call {f} @uvm_machine_{name}_f{n}({f} {x}{rhs})"))
        }
    }
}

#[cfg(test)]
fn emit(out: &mut String, c: usize, left: u8, right: Option<u8>, pc: usize, nonzero: bool) -> Option<String> {
    let (kind, op, _) = primitive::decode(c);
    let plan = arithmetic::Plan {
        integer: primitive::Proof::None,
        fences: super::fp::Fences::runtime(kind, op),
    };
    emit_with_proof(out, c, left, right, pc, nonzero, plan)
}

/// Operands are the already-loaded %left_PC and %right_PC. A rejected
/// instruction writes no IR. The caller owns the store and the checkpoint.
pub(super) fn emit_with_proof(
    out: &mut String,
    c: usize,
    left: u8,
    right: Option<u8>,
    pc: usize,
    nonzero: bool,
    plan: arithmetic::Plan,
) -> Option<String> {
    pure(c, left, right, nonzero)?;
    let proof = plan.integer;
    let (k, op, _) = primitive::decode(c);
    let mut ir = Ir { out, pc, seq: 0 };
    let mut x = format!("%left_{pc}");
    let mut y = format!("%right_{pc}");
    let t = scalar(k).llvm();
    Some(match op {
        0 | 17 => conversion::emit(ir.out, scalar(left), scalar(k), pc),
        1..=15 => {
            let code = if k == 0 { 10 } else { k };
            // Preserve identity operations on NaNs as well as separate f32
            // rounding. The planner also fences exact f32 reciprocals.
            if float(k) && matches!(op, 1..=5) {
                plan.fences.apply(ir.out, code, pc, &mut x, &mut y);
            }
            if matches!(op, 10 | 11) {
                y = ir.resize(&y, right.unwrap(), k);
            }
            if op == 11 && !primitive::signed(k) && proof != primitive::Proof::ShiftInRange {
                ir.value(format!("call {t} @llvm.fshr.{t}({t} 0, {t} {x}, {t} {y})"))
            } else {
                primitive::emit(ir.out, code, op, &x, &y, pc, proof)
            }
        }
        16 | 18 | 19 if float(left) => cast_real(&mut ir, op, left, k, &x),
        16 | 18 | 19 => cast_integer(&mut ir, op, left, k, &x),
        20 if float(k) => ir.unary("fabs", k, &x),
        20 if primitive::signed(k) => {
            ir.value(format!("call {t} @llvm.abs.{t}({t} {x}, i1 false)"))
        }
        20 => x,
        21 | 22 => ir.limit(op == 21, k, &x, &y),
        23..=25 if right == Some(k) => {
            let code = if k == 0 { 10 } else { k };
            primitive::emit(ir.out, code, op - 11, &x, &y, pc, primitive::Proof::None)
        }
        23..=25 if float(k) || float(right.unwrap()) => {
            compare_real(&mut ir, op, k, right.unwrap(), &x, &y, proof)
        }
        23..=25 => compare_int(&mut ir, op, k, right.unwrap(), &x, &y),
        26..=37 => real_math(&mut ir, op, k, &x, &y),
        _ => unreachable!(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ir(k: u8, op: usize, from: u8, rhs: Option<u8>) -> String {
        let mut out = String::new();
        let c = usize::from(k) | (op << 8);
        let result = emit(&mut out, c, from, rhs, 1, true).unwrap();
        let ty = match pure(c, from, rhs, true).unwrap() {
            BOOL => "i1",
            other => scalar(other).llvm(),
        };
        writeln!(out, "  ret {ty} {result}").unwrap();
        out
    }

    #[test]
    fn only_proven_nontrapping_scalar_operations_are_eligible() {
        for (k, op, lhs, rhs) in [
            (5, 0, 6, None),
            (6, 17, 0, None),
            (8, 0, 7, None),
            (9, 10, 9, Some(6)),
            (6, 11, 6, Some(9)),
            (9, 1, 0, Some(9)),
            (0, 37, 0, Some(9)),
            (9, 37, 9, None),
            (6, 33, 6, None),
            (9, 16, 6, None),
            (10, 1, 10, Some(10)),
            (0, 38, 0, Some(0)),
            (6, 4, 6, Some(6)),
            (8, 5, 8, Some(8)),
        ] {
            let mut out = String::new();
            assert!(emit(&mut out, k | (op << 8), lhs, rhs, 0, false).is_none());
            assert!(out.is_empty());
        }
        assert_eq!(pure(9 | (4 << 8), 9, Some(9), false), Some(9));
        assert_eq!(pure(8 | (4 << 8), 8, Some(8), true), Some(8));
        assert!(ir(8, 4, 8, Some(8)).contains("select i1 %primitive_overflow_1"));
        assert!(ir(0, 37, 0, Some(0)).contains("@uvm_machine_pow_f64"));
        assert!(ir(9, 3, 9, Some(9)).contains("fmul float"));
        assert_eq!(
            ir(9, 1, 9, Some(9)).matches("arithmetic.fence.f32").count(),
            2
        );
        assert!(ir(9, 29, 9, None).contains("fcmp olt float"));
        assert!(ir(5, 11, 5, Some(1)).contains("@llvm.fshr.i32"));
        assert!(ir(6, 20, 6, None).contains("i1 false"));
    }

    #[test]
    fn proven_mixed_comparisons_use_one_exact_conversion() {
        for op in 23..=25 {
            for (left, right) in [(8u8, 9u8), (9, 8)] {
                let mut out = String::new();
                let c = usize::from(left) | (op << 8);
                let plan = |integer| arithmetic::Plan { integer, fences: Default::default() };
                let proof = primitive::Proof::ExactFloat { integer: 8, float: 9 };
                emit_with_proof(&mut out, c, left, Some(right), 1, false, plan(proof)).unwrap();
                assert!(out.contains("trunc i64") && out.contains("sitofp i32"));
                assert!(out.contains("fcmp o") && !out.contains(".sat."));
                out.clear();
                let wrong = primitive::Proof::ExactFloat { integer: 8, float: 0 };
                emit_with_proof(&mut out, c, left, Some(right), 1, false, plan(wrong)).unwrap();
                assert!(out.contains(".sat.") && !out.contains("sitofp"));
            }
        }
    }

    #[test]
    fn casts_and_comparisons_keep_exact_bounds() {
        assert!(ir(9, 0, 7, None).contains("uitofp i64 %left_1 to float"));
        assert!(ir(6, 18, 9, None).contains("@llvm.fptosi.sat.i32.f32"));
        assert!(ir(7, 18, 0, None).contains("@llvm.fptoui.sat.i64.f64"));
        assert!(ir(2, 18, 7, None).contains("@llvm.umin.i64"));
        assert!(ir(7, 19, 0, None).contains("0x43F0000000000000")); // exclusive 2^64
        let mixed = ir(7, 24, 7, Some(8));
        assert!(mixed.contains("icmp slt i64") && mixed.contains("icmp ult i64"));
        for op in 23..=25 {
            for (a, b) in [(7, 0), (9, 8), (6, 9), (0, 8)] {
                let text = ir(a, op, a, Some(b));
                assert!(
                    !text.contains("itofp")
                        && !text.contains("fptosi ")
                        && !text.contains("fptoui ")
                );
                assert!(text.contains(".sat.") && text.contains("fcmp o"));
            }
        }
    }

    #[test]
    fn llvm_executes_machine_boundary_cases() {
        use std::process::Command;
        let Some(clang) = std::env::var_os("UVM_CLANG") else {
            return;
        };
        let mut module = String::new();
        primitive::declarations(&mut module);
        declarations(&mut module);
        let mut main = String::from("define i32 @main() {\n");
        let wide = 1u64 << 63;
        let single = |x: f32| u64::from(x.to_bits());
        let cases: &[(u8, usize, u8, u64, Option<(u8, u64)>, u64)] = &[
            (9, 0, 7, wide + (1u64 << 39) + 1, None, 0x5f00_0001),
            (8, 4, 8, wide, Some((8, u64::MAX)), wide),
            (5, 11, 5, 0x8000_0000, Some((1, 32)), 0x8000_0000),
            (5, 11, 5, 0x8000_0000, Some((8, u64::MAX)), 1),
            (1, 16, 0, (-257.25f64).to_bits(), None, 255),
            (2, 18, 7, u64::MAX, None, 127),
            (5, 18, 9, single(-1.0), None, 0),
            (5, 18, 9, single(f32::INFINITY), None, u32::MAX.into()),
            (6, 18, 9, single(f32::NAN), None, 0),
            (7, 19, 0, 2f64.powi(64).to_bits(), None, 0),
            (8, 20, 8, wide, None, wide),
            (9, 21, 9, single(0.0), Some((9, single(-0.0))), single(-0.0)),
            (0, 22, 0, (-0.0f64).to_bits(), Some((0, 0)), 0),
            (7, 23, 7, wide + 1, Some((0, 2f64.powi(63).to_bits())), 0),
            (8, 24, 8, u64::MAX, Some((7, 0)), 1),
            (0, 24, 0, 2f64.powi(63).to_bits(), Some((7, wide + 1)), 1),
            (7, 24, 7, u64::MAX, Some((0, 2f64.powi(64).to_bits())), 1),
            (9, 24, 9, single(-0.5), Some((6, 0)), 1),
            (9, 25, 9, single(f32::NAN), Some((8, 0)), 0),
            (9, 29, 9, single(-0.5), None, single(-0.0)),
            (9, 29, 9, single(0.5) - 1, None, 0),
            (0, 30, 0, (-0.0f64).to_bits(), None, (-0.0f64).to_bits()),
        ];
        for (id, &(k, op, left, bits, r, expected)) in cases.iter().enumerate() {
            let rhs = r.map(|(kind, _)| kind);
            let result = pure(usize::from(k) | op << 8, left, rhs, true).unwrap();
            let code = |k| if k == 0 { 10 } else { k };
            let arg = |k, raw| format!("{} {}", scalar(k).llvm(), primitive::literal(code(k), raw));
            let ty = if result == BOOL {
                "i1"
            } else {
                scalar(result).llvm()
            };
            let right = rhs
                .map(|v| format!(", {} %right_1", scalar(v).llvm()))
                .unwrap_or_default();
            writeln!(
                module,
                "define {ty} @case_{id}({} %left_1{right}) noinline {{",
                scalar(left).llvm()
            )
            .unwrap();
            module.push_str(&ir(k, op, left, rhs));
            module.push_str("}\n");
            let second = r
                .map(|(kind, raw)| format!(", {}", arg(kind, raw)))
                .unwrap_or_default();
            writeln!(
                main,
                "  %v{id} = call {ty} @case_{id}({}{second})",
                arg(left, bits)
            )
            .unwrap();
            let raw = if result == BOOL {
                writeln!(main, "  %b{id} = zext i1 %v{id} to i64").unwrap();
                format!("%b{id}")
            } else {
                primitive::to_bits(
                    &mut main,
                    code(result),
                    &format!("%v{id}"),
                    &format!("b{id}"),
                )
            };
            writeln!(main, "  %ok{id} = icmp eq i64 {raw}, {expected}\n  br i1 %ok{id}, label %next{id}, label %fail{id}\nfail{id}:\n  ret i32 {}\nnext{id}:",id+1).unwrap();
        }
        module.push_str(&main);
        module.push_str("  ret i32 0\n}\n");
        let file =
            std::env::temp_dir().join(format!("silicts-machine-exec-{}.ll", std::process::id()));
        let exe = file.with_extension("exe");
        std::fs::write(&file, module).unwrap();
        for opt in ["-O0", "-O2"] {
            let mut cmd = Command::new(&clang);
            cmd.args([opt, "-Wno-override-module", "-x", "ir"])
                .arg(&file)
                .arg("-o")
                .arg(&exe);
            if !cfg!(windows) {
                cmd.arg("-lm");
            }
            let output = cmd.output().unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            let status = Command::new(&exe).status().unwrap();
            assert!(
                status.success(),
                "{opt} failed at 1-based case {:?}",
                status.code()
            );
        }
        let _ = std::fs::remove_file(file);
        let _ = std::fs::remove_file(exe);
    }

    #[test]
    fn llvm_accepts_machine_operations_at_native_widths() {
        let mut module = String::new();
        primitive::declarations(&mut module);
        declarations(&mut module);
        for k in 0..=9u8 {
            for op in 0..=37usize {
                // Pick varying counts and mixed operands; test both integral
                // and floating sources for the different integer conversions.
                let from: &[u8] = if matches!(op, 0 | 16..=19) {
                    &[0, 2, 5, 8, 9]
                } else {
                    &[k]
                };
                let rhs: &[Option<u8>] = match op {
                    10 | 11 => &[Some(1), Some(8)],
                    23..=25 => &[Some(0), Some(7), Some(8), Some(9)],
                    1..=5 | 7..=9 | 12..=14 | 21 | 22 | 37 => &[Some(k)],
                    _ => &[None],
                };
                for &arg in from {
                    for &r in rhs {
                        let c = usize::from(k) | (op << 8);
                        let Some(result) = pure(c, arg, r, true) else {
                            continue;
                        };
                        let ret = if result == BOOL {
                            "i1"
                        } else {
                            scalar(result).llvm()
                        };
                        let right = r
                            .map(|v| format!(", {} %right_1", scalar(v).llvm()))
                            .unwrap_or_default();
                        let id = r.unwrap_or(255);
                        writeln!(
                            module,
                            "define {ret} @probe_{k}_{op}_{arg}_{id}({} %left_1{right}) {{",
                            scalar(arg).llvm()
                        )
                        .unwrap();
                        module.push_str(&ir(k, op, arg, r));
                        module.push_str("}\n");
                    }
                }
            }
        }
        assert!(!module.contains("uvm_aot_"));
        for key in ["UVM_CLANG", "UVM_ESP_CLANG"] {
            let Some(clang) = std::env::var_os(key) else {
                continue;
            };
            let mut command = std::process::Command::new(clang);
            if key == "UVM_ESP_CLANG" {
                command.args(["--target=xtensa-esp-elf", "-mcpu=esp32s3"]);
            }
            let file =
                std::env::temp_dir().join(format!("silicts-machine-{}.ll", std::process::id()));
            std::fs::write(&file, &module).unwrap();
            let output = command
                .args(["-O2", "-Wno-override-module", "-x", "ir", "-S"])
                .arg(&file)
                .args(["-o", "-"])
                .output()
                .unwrap();
            let _ = std::fs::remove_file(file);
            assert!(
                output.status.success(),
                "{key} rejected machine IR: {}",
                String::from_utf8_lossy(&output.stderr)
            );
        }
    }
}
