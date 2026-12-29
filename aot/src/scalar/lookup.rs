// SilicTS native numeric collection keys. Project license not selected.
use super::{verified_kind, writes, Analysis, BTreeMap, Constant, Function, Kind, Operation, Program};
use std::fmt::Write;

/// Argument temporaries of keyed operations and character reads. Every read of such a slot must
/// follow its own copy in the same straight-line window, so no other edge,
/// including the exceptional edge of the operation, can observe the slot.
/// Several operations may use one slot this way.
fn temporaries(f: &Function) -> Vec<bool> {
    let mut reads = vec![0usize; f.registers];
    let mut defs = vec![0usize; f.registers];
    let mut paired = vec![0usize; f.registers];
    let mut target = vec![false; f.blocks.len()];
    let mut caught = vec![false; f.registers];
    for block in &f.blocks {
        match block.operation {
            Operation::Branch { when_false: to, .. } | Operation::Jump { target: to } => target[to] = true,
            _ => {}
        }
        if let Some(catch) = block.catch {
            target[catch.block] = true;
            caught[catch.register] = true;
        }
        for reg in writes(block.operation).into_iter().flatten() { defs[reg] += 1; }
        crate::values::reads(block.operation, |reg| reads[reg] += 1);
    }
    for block in &f.blocks {
        let Operation::Value { opcode: 55, b: 66 | 161..=164 | 168..=170, c, .. } = block.operation else { continue };
        let (first, count, pc) = (c & 0xffff, c >> 16, block.pc);
        if pc < count || first + count > f.registers || target[pc + 1 - count..=pc].contains(&true) { continue; }
        for at in 1..count {
            let slot = first + at;
            if writes(f.blocks[pc - count + at].operation)[0] == Some(slot) { paired[slot] += 1; }
        }
    }
    (0..f.registers).map(|r| r >= f.arity && !caught[r] && reads[r] > 0
        && paired[r] == reads[r] && paired[r] == defs[r]).collect()
}

/// Only suppress a spill for an isolated argument temporary. A numeric
/// variable with other consumers can still require its frame copy on a
/// later edge, including the exceptional edge of this very lookup.
pub(super) fn plan(
    function: &Function,
    analysis: &Analysis,
    fixed: bool,
    produces_index: impl Fn(usize, u8, usize, usize) -> bool,
) -> BTreeMap<usize, usize> {
    let mut keys = BTreeMap::new();
    if !fixed || function.is_generator
        || function.verified_tags.is_empty()
    {
        return keys;
    }
    for block in function.blocks.iter().skip(1) {
        let pc = block.pc;
        let Operation::Value { opcode: 55, a, b: selector @ (161 | 163 | 169), c } = block.operation
        else { continue };
        let key = (c & 0xffff) + 1;
        if c >> 16 != 2 || key >= analysis.kinds.len() { continue; }
        let kind = analysis.kinds[key];
        let exact = match verified_kind(function, key) {
            Some(Kind::Number) => kind.numeric(),
            Some(rep @ Kind::Primitive(1..=6 | 9)) => function.bindings.machine_numbers && kind == rep,
            _ => false,
        };
        if produces_index(pc, 55, a, selector) && key >= function.arity
            && exact
            && analysis.pure[pc - 1] && writes(function.blocks[pc - 1].operation)[0] == Some(key)
            && analysis.dirty_at[pc].contains(&key)
        {
            keys.insert(pc, key);
        }
    }
    if keys.is_empty() {
        return keys;
    }
    let temporary = temporaries(function);
    keys.retain(|_, key| temporary[*key]);
    keys
}

/// Indices of character reads that nothing but the read consumes. The direct
/// path uses the native local and only the checked one writes the frame.
pub(super) fn unit_indices(function: &Function, analysis: &Analysis) -> BTreeMap<usize, usize> {
    let mut indices = BTreeMap::new();
    if function.is_generator { return indices; }
    for block in function.blocks.iter().skip(1) {
        let Some(super::strings::Read::Unit { index, .. }) = super::strings::read(function, block.operation) else { continue };
        if index >= function.arity && analysis.kinds[index] == Kind::Primitive(6)
            && analysis.pure[block.pc - 1] && writes(function.blocks[block.pc - 1].operation)[0] == Some(index)
            && analysis.dirty_at[block.pc].contains(&index)
        {
            indices.insert(block.pc, index);
        }
    }
    if !indices.is_empty() {
        let temporary = temporaries(function);
        indices.retain(|_, index| temporary[*index]);
    }
    indices
}

