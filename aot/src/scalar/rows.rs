// SilicTS native Map and Set traversal. Project license not selected.
//! A for-of loop over a table needs no iterator if nothing but its own steps
//! can see the cursor and its body can neither write a table nor call.
//!
//! One helper replaces the iterator creation. It checks the table, the lane
//! of every projected column and the exact room an iterator would need, then
//! lends the rows. The strip of the loop reads them. An ordinary iterator
//! still serves every refusal, so the ordinary loop stays complete. Its step
//! needs only one call as well, whatever the body does and whatever a column
//! holds.
use super::strips::{charge, LIKELY};
use super::{verified_kind, Analysis, BTreeMap, Function, Kind, Operation};
use crate::values::{reads, successors, writes};
use std::fmt::Write;

/// Borrowed traversals per function. Each one emits a second copy of its body.
const MAX_LOOPS: usize = 8;

/// Lane of a column that the loop reads as an ordinary value, such as text or
/// an object. The step writes it to the slot of the raw projection.
const ANY: u32 = 15;

/// Lane of a column that nothing reads although its raw slot outlives the
/// step. The slot keeps text or an object alive, and charged, until then.
const KEPT: u32 = 14;

#[derive(Clone, Copy)]
struct Column {
    pc: usize,
    destination: usize,
}

pub(super) struct Rows {
    /// The iterator creation, two operations before the step. The loop's
    /// poll lies between them.
    pub(super) create: usize,
    pub(super) step: usize,
    /// First PC of the ordinary exit path, behind the exhausted test.
    pub(super) exit: usize,
    body: usize,
    /// Both lanes, the pair bit and the argument slot of the helper.
    flags: u32,
    /// Slots that only the ordinary iterator and its steps would write.
    scratch: u64,
    /// Checked copies of the key or value, in projection order.
    columns: [Option<Column>; 2],
    /// Arguments of the ordinary iterator's fused step, if it has one.
    fused: Option<(u32, u64)>,
    /// The body reads a raw projection, so the rows cannot be borrowed.
    owned: bool,
    /// The fused step can write a raw slot that is unknown to be plain.
    replaces: bool,
}

/// What one operation of the ordinary step does in a strip.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Step {
    /// Move to the next row.
    Advance,
    /// The exhausted flag. It is always false in a strip, so the test that
    /// follows has one known edge.
    More,
    /// Read one column into its native local.
    Load(usize),
    Skip,
}

/// The loops that can borrow their rows, then those with only a fused step.
pub(super) fn plan(
    f: &Function, analysis: &Analysis, sites: &[Option<usize>], enabled: bool,
) -> [BTreeMap<usize, Rows>; 2] {
    let mut loops = [BTreeMap::new(), BTreeMap::new()];
    if !enabled || f.is_async || f.is_generator || analysis.suspends || f.verified_tags.is_empty()
        || f.registers > 256 || !f.handlers.is_empty() || f.blocks.iter().any(|b| b.catch.is_some())
    {
        return loops;
    }
    for block in f.blocks.iter().skip(2) {
        if !matches!(block.operation, Operation::Value { opcode: 55, b: 214 | 216, .. }) { continue; }
        if let Some(rows) = prove(f, analysis, sites, block.pc) {
            let lent = !rows.owned && loops[0].len() < MAX_LOOPS;
            if lent || rows.fused.is_some() { loops[usize::from(!lent)].insert(block.pc - 1, rows); }
        }
    }
    loops
}

/// Whether an operation reachable from `starts` can see the register's present
/// value. The loop's poll `head` starts a new step, which writes it first.
fn observed(f: &Function, starts: &[usize], head: usize, register: usize) -> bool {
    let mut seen = vec![false; f.blocks.len()];
    let mut work = starts.to_vec();
    while let Some(pc) = work.pop() {
        if pc == head || pc >= seen.len() || std::mem::replace(&mut seen[pc], true) { continue; }
        let operation = f.blocks[pc].operation;
        let mut read = false;
        reads(operation, |r| read |= r == register);
        if read { return true; }
        if !writes(operation).contains(&Some(register)) {
            successors(f, pc, |next| work.push(next));
        }
    }
    false
}

