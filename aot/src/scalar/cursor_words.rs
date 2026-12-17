// SilicTS closed i32/u32 table reductions. Project license not selected.
use super::{verified_kind, Analysis, BTreeMap, Function, Kind, NativeUses, Operation};
use std::fmt::Write;

pub(super) struct Window {
    flags: u32,
    scratch: u64,
    acc: usize,
    arithmetic: Vec<(&'static str, usize, usize)>,
    cost: usize,
}

pub(super) fn plan(
    f: &Function, analysis: &Analysis, sites: &[Option<usize>], enabled: bool,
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
        if let Some(window) = prove(f, analysis, sites, live.as_ref().unwrap(), block.pc) {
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
fn prove(f: &Function, a: &Analysis, sites: &[Option<usize>], live: &NativeUses, pc: usize) -> Option<Window> {
    use Operation::{Branch, Jump, Poll, Value as V};
    let op = |i: usize| f.blocks.get(i).map(|block| block.operation);
    let V { opcode: 55, a: cursor, b: 173, .. } = op(pc - 2)? else { return None };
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
        || (pc - 1..exit).any(|i| f.releases_at(i).next().is_some()) { return None; }
    for block in &f.blocks {
        if let Jump { target } | Branch { when_false: target, .. } = block.operation {
            if (pc - 1..exit).contains(&target) && ![pc + 2, exit - 1].contains(&block.pc) {
                return None;
            }
        }
    }

    // SSA inputs 0,1 are projected words, 2 is the sole loop-carried
    // accumulator. Keep exact evaluation order and integer wraparound.
    let mut values = BTreeMap::from([(first, Some(0)), (flag, None)]);
    let mut at = pc + 4;
    if pair {
        let V { opcode: 55, a: second, b: 217, c } = op(at)? else { return None };
        if c != window || second == cursor { return None; }
        values.insert(second, Some(1));
        at += 1;
    }
    let mut arithmetic = Vec::new();
    let mut accumulator = None;
    let mut lane = None;
    while at < exit - 1 {
        let V { opcode, a: dest, b, c } = op(at)? else { return None };
        if dest == cursor || dest < f.arity { return None; }
        let mut read = |r: usize| -> Option<usize> {
            if let Some(v) = values.get(&r) { return *v; }
            // The ordinary native operation reads this very register.
            // A managed-only read does not prove the native copy is live.
            if !a.pure[at] || r == cursor || *accumulator.get_or_insert(r) != r { return None; }
            Some(2)
        };
        let result = match opcode {
            3 if c == 0 => read(b)?,
            60 => {
                let (kind, operation, right) = crate::primitive::decode(c);
                if !matches!(kind, 5 | 6) || *lane.get_or_insert(kind) != kind { return None; }
                let instr = match operation {
                    1 => "add", 2 => "sub", 3 => "mul", 7 => "and", 8 => "or", 9 => "xor",
                    _ => return None,
                };
                arithmetic.push((instr, read(b)?, read(right)?));
                arithmetic.len() + 2
            }
            _ => return None,
        };
        values.insert(dest, Some(result));
        at += 1;
    }
    let acc = accumulator?;
    let kind = lane?;
    let expected = Kind::Primitive(kind);
    if arithmetic.is_empty() || a.kinds[acc] != expected || verified_kind(f, acc) != Some(expected)
        || !matches!(op(exit - 2)?, V { a, .. } if a == acc) || !a.pure[exit - 2]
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
            if count == 7 { return None; }
            scratch = (scratch << 8) | r as u64;
            count += 1;
        }
    }
    let flags = cursor as u32 | ((kind as u32) << 8) | ((pair as u32) << 16);
    Some(Window { flags, scratch: (scratch << 8) | count, acc, arithmetic, cost: exit - pc - 1 })
}

impl Window {
    pub(super) fn entry(&self, out: &mut String, pc: usize) {
        writeln!(out, "  %cw_left_{pc} = alloca i32
  %cw_row_{pc} = alloca ptr
  store i32 0, ptr %cw_left_{pc}").unwrap();
    }

    // Once acquired, the poll is the only possible interruption. Skip
    // materializing the accumulator for a managed step until exhaustion.
    pub(super) fn resume(&self, out: &mut String, pc: usize) {
        writeln!(out, "  %cw_remaining_{pc} = load i32, ptr %cw_left_{pc}
  %cw_empty_{pc} = icmp eq i32 %cw_remaining_{pc}, 0
  br i1 %cw_empty_{pc}, label %cw_acquire_{pc}, label %cw_step_{pc}
cw_acquire_{pc}:").unwrap();
    }

    pub(super) fn emit(&self, out: &mut String, pc: usize, hint: usize) {
        let acc = self.acc;
        writeln!(out, "  %cw_ptr_{pc} = call ptr @uvm_aot_cursor_words(ptr %ctx, i32 {}, i64 {}, ptr %cw_left_{pc})
  %cw_ready_{pc} = icmp ne ptr %cw_ptr_{pc}, null
  store ptr %cw_ptr_{pc}, ptr %cw_row_{pc}
  br i1 %cw_ready_{pc}, label %cw_step_{pc}, label %cw_normal_{pc}
cw_step_{pc}:
  %cw_n_{pc} = load i32, ptr %cw_left_{pc}
  %cw_addr_{pc} = load ptr, ptr %cw_row_{pc}
  %cw_{pc}_0 = load i32, ptr %cw_addr_{pc}, align 4, !noalias !2", self.flags | hint as u32, self.scratch).unwrap();
        if self.flags & (1 << 16) != 0 {
            writeln!(out, "  %cw_second_{pc} = getelementptr i32, ptr %cw_addr_{pc}, i32 1
  %cw_{pc}_1 = load i32, ptr %cw_second_{pc}, align 4, !noalias !2").unwrap();
        }
        writeln!(out, "  %cw_{pc}_2 = load i32, ptr %r{acc}").unwrap();
        for (i, (op, l, r)) in self.arithmetic.iter().enumerate() {
            writeln!(out, "  %cw_{pc}_{} = {op} i32 %cw_{pc}_{l}, %cw_{pc}_{r}", i + 3).unwrap();
        }
        writeln!(out, "  store i32 %cw_{pc}_{}, ptr %r{acc}
  store i1 true, ptr %dirty_{acc}
  %cw_next_{pc} = getelementptr i8, ptr %cw_addr_{pc}, i32 16
  store ptr %cw_next_{pc}, ptr %cw_row_{pc}
  %cw_dec_{pc} = sub i32 %cw_n_{pc}, 1
  store i32 %cw_dec_{pc}, ptr %cw_left_{pc}
  %cw_count_{pc} = load i32, ptr %pending
  %cw_charge_{pc} = add i32 %cw_count_{pc}, {}
  store i32 %cw_charge_{pc}, ptr %pending
  br label %pc_{}
cw_normal_{pc}:", self.arithmetic.len() + 2, self.cost, pc - 1).unwrap();
    }
}
