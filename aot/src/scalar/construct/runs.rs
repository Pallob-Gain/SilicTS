// SilicTS fixed AOT scalar array construction. Project license not selected.
//! Collapse a full page of independent stores only between checkpoints.
//! All inputs except the induction variable must repeat exactly. The old
//! entries must already exist, with no observable release or quota check.
use super::super::{refs::Staged, verified_kind};
use super::{Analysis, Constant, Constructors, Function, Kind, Operation, Program, Store};
use std::collections::BTreeSet;
use std::fmt::Write;

use uvm_runtime::aot::SCALAR_RUN_LENGTH as LANES;

pub(super) struct Run {
    counter: usize,
    test_copy: Option<usize>,
    limit: usize,
    stride: usize,
    varying: Vec<bool>,
    max_pending: usize,
    cost: usize,
}

impl Constructors {
    pub(in crate::scalar) fn plan_runs(
        &mut self,
        p: &Program,
        f: &Function,
        a: &Analysis,
        checks: &[Option<usize>],
        staged: &Staged,
    ) {
        if self.emplaced.is_empty() {
            return;
        }
        use Operation::{Branch, Jump, Poll, Value as V};
        let mut targets = BTreeSet::new();
        for b in &f.blocks {
            if let Branch { when_false: t, .. } | Jump { target: t } = b.operation {
                targets.insert(t);
            }
            if let Some(c) = b.catch {
                targets.insert(c.block);
            }
        }
        // Keep the optional code-size expansion bounded per native body.
        for (&set, &array) in &self.emplaced {
            if self.runs.len() == 4 {
                break;
            }
            let pc = set - 1;
            let fields = &self.sites[&pc];
            let (index, dst) = self.indexed_stores[&set];
            let Some(marker) = pc.checked_sub(fields.len() + 1) else {
                continue;
            };
            // The store can name the array's own register. An owner copied
            // for each row sits between the branch and the index copy.
            let copied_owner = marker >= 2
                && matches!(f.blocks[marker - 2].operation, V { opcode: 3, a, .. } if a == array);
            let Some(cmp) = marker.checked_sub(3 + usize::from(copied_owner)) else {
                continue;
            };
            // The source compiler may leave an explicit i32 copy in either
            // the predicate or the step. The latter executes at rejoin.
            let copied_step = matches!(
                f.blocks.get(pc + 2).map(|b| b.operation),
                Some(V { opcode: 3, .. })
            );
            let step = pc + 2 + usize::from(copied_step);
            let exit = step + 4;
            if cmp == 0
                || fields.is_empty()
                || fields.len() > 8
                || exit >= f.blocks.len()
                || !self.markers.contains(&marker)
                || copied_owner && !(staged.staged_copy(marker - 2) || staged.redundant(marker - 2))
                || self.retired.get(&(pc + 2)) != Some(&dst)
            {
                continue;
            }
            let op = |at: usize| f.blocks[at].operation;
            let V {
                opcode: 60,
                a: cond,
                b: tested,
                c,
            } = op(cmp)
            else {
                continue;
            };
            let limit = c >> 16;
            if c & 0xffff != 0x0d06
                || !a.pure[cmp]
                || !matches!(op(cmp+1),
                Branch { register, when_false } if register == cond && when_false == exit)
            {
                continue;
            }
            let mut head = cmp - 1;
            if matches!(op(head), V { opcode: 0, a: r, .. } if r == limit)
                && a.pure[head]
                && head > 0
            {
                head -= 1;
            }
            let (counter, test_copy) = match op(head) {
                Poll => (tested, None),
                V {
                    opcode: 3,
                    a: r,
                    b,
                    c: 0,
                } if head > 0 && r == tested && a.pure[head] && matches!(op(head - 1), Poll) => {
                    head -= 1;
                    (b, Some(r))
                }
                _ => continue,
            };
            let owner = match op(marker - 2) {
                V { opcode: 3, b, c: 0, .. } if copied_owner => Some(b),
                _ if copied_owner => continue,
                _ => None,
            };
            let V {
                opcode: 3,
                a: idx,
                b: i,
                c: 0,
            } = op(marker - 1)
            else {
                continue;
            };
            let V {
                opcode: 0, a: base, ..
            } = op(marker)
            else {
                continue;
            };
            let V {
                opcode: 0,
                a: one,
                b: k,
                ..
            } = op(step)
            else {
                continue;
            };
            let V {
                opcode: 60,
                a: sum,
                b: j,
                c: add,
            } = op(step + 1)
            else {
                continue;
            };
            if i != counter
                || if copied_step {
                    !matches!(op(pc+2), V {opcode:3, a:r, b, c:0} if r==j && b==counter)
                } else {
                    j != counter
                }
                || idx != index
                || add != (one << 16 | 0x106)
                || !matches!(
                    p.constants.get(k),
                    Some(Constant::Primitive { kind: 6, bits: 1 })
                )
                || !matches!(op(step+2), V { opcode: 3, a: r, b: s, c: 0 } if r == i && s == sum)
                || !matches!(op(step+3), Jump { target } if target == head)
                || !(pc + 2..step + 3).all(|at| a.pure[at] && a.omitted[at].is_none())
                || ![counter, limit, one, sum]
                    .iter()
                    .all(|&r| a.kinds[r] == Kind::Primitive(6))
                || verified_kind(f, counter) != Some(Kind::Primitive(6))
            {
                continue;
            }
            // The whole body is matched, so distinct registers also prove
            // that no row replaces the array.
            let mut regs = BTreeSet::new();
            if ![counter, limit, cond, array, index, base, dst, one, sum]
                .iter()
                .all(|r| regs.insert(*r))
                || owner.is_some_and(|r| !regs.insert(r))
                || test_copy.is_some_and(|r| !regs.insert(r))
                || (copied_step && !regs.insert(j))
                || targets.range(head + 1..exit).next().is_some()
                || (head..exit).any(|at| {
                    f.blocks[at].catch.is_some()
                        || a.read_checks.contains_key(&at)
                        || a.omitted[at].is_some()
                        || f.releases_at(at).any(|row| {
                            at != pc + 2
                                || dst
                                    .checked_sub(row.first as usize)
                                    .and_then(|bit| 1u32.checked_shl(bit as u32))
                                    != Some(row.dead)
                        })
                })
            {
                continue;
            }

            // Only the header can have a pending-count check. At STRUCT_NEW
            // the current instruction is paid. The last skipped POLL must
            // see the same decision even on the longest path out of the loop.
            let Ok(g) = a.groups.binary_search_by_key(&head, |b| b.0) else {
                continue;
            };
            let width = exit - head;
            let Some(max_pending) =
                checks[g].and_then(|n| n.checked_sub(exit - pc - 1 + (LANES - 2) * width))
            else {
                continue;
            };
            if a.groups[g + 1..]
                .iter()
                .zip(&checks[g + 1..])
                .take_while(|(b, _)| b.0 < exit)
                .any(|(_, c)| c.is_some())
            {
                continue;
            }

            let mut stride = 0;
            let mut varying = Vec::new();
            for (n, s) in fields.iter().enumerate() {
                if !s.temporary || s.register != base + 1 + n || !regs.insert(s.register) {
                    break;
                }
                let varies = match op(marker + 1 + n) {
                    V {
                        opcode: 3,
                        a: r,
                        b,
                        c: 0,
                    } if r == s.register && b == counter && s.kind == Kind::Primitive(6) => true,
                    V {
                        opcode: 0, a: r, ..
                    } if r == s.register => false,
                    _ => break,
                };
                let size = match s.kind.llvm() {
                    "i1" | "i8" => 1,
                    "i16" => 2,
                    "i32" | "float" if s.kind != Kind::UInt32 => 4,
                    "i64" | "double" => 8,
                    _ => break,
                };
                stride = (usize::from(s.offset) + size).next_multiple_of(8);
                varying.push(varies);
            }
            if varying.len() == fields.len() && stride <= 48 {
                self.runs.insert(
                    pc,
                    Run {
                        counter,
                        test_copy,
                        limit,
                        stride,
                        varying,
                        max_pending,
                        cost: 1 + (LANES - 1) * width,
                    },
                );
            }
        }
    }
}

