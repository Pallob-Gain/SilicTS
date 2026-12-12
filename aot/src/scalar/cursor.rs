// SilicTS numeric table cursor projections. Project license not selected.
use super::{Analysis, BTreeMap, Function, Kind, NativeUses, Operation};
use std::fmt::Write;

// Native projection of one successful step, never the whole loop. The
// checked body is still reachable for arbitrary keys, exhausted cursors,
// mixed values and charged temporaries. Each step observes current storage.
pub(super) struct Projection {
    slots: u32,
    scratch: u64,
    arithmetic: Vec<(&'static str, usize, Option<usize>)>,
    result: usize,
    end: usize,
    cost: usize,
}

pub(super) fn plan(
    f: &Function, analysis: &Analysis, sites: &[Option<usize>], enabled: bool,
) -> BTreeMap<usize, Projection> {
    let mut steps = BTreeMap::new();
    if !enabled || f.is_async || f.is_generator || analysis.suspends || !f.handlers.is_empty()
        || f.verified_tags.is_empty() || f.blocks.iter().any(|b| b.catch.is_some()) {
        return steps;
    }
    let mut live = None;
    for block in &f.blocks {
        if !matches!(block.operation, Operation::Value { opcode: 55, b: 214 | 216, .. }) { continue; }
        if live.is_none() {
            live = NativeUses::all(f);
            if live.is_none() { return steps; }
        }
        if let Some(step) = prove(f, analysis, sites, live.as_ref().unwrap(), block.pc) {
            steps.insert(block.pc, step);
            if steps.len() == 8 { break; }
        }
    }
    steps
}

fn prove(f: &Function, analysis: &Analysis, sites: &[Option<usize>], live: &NativeUses, pc: usize) -> Option<Projection> {
    use Operation::{Branch, Value as V};
    let op = |i: usize| f.blocks.get(i).map(|block| block.operation);
    let V { a: first, b, c: window, .. } = op(pc)? else { return None };
    let source = window & 0xffff;
    let pair = b == 216;
    if window >> 16 != 1 || analysis.pure[pc] { return None; }

    // Register -> SSA value. Slots 0/1 are the projections and 2 is
    // the sole external arithmetic input. None is a dead branch flag.
    let mut values = BTreeMap::from([(first, Some(0))]);
    let mut input = None;
    let mut arithmetic = Vec::new();
    let mut at = pc + 1;
    let mut skipped = 0..0;
    if let Some(V { opcode: 55, a: done, b: 215, c }) = op(at) {
        if c != window { return None; }
        values.insert(done, None);
        at += 1;
        // A local 'const step = it.next()' can leave the now-private
        // binding's copy, then a truthiness check for the optional done
        // property. CURSOR_DONE always produces a Bool. Only bypass the
        // exact projection, and include both slots in the liveness proof.
        if let Some(V { opcode: 3, a, b, c: 0 }) = op(at) {
            if b != done { return None; }
            values.insert(a, None);
            at += 1;
        }
        let mut flag = done;
        if let Some(V { opcode: 55, a, b: 32, c }) = op(at) {
            if c != ((1 << 16) | done) { return None; }
            values.insert(a, None);
            flag = a;
            at += 1;
        }
        if !matches!(op(at)?, Branch { register, when_false }
            if register == flag && when_false == at + 2) { return None; }
        at += 2;
        skipped = at - 1..at;
        if pair {
            let V { opcode: 55, a, b: 217, c } = op(at)? else { return None };
            if c != window { return None; }
            values.insert(a, Some(1));
            at += 1;
        }
    } else if pair {
        return None;
    } else if let Some(V { opcode: 68, a: flag, b, c: 48 }) = op(at + 1) {
        // A Number is never nullish. Leave the default arm and its
        // side effects to the normal path on a nonnumeric projection.
        let V { opcode: 3, a, b: copied, c: 0 } = op(at)? else { return None };
        let Branch { register, when_false } = op(at + 2)? else { return None };
        if copied != first || b != first || register != flag || !(at + 3..=at + 8).contains(&when_false) {
            return None;
        }
        values.insert(a, Some(0));
        values.insert(flag, None);
        skipped = at + 3..when_false;
        at = when_false;
    }
    if (pc + 1..at).any(|i| !skipped.contains(&i) && !analysis.dirty_at[i].is_empty()) { return None; }
    // Symbolically follow copies and exact Number arithmetic. Keep
    // operation order and operand order, even for commutative operations.
    let read = |r, values: &BTreeMap<usize, Option<usize>>, input: &mut Option<usize>| {
        if let Some(v) = values.get(&r) { return *v; }
        (*input.get_or_insert(r) == r).then_some(2)
    };
    while at < pc + 20 {
        let Some(V { opcode, a, b, c }) = op(at) else { break };
        if analysis.pure[at] { break; }
        let value = match opcode {
            3 if c == 0 => read(b, &values, &mut input)?,
            4..=8 => {
                let left = read(b, &values, &mut input)?;
                let right = read(c, &values, &mut input)?;
                let op = ["fadd", "fsub", "fmul", "fdiv", "frem"][(opcode - 4) as usize];
                arithmetic.push((op, left, Some(right)));
                arithmetic.len() + 2
            }
            13 if c == 0 => {
                arithmetic.push(("fneg", read(b, &values, &mut input)?, None));
                arithmetic.len() + 2
            }
            _ => break,
        };
        if !analysis.dirty_at[at].is_empty() { return None; }
        values.insert(a, Some(value));
        at += 1;
        // End the expression at the assignment. Later observers (a
        // comparison, a mutation, or the next statement) use the new slot.
        if Some(a) == input && value >= 3 { break; }
    }
    let input = input?;
    if arithmetic.is_empty() || values.contains_key(&source) || values.len() > 8
        || analysis.kinds[input] != Kind::Dynamic || input == source { return None; }
    let start = analysis.groups.binary_search_by_key(&pc, |g| g.0).ok()?;
    let end = analysis.groups.binary_search_by_key(&at, |g| g.0).ok()?;
    // Only releases on the actual numeric path matter. In particular,
    // the cursor exit can drop an alias still used by the loop body.
    if sites[start + 1..end].iter().any(Option::is_some)
        || (pc + 1..at).any(|i| !skipped.contains(&i) && f.releases_at(i).next().is_some()) { return None; }
    let mut scratch = 0u64;
    let mut output = None;
    for (&reg, value) in &values {
        if reg < f.arity { return None; }
        if live.needs(at, reg) {
            if output.is_some() || analysis.kinds[reg] != Kind::Dynamic { return None; }
            output = Some((reg, (*value)?));
        } else {
            scratch = (scratch << 8) | reg as u64;
        }
    }
    let (slot, result) = output?;
    if result < 3 { return None; }
    // The low byte of scratch is its length, followed by at most 7
    // one-byte register numbers. NativeUses::all limits frames to 256.
    scratch = (scratch << 8) | (values.len() - 1) as u64;
    let slots = (source | (input << 8) | (slot << 16) | ((pair as usize) << 24)) as u32;
    Some(Projection { slots, scratch, arithmetic, result, end: at, cost: at - pc - skipped.len() })
}

impl Projection {
    pub(super) fn emit(&self, out: &mut String, pc: usize) {
        writeln!(out, "  %acc_{pc} = call ptr @uvm_aot_cursor_numbers(ptr %ctx, i32 {}, i64 {}, ptr %cursor_data)
  %projected_{pc} = icmp ne ptr %acc_{pc}, null
  br i1 %projected_{pc}, label %numeric_step_{pc}, label %ordinary_step_{pc}
numeric_step_{pc}:", self.slots, self.scratch).unwrap();
        for i in 0..3 {
            writeln!(out, "  %item_addr_{pc}_{i} = getelementptr double, ptr %cursor_data, i32 {i}
  %item_{pc}_{i} = load double, ptr %item_addr_{pc}_{i}, align 8").unwrap();
        }
        for (i, (op, l, r)) in self.arithmetic.iter().enumerate() {
            write!(out, "  %item_{pc}_{} = {op} double %item_{pc}_{l}", i + 3).unwrap();
            if let Some(r) = r { write!(out, ", %item_{pc}_{r}").unwrap(); }
            out.push('\n');
        }
        writeln!(out, "  store double %item_{pc}_{}, ptr %acc_{pc}, align 4
  %cursor_prev_{pc} = load i32, ptr %pending
  %cursor_cost_{pc} = add i32 %cursor_prev_{pc}, {}
  store i32 %cursor_cost_{pc}, ptr %pending
  br label %pc_{}
ordinary_step_{pc}:", self.result, self.cost, self.end).unwrap();
    }
}
