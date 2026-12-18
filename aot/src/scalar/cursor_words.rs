// SilicTS closed machine-number table reductions. Project license not selected.
use super::{constant_kind, scalar_literal, verified_kind, Analysis, BTreeMap, Function, Kind, NativeUses, Operation, Program};
use std::fmt::Write;

enum Step {
    Literal(String),
    Invariant(usize),
    Binary(&'static str, usize, usize),
}

pub(super) struct Window {
    flags: u32,
    scratch: u64,
    acc: usize,
    arithmetic: Vec<Step>,
    cost: usize,
}

pub(super) fn plan(
    program: &Program, f: &Function, analysis: &Analysis, sites: &[Option<usize>], enabled: bool,
) -> BTreeMap<usize, Window> {
    let mut steps = BTreeMap::new();
    if !enabled || !f.bindings.machine_numbers || f.is_async || f.is_generator || analysis.suspends
        || !f.handlers.is_empty() || f.verified_tags.is_empty() || f.blocks.iter().any(|b| b.catch.is_some())
    { return steps; }
    let mut live = None;
    for block in f.blocks.iter().skip(2) {
        if !matches!(block.operation, Operation::Value { opcode: 55, b: 214 | 216, .. }) { continue; }
        if live.is_none() {
            live = NativeUses::all(f);
            if live.is_none() { return steps; }
        }
        if let Some(window) = prove(program, f, analysis, sites, live.as_ref().unwrap(), block.pc) {
            steps.insert(block.pc, window);
            if steps.len() == 4 { break; }
        }
    }
    steps
}

// Admit only a new iterator, followed immediately by its original loop poll,
// projection, exhaustion branch, pure reduction and the sole backedge. No
// call, intervening mutation, alias of the cursor, release or suspension can
// observe the private cursor between acquisition and ordinary exhaustion.
fn prove(program: &Program, f: &Function, a: &Analysis, sites: &[Option<usize>], live: &NativeUses, pc: usize) -> Option<Window> {
    use Operation::{Branch, Jump, Poll, Value as V};
    let op = |i: usize| f.blocks.get(i).map(|block| block.operation);
    let V { opcode: 55, a: cursor, b: 173, c: args } = op(pc - 2)? else { return None };
    let V { opcode: 55, a: first, b: selector, c: window } = op(pc)? else { return None };
    let V { opcode: 55, a: flag, b: 215, c } = op(pc + 1)? else { return None };
    let pair = selector == 216;
    let Jump { target: exit } = op(pc + 3)? else { return None };
    if op(pc - 1)? != Poll || a.pure[pc] || cursor < f.arity || cursor >= 256
        || window != ((1 << 16) | cursor) || c != window || [first, flag].contains(&cursor)
        || op(pc + 2)? != (Branch { register: flag, when_false: pc + 4 })
        || !(pc + 7..=pc + 24).contains(&exit) || exit >= f.blocks.len()
        || op(exit - 1)? != (Jump { target: pc - 1 }) || live.needs(exit, cursor)
    { return None; }
    let start = a.groups.binary_search_by_key(&pc, |g| g.0).ok()?;
    let end = a.groups.binary_search_by_key(&exit, |g| g.0).ok()?;
    if sites[start + 1..end].iter().any(Option::is_some)
        || (pc..exit).any(|i| f.releases_at(i).next().is_some()) { return None; }
    // An already materialized iterator can be observed through its
    // original name. Avoid even probing a word window in this case.
    // The runtime checks uniqueness again for indirect aliases.
    let mut receiver = args & 0xffff;
    for b in f.blocks[..pc - 2].iter().rev() {
        if !crate::values::writes(b.operation).contains(&Some(receiver)) { continue; }
        match b.operation {
            V { opcode: 3, b: src, .. } => receiver = src,
            V { opcode: 55, b: 173, .. } => return None,
            _ => break,
        }
    }
    for block in &f.blocks {
        if let Jump { target } | Branch { when_false: target, .. } = block.operation {
            if (pc - 1..exit).contains(&target) && ![pc + 2, exit - 1].contains(&block.pc) {
                return None;
            }
        }
    }

    // SSA inputs 0,1 are projected words, 2 is the sole loop-carried
    // accumulator. Keep exact evaluation order, float fences and integer
    // wraparound. Never reinterpret a narrower source as an accumulator.
    let mut values = BTreeMap::from([(first, Some(0)), (flag, None)]);
    let mut at = pc + 4;
    if pair {
        let V { opcode: 55, a: second, b: 217, c } = op(at)? else { return None };
        if c != window || second == cursor { return None; }
        values.insert(second, Some(1));
        at += 1;
    }
    let mut arithmetic = Vec::new();
    let V { a: acc, .. } = op(exit - 2)? else { return None };
    let mut reads_acc = false;
    let mut invariant = None;
    let mut lane = None;
    while at < exit - 1 {
        let V { opcode, a: dest, b, c } = op(at)? else { return None };
        if dest == cursor || dest < f.arity { return None; }
        let mut read = |r: usize| -> Option<usize> {
            if let Some(v) = values.get(&r) { return *v; }
            // The ordinary native operation reads this very register.
            // A managed-only read does not prove the native copy is live.
            if !a.pure[at] || r == cursor { return None; }
            if r == acc {
                reads_acc = true;
                return Some(2);
            }
            // One additional scalar may feed the expression. Prove its
            // lane and absence of writes after seeing the entire body.
            let (reg, slot) = *invariant.get_or_insert_with(|| {
                arithmetic.push(Step::Invariant(r));
                (r, arithmetic.len() + 2)
            });
            (r == reg).then_some(slot)
        };
        let result = match opcode {
            // A literal is an immediate operand only in its exact lane.
            // Keep its original instruction charge, and never move an
            // unbox, a conversion, or a managed constant into the window.
            0 if a.pure[at] => {
                let constant = program.constants.get(b)?;
                let kind = match constant_kind(Some(constant)) {
                    Kind::Number => 0,
                    Kind::Primitive(k @ 1..=9) => k,
                    _ => return None,
                };
                if *lane.get_or_insert(kind) != kind
                    || verified_kind(f, dest) != Some(super::machine_plan::kind(kind)) { return None; }
                arithmetic.push(Step::Literal(scalar_literal(constant)));
                arithmetic.len() + 2
            }
            3 if c == 0 => read(b)?,
            // A checked projection is redundant only when the acquired
            // window has the exact numeric lane requested by UNBOX.
            70 => {
                let kind = match super::rep_kind(c) {
                    Kind::Number => 0,
                    Kind::Primitive(k @ 1..=9) => k,
                    _ => return None,
                };
                if *lane.get_or_insert(kind) != kind { return None; }
                read(b)?
            }
            60 => {
                let (kind, operation, right) = crate::primitive::decode(c);
                if kind > 9 || *lane.get_or_insert(kind) != kind { return None; }
                let instr = match (matches!(kind, 0 | 9), operation) {
                    (true, 1) => "fadd", (true, 2) => "fsub", (true, 3) => "fmul",
                    (false, 1) => "add", (false, 2) => "sub", (false, 3) => "mul",
                    (false, 7) => "and", (false, 8) => "or", (false, 9) => "xor",
                    _ => return None,
                };
                let (left, right) = (read(b)?, read(right)?);
                arithmetic.push(Step::Binary(instr, left, right));
                arithmetic.len() + 2
            }
            _ => return None,
        };
        values.insert(dest, Some(result));
        at += 1;
    }
    let kind = lane?;
    let expected = super::machine_plan::kind(kind);
    if let Some((r, _)) = invariant {
        if values.contains_key(&r) || a.kinds[r] != expected || verified_kind(f, r) != Some(expected) {
            return None;
        }
    }
    // A release of the temporary source at the original poll stays on
    // both paths. Never pin across a release of any participating slot.
    for mask in f.releases_at(pc - 1) {
        let clears = |r: usize| r / 32 == usize::from(mask.first) / 32 && mask.dead & (1 << (r % 32)) != 0;
        if clears(cursor) || values.keys().copied().any(clears)
            || invariant.is_some_and(|(r, _)| clears(r)) { return None; }
    }
    if !reads_acc || !matches!(arithmetic.last(), Some(Step::Binary(..)))
        || a.kinds[acc] != expected || verified_kind(f, acc) != Some(expected)
        || !a.pure[exit - 2]
        || values.get(&acc) != Some(&Some(arithmetic.len() + 2))
    { return None; }

    // Omitted scratch writes cannot release an owner. Check untyped slots
    // at acquisition, including a slot reused earlier by a managed value.
    let mut scratch = 0u64;
    let mut count = 0;
    for &r in values.keys() {
        if r == acc { continue; }
        if r < f.arity || live.needs(pc - 1, r) || live.needs(exit, r) { return None; }
        if !verified_kind(f, r).is_some_and(Kind::native) {
            if count == 7 || r > u8::MAX as usize { return None; }
            scratch = (scratch << 8) | r as u64;
            count += 1;
        }
    }
    let flags = cursor as u32 | ((kind as u32) << 8) | ((pair as u32) << 16);
    Some(Window { flags, scratch: (scratch << 8) | count, acc, arithmetic, cost: exit - pc - 1 })
}

impl Window {
    pub(super) fn entry(&self, out: &mut String, pc: usize) {
        // Keep the countdown private to SSA. -1 is a new cursor, zero is
        // a previously acquired window awaiting ordinary exhaustion.
        writeln!(out, "  %cw_left_{pc} = alloca i32
  %cw_row_{pc} = alloca ptr
  store i32 -1, ptr %cw_left_{pc}").unwrap();
    }

    // Once acquired, the poll is the only possible interruption. Skip
    // materializing the accumulator for a managed step until exhaustion.
    pub(super) fn resume(&self, out: &mut String, pc: usize) {
        writeln!(out, "  %cw_remaining_{pc} = load i32, ptr %cw_left_{pc}
  %cw_empty_{pc} = icmp sle i32 %cw_remaining_{pc}, 0
  br i1 %cw_empty_{pc}, label %cw_acquire_{pc}, label %cw_step_{pc}
cw_acquire_{pc}:").unwrap();
    }

    pub(super) fn emit(&self, out: &mut String, pc: usize, hint: usize) {
        let acc = self.acc;
        let lane = (self.flags >> 8) as u8;
        let ty = super::machine_plan::kind(lane).llvm();
        let (row, column) = if matches!(lane, 0 | 7 | 8) { (24, 8) } else { (16, 4) };
        // The helper writes into shared producer scratch only at acquisition.
        // At zero, the cursor already advanced. Run the ordinary exhaustion
        // operation and its GC check without a second speculative probe.
        writeln!(out, "  %cw_fresh_{pc} = icmp eq i32 %cw_remaining_{pc}, -1
  br i1 %cw_fresh_{pc}, label %cw_probe_{pc}, label %cw_normal_{pc}
cw_probe_{pc}:
  %cw_ptr_{pc} = call ptr @uvm_aot_cursor_words(ptr %ctx, i32 {}, i64 {}, ptr %produced_bits)
  %cw_span_{pc} = load i32, ptr %produced_bits
  store i32 %cw_span_{pc}, ptr %cw_left_{pc}
  %cw_ready_{pc} = icmp ne ptr %cw_ptr_{pc}, null
  store ptr %cw_ptr_{pc}, ptr %cw_row_{pc}
  br i1 %cw_ready_{pc}, label %cw_step_{pc}, label %cw_normal_{pc}
cw_step_{pc}:
  %cw_n_{pc} = load i32, ptr %cw_left_{pc}
  %cw_addr_{pc} = load ptr, ptr %cw_row_{pc}
  %cw_{pc}_0 = load {ty}, ptr %cw_addr_{pc}, align 4, !noalias !2", self.flags | hint as u32, self.scratch).unwrap();
        if self.flags & (1 << 16) != 0 {
            writeln!(out, "  %cw_second_{pc} = getelementptr i8, ptr %cw_addr_{pc}, i32 {column}
  %cw_{pc}_1 = load {ty}, ptr %cw_second_{pc}, align 4, !noalias !2").unwrap();
        }
        writeln!(out, "  %cw_{pc}_2 = load {ty}, ptr %r{acc}").unwrap();
        let operand = |slot: usize| match slot.checked_sub(3).and_then(|i| self.arithmetic.get(i)) {
            Some(Step::Literal(text)) => text.clone(),
            _ => format!("%cw_{pc}_{slot}"),
        };
        for (i, step) in self.arithmetic.iter().enumerate() {
            if let Step::Invariant(reg) = step {
                writeln!(out, "  %cw_{pc}_{} = load {ty}, ptr %r{reg}", i + 3).unwrap();
            }
            let Step::Binary(op, left, right) = *step else { continue };
            let (l, r) = (operand(left), operand(right));
            if lane == 9 && matches!(op, "fadd" | "fsub") {
                // Match machine::emit_with_proof on Xtensa. No implicit FMA.
                writeln!(out, "  %cw_l_{pc}_{i} = call float @llvm.arithmetic.fence.f32(float {l})
  %cw_r_{pc}_{i} = call float @llvm.arithmetic.fence.f32(float {r})
  %cw_{pc}_{} = {op} float %cw_l_{pc}_{i}, %cw_r_{pc}_{i}", i + 3).unwrap();
            } else {
                writeln!(out, "  %cw_{pc}_{} = {op} {ty} {l}, {r}", i + 3).unwrap();
            }
        }
        writeln!(out, "  store {ty} %cw_{pc}_{}, ptr %r{acc}
  store i1 true, ptr %dirty_{acc}
  %cw_next_{pc} = getelementptr i8, ptr %cw_addr_{pc}, i32 {row}
  store ptr %cw_next_{pc}, ptr %cw_row_{pc}
  %cw_dec_{pc} = sub i32 %cw_n_{pc}, 1
  store i32 %cw_dec_{pc}, ptr %cw_left_{pc}
  %cw_count_{pc} = load i32, ptr %pending
  %cw_charge_{pc} = add i32 %cw_count_{pc}, {}
  store i32 %cw_charge_{pc}, ptr %pending
  br label %pc_{}
cw_normal_{pc}:
  store i32 -1, ptr %cw_left_{pc}", self.arithmetic.len() + 2, self.cost, pc - 1).unwrap();
    }
}
