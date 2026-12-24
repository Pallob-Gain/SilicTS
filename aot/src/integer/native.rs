// SilicTS integer PRIMITIVE facts from verified IR. Project license not selected.
// Keep these separate from the binary64-derived u32 facts in integer.rs.
use crate::ir::{Function, Operation, Program};
use crate::primitive::{decode, signed, unary, valid_constant, width};
use crate::values::{writes, NativeUses};
use uvm_runtime::aot::Constant;

mod machine;
pub(crate) use machine::{machine_proofs, specialize_machine};

// i128 represents both i64 and u64 exactly. Only products of two unsigned
// 64-bit values can overflow the analysis itself.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Interval(i128, i128);

impl Interval {
    fn full(k: u8) -> Self {
        let span = 1i128 << width(k);
        if signed(k) {
            Self(-span / 2, span / 2 - 1)
        } else {
            Self(0, span - 1)
        }
    }

    fn point(x: i128) -> Self {
        Self(x, x)
    }

    fn join(self, other: Self) -> Self {
        Self(self.0.min(other.0), self.1.max(other.1))
    }

    // Both operands are native integers. Float inputs never use these rules.
    fn cast(self, k: u8, selector: u8) -> Option<Self> {
        let full = Self::full(k);
        match selector {
            0 | 17 => {
                let cut = Self(self.0.max(full.0), self.1.min(full.1));
                (cut.0 <= cut.1).then_some(cut)
            }
            16 => Some(self.fit(full)),
            18 => Some(Self(self.0.clamp(full.0, full.1), self.1.clamp(full.0, full.1))),
            _ => None,
        }
    }

    // A wrap anywhere in the interval invalidates both endpoint bounds.
    fn fit(self, full: Self) -> Self {
        if self.0 < full.0 || self.1 > full.1 {
            full
        } else {
            self
        }
    }
}

// On normal completion only. The proof used to remove a division check is
// the input divisor's interval, never the interval of that division's result.
fn transfer(k: u8, op: u8, a: Interval, b: Interval) -> Option<Interval> {
    let full = Interval::full(k);
    let Interval(lo, hi) = a;
    let Interval(x, y) = b;
    let result = match op {
        0 => return a.cast(k, 0),
        1 => Interval(lo + x, hi + y),
        2 => Interval(lo - y, hi - x),
        3 | 10 | 11 => {
            if op != 3 && (x < 0 || y >= i128::from(width(k))) {
                return Some(full);
            }
            let mut range = None::<Interval>;
            for left in [lo, hi] {
                for right in [x, y] {
                    let value = match op {
                        3 => match left.checked_mul(right) {
                            Some(z) => z,
                            None => return Some(full),
                        },
                        10 => left << right,
                        _ => left >> right,
                    };
                    let point = Interval::point(value);
                    range = Some(range.map_or(point, |r| r.join(point)));
                }
            }
            range?
        }
        4 => {
            // Split around zero. Division truncates toward zero on either side.
            let mut range = None::<Interval>;
            for d in [x, y, -1, 1] {
                if d == 0 || d < x || d > y {
                    continue;
                }
                let ends = Interval::point(lo / d).join(Interval::point(hi / d));
                range = Some(range.map_or(ends, |r| r.join(ends)));
            }
            range?
        }
        5 => {
            let max = x.abs().max(y.abs());
            if max == 0 {
                return None;
            }
            let min = if x <= 0 && y >= 0 {
                1
            } else {
                x.abs().min(y.abs())
            };
            if lo.abs().max(hi.abs()) < min {
                a
            } else {
                Interval(lo.min(0).max(1 - max), hi.max(0).min(max - 1))
            }
        }
        6 => Interval(-hi, -lo),
        7 if lo >= 0 && x >= 0 => Interval(0, hi.min(y)),
        7 if lo >= 0 => Interval(0, hi),
        7 if x >= 0 => Interval(0, y),
        8 | 9 if lo >= 0 && x >= 0 => Interval(0, (1i128 << (128 - hi.max(y).leading_zeros())) - 1),
        7..=9 => full,
        15 if signed(k) => Interval(!hi, !lo),
        15 => Interval(full.1 - hi, full.1 - lo),
        _ => return None,
    };
    Some(result.fit(full))
}

fn definition(
    program: &Program,
    operation: Operation,
    k: u8,
    kind: &impl Fn(usize) -> Option<u8>,
    facts: &[Option<Interval>],
) -> Option<Interval> {
    let Operation::Value { opcode, b, c, .. } = operation else {
        return None;
    };
    match opcode {
        0 => {
            let &Constant::Primitive { kind: tag, bits } = program.constants.get(b)? else {
                return None;
            };
            if k != tag || !valid_constant(k, bits) {
                return None;
            }
            let n = i128::from(bits);
            Some(Interval::point(if signed(k) && n > Interval::full(k).1 {
                n - (1i128 << width(k))
            } else {
                n
            }))
        }
        3 if kind(b) == Some(k) => facts[b],
        60 => {
            let (tag, op, r) = decode(c);
            if k == tag && matches!(op, 16..=18) && r == 0 {
                // Keep nonzero proofs when a checked cast becomes a bit cast.
                return facts[b]?.cast(k, op);
            }
            if k != tag || (op != 0 && kind(b) != Some(k)) {
                return None;
            }
            // A nonnegative mask bounds a successful AND even when the
            // other input is an argument or a loop-carried value. Use the
            // entire kind, never the partially discovered bounds of a cycle.
            let input = |i: usize| {
                facts[i].or_else(|| (op == 7).then(|| Interval::full(k)))
            };
            let left = input(b)?;
            let right = if unary(op) {
                if r != 0 {
                    return None;
                }
                left
            } else {
                if kind(r) != Some(k) {
                    return None;
                }
                input(r)?
            };
            transfer(k, op, left, right)
        }
        _ => None,
    }
}