/// The exact step sequence of a new cursor. No other operation may see the
/// cursor or a value that only the ordinary step writes.
fn prove(f: &Function, a: &Analysis, sites: &[Option<usize>], pc: usize) -> Option<Rows> {
    use Operation::{Branch, Jump, Poll, Value as V};
    let op = |i: usize| f.blocks.get(i).map(|block| block.operation);
    let (create, head) = (pc - 2, pc - 1);
    let V { opcode: 55, a: cursor, b: 173, c: input } = op(create)? else { return None };
    let V { opcode: 55, a: first, b: selector, c: window } = op(pc)? else { return None };
    let V { opcode: 55, a: flag, b: 215, c } = op(pc + 1)? else { return None };
    let source = input & 0xffff;
    if input >> 16 != 2 || window != (1 << 16 | cursor) || c != window || op(head)? != Poll
        || op(pc + 2)? != (Branch { register: flag, when_false: pc + 4 })
        || !matches!(op(pc + 3)?, Jump { .. })
        || [cursor, first, flag].iter().any(|r| *r < f.arity || [source, source + 1].contains(r))
        || cursor == first || cursor == flag
        || a.kinds[cursor] != Kind::Dynamic || a.kinds[source] != Kind::Dynamic
    { return None; }
    let mut at = pc + 4;
    // The allocator can give the slot of a consumed value to the next one:
    // the flag to an unused key, and either of them to the value.
    let mut outputs = [Some(first).filter(|&key| key != flag), None];
    let pair = selector == 216;
    if let (true, V { opcode: 55, a: second, b: 217, c }) = (pair, op(at)?) {
        if c != window || second < f.arity || [cursor, source, source + 1].contains(&second) {
            return None;
        }
        outputs = [outputs[0].filter(|&key| key != second), Some(second)];
        at += 1;
    }
    // Each check names its own output. The helper compares its lane with the
    // whole column, so the check cannot fail in a borrowed traversal.
    let mut columns = [None; 2];
    let mut lanes = 0;
    for (index, output) in outputs.into_iter().enumerate() {
        let V { opcode: 70, a: destination, b, c: tag } = op(at)? else { continue };
        if output != Some(b) || destination == b { continue; }
        let kind = super::rep_kind(tag);
        let lane = match kind {
            Kind::Number => 10,
            Kind::Primitive(kind @ 1..=9) => u32::from(kind),
            // The check of any other kind belongs to the body.
            _ => break,
        };
        if a.kinds[destination] != kind || verified_kind(f, destination) != Some(kind) || destination < f.arity
            || columns.iter().flatten().any(|column: &Column| column.destination == destination)
        { return None; }
        columns[index] = Some(Column { pc: at, destination });
        lanes |= lane << (4 * index);
        at += 1;
    }
    let body = at;
    for block in &f.blocks {
        if let Jump { target } | Branch { when_false: target, .. } = block.operation {
            // Only the loop's back edges reach the poll and only the
            // exhausted test skips to the projection.
            let allowed = target == head && block.pc >= body || target == pc + 4 && block.pc == pc + 2;
            if (head..body).contains(&target) && !allowed { return None; }
        }
    }
    let exit = pc + 3;
    let seen = |r: usize| observed(f, &[body, exit], head, r);
    let mut privates = vec![cursor, flag];
    let mut owned = [None; 2];
    let mut kept = [None; 2];
    for (index, output) in outputs.into_iter().enumerate() {
        let Some(r) = output else { continue };
        if !seen(r) {
            if r != flag { privates.push(r); }
            if columns[index].is_none() { kept[index] = Some(r); }
        } else if columns[index].is_none() && a.kinds[r] == Kind::Dynamic {
            // The last step writes these slots in the ordinary code, so the
            // exit can read them as well.
            owned[index] = Some(r);
            lanes |= ANY << (4 * index);
        } else {
            return None;
        }
    }
    // A value in the flag's slot follows the flag and can hold an owner.
    privates.retain(|&r| r != flag || !owned.contains(&Some(flag)));
    if privates.iter().any(|&r| seen(r)) { return None; }
    let first_group = a.groups.binary_search_by_key(&pc, |g| g.0).ok()?;
    let exit_group = a.groups.binary_search_by_key(&exit, |g| g.0).ok()?;
    // The last, empty step must not need its own checkpoint. A release in
    // the step would have no counterpart. One at the poll retires the
    // argument copy and waits for the end of the borrowed traversal.
    if sites[first_group..exit_group].iter().any(Option::is_some)
        || (pc..body).any(|at| at != exit && f.releases_at(at).next().is_some())
        || f.releases_at(create).next().is_some()
    { return None; }
    let mut scratch = privates.len() as u64;
    for (count, &r) in privates.iter().enumerate() {
        scratch |= (r as u64) << (8 * (count + 1));
    }
    // One call can do all of an ordinary step only if nothing else happens
    // between its operations.
    let whole = a.groups.binary_search_by_key(&body, |g| g.0).is_ok_and(|end|
        !sites[exit_group + 1..end].iter().any(Option::is_some))
        && (pc + 1..body).all(|at| at == exit || a.dirty_at[at].is_empty())
        && kept.iter().flatten().all(|&r| a.kinds[r] == Kind::Dynamic);
    let fused = whole.then(|| {
        // The flag stands in for a column without a slot of its own. The
        // other raw projections follow and keep their earlier plain values.
        let slot = |index: usize| owned[index].or(kept[index]).or(columns[index].map(|c| c.destination)).unwrap_or(flag);
        let mut slots = vec![slot(0), slot(1)];
        slots.extend(privates[1..].iter().filter(|&&r| !kept.contains(&Some(r))));
        let unread = (0..2).filter(|&i| kept[i].is_some()).fold(0, |lanes, i| lanes | KEPT << (4 * i));
        (lanes | unread | u32::from(pair) << 8 | (slots.len() as u32) << 9 | (cursor as u32) << 16,
            slots.iter().rev().fold(0, |word, &r| word << 8 | r as u64))
    });
    Some(Rows {
        create, step: pc, exit, body, scratch, columns, fused,
        owned: owned.iter().any(Option::is_some),
        replaces: owned.iter().chain(&kept).any(Option::is_some),
        flags: lanes | u32::from(pair) << 8 | (source as u32) << 16,
    })
}

