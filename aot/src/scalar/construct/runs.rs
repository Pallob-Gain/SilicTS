// SilicTS fixed AOT scalar array construction. Project license not selected.
//! Collapse a full page of independent stores only between checkpoints.
//! Everything else in the loop must be native scalar work which can never
//! trap. Each record repeats that work in its original order, so
//! any scalar field value is accepted. The old entries must already exist,
//! with no observable release or quota check.
use super::super::{cells::Handles, emit_scalar, verified_kind};
use super::{arithmetic, Analysis, Constant, Constructors, Function, Kind, Operation, Program, Store};
use crate::values::writes;
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write;

use uvm_runtime::{aot::SCALAR_RUN_LENGTH as LANES, kernel::layout::Layout10};

/// One share of the runs of a function. Each one adds the code of all lanes.
const MAX_RUNS: usize = 4;

pub(super) struct Run {
    limit: usize,
    stride: usize,
    // The native work from one store to the next construction.
    advance: String,
    max_pending: usize,
    cost: usize,
}

// The loop around one store. Its body has no other branch, entry or effect.
struct Body {
    head: usize,
    branch: usize,
    site: usize,
    exit: usize,
    // The scalar operations in the order from one store to the next.
    work: Vec<usize>,
    // Managed literals and copies, such as the array for the store. The
    // next record finds the same values there.
    kept: Vec<usize>,
}

impl Body {
    fn find(
        f: &Function, a: &Analysis, targets: &BTreeSet<usize>, markers: &BTreeSet<usize>, site: usize,
    ) -> Option<Self> {
        use Operation::{Branch, Jump, Poll, Value as V};
        let back = (site + 2..f.blocks.len().min(site + 64))
            .find(|&at| !matches!(f.blocks[at].operation, V { .. }))?;
        let Jump { target: head } = f.blocks[back].operation else { return None };
        let exit = back + 1;
        if head >= site || exit >= f.blocks.len() || !matches!(f.blocks[head].operation, Poll)
            || targets.range(head + 1..exit).next().is_some()
        {
            return None;
        }
        let (mut branch, mut kept) = (None, Vec::new());
        let (mut before, mut after) = (Vec::new(), Vec::new());
        for at in head..exit {
            // Defaults and fused loads replace the plain operation.
            if f.blocks[at].catch.is_some() || a.omitted[at].is_some()
                || a.read_checks.contains_key(&at) || a.optional_reads.contains_key(&at)
                || a.checked_defaults.contains_key(&at)
            {
                return None;
            }
            match f.blocks[at].operation {
                _ if at == head || at == site || at == site + 1 || at == back => {}
                Branch { when_false, .. } if when_false == exit && branch.is_none() && at < site => {
                    branch = Some(at);
                }
                V { .. } if markers.contains(&at) => {}
                // A state access keeps its place among the other effects.
                V { opcode: 1 | 2, .. } => return None,
                V { .. } if a.pure[at] => if at < site { before.push(at) } else { after.push(at) },
                V { opcode: 0, .. } | V { opcode: 3, c: 0, .. } if at < site => kept.push(at),
                _ => return None,
            }
        }
        after.extend(before);
        let body = Self { head, branch: branch?, site, exit, work: after, kept };
        // Repeating one changes nothing if this is the only definition of
        // its register and the source keeps its value in the loop too.
        body.kept.iter().all(|&at| {
            let V { opcode, a, b, .. } = f.blocks[at].operation else { return false };
            body.defined(f, a).eq([at]) && (opcode == 0
                || body.defined(f, b).all(|from| from < at && body.kept.contains(&from)))
        }).then_some(body)
    }

    fn defined(&self, f: &Function, r: usize) -> impl Iterator<Item = usize> {
        (self.head..self.exit).filter(move |&at| writes(f.blocks[at].operation).contains(&Some(r)))
            .collect::<Vec<_>>().into_iter()
    }

