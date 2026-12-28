// SilicTS release planning for expanded methods, build host only. Project license not selected.
use super::liveness::{definitions, difference, through, union, Proof, EMPTY};
use super::Rep;
use crate::{set_bit, successors, writes, Function, Instruction, Registers, Value};

// What a reference register can hold at one point. A register number means
// that another register holds the same value. INSIDE marks a value loaded
// from the object in that register. HELD marks the table of an iterator, which
// no store can take from it.
/// Nothing that a release could free.
const ABSENT: u16 = 0xfffc;
/// The value of an input slot that is never written, in a register which the
/// slot outlives.
const KEPT: u16 = 0xfffd;
/// Loaded from a kept object, with no store since then.
const ROOTED: u16 = 0xfffe;
/// Possibly the last reference to the value.
const OWNER: u16 = 0xffff;
const INSIDE: u16 = 0x100;
const HELD: u16 = 0x200;

fn has(mask: &Registers, r: usize) -> bool {
    mask[r / 64] & (1 << (r % 64)) != 0
}

fn join(left: u16, right: u16) -> u16 {
    match (left, right) {
        _ if left == right => left,
        (ABSENT, other) | (other, ABSENT) => other,
        (KEPT, ROOTED) | (ROOTED, KEPT) => ROOTED,
        _ => OWNER,
    }
}

/// What holds for register `r` on two paths that meet. Each path can name
/// another copy of the same value.
fn meet(left: &[u16], right: &[u16], r: usize) -> u16 {
    let (a, b) = (left[r], right[r]);
    let kind = a & !255;
    if a == b || a >= ABSENT || b >= ABSENT || kind != b & !255 {
        return join(a, b);
    }
    let copies = |state: &[u16], first: u16| {
        let mut found = vec![first & 255];
        while let Some(&next) = state.get(usize::from(*found.last().unwrap())) {
            if next >= INSIDE || found.contains(&next) {
                break;
            }
            found.push(next);
        }
        found
    };
    let other = copies(right, b);
    copies(left, a)
        .into_iter()
        .find(|copy| other.contains(copy))
        .map_or(OWNER, |copy| kind | copy)
}

/// The state of a value loaded from an object with the given state.
fn inside(object: u16) -> u16 {
    match object {
        KEPT | ROOTED => ROOTED,
        register if register < INSIDE => INSIDE | register,
        _ => OWNER,
    }
}

/// The value of register `r` goes away. What relied on it keeps the owner of
/// the old value, or becomes a possible owner itself.
fn forget(state: &mut [u16], r: usize) {
    let old = std::mem::replace(&mut state[r], ABSENT);
    let same = if old == ABSENT { OWNER } else { old };
    for slot in state {
        if *slot == r as u16 {
            *slot = same;
        } else if *slot == INSIDE | r as u16 {
            *slot = inside(old);
        } else if *slot == HELD | r as u16 {
            *slot = if old < INSIDE { HELD | old } else { OWNER };
        }
    }
}

/// The register that stands for the value in `r`.
fn root(state: &[u16], mut r: usize) -> usize {
    for _ in 0..state.len() {
        if state[r] >= INSIDE {
            break;
        }
        r = usize::from(state[r]);
    }
    r
}

/// Whether a release of `r` could free something: no register which outlives
/// the instruction and no stored reference is known to keep the value.
fn owed(state: &[u16], mut r: usize, live: &Registers) -> bool {
    for _ in 0..state.len() {
        match state[r] {
            ABSENT | KEPT | ROOTED => return false,
            OWNER => return true,
            next => r = usize::from(next & 255),
        }
        if has(live, r) {
            return false;
        }
    }
    true
}

/// Reference registers that can hold text. Each of them is charged for its
/// bytes, so a copy is no substitute for another.
fn text_registers(f: &Function, references: &Registers) -> Registers {
    let reps = f.register_reps.as_deref().unwrap();
    let mut text = EMPTY;
    for (r, rep) in reps.iter().enumerate() {
        if *rep == Rep::String {
            set_bit(&mut text, r);
        }
    }
    for op in &f.code {
        match op.opcode {
            4 if has(references, op.a) => {
                set_bit(&mut text, op.a);
                set_bit(&mut text, op.b);
                set_bit(&mut text, op.c);
            }
            70 if op.c == 3 => set_bit(&mut text, op.b),
            _ => {}
        }
    }
    loop {
        let before = text;
        for op in f.code.iter().filter(|op| matches!(op.opcode, 3 | 69)) {
            if has(&text, op.a) || has(&text, op.b) {
                set_bit(&mut text, op.a);
                set_bit(&mut text, op.b);
            }
        }
        if text == before {
            return std::array::from_fn(|i| text[i] & references[i]);
        }
    }
}

/// The first operation of each step of a `for-of` over a table. Native code
/// can run these loops without an iterator, but not with a release between
/// the operations of a step.
fn steps(f: &Function) -> Vec<usize> {
    let op = |pc: usize| f.code.get(pc);
    (2..f.code.len())
        .filter(|&pc| {
            let step = &f.code[pc];
            step.opcode == 55
                && matches!(step.b, 214 | 216)
                && op(pc - 2)
                    .is_some_and(|op| op.opcode == 55 && op.b == 173 && step.c == (1 << 16 | op.a))
                && op(pc - 1).is_some_and(|op| op.opcode == 65)
                && op(pc + 1).is_some_and(|op| op.opcode == 55 && op.b == 215 && op.c == step.c)
        })
        .collect()
}

/// Input slots with a reference that no instruction writes.
fn kept_inputs(f: &Function, proof: &Proof) -> Registers {
    let mut written = EMPTY;
    for op in &f.code {
        if let Some(r) = writes(op) {
            set_bit(&mut written, r);
        }
    }
    for handler in &f.handlers {
        set_bit(&mut written, handler.register);
    }
    let mut inputs = proof.before[0];
    for r in 0..f.arity {
        set_bit(&mut inputs, r);
    }
    std::array::from_fn(|i| inputs[i] & proof.references[i] & !written[i])
}