impl Rows {
    /// What the group that starts here does in a strip. Other operations of
    /// the loop belong to its body.
    pub(super) fn step(&self, pc: usize) -> Option<Step> {
        if !(self.step - 1..self.body).contains(&pc) { return None; }
        if let Some(index) = self.columns.iter().position(|c| c.is_some_and(|c| c.pc == pc)) {
            return Some(Step::Load(index));
        }
        Some(match pc + 1 - self.step {
            1 => Step::Advance,
            2 => Step::More,
            // The exit path is ordinary code.
            4 => return None,
            _ => Step::Skip,
        })
    }

    /// Advance the ordinary iterator and read its columns in one call.
    /// Without effect on a refusal, which includes the last step. `forget`
    /// clears what the skipped groups would have cleared for a new owner.
    pub(super) fn fuse(
        &self, out: &mut String, hint: usize, analysis: &Analysis, forget: impl Fn(&mut String, usize, usize),
    ) {
        let Some((flags, slots)) = self.fused else { return };
        let (pc, body) = (self.step, self.body);
        writeln!(out, "  %row_status_{pc} = call i32 @uvm_aot_cursor_row(ptr %ctx, i32 {}, i64 {}, ptr %row_bits)
  %row_read_{pc} = icmp ne i32 %row_status_{pc}, 0
  br i1 %row_read_{pc}, label %row_step_{pc}, label %ordinary_row_{pc}{LIKELY}
row_step_{pc}:", flags | hint as u32, slots as i64).unwrap();
        for (index, column) in self.columns.iter().enumerate() {
            let Some(Column { pc: at, destination }) = *column else { continue };
            writeln!(out, "  %row_from_{at} = getelementptr i64, ptr %row_bits, i32 {index}
  %row_raw_{at} = load i64, ptr %row_from_{at}, align 8, !noalias !2").unwrap();
            super::store_bits(out, destination, analysis.kinds[destination], &format!("%row_raw_{at}"), &format!("row_{at}"));
            writeln!(out, "  store i1 false, ptr %dirty_{destination}").unwrap();
        }
        if self.replaces {
            for &(start, end) in &analysis.groups {
                if (pc + 1..body).contains(&start) && start != self.exit { forget(out, start, end); }
            }
        }
        // The jump to the exit is the only operation that a step skips.
        writeln!(out, "  %row_before_{pc} = load i32, ptr %pending
  %row_after_{pc} = add i32 %row_before_{pc}, {}
  store i32 %row_after_{pc}, ptr %pending
  br label %pc_{body}
ordinary_row_{pc}:", body - pc - 1).unwrap();
    }

    pub(super) fn entry(&self, out: &mut String) {
        let h = self.step - 1;
        writeln!(out, "  %rows_shape_{h} = alloca [2 x i32], align 4
  %rows_left_{h} = alloca i32
  %rows_stride_{h} = alloca i32
  %rows_next_{h} = alloca ptr
  %rows_row_{h} = alloca ptr
  store i32 -1, ptr %rows_left_{h}").unwrap();
    }

    /// In place of the iterator creation, after its writebacks. `open` or
    /// `refuse` defines the other label.
    pub(super) fn acquire(&self, out: &mut String) {
        let pc = self.create;
        writeln!(out, "  br label %rows_open_{pc}
rows_iterator_{pc}:
  store i32 -1, ptr %rows_left_{}", self.step - 1).unwrap();
    }

    pub(super) fn refuse(&self, out: &mut String) {
        let pc = self.create;
        writeln!(out, "rows_open_{pc}:\n  ; silicts-internal\n  br label %rows_iterator_{pc}").unwrap();
    }

    pub(super) fn open(&self, out: &mut String) {
        let (pc, h) = (self.create, self.step - 1);
        writeln!(out, "rows_open_{pc}:
  ; silicts-pc {pc}
  %rows_base_{pc} = call ptr @uvm_aot_table_rows(ptr %ctx, i32 {}, i64 {}, ptr %rows_shape_{h})
  %rows_count_{pc} = load i32, ptr %rows_shape_{h}
  %rows_lent_{pc} = icmp sge i32 %rows_count_{pc}, 0
  br i1 %rows_lent_{pc}, label %rows_lend_{pc}, label %rows_iterator_{pc}{LIKELY}
rows_lend_{pc}:
  ; silicts-internal
  store i32 %rows_count_{pc}, ptr %rows_left_{h}
  store ptr %rows_base_{pc}, ptr %rows_next_{h}
  %rows_width_{pc} = getelementptr i32, ptr %rows_shape_{h}, i32 1
  %rows_bytes_{pc} = load i32, ptr %rows_width_{pc}
  store i32 %rows_bytes_{pc}, ptr %rows_stride_{h}", self.flags, self.scratch as i64).unwrap();
        charge(out, &format!("rows_new_{pc}"), "1");
        writeln!(out, "  br label %pc_{h}").unwrap();
    }

    /// One operation of the step at `pc`, inside a strip.
    pub(super) fn emit(&self, out: &mut String, pc: usize, step: Step, analysis: &Analysis) {
        let h = self.step - 1;
        match step {
            Step::Advance => writeln!(out, "  ; silicts-pc {pc}
  %rows_at_{pc} = load ptr, ptr %rows_next_{h}
  %rows_by_{pc} = load i32, ptr %rows_stride_{h}
  %rows_after_{pc} = getelementptr i8, ptr %rows_at_{pc}, i32 %rows_by_{pc}
  store ptr %rows_after_{pc}, ptr %rows_next_{h}
  store ptr %rows_at_{pc}, ptr %rows_row_{h}").unwrap(),
            Step::Load(index) => {
                let Column { destination, .. } = self.columns[index].unwrap();
                let ty = analysis.kinds[destination].llvm();
                writeln!(out, "  ; silicts-pc {pc}\n  %rows_word_{pc} = load ptr, ptr %rows_row_{h}").unwrap();
                let mut from = format!("%rows_word_{pc}");
                if index == 1 {
                    // Behind the sequence, a row is two words of equal size.
                    writeln!(out, "  %rows_size_{pc} = load i32, ptr %rows_stride_{h}
  %rows_words_{pc} = sub i32 %rows_size_{pc}, 8
  %rows_offset_{pc} = lshr i32 %rows_words_{pc}, 1
  %rows_value_{pc} = getelementptr i8, ptr {from}, i32 %rows_offset_{pc}").unwrap();
                    from = format!("%rows_value_{pc}");
                }
                writeln!(out, "  %rows_item_{pc} = load {ty}, ptr {from}, align 4, !noalias !2
  store {ty} %rows_item_{pc}, ptr %r{destination}
  store i1 true, ptr %dirty_{destination}").unwrap();
            }
            Step::More | Step::Skip => {}
        }
    }

    /// Give back what the borrowed traversal left undone, before ordinary
    /// code continues at `next`: writebacks that the ordinary step repeats
    /// on every pass, and the release of the argument copy. Names in the
    /// result are unique only within `name`.
    pub(super) fn settle(&self, out: &mut String, ctx: &super::strips::Context, name: &str, next: usize) {
        let f = ctx.function;
        let mut registers = ctx.dirty[self.step].clone();
        let mut locals = Vec::new();
        for Column { destination, .. } in self.columns.into_iter().flatten() {
            locals.push(destination);
            if !registers.contains(&destination) && observed(f, &[next], usize::MAX, destination) {
                registers.push(destination);
            }
        }
        let mut text = String::new();
        if !registers.is_empty() {
            writeln!(text, "  store i32 {}, ptr %position_pc, !alias.scope !2", self.step).unwrap();
            super::flush(&mut text, &ctx.analysis.kinds, &registers, self.step);
        }
        crate::emit_releases(&mut text, f, self.step - 1);
        for register in locals {
            writeln!(text, "  store i1 false, ptr %dirty_{register}").unwrap();
        }
        writeln!(text, "  store i32 -1, ptr %rows_left_{}", self.step - 1).unwrap();
        let names = crate::loopemit::definitions(&text);
        out.push_str(&crate::loopemit::map_names(&text, |local| names.contains(local).then(|| format!("{local}.{name}"))));
    }
}

#[cfg(test)]
#[path = "tests/rows.rs"]
mod tests;