    // Follow the counter through its copies. The result proves that each
    // record uses the next index and that only the bound ends the loop.
    fn counted(&self, p: &Program, f: &Function, a: &Analysis, index: usize) -> Option<usize> {
        #[derive(Clone, Copy, PartialEq)]
        enum Fact { Counter(i32), Literal(i32) }
        let int = |r: usize| a.kinds[r] == Kind::Primitive(6);
        let Operation::Branch { register: cond, .. } = f.blocks[self.branch].operation else { return None };
        let test = self.defined(f, cond).last().filter(|&at| at < self.branch)?;
        if self.defined(f, cond).count() != 1 { return None; }
        let Operation::Value { opcode: 60, b: tested, c, .. } = f.blocks[test].operation else { return None };
        let limit = c >> 16;
        if c & 0xffff != 0x0d06 || !int(limit) { return None; }
        // The bound is a literal, or a value or copy from outside the loop.
        for at in self.defined(f, limit) {
            match f.blocks[at].operation {
                Operation::Value { opcode: 0, .. } if at < test => {}
                Operation::Value { opcode: 3, b, .. } if at < test && int(b)
                    && self.defined(f, b).next().is_none() => {}
                _ => return None,
            }
        }
        let follow = |counter: usize| {
            let mut facts = BTreeMap::from([(counter, Fact::Counter(0))]);
            for at in self.head..self.exit {
                if at == test && facts.get(&tested) != Some(&Fact::Counter(0))
                    || at == self.site + 1 && facts.get(&index) != Some(&Fact::Counter(0))
                {
                    return false;
                }
                let op = f.blocks[at].operation;
                let fact = match op {
                    Operation::Value { opcode: 0, b, .. } => match p.constants.get(b) {
                        Some(Constant::Primitive { kind: 6, bits }) => Some(Fact::Literal(*bits as u32 as i32)),
                        _ => None,
                    },
                    Operation::Value { opcode: 3, b, c: 0, .. } if int(b) => facts.get(&b).copied(),
                    Operation::Value { opcode: 60, b, c, .. } if c & 0xffff == 0x0106 => {
                        match (facts.get(&b), facts.get(&(c >> 16))) {
                            (Some(Fact::Counter(0)), Some(Fact::Literal(n)))
                            | (Some(Fact::Literal(n)), Some(Fact::Counter(0))) => Some(Fact::Counter(*n)),
                            _ => None,
                        }
                    }
                    _ => None,
                };
                for r in writes(op).into_iter().flatten() {
                    match fact.filter(|_| int(r)) {
                        Some(fact) => { facts.insert(r, fact); }
                        None => { facts.remove(&r); }
                    }
                }
            }
            facts.get(&counter) == Some(&Fact::Counter(1))
        };
        // The tested register is the counter or a copy of it.
        let source = self.defined(f, tested).find_map(|at| match f.blocks[at].operation {
            Operation::Value { opcode: 3, b, c: 0, .. } if at < test => Some(b),
            _ => None,
        });
        [Some(tested), source].into_iter().flatten()
            .any(|r| int(r) && verified_kind(f, r) == Some(Kind::Primitive(6)) && follow(r))
            .then_some(limit)
    }

    // The skipped operations write native locals to the frame. That copy
    // would be old if a repeated operation changed the local afterwards. A
    // value which the rest of the loop defines again is written back later.
    fn keeps_frame(&self, f: &Function, dirty: &[Vec<usize>], private: impl Fn(usize, usize) -> bool) -> bool {
        let mut effects = vec![self.site, self.site + 1];
        effects.extend(&self.kept);
        effects.iter().all(|&at| dirty[at].iter().all(|&r| {
            let mut defined = self.defined(f, r).peekable();
            private(at, r) || defined.peek().is_none() || defined.any(|d| d <= self.branch || d > self.site)
        }))
    }
}

// Give every value of a repeated operation its own name. Scalar work has no
// labels, so the text stays inside one block.
fn rename(text: &str, pc: usize) -> Option<String> {
    let word = |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '.');
    let mut names = BTreeSet::new();
    for line in text.lines() {
        let line = line.strip_prefix("  ")?;
        if let Some((name, _)) = line.strip_prefix('%').and_then(|line| line.split_once(" = ")) {
            if !names.insert(name) { return None; }
        }
    }
    let mut out = String::with_capacity(text.len() * 2);
    for line in text.lines().filter(|line| !line.starts_with("  ;")) {
        let mut parts = line.split('%');
        out.push_str(parts.next()?);
        for part in parts {
            let name = &part[..part.find(|c| !word(c)).unwrap_or(part.len())];
            out.push('%');
            if names.contains(name) { write!(out, "run_{pc}_").unwrap(); }
            out.push_str(part);
        }
        out.push('\n');
    }
    Some(out)
}