/// The copies of such a slot that can still hold the value when an await or
/// a planned release gives up the slot. Every other copy needs no care, as in
/// a function without an await.
fn outlasting(f: &Function, proof: &Proof, inputs: &Registers, masks: &[Registers]) -> Vec<bool> {
    let mut found = vec![false; f.code.len()];
    let dropped: Vec<Option<Registers>> = (0..f.code.len())
        .map(|pc| {
            let mut dropped = std::array::from_fn(|i| inputs[i] & masks[pc][i]);
            if f.code[pc].opcode == 42 && proof.reachable[pc] {
                let live = through::<false>(f, pc, &proof.before);
                dropped = union(dropped, difference(*inputs, live));
            }
            (dropped != EMPTY).then_some(dropped)
        })
        .collect();
    if dropped.iter().all(Option::is_none) {
        return found;
    }
    for (pc, op) in f.code.iter().enumerate() {
        if !matches!(op.opcode, 3 | 69) || !has(inputs, op.b) || !proof.reachable[pc] {
            continue;
        }
        let mut holders = vec![EMPTY; f.code.len()];
        let mut first = EMPTY;
        set_bit(&mut first, op.a);
        let mut work = vec![(pc + 1, first)];
        while let Some((at, held)) = work.pop() {
            let new = difference(held, holders[at]);
            if new == EMPTY {
                continue;
            }
            holders[at] = union(holders[at], new);
            if dropped[at].is_some_and(|dropped| has(&dropped, op.b)) {
                found[pc] = true;
                break;
            }
            let copy = &f.code[at];
            for (edge, next) in successors(f, at).into_iter().enumerate() {
                let Some(next) = next else { continue };
                let mut after = difference(new, definitions(f, at, edge));
                if edge == 0 && matches!(copy.opcode, 3 | 69) && has(&new, copy.b) {
                    set_bit(&mut after, copy.a);
                }
                work.push((next, after));
            }
        }
    }
    found
}

/// Such slots, and the registers that never hold anything but copies of them.
fn steady(f: &Function, inputs: &Registers) -> Registers {
    let mut steady = [u64::MAX; 4];
    let clear = |mask: &mut Registers, r: usize| mask[r / 64] &= !(1 << (r % 64));
    for r in (0..f.arity).filter(|&r| !has(inputs, r)) {
        clear(&mut steady, r);
    }
    for handler in &f.handlers {
        clear(&mut steady, handler.register);
    }
    loop {
        let before = steady;
        for (pc, op) in f.code.iter().enumerate() {
            if matches!(op.opcode, 3 | 69) && has(&before, op.b) {
                continue;
            }
            for (edge, next) in successors(f, pc).into_iter().enumerate() {
                if next.is_some() {
                    steady = difference(steady, definitions(f, pc, edge));
                }
            }
        }
        if steady == before {
            return steady;
        }
    }
}

/// The instructions whose innermost loop contains no await.
fn quiet(f: &Function, proof: &Proof) -> Vec<bool> {
    let mut loops = std::collections::BTreeMap::new();
    for pc in (0..f.code.len()).filter(|&pc| proof.reachable[pc]) {
        for head in successors(f, pc).into_iter().flatten() {
            if head <= pc {
                loops.insert(head, pc);
            }
        }
    }
    let mut loops: Vec<_> = loops.into_iter().collect();
    loops.sort_by_key(|&(head, end)| std::cmp::Reverse(end - head));
    let mut quiet = vec![false; f.code.len()];
    for (head, end) in loops {
        let waits = f.code[head..=end].iter().any(|op| op.opcode == 42);
        quiet[head..=end].fill(!waits);
    }
    quiet
}

struct Plan<'a> {
    f: &'a Function,
    constants: &'a [Value],
    proof: Proof<'a>,
    text: Registers,
    steps: Vec<usize>,
    inputs: Registers,
    outlasting: Vec<bool>,
    steady: Registers,
    quiet: Vec<bool>,
}