// Called only in the synchronous typed path. A fact is published once,
// after *every* writer is accounted for, even on disjoint paths. A cycle
// (including a reused temporary), unknown producer or exhausted pass budget
// stays unknown unless a transfer is sound for the full input domain.
// Neither an entry tag nor a partially proved join is a range proof.
pub(crate) fn for_each_proven_interval(
    program: &Program,
    f: &Function,
    live: &NativeUses,
    kind: impl Fn(usize) -> Option<u8>,
    mut publish: impl FnMut(usize, i128, i128),
) {
    if f.blocks.len() > 4096 || f.registers > 4096 || f.verified_tags.len() != f.registers {
        return;
    }
    let mut defs = vec![Vec::new(); f.registers];
    let mut errors = vec![false; f.registers];
    for block in &f.blocks {
        let [dst, second] = writes(block.operation);
        if second.is_some() {
            return;
        }
        if let Some(catch) = block.catch {
            errors[catch.register] = true;
        }
        if let Some(r) = dst {
            defs[r].push(block.operation);
        }
    }
    let mut facts = vec![None::<Interval>; f.registers];
    for _ in 0..32 {
        let mut changed = false;
        for r in f.arity..f.registers {
            if facts[r].is_some() || errors[r] || defs[r].is_empty() || live.needs(0, r) {
                continue;
            }
            let Some(k @ 1..=8) = kind(r) else { continue };
            let mut sources = defs[r]
                .iter()
                .map(|&op| definition(program, op, k, &kind, &facts));
            let Some(Some(first)) = sources.next() else {
                continue;
            };
            if let Some(range) = sources.try_fold(first, |acc, next| Some(acc.join(next?))) {
                facts[r] = Some(range);
                publish(r, range.0, range.1);
                changed = true;
            }
        }
        if !changed {
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn bounds(row: &Value) -> Interval {
        let end = |name: &str| row[name].as_str().unwrap().parse::<i128>().unwrap();
        Interval(end("lo"), end("hi"))
    }

    #[test]
    fn native_interval_shared_integer_fixtures() {
        let cases: Vec<Value> =
            serde_json::from_str(include_str!("../../../tests/fixtures/numeric-ranges.json"))
                .unwrap();
        let mut checked = 0;
        for row in cases {
            let op = row["op"].as_str().unwrap();
            // Input promotions have already happened at a PRIMITIVE. No
            // floating conversions or saturating selector in this path.
            if row["a"]["kind"].as_str().unwrap().starts_with('f') || op == "saturate" {
                continue;
            }
            let kind = match row["expected"]["kind"].as_str().unwrap() {
                "u8" => 1,
                "i8" => 2,
                "u16" => 3,
                "i16" => 4,
                "u32" => 5,
                "i32" => 6,
                "u64" => 7,
                "i64" => 8,
                "usize" => {
                    if row["pointer"] == 64 {
                        7
                    } else {
                        5
                    }
                }
                "f32" | "f64" => continue,
                other => panic!("unexpected kind {other}"),
            };
            let full = Interval::full(kind);
            let a = bounds(&row["a"]);
            let result = match op {
                "implicit" => a.fit(full),
                "checked" => transfer(kind, 0, a, a).unwrap(),
                _ => {
                    let selector = match op {
                        "+" => 1,
                        "-" => 2,
                        "*" => 3,
                        "/" => 4,
                        "%" => 5,
                        "&" => 7,
                        "|" => 8,
                        "^" => 9,
                        "<<" => 10,
                        ">>" | ">>>" => 11,
                        "~" => 15,
                        _ => panic!("unknown operation {op}"),
                    };
                    let b = if selector == 15 { a } else { bounds(&row["b"]) };
                    transfer(kind, selector, a.fit(full), b).unwrap()
                }
            };
            assert_eq!(result, bounds(&row["expected"]), "{row}");
            checked += 1;
        }
        assert_eq!(checked, 23);
    }

    #[test]
    fn native_interval_widen_on_wrap_and_reject_unproven_ops() {
        let point = Interval::point;
        let max = point(i128::from(u64::MAX));
        assert_eq!(transfer(7, 3, max, max), Some(Interval::full(7)));
        assert_eq!(
            transfer(2, 6, point(-128), point(0)),
            Some(Interval::full(2))
        );
        assert_eq!(
            transfer(2, 4, point(-128), point(-1)),
            Some(Interval::full(2))
        );
        assert_eq!(transfer(2, 5, point(-128), point(-1)), Some(point(0)));
        for op in [4, 5, 12, 16, 17, 18, 19, 255] {
            assert_eq!(transfer(1, op, point(5), point(0)), None);
        }
        assert_eq!(transfer(1, 0, point(256), point(0)), None);
    }
}