/// The capacity hint of an insertion. Native code has the limit of the loop
/// in a local, also where the frame has no value for the runtime to read. No
/// table needs more than 16 bits for its first step.
pub(super) fn capacity(out: &mut String, program: &Program, function: &Function, analysis: &Analysis, pc: usize) -> String {
    let Some(hint) = crate::table_capacity::hint(program, function, pc) else { return "0".into() };
    let Some(reg) = hint.limit.filter(|&reg| matches!(analysis.kinds[reg], Kind::Primitive(5 | 6))) else {
        return hint.general.to_string();
    };
    writeln!(out, "  %limit_{pc} = load i32, ptr %r{reg}
  %small_{pc} = icmp ult i32 %limit_{pc}, {max}
  %hint_{pc} = select i1 %small_{pc}, i32 %limit_{pc}, i32 {max}", max = u16::MAX).unwrap();
    format!("%hint_{pc}")
}

/// A verified argument copy that only the immediately following mutation
/// can observe. Keep the original receiver, charge, poll and failure PC.
/// The second argument of Map.set must meet the same proof as its key.
pub(super) struct Insert {
    key: usize,
    map: bool,
}

impl Insert {
    pub(super) fn argument(&self, r: usize) -> bool {
        r == self.key || (self.map && r == self.key + 1)
    }

    pub(super) fn emit(&self, out: &mut String, pc: usize, slot: usize, source: usize, hint: &str,
        run: Option<&super::insert_run::Run>,
    ) {
        let key = self.key;
        if run.is_some() {
            writeln!(out, "  %filled_already_{pc} = load i1, ptr %filled_{pc}
  br i1 %filled_already_{pc}, label %filled_pass_{pc}, label %filled_insert_{pc}
filled_insert_{pc}:").unwrap();
        }
        let result = if run.is_some() { "written" } else { "value" };
        writeln!(out, "  %insert_key_{pc} = load i32, ptr %r{key}").unwrap();
        if self.map {
            writeln!(out, "  %insert_item_{pc} = load i32, ptr %r{}", key + 1).unwrap();
            writeln!(out, "  %{result}_{pc} = call i32 @uvm_aot_map_set_i32(ptr %ctx, i32 {slot}, i32 {source}, i32 %insert_key_{pc}, i32 %insert_item_{pc}, i32 {hint})").unwrap();
        } else {
            writeln!(out, "  %{result}_{pc} = call i32 @uvm_aot_set_add_i32(ptr %ctx, i32 {slot}, i32 {source}, i32 %insert_key_{pc}, i32 {hint})").unwrap();
        }
        if let Some(&super::insert_run::Run { bound, owners, stride, .. }) = run {
            use super::insert_run::{MAX_ROWS, MIN_ROWS};
            let span = MAX_ROWS - MIN_ROWS;
            writeln!(out, "  %filled_ok_{pc} = icmp eq i32 %written_{pc}, 0
  %filled_initial_{pc} = icmp eq i32 %insert_key_{pc}, 0
  %filled_probe_{pc} = and i1 %filled_ok_{pc}, %filled_initial_{pc}
  br i1 %filled_probe_{pc}, label %filled_check_{pc}, label %filled_result_{pc}
filled_check_{pc}:
  %filled_count_{pc} = load i32, ptr %r{bound}
  %filled_size_{pc} = sub i32 %filled_count_{pc}, {MIN_ROWS}
  %filled_range_{pc} = icmp ule i32 %filled_size_{pc}, {span}
  br i1 %filled_range_{pc}, label %filled_try_{pc}, label %filled_pass_{pc}
filled_try_{pc}:
  %filled_status_{pc} = call i32 @uvm_aot_private_i32_run(ptr %ctx, i32 {owners}, i32 %filled_count_{pc}, i32 {stride})
  %filled_valid_{pc} = icmp ne i32 %filled_status_{pc}, 0
  store i1 %filled_valid_{pc}, ptr %filled_{pc}
  br label %filled_pass_{pc}
filled_pass_{pc}:
  br label %filled_result_{pc}
filled_result_{pc}:
  %value_{pc} = phi i32 [ %written_{pc}, %filled_insert_{pc} ], [ 0, %filled_pass_{pc} ]").unwrap();
        }
    }
}

pub(super) fn insertions(f: &Function, a: &Analysis, fixed: bool) -> BTreeMap<usize, Insert> {
    let mut sites = BTreeMap::new();
    if !fixed || !f.bindings.machine_numbers || f.verified_tags.is_empty()
        || f.is_generator
        || !f.blocks.iter().any(|b| matches!(b.operation, Operation::Value { opcode: 55, b: 162 | 168, .. }))
    {
        return sites;
    }
    let temporary = temporaries(f);
    for block in &f.blocks {
        let pc = block.pc;
        let Operation::Value { opcode: 55, b: op @ (162 | 168), c, .. } = block.operation
            else { continue };
        let words = if op == 162 { 2 } else { 1 };
        let key = (c & 0xffff) + 1;
        if c >> 16 != words + 1 || pc < words || key < f.arity || key + words > f.registers { continue; }
        if (0..words).all(|offset| {
            let i = pc - words + offset;
            let r = key + offset;
            temporary[r] && verified_kind(f, r) == Some(Kind::Primitive(6))
                && a.kinds[r] == Kind::Primitive(6) && a.pure[i] && a.dirty_at[pc].contains(&r)
                && writes(f.blocks[i].operation)[0] == Some(r)
        }) {
            sites.insert(pc, Insert { key, map: op == 162 });
        }
    }
    sites
}

/// Only borrow a table in a single-entry, non-suspending counted loop.
/// Its first lookup performs the ordinary checked operation and establishes
/// an uncharged scalar destination. No caller-supplied type or name is used
/// as evidence that the runtime table has a dense numeric representation.
#[derive(Default)]
pub(super) struct Dense {
    sites: BTreeMap<usize, usize>,
    exits: BTreeMap<usize, usize>,
    integers: BTreeMap<usize, usize>,
}

impl Dense {
    pub(super) fn plan(
        p: &Program, f: &Function, analysis: &Analysis, keys: &BTreeMap<usize, usize>,
    ) -> Self {
        let mut plan = Self::default();
        if keys.is_empty() { return plan; }
        // Limit both host proof work and the number of live native windows.
        for (&pc, &key) in keys.iter().take(f.share(8)) {
            if let Some(exit) = prove(p, f, analysis, pc, key) {
                plan.sites.insert(pc, exit);
                plan.exits.insert(exit, pc);
                if matches!(analysis.kinds[key], Kind::Primitive(5 | 6)) { plan.integers.insert(pc, key); }
            }
        }
        plan
    }

    pub(super) fn can_bypass(&self, pc: usize) -> bool {
        self.sites.contains_key(&pc)
    }

    /// The key slot of a lookup that reads its actual integer key each time.
    /// Binary64 keys follow a private position instead.
    pub(super) fn counted_key(&self, pc: usize) -> Option<usize> {
        self.integers.get(&pc).copied()
    }

    /// This copy only supplies the receiver of a pinned lookup.
    pub(super) fn receiver_copy(&self, pc: usize) -> bool {
        self.sites.contains_key(&(pc + 2))
    }

    pub(super) fn entry(&self, out: &mut String) {
        for pc in self.sites.keys() {
            writeln!(out, "  %shape_{pc} = alloca [2 x i32], align 4
  %dense_len_{pc} = alloca i32
  %dense_pos_{pc} = alloca i32
  %dense_data_{pc} = alloca ptr
  store i32 -2, ptr %dense_len_{pc}").unwrap();
        }
    }

    pub(super) fn reset(&self, out: &mut String, start: usize) {
        if let Some(pc) = self.exits.get(&start) {
            writeln!(out, "  store i32 -2, ptr %dense_len_{pc}").unwrap();
        }
    }

    pub(super) fn reuse_receiver(&self, out: &mut String, pc: usize, next: &str) {
        let site = pc + 2;
        if self.sites.contains_key(&site) {
            // The source and this checked argument root are unchanged for
            // every back edge. The first iteration retains the staged root.
            writeln!(out, "  %staged_extent_{pc} = load i32, ptr %dense_len_{site}
  %needs_receiver_{pc} = icmp eq i32 %staged_extent_{pc}, -2
  br i1 %needs_receiver_{pc}, label %copy_receiver_{pc}, label %{next}
copy_receiver_{pc}:").unwrap();
        }
    }
}

fn prove(p: &Program, f: &Function, analysis: &Analysis, pc: usize, key: usize) -> Option<usize> {
    use Operation::{Branch, Jump, Value as V};
    let code = &f.blocks;
    let op = |i: usize| code[i].operation;
    let V { opcode: 55, a: dst, b: selector, .. } = op(pc) else { return None };
    let V { opcode: 3, a, b: counter, c: 0 } = op(pc - 1) else { return None };
    let V { opcode: 3, a: receiver, b: source, c: 0 } = op(pc.checked_sub(2)?) else { return None };
    let lane = match verified_kind(f, counter)? {
        Kind::Number if analysis.kinds[key].numeric() => 0,
        Kind::Primitive(k @ (5 | 6)) if f.bindings.machine_numbers &&
            analysis.kinds[key] == Kind::Primitive(k) => k,
        _ => return None,
    };
    if a != key || receiver + 1 != key || counter == receiver || source == receiver
        || dst < f.arity || [source, receiver, counter].contains(&dst) { return None; }
    let end = code.iter().skip(pc + 1).take(64)
        .find(|b| matches!(b.operation, Jump { target } if target <= pc))?.pc;
    let Jump { target: start } = op(end) else { return None };
    if start < 2 || start >= pc - 2 || end < pc + 7 || end - start > 96
        || !matches!(op(start), Operation::Poll) { return None; }
    let exit = end + 1;
    if analysis.groups.binary_search_by_key(&exit, |g| g.0).is_err() { return None; }
    // Exactly one lookup at 0, 1, ... per pass, with no skipped iteration.
    let V { opcode: 0, a: init, b: zero, .. } = op(start - 2) else { return None };
    let V { opcode: 3, a: tmp, b, c: 0 } = op(end - 4) else { return None };
    let V { opcode: 0, a: step, b: one, .. } = op(end - 3) else { return None };
    let next = match op(end - 2) {
        V { opcode: 4, a, b, c } if lane == 0 && b == tmp && c == step => a,
        V { opcode: 60, a, b, c } if f.bindings.machine_numbers && b == tmp &&
            crate::primitive::decode(c) == (lane, 1, step) => a,
        _ => return None,
    };
    let exact = |constant, bits| {
        if lane == 0 { p.constants.get(constant) == Some(&Constant::Number(bits as f64)) }
        else { p.constants.get(constant) == Some(&Constant::Primitive { kind: lane, bits }) }
    };
    if op(start - 1) != (V { opcode: 3, a: counter, b: init, c: 0 })
        || !exact(zero, 0) || !exact(one, 1) || b != counter || step == tmp
        || op(end - 1) != (V { opcode: 3, a: counter, b: next, c: 0 })
    { return None; }
    // The raw result has no managed consumers. Retaining the first checked
    // number/bool in its slot preserves both lifetime and logical storage.
    if selector == 161 {
        if !analysis.optional_reads.get(&pc).is_some_and(|read|
            read.source == dst && matches!(read.tag, 1 | 6..=14)) {
            return None;
        }
    } else if analysis.kinds[dst] != Kind::Bool || !analysis.read_checks.contains_key(&(pc + 1))
        || !matches!(op(pc + 2), Branch { register, .. } if register == dst)
    { return None; }
    if f.releases.iter().any(|row| (start..=end).contains(&(row.pc as usize))) { return None; }
    for block in code {
        let at = block.pc;
        let inside = (start..=end).contains(&at);
        if block.catch.is_some_and(|catch| inside || (start - 1..=end).contains(&catch.block)) { return None; }
        if let Jump { target } | Branch { when_false: target, .. } = block.operation {
            if !inside {
                if (start - 1..=end).contains(&target) { return None; }
            } else if at != end && target != exit
                && (target <= at || target > end - 4 || at < pc && target > pc - 2)
            { return None; }
        }
        let mut reads_dst = false;
        f.frame_reads(at, |r| reads_dst |= r == dst);
        if reads_dst && !analysis.pure[at] { return None; }
        if !inside { continue; }
        if at != pc && at != pc - 2 && !analysis.pure[at] { return None; }
        // No calls, callback entry, suspension, or acquisition of a second
        // mutable view while the native table storage is borrowed.
        if matches!(block.operation, Operation::Call { .. } | Operation::Throw { .. }) { return None; }
        for reg in writes(block.operation).into_iter().flatten() {
            if reg == source || reg == receiver && at != pc - 2 || reg == counter && at != end - 1
                || reg == dst && at != pc && at != pc + 1 { return None; }
        }
    }
    // Integer keys always use the actual induction value. If a surrounding
    // loop only repeats this pass, the same checked owner and dense extent
    // remain live until that loop exits. Never reuse the f64 position.
    if lane != 0 {
        if let Some(outer) = enclosing_pass(f, analysis, start, exit, [source, receiver, dst]) {
            return Some(outer);
        }
    }
    Some(exit)
}

/// Accept one outer loop with no effects outside the proven inner pass.
/// Require a single entry, one exit and no additional back edges. This is
/// a storage borrow, so even a last-use move or a release ends the proof.
fn enclosing_pass(
    f: &Function, a: &Analysis, start: usize, exit: usize, pinned: [usize; 3],
) -> Option<usize> {
    use Operation::{Branch, Jump, Poll, Value as V};
    let end = f.blocks.iter().skip(exit).take(12)
        .find(|b| matches!(b.operation, Jump { .. }))?.pc;
    let Jump { target: head } = f.blocks[end].operation else { return None };
    let after = end + 1;
    if head >= start - 2 || start - head > 20 || f.blocks[head].operation != Poll
        || a.groups.binary_search_by_key(&after, |g| g.0).is_err()
        || f.releases.iter().any(|r| (head..=end).contains(&(r.pc as usize)))
    { return None; }
    let mut guard = false;
    for b in &f.blocks {
        let at = b.pc;
        if (start..exit).contains(&at) { continue; }
        if !(head..=end).contains(&at) {
            if b.enters(|to| (head + 1..=end).contains(&to)) { return None; }
            continue;
        }
        if at == head || at == end { continue; }
        if !a.pure[at] || writes(b.operation).into_iter().flatten().any(|r| pinned.contains(&r)) {
            return None;
        }
        match b.operation {
            Branch { when_false, .. } if !guard && at < start - 2 && when_false == after => guard = true,
            V { opcode: 0 | 60, .. } | V { opcode: 3, c: 0, .. } => (),
            _ => return None,
        }
    }
    guard.then_some(after)
}

pub(super) fn emit(
    out: &mut String, pc: usize, dst: usize, selector: usize, key: usize, analysis: &Analysis, tag: u32, dense: &Dense,
) {
    let kind = analysis.kinds[key];
    let name = crate::direct_value_name(selector).unwrap();
    let receiver = key - 1;
    let window = dense.can_bypass(pc);
    if window {
        writeln!(out, "  %extent_{pc} = load i32, ptr %dense_len_{pc}
  %general_{pc} = icmp slt i32 %extent_{pc}, 0
  br i1 %general_{pc}, label %probe_{pc}, label %dense_{pc}
probe_{pc}:
  store i32 {pc}, ptr %position_pc, !alias.scope !2").unwrap();
    }
    let status = if window { "probe_status" } else { "producer" };
    if let Kind::Primitive(repr) = kind {
        let ty = kind.llvm();
        if ty == "i32" {
            writeln!(out, "  %lookup_key_{pc} = load i32, ptr %r{key}").unwrap();
        } else {
            let op = if repr == 9 { "bitcast" } else { "zext" };
            writeln!(out, "  %lookup_raw_{pc} = load {ty}, ptr %r{key}\n  %lookup_key_{pc} = {op} {ty} %lookup_raw_{pc} to i32").unwrap();
        }
        let flags = tag | u32::from(repr) << 16;
        writeln!(out, "  %{status}_{pc} = call i32 @uvm_aot_{name}_word(ptr %ctx, i32 {dst}, i32 {receiver}, i32 %lookup_key_{pc}, i32 {flags}, ptr %produced_bits)").unwrap();
    } else {
        if kind == Kind::UInt32 {
            writeln!(out, "  %lookup_u32_{pc} = load i32, ptr %r{key}\n  %lookup_key_{pc} = uitofp i32 %lookup_u32_{pc} to double").unwrap();
        } else {
            writeln!(out, "  %lookup_key_{pc} = load double, ptr %r{key}").unwrap();
        }
        writeln!(out, "  %{status}_{pc} = call i32 @uvm_aot_{name}_number(ptr %ctx, i32 {dst}, i32 {receiver}, double %lookup_key_{pc}, i32 {tag}, ptr %produced_bits)").unwrap();
    }
    if !window { return; }
    // Zero means a binary64 payload. Compact rows must advertise exactly
    // the output kind requested by the expression's present arm.
    let result = tag & !uvm_runtime::aot::SCALAR_OPTIONAL;
    let stride = stride(selector, result);
    let request = if stride.is_some() { selector | (result as usize) << 16 } else { selector };
    // -2 starts a new loop. -1 permanently declines this pass. Only an
    // actual successful first read can pin storage; traps are never replayed.
    writeln!(out, "  %first_{pc} = icmp eq i32 %extent_{pc}, -2
  %exact_first_{pc} = icmp eq i32 %probe_status_{pc}, 0
  %pin_{pc} = and i1 %first_{pc}, %exact_first_{pc}
  store i32 -1, ptr %dense_len_{pc}
  br i1 %pin_{pc}, label %pin_table_{pc}, label %lookup_done_{pc}
pin_table_{pc}:
  %base_{pc} = call ptr @uvm_aot_dense_window(ptr %ctx, i32 {receiver}, i32 {request}, ptr %shape_{pc})
  %n_{pc} = load i32, ptr %shape_{pc}").unwrap();
    // Check the actual stride once. Binary64 can also use general
    // entries, so freeze the stride only for a fixed primitive lane.
    if let Some(bytes) = stride {
        writeln!(out, "  %layout_{pc} = getelementptr i32, ptr %shape_{pc}, i32 1
  %bytes_{pc} = load i32, ptr %layout_{pc}
  %compact_{pc} = icmp eq i32 %bytes_{pc}, {bytes}
  %bounded_{pc} = select i1 %compact_{pc}, i32 %n_{pc}, i32 -1
  store i32 %bounded_{pc}, ptr %dense_len_{pc}").unwrap();
    } else {
        writeln!(out, "  store i32 %n_{pc}, ptr %dense_len_{pc}").unwrap();
    }
    writeln!(out, "  store ptr %base_{pc}, ptr %dense_data_{pc}
  store i32 1, ptr %dense_pos_{pc}
  br label %lookup_done_{pc}
dense_{pc}:").unwrap();
    // Integer induction may wrap. Read the actual native key every time.
    if matches!(kind, Kind::Primitive(5 | 6)) {
        writeln!(out, "  %pos_{pc} = load i32, ptr %r{key}
  %hit_{pc} = icmp ult i32 %pos_{pc}, %extent_{pc}").unwrap();
    } else {
        writeln!(out, "  %pos_{pc} = load i32, ptr %dense_pos_{pc}
  %hit_{pc} = icmp ult i32 %pos_{pc}, %extent_{pc}
  %step_{pc} = zext i1 %hit_{pc} to i32
  %advance_{pc} = add i32 %pos_{pc}, %step_{pc}
  store i32 %advance_{pc}, ptr %dense_pos_{pc}").unwrap();
    }
    // An admitted window only produces exact hits or optional misses.
    // Publish directly to the native register. Retain the full status
    // path for the first checked lookup and every general fallback.
    let destination = dst & !uvm_runtime::aot::GC_FRESH;
    let next = pc + 1;
    if selector == 161 {
        debug_assert!(analysis.optional_reads.contains_key(&pc));
        writeln!(out, "  br i1 %hit_{pc}, label %dense_number_{pc}, label %dense_miss_{pc}
dense_miss_{pc}:
  store i32 {}, ptr %optional_status
  store i1 false, ptr %dirty_{destination}
  br label %pc_{next}
dense_number_{pc}:", uvm_runtime::aot::SCALAR_NULLISH).unwrap();
        load_row(out, pc, destination, analysis.kinds[destination]);
    } else {
        debug_assert_eq!(analysis.kinds[destination], Kind::Bool);
        writeln!(out, "  store i1 %hit_{pc}, ptr %r{destination}").unwrap();
    }
    writeln!(out, "  store i1 false, ptr %dirty_{destination}
  br label %pc_{next}
lookup_done_{pc}:
  %producer_{pc} = phi i32 [%probe_status_{pc}, %probe_{pc}], [0, %pin_table_{pc}]").unwrap();
}

/// Row size of a table whose value column has exactly this lane. Other
/// binary64 values can also use general entries, which report their own.
fn stride(selector: usize, result: u32) -> Option<u32> {
    match result {
        1..=6 | 9 if selector == 161 => Some(16),
        7 | 8 if selector == 161 => Some(24),
        _ => None,
    }
}

/// Read the value at position `%pos_{pc}`, which is inside the pinned table.
fn load_row(out: &mut String, pc: usize, destination: usize, kind: Kind) {
    let stride = stride(161, kind.tag());
    let bytes = match stride {
        Some(bytes) => bytes.to_string(),
        None => {
            writeln!(out, "  %stride_ptr_{pc} = getelementptr i32, ptr %shape_{pc}, i32 1
  %stride_{pc} = load i32, ptr %stride_ptr_{pc}").unwrap();
            format!("%stride_{pc}")
        }
    };
    writeln!(out, "  %offset_{pc} = mul i32 %pos_{pc}, {bytes}
  %table_data_{pc} = load ptr, ptr %dense_data_{pc}
  %address_{pc} = getelementptr i8, ptr %table_data_{pc}, i32 %offset_{pc}").unwrap();
    if stride == Some(16) {
        writeln!(out, "  %word_{pc} = load i32, ptr %address_{pc}, align 4, !noalias !2
  %payload_{pc} = zext i32 %word_{pc} to i64").unwrap();
    } else {
        writeln!(out, "  %payload_{pc} = load i64, ptr %address_{pc}, align 4, !noalias !2").unwrap();
    }
    super::store_bits(out, destination, kind, &format!("%payload_{pc}"), &format!("dense_result_{pc}"));
    out.push_str("  store i32 0, ptr %optional_status\n");
}

/// A lookup inside a strip. The gate has pinned the table. For a Map read it
/// has also proven that the key is present. No other key can be in the table,
/// so the range test alone answers `has`.
pub(super) fn strip_read(out: &mut String, pc: usize, operation: Operation, key: usize, analysis: &Analysis) {
    let Operation::Value { a: destination, b: selector, .. } = operation else { unreachable!() };
    writeln!(out, "  ; silicts-pc {pc}").unwrap();
    if selector == 161 {
        writeln!(out, "  %pos_{pc} = load i32, ptr %r{key}").unwrap();
        load_row(out, pc, destination, analysis.kinds[destination]);
    } else {
        writeln!(out, "  %pos_{pc} = load i32, ptr %r{key}
  %extent_{pc} = load i32, ptr %dense_len_{pc}
  %hit_{pc} = icmp ult i32 %pos_{pc}, %extent_{pc}
  store i1 %hit_{pc}, ptr %r{destination}").unwrap();
    }
    writeln!(out, "  store i1 false, ptr %dirty_{destination}").unwrap();
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ir::{Block, CatchTarget};

    #[test]
    fn argument_temporaries_reject_every_read_or_write_outside_their_own_window() {
        use Operation::{Branch, Jump, Return, Value};
        let copy = |a, b| Value { opcode: 3, a, b, c: 0 };
        let has = |a| Value { opcode: 55, a, b: 163, c: 2 << 16 | 2 };
        let ops = [
            copy(2, 0), copy(3, 1), has(4),
            Branch { register: 4, when_false: 7 },
            copy(2, 0), copy(3, 1), has(4),
            Return { register: 4 },
        ];
        for case in 0..8 {
            let mut f = Function {
                name: "windows".into(), registers: 6, arity: 2, captures: 0,
                verified_tags: vec![None; 6], suspensions: vec![], releases: vec![],
                bindings: Default::default(), is_async: false, is_generator: false,
                receives_this: false, rest_index: None, handlers: vec![],
                blocks: ops.into_iter().enumerate()
                    .map(|(pc, operation)| Block { pc, operation, catch: None }).collect(),
            };
            match case {
                1 => f.blocks[7].operation = Return { register: 3 },
                2 => f.blocks[4].operation = copy(3, 1),
                3 => f.blocks[5].operation = copy(5, 1),
                4 => f.blocks[3].operation = Branch { register: 4, when_false: 5 },
                5 => f.blocks[3].operation = Jump { target: 6 },
                6 => f.blocks[2].catch = Some(CatchTarget { block: 7, register: 3 }),
                7 => f.blocks[2].catch = Some(CatchTarget { block: 6, register: 5 }),
                _ => {}
            }
            // Two operations may share one key slot. The receiver slot is
            // not an argument temporary and always keeps its own rules.
            assert_eq!(temporaries(&f), [false, false, false, case == 0, false, false], "{case}");
        }
    }
}