impl Plan<'_> {
    /// Whether the result is a number or another value without storage, also
    /// in a register that holds references elsewhere.
    fn scalar(&self, op: &Instruction) -> bool {
        let rep = match op.opcode {
            // The caller knows the source of a copy.
            3 => return false,
            0 if op.b >= self.constants.len() => return false,
            70 => super::numeric_bytecode::decode(op.c).unwrap_or(Rep::Dyn),
            _ => super::verify::fixed_result(*op, self.constants, &[]),
        };
        !rep.managed() && rep != Rep::String
    }

    /// Property names and other short constants are not worth a release.
    fn long_constant(&self, op: &Instruction) -> bool {
        self.constants
            .get(op.b)
            .is_none_or(|value| match Rep::of(value) {
                Rep::String => value.string_bytes() > 64,
                rep => rep.managed(),
            })
    }

    /// Whether the instruction can allocate, charge text or run other code.
    /// Every operation which is not listed here counts as one that can.
    fn observes(&self, op: &Instruction) -> bool {
        let text = |r: usize| has(&self.text, r);
        if op.opcode == 0 {
            return self.long_constant(op);
        }
        if writes(op).is_some_and(text) {
            return true;
        }
        match op.opcode {
            1 | 3 | 12..=16 | 27 | 30 | 31 | 38 | 60 | 65..=70 | 73 | 81 | 83 | 85 | 86 => false,
            4..=11 => has(&self.proof.references, op.a),
            39 => text(op.b),
            54 => !matches!(op.b, 3..=5 | 7 | 8 | 19 | 30 | 36..=55 | 57..=80),
            // A read or a scalar result. New text was handled above.
            55 => crate::values::needs_storage_budget(op.b),
            74 => text(op.a),
            84 => op.c != 0,
            _ => true,
        }
    }

    /// Whether the instruction can remove a stored reference.
    fn stores(op: &Instruction) -> bool {
        match op.opcode {
            0 | 1 | 3..=17 | 27 | 30 | 31 | 37 | 38 | 54 | 60 | 65..=70 | 72 | 73 | 81 | 83 | 85 | 86 => {
                false
            }
            55 => !matches!(op.b, 0 | 1 | 3 | 5 | 12 | 13 | 18 | 19 | 32..=34 | 37..=44
                | 64..=75 | 77..=79 | 96..=115 | 161 | 163 | 166 | 169 | 172
                | 211 | 212 | 218 | 219),
            74 => op.c >> 16 == 13,
            84 => op.c != 0,
            _ => true,
        }
    }

    /// The registers that the next step of a table loop fills, for a jump back
    /// to such a step. Each value can be text, which is charged there.
    fn next_step(&self, pc: usize) -> Option<Registers> {
        if !matches!(self.f.code[pc].opcode, 14 | 15) {
            return None;
        }
        let step = successors(self.f, pc)
            .into_iter()
            .flatten()
            .map(|poll| poll + 1)
            .find(|step| self.steps.binary_search(step).is_ok())?;
        let mut filled = EMPTY;
        for (at, op) in self.f.code.iter().enumerate().skip(step).take(5) {
            if op.opcode == 55 && matches!(op.b, 214..=217) && op.c == self.f.code[step].c {
                filled = union(filled, definitions(self.f, at, 0));
            }
        }
        for (word, references) in filled.iter_mut().zip(self.proof.references) {
            *word &= references;
        }
        (filled != EMPTY).then_some(filled)
    }

    /// The dead registers to release before the instruction.
    fn dead(&self, pc: usize, state: &[u16]) -> Registers {
        let mut dead = EMPTY;
        let op = &self.f.code[pc];
        let free = matches!(op.opcode, 3 | 69) && state[op.b] == ABSENT;
        // The step itself has to stay whole. What the last pass left goes
        // before the jump back to it.
        let step = self.steps.partition_point(|&step| step <= pc);
        let step = step > 0
            && op.opcode == 55
            && matches!(op.b, 214..=217)
            && op.c == self.f.code[self.steps[step - 1]].c;
        let next = self.next_step(pc);
        if !free && !step && (next.is_some() || self.observes(op)) {
            let live = through::<false>(self.f, pc, &self.proof.before);
            // New text can use the storage of the text it replaces, and a copy
            // or a read needs no storage. A call or a new list cannot use a
            // list that the same register still holds. A loop without an await
            // replaces it in the next pass, so it saves the release.
            let mut reused: Registers =
                std::array::from_fn(|i| definitions(self.f, pc, 0)[i] & self.text[i]);
            let reads = matches!(op.opcode, 0 | 3 | 4 | 17 | 38 | 69 | 73 | 81 | 83 | 85 | 86)
                || op.opcode == 55 && !crate::values::needs_storage_budget(op.b);
            if !reads && !self.quiet[pc] {
                let reps = self.f.register_reps.as_deref().unwrap();
                for r in (0..reps.len()).filter(|&r| reps[r] != Rep::String) {
                    reused[r / 64] &= !(1 << (r % 64));
                }
            }
            let kept = union(self.proof.before[pc], reused);
            // The next step replaces its registers, and a copy of one of them
            // is what the function without the expanded method keeps too.
            let next = next.unwrap_or(EMPTY);
            let replaced =
                |r| (0..state.len()).any(|n| has(&next, n) && root(state, n) == root(state, r));
            for r in 0..state.len() {
                if !has(&kept, r) && !replaced(r) && owed(state, r, &live) {
                    set_bit(&mut dead, r);
                }
            }
        }
        dead
    }

    /// The register of the object that the instruction loads a value from.
    fn object(op: &Instruction) -> Option<usize> {
        match op.opcode {
            38 | 73 | 81 | 83 | 86 => Some(op.b),
            55 if op.b == 1 => Some(op.c & 0xffff),
            _ => None,
        }
    }

    fn define(&self, pc: usize, edge: usize, state: &mut [u16]) {
        let op = &self.f.code[pc];
        let defined = definitions(self.f, pc, edge);
        for r in (0..state.len()).filter(|&r| has(&defined, r)) {
            let copy = matches!(op.opcode, 3 | 69);
            if copy && r == op.b {
                continue;
            }
            // The object itself may be overwritten.
            let own = inside(state[r]);
            forget(state, r);
            if !has(&self.proof.references, r) {
                continue;
            }
            state[r] = match op.opcode {
                _ if edge != 0 => OWNER,
                0 if !self.long_constant(op) => ABSENT,
                _ if writes(op) == Some(r) && self.scalar(op) => ABSENT,
                // Whether the iterator has ended. A buffer store results in
                // the stored number.
                55 if op.b == 215 => ABSENT,
                54 if matches!(op.b, 27 | 37 | 47..=55 | 57) => ABSENT,
                _ if copy && state[op.b] == ABSENT => ABSENT,
                _ if has(&self.text, r) => OWNER,
                1 => ROOTED,
                _ if copy => match state[op.b] {
                    // Another path can bring a new value into the source. The
                    // state of the copy must not depend on which came first.
                    KEPT if self.outlasting[pc]
                        || !has(&self.steady, op.b)
                            && has(&self.proof.before[pc + 1], op.b) =>
                    {
                        op.b as u16
                    }
                    known @ (KEPT | ROOTED) => known,
                    // The copy takes over what is known about a dead source.
                    known if !has(&self.proof.before[pc + 1], op.b) => {
                        state[op.b] = r as u16;
                        known
                    }
                    _ => op.b as u16,
                },
                _ => match Self::object(op) {
                    Some(object) if object == r => own,
                    Some(object) if inside(state[object]) != ROOTED => INSIDE | object as u16,
                    Some(_) => ROOTED,
                    None => OWNER,
                },
            };
            if op.opcode == 55 && op.b == 173 {
                let table = root(state, op.c & 0xffff);
                if table != r && state[table] == OWNER {
                    state[table] = HELD | r as u16;
                }
            }
        }
    }

    /// The registers to release before each instruction. `masks` holds the
    /// releases that are already planned.
    fn solve(&self, masks: &[Registers]) -> Vec<Registers> {
        let (f, width) = (self.f, self.f.registers);
        let mut states = vec![ABSENT; f.code.len() * width];
        for r in 0..width {
            if (r < f.arity || has(&self.proof.before[0], r)) && has(&self.proof.references, r) {
                states[r] = if has(&self.inputs, r) { KEPT } else { OWNER };
            }
        }
        let release = |pc: usize, state: &mut [u16]| {
            for r in (0..width).filter(|&r| has(&masks[pc], r)) {
                // The copies of a slot that is given up hold the value alone.
                if state[r] == KEPT && has(&self.inputs, r) {
                    state[r] = OWNER;
                    for slot in state.iter_mut().filter(|slot| **slot == ROOTED) {
                        *slot = OWNER;
                    }
                }
                forget(state, r);
            }
            let dead = self.dead(pc, state);
            for r in (0..width).filter(|&r| has(&dead, r)) {
                forget(state, r);
            }
            dead
        };
        let mut seen = vec![false; f.code.len()];
        let mut queued = seen.clone();
        let mut work = std::collections::VecDeque::from([0]);
        while let Some(pc) = work.pop_front() {
            queued[pc] = false;
            seen[pc] = true;
            let mut state = states[pc * width..][..width].to_vec();
            release(pc, &mut state);
            let live = through::<false>(f, pc, &self.proof.before);
            let waits = f.code[pc].opcode == 42;
            if waits {
                // A suspended frame gives up its dead registers, also an
                // input slot which no instruction writes.
                for r in (0..width).filter(|&r| has(&self.inputs, r) && !has(&live, r)) {
                    if state[r] == KEPT {
                        state[r] = OWNER;
                    }
                }
            }
            if Self::stores(&f.code[pc]) {
                for slot in &mut state {
                    if *slot == ROOTED || *slot & !255 == INSIDE {
                        *slot = OWNER;
                    }
                }
            }
            for (edge, next) in successors(f, pc).into_iter().enumerate() {
                let Some(next) = next else { continue };
                let mut after = state.clone();
                if waits && edge == 0 {
                    // The code after the await finds them empty.
                    for r in (0..width).filter(|&r| !has(&live, r)) {
                        forget(&mut after, r);
                    }
                }
                self.define(pc, edge, &mut after);
                let old = &mut states[next * width..][..width];
                let both: Vec<_> = (0..width).map(|r| meet(old, &after, r)).collect();
                let changed = !seen[next] || both != *old;
                old.copy_from_slice(&both);
                if changed && !queued[next] {
                    queued[next] = true;
                    work.push_back(next);
                }
            }
        }
        (0..f.code.len())
            .map(|pc| {
                if !seen[pc] {
                    return EMPTY;
                }
                release(pc, &mut states[pc * width..][..width].to_vec())
            })
            .collect()
    }

    /// A release right before the iterator creation of a loop moves in front
    /// of the operation that prepares its arguments.
    fn clear_creations(&self, dead: &mut [Registers]) {
        for create in self.steps.iter().map(|step| step - 2).filter(|&pc| pc > 0) {
            let before = create - 1;
            if !self.proof.reachable[before]
                || successors(self.f, before) != [Some(create), None]
                || self.jumps_to(create)
            {
                continue;
            }
            let used = union(self.proof.before[before], definitions(self.f, before, 0));
            let early = difference(dead[create], used);
            dead[create] = difference(dead[create], early);
            dead[before] = union(dead[before], early);
        }
    }

    fn jumps_to(&self, target: usize) -> bool {
        (0..self.f.code.len()).any(|pc| {
            self.proof.reachable[pc]
                && successors(self.f, pc)
                    .into_iter()
                    .flatten()
                    .any(|next| next == target && next != pc + 1)
        })
    }

    /// Release a value from before a loop once, instead of in every pass.
    fn hoist(&self, dead: &mut [Registers]) {
        let f = self.f;
        let mut loops = std::collections::BTreeMap::new();
        // The first and last instruction that jumps to each instruction.
        let mut jumps = vec![(usize::MAX, 0); f.code.len()];
        for pc in (0..f.code.len()).filter(|&pc| self.proof.reachable[pc]) {
            for next in successors(f, pc)
                .into_iter()
                .flatten()
                .filter(|&next| next != pc + 1)
            {
                jumps[next] = (jumps[next].0.min(pc), jumps[next].1.max(pc));
                if next <= pc {
                    let end = loops.entry(next).or_insert(pc);
                    *end = pc.max(*end);
                }
            }
        }
        // Only the instruction before the loop may enter it.
        let mut entered: Vec<_> = loops
            .iter()
            .map(|(&head, &end)| (head, end))
            .filter(|&(head, end)| {
                head > 0
                    && self.proof.reachable[head - 1]
                    && successors(f, head - 1).contains(&Some(head))
                    && jumps[head..=end]
                        .iter()
                        .all(|&(first, last)| first >= head && last <= end)
            })
            .collect();
        entered.sort_by_key(|&(head, end)| std::cmp::Reverse(end - head));
        for (head, end) in entered {
            // A value made inside belongs to one pass. The instruction in
            // front of the loop has not made its result yet.
            let mut made = union(self.proof.before[head - 1], definitions(f, head - 1, 0));
            for pc in (head..=end).filter(|&pc| self.proof.reachable[pc]) {
                for (edge, next) in successors(f, pc).into_iter().enumerate() {
                    if next.is_some() {
                        made = union(made, definitions(f, pc, edge));
                    }
                }
            }
            let mut early = EMPTY;
            for mask in &mut dead[head..=end] {
                early = union(early, difference(*mask, made));
                *mask = std::array::from_fn(|i| mask[i] & made[i]);
            }
            dead[head - 1] = union(dead[head - 1], early);
            self.release_after(head, end, dead, &loops);
        }
    }

    /// The instruction in front of a loop can leave a result that nothing
    /// reads. The first pass would release it, and every other pass would
    /// find the register empty. Release it where the loop ends, unless the loop
    /// never ends or releases other registers there anyway.
    fn release_after(
        &self,
        head: usize,
        end: usize,
        dead: &mut [Registers],
        loops: &std::collections::BTreeMap<usize, usize>,
    ) {
        let f = self.f;
        let mut unread = difference(definitions(f, head - 1, 0), self.proof.before[head]);
        let mut exits = Vec::new();
        for pc in (head..=end).filter(|&pc| self.proof.reachable[pc]) {
            for (edge, next) in successors(f, pc).into_iter().enumerate() {
                let Some(next) = next else { continue };
                unread = difference(unread, definitions(f, pc, edge));
                if !(head..=end).contains(&next) {
                    exits.push(next);
                }
            }
        }
        // One release covers 32 registers.
        loop {
            let mut stays = EMPTY;
            for mask in &dead[head..=end] {
                for (i, &word) in mask.iter().enumerate() {
                    for half in [0xffff_ffff, 0xffff_ffff << 32] {
                        let row = word & self.proof.references[i] & half;
                        if row & !unread[i] != 0 {
                            stays[i] |= row;
                        }
                    }
                }
            }
            let rest = difference(unread, stays);
            if rest == unread {
                break;
            }
            unread = rest;
        }
        // The start of another loop would release it in each pass again.
        if unread == EMPTY
            || exits.is_empty()
            || exits.iter().any(|exit| loops.contains_key(exit))
        {
            return;
        }
        let mut late = EMPTY;
        for mask in &mut dead[head..=end] {
            late = union(late, std::array::from_fn(|i| mask[i] & unread[i]));
            *mask = difference(*mask, unread);
        }
        for exit in exits {
            dead[exit] = union(dead[exit], difference(late, self.proof.before[exit]));
        }
    }

    /// A release of a register that holds nothing on any path only costs time.
    fn drop_empty(&self, masks: &mut [Registers]) {
        let f = self.f;
        let mut full = vec![EMPTY; f.code.len()];
        full[0] = self.proof.before[0];
        for r in 0..f.arity {
            set_bit(&mut full[0], r);
        }
        let mut seen = vec![false; f.code.len()];
        let mut work = vec![0];
        while let Some(pc) = work.pop() {
            seen[pc] = true;
            let op = &f.code[pc];
            let held = difference(full[pc], masks[pc]);
            for (edge, next) in successors(f, pc).into_iter().enumerate() {
                let Some(next) = next else { continue };
                let mut after = union(held, definitions(f, pc, edge));
                let empty = match op.opcode {
                    3 | 69 => !has(&held, op.b),
                    _ => self.scalar(op),
                };
                if let Some(r) = writes(op).filter(|_| edge == 0 && empty) {
                    after[r / 64] &= !(1 << (r % 64));
                }
                let all = union(full[next], after);
                if all != full[next] || !seen[next] {
                    full[next] = all;
                    work.push(next);
                }
            }
        }
        for (mask, full) in masks.iter_mut().zip(full) {
            *mask = std::array::from_fn(|i| mask[i] & full[i]);
        }
    }
}