impl Run {
    pub(super) fn emit(
        &self,
        out: &mut String,
        pc: usize,
        fields: &[Store],
        dst: usize,
        layout: usize,
        array: usize,
        index: usize,
    ) {
        let Self {
            counter,
            test_copy,
            limit,
            stride,
            varying,
            max_pending,
            cost,
        } = self;
        // Negative subscripts must never wrap into the legal range. Compare
        // unsigned against a positive signed bound minus the page length.
        writeln!(out, "  %run_pending_{pc} = load i32, ptr %pending
  %run_due_{pc} = icmp ugt i32 %run_pending_{pc}, {max_pending}
  %run_index_{pc} = load i32, ptr %r{index}
  %run_limit_{pc} = load i32, ptr %r{limit}
  %run_short_{pc} = icmp slt i32 %run_limit_{pc}, {LANES}
  %run_max_{pc} = sub i32 %run_limit_{pc}, {LANES}
  %run_tail_{pc} = icmp ugt i32 %run_index_{pc}, %run_max_{pc}
  %run_small_{pc} = or i1 %run_tail_{pc}, %run_short_{pc}
  %run_skip_{pc} = or i1 %run_due_{pc}, %run_small_{pc}
  br i1 %run_skip_{pc}, label %single_{pc}, label %run_try_{pc}
run_try_{pc}:
  %page_{pc} = call ptr @uvm_aot_try_emplace_run(ptr %ctx, i32 {dst}, i32 {layout}, i32 {array}, i32 %run_index_{pc}, i32 {stride})
  %page_ok_{pc} = icmp ne ptr %page_{pc}, null
  br i1 %page_ok_{pc}, label %run_body_{pc}, label %single_{pc}
run_body_{pc}:
  %lane_{pc} = phi i32 [ 0, %run_try_{pc} ], [ %lane_next_{pc}, %run_body_{pc} ]
  %off_{pc} = mul i32 %lane_{pc}, {stride}
  %row_{pc} = getelementptr i8, ptr %page_{pc}, i32 %off_{pc}
  %ordinal_{pc} = add i32 %run_index_{pc}, %lane_{pc}").unwrap();
        for (field, &varies) in fields.iter().zip(varying) {
            let Store {
                register: r,
                offset,
                kind,
                ..
            } = *field;
            let mut ty = kind.llvm();
            let mut value = format!("%ordinal_{pc}");
            if !varies {
                value = format!("%run_arg_{pc}_{r}");
                writeln!(out, "  {value} = load {ty}, ptr %r{r}").unwrap();
                if kind == Kind::Bool {
                    writeln!(out, "  %run_bit_{pc}_{r} = zext i1 {value} to i8").unwrap();
                    ty = "i8";
                    value = format!("%run_bit_{pc}_{r}");
                }
            }
            let align = match ty {
                "i8" => 1,
                "i16" => 2,
                _ => 4,
            };
            writeln!(
                out,
                "  %run_field_{pc}_{r} = getelementptr i8, ptr %row_{pc}, i32 {offset}
  store {ty} {value}, ptr %run_field_{pc}_{r}, align {align}, !noalias !2"
            )
            .unwrap();
        }
        writeln!(
            out,
            "  %lane_next_{pc} = add i32 %lane_{pc}, 1
  %run_end_{pc} = icmp eq i32 %lane_next_{pc}, {LANES}
  br i1 %run_end_{pc}, label %run_done_{pc}, label %run_body_{pc}
run_done_{pc}:
  store i32 %ordinal_{pc}, ptr %r{counter}
  store i32 %ordinal_{pc}, ptr %r{index}"
        )
        .unwrap();
        if let Some(r) = test_copy {
            writeln!(out, "  store i32 %ordinal_{pc}, ptr %r{r}").unwrap();
        }
        for field in fields {
            writeln!(out, "  store i1 false, ptr %dirty_{}", field.register).unwrap();
        }
        // Rejoin at the normal increment. All other live-out registers
        // either have identical values or are defined again there.
        writeln!(
            out,
            "  store i32 {}, ptr %position_pc, !alias.scope !2
  %run_old_{pc} = load i32, ptr %pending
  %run_new_{pc} = add i32 %run_old_{pc}, {cost}
  store i32 %run_new_{pc}, ptr %pending
  br label %pc_{}
single_{pc}:",
            pc + 1,
            pc + 2
        )
        .unwrap();
    }
}