impl Constructors {
    #[allow(clippy::too_many_arguments)]
    pub(in crate::scalar) fn plan_runs(
        &mut self,
        p: &Program,
        f: &Function,
        a: &Analysis,
        checks: &[Option<usize>],
        dirty: &[Vec<usize>],
        plans: &[arithmetic::Plan],
        cells: (&Handles, Option<Layout10>),
    ) {
        if self.emplaced.is_empty() {
            return;
        }
        let mut targets = BTreeSet::new();
        for b in &f.blocks {
            if let Operation::Branch { when_false: t, .. } | Operation::Jump { target: t } = b.operation {
                targets.insert(t);
            }
            if let Some(c) = b.catch {
                targets.insert(c.block);
            }
        }
        for (&set, &array) in &self.emplaced {
            if self.runs.len() == f.share(MAX_RUNS) {
                break;
            }
            let run = self.plan_run(p, f, a, checks, dirty, plans, cells, &targets, set, array);
            if let Some(run) = run {
                self.runs.insert(set - 1, run);
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn plan_run(
        &self, p: &Program, f: &Function, a: &Analysis, checks: &[Option<usize>], dirty: &[Vec<usize>],
        plans: &[arithmetic::Plan], (captured, layout): (&Handles, Option<Layout10>),
        targets: &BTreeSet<usize>, set: usize, array: usize,
    ) -> Option<Run> {
        let pc = set - 1;
        let fields = &self.sites[&pc];
        let (index, dst) = self.indexed_stores[&set];
        let Operation::Value { opcode: 72, c, .. } = f.blocks[pc].operation else { return None };
        let base = c & 0xffff;
        if fields.is_empty() || fields.len() > 8 || self.retired.get(&(pc + 2)) != Some(&dst) {
            return None;
        }
        let body = Body::find(f, a, targets, &self.markers, pc)?;
        let limit = body.counted(p, f, a, index)?;
        // Every record goes to the same array, and nothing else in the loop
        // uses the registers of the construction.
        let mut same = body.defined(f, array);
        if !same.all(|at| body.kept.contains(&at)) || !body.defined(f, dst).eq([pc])
            || !body.defined(f, base).all(|at| self.markers.contains(&at) || body.kept.contains(&at))
        {
            return None;
        }
        let releases = (body.head..body.exit).any(|at| f.releases_at(at).any(|row| {
            at != pc + 2
                || dst.checked_sub(row.first as usize)
                    .and_then(|bit| 1u32.checked_shl(bit as u32)) != Some(row.dead)
        }));
        if releases || !body.keeps_frame(f, dirty, |at, r| {
            at == pc && self.temporary(pc, r) || at == set && r == index
        }) {
            return None;
        }

        // Only the header can have a pending-count check. At STRUCT_NEW
        // the current instruction is paid. The last skipped POLL must
        // see the same decision even on the longest path out of the loop.
        let g = a.groups.binary_search_by_key(&body.head, |b| b.0).ok()?;
        let width = body.exit - body.head;
        let max_pending = checks[g]
            .and_then(|n| n.checked_sub(body.exit - pc - 1 + (LANES - 2) * width))?;
        if a.groups[g + 1..].iter().zip(&checks[g + 1..])
            .take_while(|(b, _)| b.0 < body.exit).any(|(_, c)| c.is_some())
        {
            return None;
        }

        let mut stride = 0;
        for s in fields {
            let size = match s.kind.llvm() {
                "i1" | "i8" => 1,
                "i16" => 2,
                "i32" | "float" if s.kind != Kind::UInt32 => 4,
                "i64" | "double" => 8,
                _ => return None,
            };
            stride = (usize::from(s.offset) + size).next_multiple_of(8);
        }
        if stride > 48 {
            return None;
        }
        let mut text = String::new();
        for &at in &body.work {
            // No other code runs between the records, so a captured variable
            // is an ordinary memory cell here. Its accesses keep their order.
            if layout.is_some_and(|layout| captured.emit(&mut text, f, f.blocks[at].operation, &a.kinds, at, layout)) {
                continue;
            }
            let group = a.groups.partition_point(|b| b.0 <= at) - 1;
            let prefix = &f.blocks[a.groups[group].0..at];
            emit_scalar(&mut text, f.blocks[at].operation, &a.kinds, p, at, None, prefix, plans[at]);
        }
        let advance = rename(&text, pc)?;
        Some(Run { limit, stride, advance, max_pending, cost: 1 + (LANES - 1) * width })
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
        skip_group: impl Fn(&mut String, usize, usize),
    ) {
        let Self { limit, stride, advance, max_pending, cost } = self;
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
  %lane_{pc} = phi i32 [ 0, %run_try_{pc} ], [ %lane_next_{pc}, %run_step_{pc} ]
  %off_{pc} = mul i32 %lane_{pc}, {stride}
  %row_{pc} = getelementptr i8, ptr %page_{pc}, i32 %off_{pc}").unwrap();
        // The locals already hold the values of this record.
        for &Store { register: r, offset, kind, temporary } in fields {
            let mut ty = kind.llvm();
            let mut value = format!("%run_arg_{pc}_{r}");
            writeln!(out, "  {value} = load {ty}, ptr %r{r}").unwrap();
            if kind == Kind::Bool {
                writeln!(out, "  %run_bit_{pc}_{r} = zext i1 {value} to i8").unwrap();
                ty = "i8";
                value = format!("%run_bit_{pc}_{r}");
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
            if temporary {
                writeln!(out, "  store i1 false, ptr %dirty_{r}").unwrap();
            }
        }
        // Rejoin after the last store. Every local has the same value as
        // after eight separate iterations.
        writeln!(
            out,
            "  %run_end_{pc} = icmp eq i32 %lane_{pc}, {}
  br i1 %run_end_{pc}, label %run_done_{pc}, label %run_step_{pc}
run_step_{pc}:
{advance}  %lane_next_{pc} = add i32 %lane_{pc}, 1
  br label %run_body_{pc}
run_done_{pc}:",
            LANES - 1
        )
        .unwrap();
        // The run also did the store of the first record, so it passes the
        // start of that group. An earlier load of this element is outdated.
        skip_group(out, pc + 1, pc + 2);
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

#[cfg(test)]
mod tests {
    use super::super::super::tests::guard_program;
    use super::*;
    use Operation::{Branch, Jump, Poll, Return};

    const ADD: usize = 0x0106;
    const MUL: usize = 0x0306;
    const LESS: usize = 0x0d06;

    fn op(opcode: u8, a: usize, b: usize, c: usize) -> Operation {
        Operation::Value { opcode, a, b, c }
    }

    // for (; r1 < r2; r1++) r0[r1] = new P(r1 * r3)
    fn plan(changes: &[(usize, Operation)], check: impl FnOnce(&Program, &Function, &Analysis, Option<Body>)) {
        let mut operations = vec![
            Poll, op(60, 4, 1, LESS | 2 << 16), Branch { register: 4, when_false: 13 },
            op(3, 5, 0, 0), op(3, 6, 1, 0), op(0, 7, 1, 0), op(60, 8, 1, MUL | 3 << 16),
            op(72, 9, 8, 2 << 16 | 7), op(82, 5, 6, 9),
            op(0, 10, 6, 0), op(60, 11, 1, ADD | 10 << 16), op(3, 1, 11, 0), Jump { target: 0 },
            Return { register: 1 },
        ];
        for &(pc, operation) in changes { operations[pc] = operation; }
        let mut p = guard_program(operations, 12, 4);
        p.constants.push(Constant::Primitive { kind: 6, bits: 1 });
        p.constants.push(Constant::Primitive { kind: 6, bits: 2 });
        p.functions[0].verified_tags = vec![None; 12];
        p.functions[0].verified_tags[1] = Some(11);
        let f = &p.functions[0];
        let mut a = Analysis::plain(f);
        for r in [1, 2, 3, 6, 8, 10, 11] { a.kinds[r] = Kind::Primitive(6); }
        a.kinds[4] = Kind::Bool;
        for (pc, b) in f.blocks.iter().enumerate() {
            a.pure[pc] |= match b.operation {
                Branch { .. } => true,
                Operation::Value { opcode: 0 | 1 | 3 | 38 | 39 | 60, a: r, .. } => a.kinds[r].native(),
                _ => false,
            };
        }
        let mut targets = BTreeSet::new();
        for b in &f.blocks {
            if let Branch { when_false: t, .. } | Jump { target: t } = b.operation { targets.insert(t); }
        }
        let body = Body::find(f, &a, &targets, &BTreeSet::from([5]), 7);
        check(&p, f, &a, body);
    }

    #[test]
    fn a_record_run_needs_a_counted_loop_of_scalar_work() {
        plan(&[], |p, f, a, body| {
            let body = body.unwrap();
            assert_eq!((body.head, body.branch, body.exit), (0, 2, 13));
            assert_eq!(body.work, [9, 10, 11, 1, 4, 6]);
            assert_eq!(body.kept, [3]);
            assert_eq!(body.counted(p, f, a, 6), Some(2));
        });
        // The bound may be a literal, but nothing in the loop may change it.
        plan(&[(6, op(0, 2, 7, 0))], |p, f, a, body| assert_eq!(body.unwrap().counted(p, f, a, 6), None));
        for change in [
            (1, op(60, 4, 3, LESS | 2 << 16)), // another value is tested
            (1, op(60, 4, 1, 0x0e06 | 2 << 16)), // i <= limit
            (4, op(3, 6, 3, 0)), // another index
            (6, op(60, 1, 1, MUL | 3 << 16)), // the field changes the counter
            (6, op(60, 2, 2, ADD | 3 << 16)), // the field changes the bound
            (9, op(0, 10, 7, 0)), // a step of two
            (10, op(60, 11, 1, 0x0206 | 10 << 16)), // a step down
            (11, op(3, 1, 10, 0)), // the counter restarts
        ] {
            plan(&[change], |p, f, a, body| {
                assert_eq!(body.unwrap().counted(p, f, a, 6), None, "{change:?}");
            });
        }
        // Captured variables keep their place in the order. A state does not.
        for change in [op(38, 8, 3, 0), op(39, 3, 8, 0)] {
            plan(&[(6, change), (9, change)], |p, f, a, body| {
                let body = body.unwrap();
                assert_eq!(body.work, [9, 10, 11, 1, 4, 6]);
                assert_eq!(body.counted(p, f, a, 6), None); // no longer the step
            });
        }
        for change in [
            (6, op(1, 8, 0, 0)), // a state read
            (3, op(3, 5, 0, 3)), // the owner moves away
            (6, op(3, 0, 5, 0)), // the owner is assigned after its copy
            (6, op(17, 8, 3, 0)), // an effect
            (6, Branch { register: 4, when_false: 9 }), // a second path
            (9, op(3, 5, 0, 0)), // managed work after the store
            (12, Jump { target: 3 }), // no checkpoint in the loop
        ] {
            plan(&[change], |_, _, _, body| assert!(body.is_none(), "{change:?}"));
        }
    }

    #[test]
    fn a_record_run_never_leaves_an_old_local_in_the_frame() {
        plan(&[], |_, f, _, body| {
            let body = body.unwrap();
            let keeps = |at: usize, r: usize, private: bool| {
                let mut dirty = vec![Vec::new(); f.blocks.len()];
                dirty[at].push(r);
                body.keeps_frame(f, &dirty, |_, _| private)
            };
            for at in [3, 7, 8] {
                assert!(!keeps(at, 8, false)); // only defined before the store
                assert!(keeps(at, 8, true));
                assert!(keeps(at, 3, false)); // from outside the loop
                assert!(keeps(at, 11, false)); // defined again after the store
                assert!(keeps(at, 4, false)); // defined again before the branch
            }
        });
    }

    #[test]
    fn repeated_scalar_text_gets_its_own_names() {
        let text = "  ; silicts-pc 4\n  %left_4 = load i32, ptr %r1\n  %primitive_4 = add i32 %left_4, %left\n  store i32 %primitive_4, ptr %r12\n";
        assert_eq!(rename(text, 7).unwrap(),
            "  %run_7_left_4 = load i32, ptr %r1\n  %run_7_primitive_4 = add i32 %run_7_left_4, %left\n  store i32 %run_7_primitive_4, ptr %r12\n");
        assert!(rename("  %a = add i32 1, 2\nnext:\n", 7).is_none());
        assert!(rename("  %a = add i32 1, 2\n  %a = add i32 1, 2\n", 7).is_none());
    }
}