/// A method frees its references on return. Expanded in its caller, they
/// would stay in the frame instead. Release them, and every other dead
/// reference of such a function, before the next instruction that could
/// observe the difference. Loops without one stay free of releases.
pub(crate) fn release_expanded(functions: &mut [Function], constants: &[Value]) {
    for function in functions.iter_mut().filter(|function| function.expanded) {
        let f = &*function;
        let proof = Proof::compute(f);
        let mut masks = vec![EMPTY; f.code.len()];
        for row in &f.releases {
            let shift = row.first as usize % 64;
            masks[row.pc as usize][row.first as usize / 64] |= u64::from(row.dead) << shift;
        }
        let text = text_registers(f, &proof.references);
        let inputs = kept_inputs(f, &proof);
        let plan = Plan {
            f,
            constants,
            text,
            steps: steps(f),
            inputs,
            outlasting: outlasting(f, &proof, &inputs, &masks),
            steady: steady(f, &inputs),
            quiet: quiet(f, &proof),
            proof,
        };
        let mut dead = plan.solve(&masks);
        plan.hoist(&mut dead);
        plan.clear_creations(&mut dead);
        for (mask, dead) in masks.iter_mut().zip(dead) {
            *mask = union(*mask, dead);
        }
        plan.drop_empty(&mut masks);
        let references = plan.proof.references;
        function.set_releases(&masks, &references);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::{function, instruction as op};

    const REFERENCE: usize = 13 << 16;

    fn rows(
        code: Vec<Instruction>,
        registers: usize,
        scalars: &[usize],
        expanded: bool,
    ) -> Vec<(u16, u32)> {
        let mut f = function(code, registers);
        f.arity = 1;
        f.expanded = expanded;
        let rep = |r| {
            if scalars.contains(&r) {
                Rep::Number
            } else {
                Rep::Dyn
            }
        };
        f.register_reps = Some((0..registers).map(rep).collect());
        f.prepare_releases();
        release_expanded(std::slice::from_mut(&mut f), &[Value::Number(8.0)]);
        f.releases.iter().map(|row| (row.pc, row.dead)).collect()
    }

    #[test]
    fn every_function_but_a_generator_can_ask_for_releases() {
        let read = |flags: u8, is_async| {
            let mut f = function(vec![op(16, 0, 0, 0)], 1);
            f.is_async = is_async;
            let bytes = [1, 1, 0, 0, 1, 0, 1, 0, 0, 0, 0, flags, 0, 0];
            let mut reader = crate::Reader {
                source: &mut std::io::Cursor::new(&bytes),
                position: 0,
                limit: bytes.len(),
                boundary_error: "truncated typed section",
                indexed_pixels: false,
                fixed_image: false,
                checksum: u32::MAX,
            };
            super::super::read(&mut reader, std::slice::from_mut(&mut f), &[]).map(|_| f.expanded)
        };
        assert_eq!(read(4, false), Ok(false));
        assert_eq!(read(12, false), Ok(true));
        assert_eq!(read(5, true), Ok(false));
        assert_eq!(read(13, true), Ok(true));
        for (flags, is_async) in [(12, true), (13, false), (14, false), (8, false), (20, false)] {
            assert!(read(flags, is_async)
                .unwrap_err()
                .contains("arity or flags"));
        }
    }

    #[test]
    fn a_replaced_value_goes_before_the_next_allocation() {
        let code = || {
            vec![
                op(0, 3, 0, 0),
                op(73, 1, 0, REFERENCE),
                op(54, 4, 3, 1 << 16 | 1), // its length is the last use of r1
                op(3, 2, 0, 0),
                op(54, 5, 2, 1 << 16 | 3), // the field still holds r1
                op(74, 5, 0, REFERENCE),
                op(54, 6, 2, 1 << 16 | 3),
                op(16, 4, 0, 0),
            ]
        };
        assert_eq!(rows(code(), 7, &[3, 4], false), [(6, 1 << 5), (7, 1 << 6)]);
        // r2 is only another reference to the parameter.
        assert_eq!(
            rows(code(), 7, &[3, 4], true),
            [(6, 1 << 1 | 1 << 5), (7, 1 << 6)]
        );
    }

    #[test]
    fn a_loop_releases_a_value_from_outside_once_and_only_when_it_allocates() {
        let code = |body| {
            vec![
                op(0, 1, 0, 0),
                op(73, 2, 0, REFERENCE),
                op(74, 1, 0, REFERENCE),
                op(54, 3, 3, 1 << 16 | 2),
                op(0, 4, 0, 0),
                op(65, 0, 0, 0),
                op(3, 5, 0, 0),
                body,
                op(68, 7, 1, 2),
                op(15, 7, 0, 5),
                op(16, 4, 0, 0),
            ]
        };
        let scalars = [1, 3, 4, 7];
        assert_eq!(
            rows(code(op(54, 6, 2, 1 << 16 | 1)), 8, &scalars, true),
            [(4, 1 << 2), (8, 1 << 6)]
        );
        assert_eq!(rows(code(op(54, 3, 3, 1 << 16 | 5)), 8, &scalars, true), []);
    }

    #[test]
    fn the_steps_of_a_table_loop_have_no_releases() {
        let value =
            |a, selector, first: usize, count: usize| op(55, a, selector, count << 16 | first);
        // An outer loop reads every value of a table in r0 on each pass.
        let code = |allocation: Option<Instruction>| {
            let mut code = vec![
                op(0, 1, 0, 0),
                op(65, 0, 0, 0),
                op(68, 2, 1, 2),
                op(15, 2, 0, 0),
                op(3, 3, 0, 0),
                op(0, 4, 0, 0),
                value(5, 173, 3, 2),
                op(65, 0, 0, 0),
                value(6, 214, 5, 1),
                value(7, 215, 5, 1),
                op(15, 7, 0, 12),
                op(14, 0, 0, 0),
            ];
            code.extend(allocation);
            code.push(op(3, 8, 6, 0));
            code.push(op(14, 0, 0, 7));
            code[11].c = code.len();
            code.push(op(14, 0, 0, 1));
            code[3].c = code.len();
            code.push(op(16, 1, 0, 0));
            code
        };
        // The iterator and the last value go before the next iterator, in
        // front of the operation that prepares its arguments.
        assert_eq!(
            rows(code(None), 10, &[1, 2, 4], true),
            [(5, 1 << 5 | 1 << 6 | 1 << 8)]
        );
        // An allocation in the body still finds the values of the last pass
        // gone.
        assert_eq!(
            rows(code(Some(op(54, 9, 1, 1 << 16 | 1))), 10, &[1, 2, 4], true),
            [(5, 1 << 5 | 1 << 6 | 1 << 8), (12, 1 << 8), (13, 1 << 9)]
        );
    }

    #[test]
    fn a_table_loop_over_text_releases_before_the_next_step() {
        let value =
            |a, selector, first: usize, count: usize| op(55, a, selector, count << 16 | first);
        let rows = |body: Instruction| {
            let code = vec![
                op(3, 1, 0, 0),
                op(0, 2, 0, 0),
                value(3, 173, 1, 2),
                op(65, 0, 0, 0),
                value(4, 214, 3, 1),
                value(5, 215, 3, 1),
                op(15, 5, 0, 8),
                op(14, 0, 0, 10),
                body,
                op(14, 0, 0, 3),
                op(16, 2, 0, 0),
            ];
            let mut f = function(code, 7);
            f.arity = 1;
            f.expanded = true;
            let rep = |r| match r {
                2 | 5 => Rep::Number,
                4 => Rep::String,
                _ => Rep::Dyn,
            };
            f.register_reps = Some((0..7).map(rep).collect());
            f.prepare_releases();
            release_expanded(std::slice::from_mut(&mut f), &[Value::Number(8.0)]);
            let rows = f.releases.iter().filter(|row| (4..10).contains(&row.pc));
            rows.map(|row| (row.pc, row.dead)).collect::<Vec<_>>()
        };
        // The list of the body goes in front of the jump. The next text replaces the
        // last one, so that stays there.
        assert_eq!(rows(op(54, 6, 2, 1 << 16 | 2)), [(8, 1 << 4), (9, 1 << 6)]);
        assert_eq!(rows(op(3, 2, 2, 0)), []);
    }

    #[test]
    fn a_loop_keeps_its_table_and_both_registers_of_a_step() {
        let value =
            |a, selector, first: usize, count: usize| op(55, a, selector, count << 16 | first);
        // The table is new and has no use after the loop. The body reads only the key.
        let code = |body| {
            vec![
                op(0, 3, 0, 0),
                value(1, 160, 3, 1),
                op(3, 2, 1, 0),
                op(0, 3, 0, 0),
                value(4, 173, 2, 2),
                op(65, 0, 0, 0),
                value(5, 214, 4, 1),
                value(6, 215, 4, 1),
                op(15, 6, 0, 10),
                op(14, 0, 0, 13),
                value(7, 217, 4, 1),
                body,
                op(14, 0, 0, 5),
                op(16, 3, 0, 0),
            ]
        };
        let extra = |body: Instruction| {
            let plain = rows(code(body), 9, &[3, 6], false);
            let mut expanded = rows(code(body), 9, &[3, 6], true);
            expanded.retain(|row| (5..13).contains(&row.0) && !plain.contains(row));
            expanded
        };
        // Neither a copy of the key nor the result of a store needs one.
        assert_eq!(extra(op(3, 8, 5, 0)), []);
        assert_eq!(extra(op(54, 8, 57, 3 << 16 | 2)), []);
        // A new object in the body finds the values of the step gone.
        assert_eq!(extra(op(36, 8, 0, 0)), [(11, 1 << 5 | 1 << 7)]);
    }

    #[test]
    fn a_lookup_in_a_loop_needs_no_release() {
        let code = |selector| {
            vec![
                op(0, 1, 0, 0),
                op(65, 0, 0, 0),
                op(3, 2, 0, 0),
                op(0, 3, 0, 0),
                op(55, 4, selector, 2 << 16 | 2),
                op(68, 5, 4, 2),
                op(15, 5, 0, 1),
                op(16, 1, 0, 0),
            ]
        };
        assert_eq!(rows(code(161), 6, &[1, 3, 5], true), []);
        // Property definitions can add storage.
        assert_eq!(rows(code(16), 6, &[1, 3, 5], true), [(4, 1 << 4)]);
    }

    #[test]
    fn a_register_can_outlive_the_one_it_was_copied_from() {
        let code = vec![
            op(0, 3, 0, 0),
            op(73, 1, 0, REFERENCE),
            op(74, 3, 0, REFERENCE),
            op(3, 2, 1, 0), // r2 stays live and r1 does not
            op(54, 4, 2, 1 << 16 | 3),
            op(74, 4, 2, REFERENCE),
            op(54, 4, 2, 1 << 16 | 3),
            op(74, 4, 0, REFERENCE),
            op(16, 3, 0, 0),
        ];
        assert_eq!(
            rows(code, 5, &[3], true),
            [(6, 1 << 1 | 1 << 2 | 1 << 4), (8, 1 << 4)]
        );
    }

    #[test]
    fn only_an_await_that_drops_an_input_makes_its_copies_owners() {
        // for (;;) { b = r1 ? r0 : r2; use(b); await; } use(r0, r2 or neither)
        let code = |wait: Instruction, last: [usize; 2]| {
            vec![
                op(0, 1, 0, 0),
                op(65, 0, 0, 0),
                op(15, 1, 0, 5),
                op(3, 3, 0, 0),
                op(14, 0, 0, 6),
                op(3, 3, 2, 0),
                op(54, 4, 2, 1 << 16 | 3), // a list of the copy
                wait,
                op(68, 1, 1, 1),
                op(15, 1, 0, 1),
                op(54, 5, 2, 1 << 16 | last[0]),
                op(54, 5, 2, 1 << 16 | last[1]),
                op(16, 1, 0, 0),
            ]
        };
        let copies = |code: Vec<Instruction>| {
            let mut f = function(code, 7);
            f.arity = 3;
            f.is_async = true;
            f.expanded = true;
            let rep = |r| if r == 1 { Rep::Number } else { Rep::Dyn };
            f.register_reps = Some((0..7).map(rep).collect());
            f.prepare_releases();
            release_expanded(std::slice::from_mut(&mut f), &[Value::Number(8.0)]);
            let rows = f.releases.iter().filter(|row| row.dead & 1 << 3 != 0);
            rows.map(|row| row.pc).collect::<Vec<_>>()
        };
        let (plain, wait) = (op(54, 5, 2, 1 << 16 | 4), op(42, 5, 4, 0));
        // Both inputs live on after the loop, or the next pass reads them.
        assert_eq!(copies(code(plain, [0, 2])), []);
        assert_eq!(copies(code(wait, [0, 2])), []);
        assert_eq!(copies(code(wait, [4, 4])), []);
        // The second await drops r0, while its copy is still in use.
        let kept = vec![
            op(3, 3, 0, 0),
            op(42, 5, 2, 0),
            op(54, 4, 2, 1 << 16 | 3),
            op(54, 4, 2, 1 << 16 | 2),
            op(0, 1, 0, 0),
            op(16, 1, 0, 0),
        ];
        assert_eq!(copies(kept), [3]);
    }

    #[test]
    fn text_keeps_the_storage_that_new_text_replaces() {
        let code = vec![
            op(4, 1, 0, 0),
            op(4, 2, 1, 0),
            op(4, 2, 0, 0),
            op(16, 2, 0, 0),
        ];
        assert_eq!(rows(code, 3, &[], true), [(2, 1 << 1)]);
        // A new list has no use for what the same register held before.
        let code = vec![
            op(4, 2, 0, 0),
            op(54, 1, 3, 1 << 16 | 2),
            op(54, 2, 2, 1 << 16 | 1),
            op(16, 2, 0, 0),
        ];
        assert_eq!(rows(code, 3, &[1], true), [(2, 1 << 2)]);
    }

    #[test]
    fn a_copy_of_a_variable_that_can_change_follows_the_variable() {
        // v = r0; if (r1) v = [r1]; for (;;) { use(v); new list; } use(v)
        let code = vec![
            op(0, 1, 0, 0),
            op(3, 2, 0, 0),
            op(15, 1, 0, 4),
            op(54, 2, 2, 1 << 16 | 1),
            op(65, 0, 0, 0),
            op(3, 3, 2, 0),
            op(54, 4, 3, 1 << 16 | 3),
            op(54, 5, 2, 1 << 16 | 4),
            op(68, 6, 1, 4),
            op(15, 6, 0, 4),
            op(54, 4, 3, 1 << 16 | 2),
            op(16, 4, 0, 0),
        ];
        let releases = rows(code, 7, &[1, 4, 6], true);
        assert!(
            releases.iter().all(|row| row.1 & 1 << 3 == 0),
            "{releases:?}"
        );
    }

    #[test]
    fn a_value_from_the_instruction_before_a_loop_goes_after_its_last_use() {
        let code = vec![
            op(0, 1, 0, 0),
            op(54, 2, 2, 1 << 16 | 1),
            op(65, 0, 0, 0),
            op(68, 3, 1, 1),
            op(15, 3, 0, 8),
            op(54, 4, 3, 1 << 16 | 2),
            op(54, 5, 2, 1 << 16 | 1),
            op(14, 0, 0, 9),
            op(14, 0, 0, 2),
            op(16, 4, 0, 0),
        ];
        // r5 is a list that nothing reads.
        assert_eq!(
            rows(code, 6, &[1, 3, 4], true),
            [(6, 1 << 2), (7, 1 << 5)]
        );
    }

    /// A loop from pc 2 to pc 8 which allocates in each pass, with a pass
    /// counter in r3 and the given instructions in front and inside.
    fn looped(first: Instruction, body: [Instruction; 2]) -> Vec<Instruction> {
        vec![
            op(0, 1, 0, 0),
            first,
            op(65, 0, 0, 0),
            op(68, 3, 1, 1),
            op(15, 3, 0, 8),
            body[0],
            body[1],
            op(14, 0, 0, 2),
            op(16, 0, 0, 0),
        ]
    }

    #[test]
    fn two_paths_can_name_different_copies_of_one_value() {
        // r2 is a copy of r1, and r1 is a copy of r0.
        let left = [OWNER, 0, 1, INSIDE | 1];
        let right = [OWNER, 0, 0, INSIDE];
        assert_eq!(meet(&left, &right, 2), 0);
        assert_eq!(meet(&right, &left, 2), 0);
        assert_eq!(meet(&left, &right, 3), INSIDE);
        // On one of the paths r1 holds another value.
        let right = [OWNER, OWNER, 1, HELD];
        assert_eq!(meet(&[OWNER, 0, 0, HELD], &right, 2), OWNER);
        assert_eq!(meet(&left, &right, 3), OWNER);
        assert_eq!(meet(&[ABSENT; 4], &right, 2), 1);
    }

    #[test]
    fn a_result_that_nothing_reads_goes_after_the_loop() {
        // The text of r2 lies in front of the loop, which makes other texts.
        let text = [op(4, 4, 0, 0), op(4, 4, 4, 0)];
        let code = looped(op(4, 2, 0, 0), text);
        assert_eq!(rows(code, 5, &[1, 3], true), [(8, 1 << 2)]);
        // Another loop starts at the exit, so the release stays in the first.
        let mut code = looped(op(4, 2, 0, 0), text);
        code.truncate(8);
        code.extend([
            op(65, 0, 0, 0),
            op(68, 3, 1, 1),
            op(15, 3, 0, 8),
            op(16, 0, 0, 0),
        ]);
        let releases = rows(code, 5, &[1, 3], true);
        assert!(releases.contains(&(5, 1 << 2)), "{releases:?}");
        // A loop without an end would keep the text for ever.
        let mut code = looped(op(4, 2, 0, 0), text);
        code[3] = op(65, 0, 0, 0);
        code[4] = op(65, 0, 0, 0);
        let releases = rows(code, 5, &[1, 3], true);
        assert!(releases.contains(&(5, 1 << 2)), "{releases:?}");
    }

    #[test]
    fn a_result_goes_with_another_register_of_the_same_loop() {
        // Each pass releases the slice of the pass before it, so the text of r2
        // needs no release of its own.
        let slice = op(55, 4, 10, 1 << 16);
        let code = looped(op(4, 2, 0, 0), [op(4, 5, 0, 0), slice]);
        assert_eq!(rows(code, 6, &[1, 3], true), [(5, 1 << 2 | 1 << 4), (6, 1 << 5)]);
        // Without the slice it has one, which goes after the loop.
        let code = looped(op(4, 2, 0, 0), [op(4, 5, 0, 0), op(65, 0, 0, 0)]);
        assert_eq!(rows(code, 6, &[1, 3], true), [(8, 1 << 2)]);
    }

    #[test]
    fn a_loop_without_an_await_replaces_a_value_without_a_release() {
        // r2 holds a text, then a slice of another value.
        let call = [op(4, 2, 0, 0), op(55, 2, 10, 1 << 16)];
        let mut code = looped(op(0, 4, 0, 0), call);
        let inside = |rows: Vec<(u16, u32)>| {
            rows.into_iter()
                .filter(|row| (2..8).contains(&row.0))
                .collect::<Vec<_>>()
        };
        assert_eq!(inside(rows(code.clone(), 5, &[1, 3, 4], true)), []);
        // With an await in the loop the old list must not wait for the new one.
        code.insert(6, op(42, 4, 1, 0));
        for (pc, target) in [(4, 9), (8, 2)] {
            code[pc].c = target;
        }
        assert_ne!(inside(rows(code, 5, &[1, 3, 4], true)), []);
    }

    #[test]
    fn a_number_or_an_empty_register_needs_no_release() {
        // r2 reads an element and becomes a number. A new list follows.
        let code = vec![
            op(0, 1, 0, 0),
            op(55, 2, 1, 1 << 16),
            op(70, 2, 2, 6),
            op(54, 3, 2, 1 << 16 | 1),
            op(16, 3, 0, 0),
        ];
        assert_eq!(rows(code, 4, &[1], true), []);
    }

    #[test]
    fn an_await_empties_registers_and_can_leave_a_copy_alone() {
        let plan = |code: Vec<Instruction>, scalars: &[usize]| {
            let mut f = function(code, 6);
            f.arity = 1;
            f.is_async = true;
            f.expanded = true;
            let rep = |r| if scalars.contains(&r) { Rep::Number } else { Rep::Dyn };
            f.register_reps = Some((0..6).map(rep).collect());
            f.prepare_releases();
            f.release_error_paths();
            release_expanded(std::slice::from_mut(&mut f), &[Value::Number(8.0)]);
            let rows = f.releases.iter().map(|row| (row.pc, row.dead));
            rows.collect::<Vec<_>>()
        };
        // The slot goes in front of the loop. After the loop its copy is the
        // only reference, and a new list follows.
        let code = vec![
            op(3, 1, 0, 0),
            op(0, 2, 0, 0),
            op(65, 0, 0, 0),
            op(54, 3, 3, 1 << 16 | 1),
            op(42, 5, 2, 0),
            op(68, 3, 2, 3),
            op(15, 3, 0, 2),
            op(54, 4, 2, 1 << 16 | 2),
            op(16, 4, 0, 0),
        ];
        assert_eq!(
            plan(code, &[2, 3]),
            [(1, 1), (4, 1 << 5), (7, 1 << 1 | 1 << 5)]
        );
        // The list that the await read is already gone.
        let code = vec![
            op(0, 2, 0, 0),
            op(54, 1, 2, 1 << 16 | 2),
            op(42, 3, 1, 0),
            op(54, 4, 2, 1 << 16 | 2),
            op(16, 4, 0, 0),
        ];
        assert_eq!(plan(code, &[2]), [(3, 1 << 3)]);
    }
}
