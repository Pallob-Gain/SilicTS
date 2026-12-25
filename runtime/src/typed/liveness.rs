// SilicTS UVM40 Rule L proof, build host only. Project license not selected.
use super::Rep;
use crate::{
    can_throw, edge_writes, instruction_reads, set_bit, successors, Function, Package, Registers,
};
use std::io::{self, Write};

pub(super) const EMPTY: Registers = [0; 4];

pub(super) fn difference(left: Registers, right: Registers) -> Registers {
    std::array::from_fn(|i| left[i] & !right[i])
}

pub(super) fn union(left: Registers, right: Registers) -> Registers {
    std::array::from_fn(|i| left[i] | right[i])
}

pub(super) fn definitions(f: &Function, pc: usize, edge: usize) -> Registers {
    let mut mask = EMPTY;
    for slot in edge_writes(f, pc, edge).into_iter().flatten() {
        set_bit(&mut mask, slot);
    }
    mask
}

// One transfer per actual edge. On a failed call or rejected await the old
// result register can still be read in the handler. Neither the success write
// nor the catch write can be applied to the other edge.
pub(super) fn through<const TOUCHES: bool>(f: &Function, pc: usize, live: &[Registers]) -> Registers {
    let mut across = EMPTY;
    for (edge, target) in successors(f, pc).into_iter().enumerate() {
        if let Some(next) = target {
            let defs = definitions(f, pc, edge);
            let prior = if TOUCHES {
                union(live[next], defs)
            } else {
                difference(live[next], defs)
            };
            across = union(across, prior);
        }
    }
    across
}

// TOUCHES also counts writes as uses, including catch and resume writes.
// Saving a suspended frame recomputes byte charges from the actual roots,
// so it implicitly observes every slot, even one the program never reads.
fn analyze<const TOUCHES: bool>(f: &Function) -> (Vec<bool>, Vec<Registers>) {
    let n = f.code.len();
    // At most 65536 instructions, two successors each. Link predecessor
    // lists by (pc * 2 + edge), avoiding an allocation per instruction.
    // Unreachable code need not have a valid fallthrough or initialized reads.
    const END: u32 = u32::MAX;
    let mut head = vec![END; n];
    let mut links = vec![[END; 2]; n];
    let mut work = Vec::with_capacity(n);
    let mut reachable = vec![false; n];
    work.push(0);
    reachable[0] = true;
    let mut cursor = 0;
    while cursor < work.len() {
        let pc = work[cursor];
        cursor += 1;
        for (edge, target) in successors(f, pc).into_iter().enumerate() {
            let Some(next) = target else { continue };
            links[pc][edge] = head[next];
            head[next] = (2 * pc + edge) as u32;
            if !reachable[next] {
                reachable[next] = true;
                work.push(next);
            }
        }
    }

    // Monotone least fixed point. At most 256 additions per live set.
    // Start in reverse discovery order, revisiting only affected parents.
    let mut queued = reachable.clone();
    let mut before = vec![EMPTY; n];
    while let Some(pc) = work.pop() {
        queued[pc] = false;
        let mut input = if TOUCHES && matches!(f.code[pc].opcode, 42 | 62 | 63) {
            [u64::MAX; 4]
        } else {
            through::<TOUCHES>(f, pc, &before)
        };
        for register in instruction_reads(&f.code[pc], f.registers) {
            set_bit(&mut input, register);
        }
        if input == before[pc] {
            continue;
        }
        before[pc] = input;
        let mut link = head[pc];
        while link != END {
            let parent = link as usize / 2;
            if !queued[parent] {
                queued[parent] = true;
                work.push(parent);
            }
            link = links[parent][link as usize % 2];
        }
    }
    (reachable, before)
}

impl Function {
    /// Propagate ownership of fresh allocations (including moves) across
    /// normal and exceptional control flow. A copy of a still live source
    /// is a borrow for this analysis. Other temporaries keep their normal
    /// overwrite/exit lifetime, including reusable concatenation storage.
    pub(crate) fn prepare_releases(&mut self) {
        self.releases = Box::default();
        let fresh = |op: &crate::Instruction| match op.opcode {
            23 | 36 | 37 | 41 | 43 | 50 | 61 | 72 => true,
            54 => matches!(op.b, 0..=2 | 31..=33),
            55 => matches!(op.b, 0 | 5 | 129 | 160 | 167 | 192 | 208..=210 | 212 | 219),
            _ => false,
        };
        if self.register_reps.is_none() || !self.code.iter().any(fresh) { return; }
        let proof = Proof::compute(self);
        let mut owned = vec![EMPTY; self.code.len()];
        let mut queued = proof.reachable.clone();
        let mut work = std::collections::VecDeque::from_iter(
            (0..self.code.len()).filter(|&pc| queued[pc]));
        let mut masks = vec![EMPTY; self.code.len()];
        while let Some(pc) = work.pop_front() {
            queued[pc] = false;
            let op = &self.code[pc];
            let across = (op.opcode == 42).then(|| through::<false>(self, pc, &proof.before));
            for (edge, next) in successors(self, pc).into_iter().enumerate() {
                let Some(next) = next else { continue };
                let mut after = difference(owned[pc], definitions(self, pc, edge));
                if let Some(live) = across.filter(|_| edge == 0) {
                    // The await itself empties every other register.
                    after = std::array::from_fn(|i| after[i] & live[i]);
                }
                if edge == 0 && (fresh(op) || matches!(op.opcode, 3 | 69)
                    && owned[pc][op.b / 64] & (1 << (op.b % 64)) != 0
                    && proof.before[next][op.b / 64] & (1 << (op.b % 64)) == 0)
                {
                    set_bit(&mut after, op.a);
                }
                // A register dead on one incoming edge cannot be read before
                // redefinition on any other edge to this same successor.
                let dead = difference(after, proof.before[next]);
                masks[next] = union(masks[next], dead);
                let combined = union(owned[next], difference(after, dead));
                if combined != owned[next] {
                    owned[next] = combined;
                    if !queued[next] { work.push_back(next); queued[next] = true; }
                }
            }
        }
        let references = proof.references;
        self.set_releases(&masks, &references);
    }

    pub(super) fn set_releases(&mut self, masks: &[Registers], references: &Registers) {
        let mut rows = Vec::new();
        for (pc, mask) in masks.iter().enumerate() {
            for (i, &word) in mask.iter().enumerate() {
                for shift in [0, 32] {
                    let dead = ((word & references[i]) >> shift) as u32;
                    if dead != 0 {
                        rows.push(crate::aot::SuspendMask {
                            pc: pc as u16, first: (i * 64 + shift) as u8, dead,
                        });
                    }
                }
            }
        }
        self.releases = rows.into_boxed_slice();
    }

    pub(crate) fn prepare_suspensions(&mut self) {
        self.suspension_masks = Box::default();
        if self.register_reps.is_none() || !self.code.iter().any(|i| matches!(i.opcode, 42 | 62 | 63)) {
            return;
        }
        // Suspension is a full-frame boundary. Include native scalars as
        // well as references, bounded by the declared register count.
        let mut frame = EMPTY;
        for slot in 0..self.registers {
            set_bit(&mut frame, slot);
        }
        let proof = Proof::compute(self);
        let mut rows = Vec::new();
        for (pc, op) in self.code.iter().enumerate() {
            if !proof.reachable[pc] || !matches!(op.opcode, 42 | 62 | 63) {
                continue;
            }
            // The native continuation loader uses the same live-ins or
            // checks initialization. Keep old values read on rejection.
            let live = through::<false>(self, pc, &proof.before);
            for (i, word) in difference(frame, live).into_iter().enumerate() {
                for shift in [0, 32] {
                    let dead = (word >> shift) as u32;
                    if dead != 0 {
                        rows.push(crate::aot::SuspendMask {
                            pc: pc as u16, first: (i * 64 + shift) as u8, dead,
                        });
                    }
                }
            }
        }
        self.suspension_masks = rows.into_boxed_slice();
    }

    // Last use alone cannot justify leaving a virtual charge in the frame.
    // A future write to the cleared source would also need to deduct it.
    // Compute the stronger "ever touched again" proof with the same CFG.
    // This also excludes suspension on any later path, including a catch
    // edge or a loop back to an earlier await. Resumed tails can qualify.
    pub(crate) fn prepare_final_moves(&mut self) {
        self.final_moves = Box::default();
        let Some(reps) = self.register_reps.as_deref() else {
            return;
        };
        let candidate = |op: &crate::Instruction| {
            // BOX is a MOVE that forgets the input's representation. In
            // either case the destination goes through normal assignment,
            // so its old payload is dropped only after all checks succeed.
            matches!(op.opcode, 3 | 69)
                && op.a != op.b
                && (matches!((reps[op.b], reps[op.a]), (Rep::String, Rep::String | Rep::Dyn))
                    || reps[op.b].managed() && reps[op.a].managed())
        };
        if !self.code.iter().any(candidate) {
            return;
        }
        let (reachable, touched) = analyze::<true>(self);
        // Count definitions on every actual edge, including catch and resume.
        // Requiring a single destination writer keeps the last owning root
        // alive until frame exit. A loop back to this MOVE would touch its
        // source again and is already excluded by the stronger source proof.
        let mut writers = [0u8; 256];
        for (pc, &active) in reachable.iter().enumerate() {
            if !active {
                continue;
            }
            for (edge, next) in successors(self, pc).into_iter().enumerate() {
                if next.is_some() {
                    for reg in edge_writes(self, pc, edge).into_iter().flatten() {
                        writers[reg] = writers[reg].saturating_add(1);
                    }
                }
            }
        }
        let mut moves = Vec::new();
        for (pc, op) in self.code.iter().enumerate() {
            if reachable[pc]
                && candidate(op)
                && (reps[op.b] == Rep::String || writers[op.a] == 1)
                && touched[pc + 1][op.b / 64] & (1 << (op.b % 64)) == 0
            {
                if moves.is_empty() {
                    moves.resize(self.code.len().div_ceil(64), 0);
                }
                set_bit(&mut moves, pc);
            }
        }
        self.final_moves = moves.into_boxed_slice();
    }

    pub(crate) fn move_operand(&self, pc: usize) -> usize {
        if let (Some(reps), Some(op)) = (&self.register_reps, self.code.get(pc)) {
            if !self.releases.is_empty() && matches!(op.opcode, 3 | 69) && op.a != op.b
                && reps[op.b].managed() && reps[op.a].managed() {
                let start = self.releases.partition_point(|row| row.pc as usize <= pc);
                if self.releases[start..].iter().take_while(|row| row.pc as usize == pc + 1)
                    .any(|row| row.first as usize == op.b / 32 * 32 && row.dead & (1 << (op.b % 32)) != 0)
                {
                    return crate::aot::MOVE_OWNED;
                }
            }
        }
        if self
            .final_moves
            .get(pc / 64)
            .is_none_or(|bits| bits & (1 << (pc % 64)) == 0)
        {
            return 0;
        }
        match self.register_reps.as_ref().unwrap()[self.code[pc].b] {
            Rep::String => crate::aot::MOVE_LAST_STRING,
            rep if rep.managed() => crate::aot::MOVE_LAST_LEAF,
            _ => 0,
        }
    }

    pub(crate) fn transfers_string(&self, pc: usize) -> bool {
        self.move_operand(pc) == crate::aot::MOVE_LAST_STRING
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Point {
    Entry,
    Normal,
    Jump,
    Catch,
    Suspend,
    Resume,
    Reject,
    Exit,
    Unwind,
}

// Scalar setup in a checked receiver loan may neither replace a root nor
// observe one. Prove the exact inputs and result independently, including
// comparisons whose boolean destination differs from the argument type.
fn total_setup(f: &Function, op: &crate::Instruction) -> bool {
    let Some(reps) = f.register_reps.as_deref() else { return false };
    let kind = op.c as u8;
    let input = match kind {
        0 if crate::machine_numbers(std::slice::from_ref(f)) => Rep::Number,
        1..=9 => Rep::Primitive(kind),
        _ => return false,
    };
    let operation = (op.c >> 8) & 255;
    let rhs = op.c >> 16;
    let integer = (1..=8).contains(&kind);
    if reps.get(op.b) != Some(&input) { return false; }
    let (result, unary) = match operation {
        1..=3 => (input, false),
        6 => (input, true),
        7..=9 if integer => (input, false),
        12..=14 => (Rep::Bool, false),
        15 if integer => (input, true),
        _ => return false,
    };
    reps.get(op.a) == Some(&result)
        && if unary { rhs == 0 } else { reps.get(rhs) == Some(&input) }
}

// One verified function at a time. The output is sparse and streamed, never
// accumulated for all 4096 functions. No liveness data enters the package.
pub(super) struct Proof<'a> {
    f: &'a Function,
    pub(super) reachable: Vec<bool>,
    pub(super) before: Vec<Registers>,
    pub(super) references: Registers,
}

impl<'a> Proof<'a> {
    pub(super) fn compute(f: &'a Function) -> Self {
        let (reachable, before) = analyze::<false>(f);
        let mut references = EMPTY;
        let reps = f.register_reps.as_ref().expect("verified typed function");
        for (i, rep) in reps.iter().enumerate() {
            if rep.managed() || *rep == Rep::String {
                set_bit(&mut references, i);
            }
        }

        Self {
            f,
            reachable,
            before,
            references,
        }
    }

    // Propose a copy and its final read. Check every use up to that
    // point, allowing multiple checked scalar fields of one receiver.
    // Other diagnostic-only consumers must remain single reads. Physical
    // slots and release rows are checked separately after AOT lowering.
    fn borrow_candidates(&self, mut visit: impl FnMut(usize, usize) -> io::Result<()>) -> io::Result<()> {
        let f = self.f;
        let contains = |bits: &Registers, reg: usize| bits[reg / 64] & (1 << (reg % 64)) != 0;
        let mut incoming = vec![0u8; f.code.len()];
        for (pc, &active) in self.reachable.iter().enumerate() {
            if !active { continue; }
            for next in successors(f, pc).into_iter().flatten() {
                incoming[next] = incoming[next].saturating_add(1);
            }
        }
        for (pc, op) in f.code.iter().enumerate() {
            if !self.reachable[pc] || op.opcode != 3 || op.a == op.b
                || !contains(&self.references, op.b) || !contains(&self.references, op.a)
                || f.move_operand(pc) != 0
            {
                continue;
            }
            // Only cross scalar argument setup. Limit work even for a
            // hostile program containing long stretches of setup code.
            let mut fields = false;
            for read in pc + 1..(pc + 10).min(f.code.len()) {
                let use_op = &f.code[read];
                let scalar_field = use_op.opcode == 73 && (1..=12).contains(&((use_op.c >> 16) & 255));
                if incoming[read] != 1 || use_op.a == op.a && !scalar_field || use_op.a == op.b
                    || can_throw(use_op) && f.handler_at[read].is_some()
                {
                    break;
                }
                match use_op.opcode {
                    0 | 3 if !contains(&self.references, use_op.a)
                        && (use_op.opcode == 0 || !contains(&self.references, use_op.b)) => continue,
                    // Typed, total scalar arithmetic cannot publish, transfer
                    // or release a reference. Never infer this from the
                    // operation alone: Dyn operands can throw on conversion.
                    60 if total_setup(f, use_op) => continue,
                    68 | 73 | 81 | 83 if use_op.b == op.a => {}
                    84 if use_op.c == 0 && use_op.b == op.a => {} // length only
                    54 if matches!(use_op.b, 3..=5 | 58..=80) && use_op.c & 0xffff == op.a => {}
                    _ => break,
                }
                let after = &self.before[read + 1];
                if !contains(after, op.b) || fields && !scalar_field
                    || instruction_reads(use_op, f.registers).filter(|&r| r == op.a).count() != 1
                {
                    break;
                }
                if use_op.a == op.a || !contains(after, op.a) {
                    if scalar_field || !contains(&self.references, use_op.a) {
                        visit(pc, read)?;
                    }
                    break;
                }
                // A live temporary can only continue through a checked
                // scalar field load with a separate, untraced result.
                if !scalar_field || contains(&self.references, use_op.a) { break; }
                fields = true;
            }
        }
        Ok(())
    }

    // Rows are post-write kills, so reusing an input as a live destination
    // cannot kill the replacement. Overwriting a slot releases its old value
    // as part of that assignment. Kills apply only to the edge actually taken.
    fn rows(
        &self,
        mut visit: impl FnMut(usize, Point, Registers) -> io::Result<()>,
    ) -> io::Result<()> {
        let f = self.f;
        let mut emit = |pc, point, dead: Registers| {
            let refs = std::array::from_fn(|i| self.references[i] & dead[i]);
            if refs != EMPTY {
                visit(pc, point, refs)?;
            }
            Ok::<_, io::Error>(())
        };
        let mut arguments = EMPTY;
        for parameter in 0..f.arity {
            set_bit(&mut arguments, parameter);
        }
        emit(0, Point::Entry, difference(arguments, self.before[0]))?;
        for (pc, op) in f.code.iter().enumerate() {
            if !self.reachable[pc] {
                continue;
            }
            let targets = successors(f, pc);
            let mut owned = self.before[pc];
            if matches!(op.opcode, 42 | 62 | 63) {
                // After the await/yield operand is secured, retain everything
                // needed for either continuation until its outcome is known.
                let across = through::<false>(f, pc, &self.before);
                emit(pc, Point::Suspend, difference(owned, across))?;
                owned = across;
            }
            if targets[0].is_none() {
                emit(pc, Point::Exit, owned)?;
                continue;
            }
            if can_throw(op) && targets[1].is_none() {
                emit(pc, Point::Unwind, owned)?;
            }
            for (edge, target) in targets.into_iter().enumerate() {
                let Some(next) = target else { continue };
                let point = match (op.opcode, edge) {
                    (14 | 15, 0) => Point::Jump,
                    (42, 1) => Point::Reject,
                    (42 | 62 | 63, _) => Point::Resume,
                    (27, _) => Point::Catch,
                    (_, 1) if can_throw(op) => Point::Catch,
                    _ => Point::Normal,
                };
                let after = union(owned, definitions(f, pc, edge));
                emit(pc, point, difference(after, self.before[next]))?;
            }
        }
        Ok(())
    }
}

impl Package {
    /// Potential receiver loans from verified liveness, never instructions
    /// to remove ownership. The AOT pass must discharge physical-lifetime
    /// obligations independently after all register and transfer choices.
    pub fn aot_borrow_candidates(&self, function: usize) -> Vec<(usize, usize)> {
        let Some(f) = self.functions.get(function) else { return Vec::new() };
        if !matches!(self.identity, crate::aot::Identity::Checked(_, true)) || f.code.is_empty()
            || f.code.len() > 4096 || f.register_reps.is_none() || f.is_async || f.is_generator
            || !f.handlers.is_empty() || !f.code.iter().any(|op| op.opcode == 73)
        {
            return Vec::new();
        }
        let mut sites = Vec::new();
        Proof::compute(f).borrow_candidates(|pc, read| {
            if f.code[read].opcode == 73 { sites.push((pc, read)); }
            Ok(())
        }).expect("collecting borrow sites without IO");
        sites
    }

    pub fn aot_releases(&self, function: usize) -> &[crate::aot::SuspendMask] {
        self.functions.get(function).map_or(&[], |f| &f.releases)
    }

    pub fn aot_suspensions(&self, function: usize) -> &[crate::aot::SuspendMask] {
        self.functions.get(function).map_or(&[], |f| &f.suspension_masks)
    }

    /// Verified MOVE sites for ABI v9. The raw inspection IR has no such operand.
    pub fn aot_move_operand(&self, function: usize, pc: usize) -> usize {
        if !matches!(self.identity, crate::aot::Identity::Checked(_, true)) {
            return 0;
        }
        self.functions.get(function).map_or(0, |f| f.move_operand(pc))
    }

    pub fn aot_transfers_string(&self, function: usize, pc: usize) -> bool {
        self.aot_move_operand(function, pc) == crate::aot::MOVE_LAST_STRING
    }

    /// Write a read-only Rule L diagnostic from checked, full UVM40 bytecode.
    /// Execution coalesces edge deaths at successor entries.
    pub fn describe_lifetimes(&self, mut output: impl Write) -> io::Result<()> {
        if !matches!(self.identity, crate::aot::Identity::Checked(_, true))
            || self.functions.iter().any(|f| f.register_reps.is_none())
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "lifetime analysis requires a verified full UVM40 package",
            ));
        }
        output.write_all(br#"{"version":1,"active":false,"allocationOwners":true,"functions":["#)?;
        for (id, function) in self.functions.iter().enumerate() {
            if id != 0 {
                output.write_all(b",")?;
            }
            let mut name = String::new();
            crate::json_string(&mut name, &function.name);
            write!(output, r#"{{"id":{id},"name":{name},"stringMoves":["#)?;
            let mut separator = "";
            for pc in 0..function.code.len() {
                if function.transfers_string(pc) {
                    write!(output, "{separator}{pc}")?;
                    separator = ",";
                }
            }
            output.write_all(br#"],"leafMoves":["#)?;
            let mut separator = "";
            for pc in 0..function.code.len() {
                if function.move_operand(pc) == crate::aot::MOVE_LAST_LEAF {
                    write!(output, "{separator}{pc}")?;
                    separator = ",";
                }
            }
            let proof = Proof::compute(function);
            output.write_all(br#"],"borrowCandidates":["#)?;
            let mut separator = "";
            proof.borrow_candidates(|pc, last| {
                let op = &function.code[pc];
                // The audit checks each read independently against the
                // interpreter. Never count scalar setup as a consumer.
                for read in pc + 1..=last {
                    if read != last && function.code[read].opcode != 73 { continue; }
                    let arithmetic = function.code[pc + 1..read].iter().any(|i| i.opcode == 60);
                    write!(output, r#"{separator}{{"pc":{pc},"read":{read},"owner":{},"copy":{},"arithmetic":{arithmetic}}}"#, op.b, op.a)?;
                    separator = ",";
                }
                Ok(())
            })?;
            output.write_all(br#"],"rows":["#)?;
            let mut first = true;
            proof.rows(|pc, point, mask| {
                if !first {
                    output.write_all(b",")?;
                }
                first = false;
                write!(output, r#"{{"pc":{pc},"point":"{point:?}","kill":["#)?;
                let mut separator = "";
                for (i, mut word) in mask.into_iter().enumerate() {
                    while word != 0 {
                        let slot = i * 64 + word.trailing_zeros() as usize;
                        write!(output, "{separator}{slot}")?;
                        separator = ",";
                        word &= word - 1;
                    }
                }
                output.write_all(b"]}")
            })?;
            output.write_all(b"]}")?;
        }
        output.write_all(b"]}\n")?;
        output.flush()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::{function, instruction as op};
    use crate::{prepare_handlers, verify_function_full, Handler};
    use Point::*;

    fn fixture(mut f: Function, arity: usize) -> Function {
        f.arity = arity;
        prepare_handlers(&mut f).unwrap();
        verify_function_full(&f, 1, 0, None, arity, &[Some(2)], &[]).unwrap();
        f.register_reps = Some(vec![Rep::Dyn; f.registers].into_boxed_slice());
        f
    }

    fn rows(f: &Function) -> Vec<(usize, Point, Vec<usize>)> {
        let mut rows = Vec::new();
        Proof::compute(f)
            .rows(|pc, point, mask| {
                let slots = (0..256)
                    .filter(|slot| mask[slot / 64] & (1u64 << (slot % 64)) != 0)
                    .collect();
                rows.push((pc, point, slots));
                Ok(())
            })
            .unwrap();
        rows
    }

    #[test]
    fn release_reaches_the_last_owner_and_does_not_follow_a_borrow() {
        let mut f = fixture(function(vec![
            op(55, 1, 5, 0),      // r1 = []
            op(3, 2, 1, 0),       // borrowed, r1 is still live
            op(3, 3, 1, 0),       // transfer r1 to r3
            op(55, 0, 5, (2 << 16) | 2),
            op(16, 0, 0, 0),
        ], 4), 0);
        f.prepare_releases();
        assert_eq!(f.move_operand(1), 0);
        assert_eq!(f.move_operand(2), crate::aot::MOVE_OWNED);
        assert_eq!(f.releases.iter().map(|r| (r.pc, r.dead)).collect::<Vec<_>>(),
            vec![(3, 1 << 1), (4, 1 << 3)]);
    }

    #[test]
    fn release_does_not_drop_a_catch_value_or_live_redefinition() {
        let mut f = function(vec![
            op(55, 0, 5, 0),
            op(33, 0, 0, 2 << 16),
            op(16, 0, 0, 0),
            op(16, 0, 0, 0),
        ], 3);
        f.handlers.push(Handler { start: 1, end: 2, catch_pc: 3, register: 2 });
        let mut f = fixture(f, 2);
        f.prepare_releases();
        assert!(f.releases.is_empty());
    }

    #[test]
    fn argument_window_lives_until_call_finishes_and_failure_keeps_old_destination() {
        // Success returns the result. A caught throw returns the prior r2.
        let mut f = function(
            vec![op(33, 2, 0, 2 << 16), op(16, 2, 0, 0), op(16, 2, 0, 0)],
            4,
        );
        f.handlers.push(Handler {
            start: 0,
            end: 1,
            catch_pc: 2,
            register: 3,
        });
        let f = fixture(f, 3);
        assert_eq!(
            rows(&f),
            [
                (0, Normal, vec![0, 1]),
                (0, Catch, vec![0, 1, 3]),
                (1, Exit, vec![2]),
                (2, Exit, vec![2]),
            ]
        );
    }

    #[test]
    fn suspension_masks_drop_stale_roots_and_preserve_either_await_outcome() {
        let mut f = function(vec![op(42, 1, 0, 0), op(16, 2, 0, 0), op(16, 1, 0, 0)], 256);
        f.is_async = true;
        f.handlers.push(Handler { start: 0, end: 1, catch_pc: 2, register: 3 });
        let mut f = fixture(f, 3);
        f.register_reps.as_mut().unwrap()[1] = Rep::Number;
        f.register_reps.as_mut().unwrap()[32] = Rep::Number;
        f.prepare_suspensions();
        let mut regs = vec![Some(crate::Value::String("live".into())); 256];
        regs[1] = Some(crate::Value::Number(-0.0));
        regs[32] = Some(crate::Value::Number(42.0));
        f.release_at_suspension(1, &mut regs);
        assert!(regs.iter().all(Option::is_some));
        f.release_at_suspension(0, &mut regs);
        for (i, slot) in regs.iter().enumerate() {
            assert_eq!(slot.is_some(), matches!(i, 1 | 2), "slot {i}");
        }
    }

    #[test]
    fn nested_rejection_awaits_in_finally_and_rethrows_into_the_outer_handler() {
        use crate::aot::{FixedFunction, SuspendMask};
        let mut f = function(vec![
            op(42, 1, 0, 0), // failing await must keep the old r1 for the outer catch
            op(16, 1, 0, 0),
            op(42, 3, 2, 0), // await cleanup, then rethrow the first error
            op(27, 2, 0, 0),
            op(16, 1, 0, 0),
        ], 5);
        f.is_async = true;
        f.handlers.push(Handler { start: 0, end: 4, catch_pc: 4, register: 4 });
        f.handlers.push(Handler { start: 0, end: 1, catch_pc: 2, register: 2 });
        let mut f = fixture(f, 2);
        f.prepare_suspensions();
        static FIXED: FixedFunction = FixedFunction {
            instructions: 5, handlers: &[], catches: &[], owners: &[],
            suspensions: &[
                SuspendMask { pc: 0, first: 0, dead: 0b11101 },
                SuspendMask { pc: 2, first: 0, dead: 0b11001 },
            ],
        };
        const _: () = assert!(FIXED.valid_suspensions(5) && !FIXED.valid_suspensions(4));
        assert_eq!(&*f.suspension_masks, FIXED.suspensions);
        for metadata in [None, Some(&FIXED)] {
            f.fixed = metadata;
            for (pc, kept) in [(0, &[1][..]), (2, &[1, 2][..])] {
                let mut regs = vec![Some(crate::Value::String("root".into())); f.registers];
                f.release_at_suspension(pc, &mut regs);
                for (i, slot) in regs.iter().enumerate() {
                    assert_eq!(slot.is_some(), kept.contains(&i), "pc {pc}, slot {i}");
                }
            }
        }
    }

    #[test]
    fn generator_start_and_yield_preserve_cleanup_root_until_resume_dispatch() {
        let mut f = function(vec![
            op(62, 0, 0, 0),
            op(63, 0, 1, (1 << 16) | 2), // delegated yield, next writes value and kind
            op(15, 2, 0, 4),
            op(27, 0, 0, 0),
            op(16, 0, 0, 0),
            op(16, 3, 0, 0), // original root used only on abrupt completion
        ], 64);
        f.is_generator = true;
        f.handlers.push(Handler { start: 2, end: 4, catch_pc: 5, register: 4 });
        let mut f = fixture(f, 4);
        f.prepare_suspensions();
        for (pc, kept) in [(0, &[1, 3][..]), (1, &[3][..])] {
            let mut regs = vec![Some(crate::Value::String("root".into())); f.registers];
            f.release_at_suspension(pc, &mut regs);
            let saved = crate::async_state::SavedRegisters::save(regs, pc == 0);
            for (i, slot) in saved.restore().unwrap().iter().enumerate() {
                assert_eq!(slot.is_some(), kept.contains(&i), "pc {pc}, slot {i}");
            }
        }
    }

    #[test]
    fn await_keeps_both_continuations_until_rejection_or_fulfillment() {
        let mut f = function(vec![op(42, 1, 0, 0), op(16, 2, 0, 0), op(16, 1, 0, 0)], 4);
        f.is_async = true;
        f.handlers.push(Handler {
            start: 0,
            end: 1,
            catch_pc: 2,
            register: 3,
        });
        let f = fixture(f, 3);
        assert_eq!(
            rows(&f),
            [
                (0, Suspend, vec![0]),
                (0, Resume, vec![1]),
                (0, Reject, vec![2, 3]),
                (1, Exit, vec![2]),
                (2, Exit, vec![1]),
            ]
        );
    }

    #[test]
    fn generator_start_preserves_input_and_yield_defines_value_and_kind_on_resume() {
        let mut f = function(
            vec![
                op(62, 0, 0, 0),
                op(63, 1, 0, (1 << 16) | 2),
                op(16, 1, 0, 0),
            ],
            3,
        );
        f.is_generator = true;
        let f = fixture(f, 3);
        assert_eq!(
            rows(&f),
            [
                (0, Entry, vec![1, 2]),
                (1, Suspend, vec![0]),
                (1, Resume, vec![2]),
                (2, Exit, vec![1]),
            ]
        );
    }

    #[test]
    fn backedge_reaches_fixed_point_and_does_not_reapply_parameter_kills() {
        let f = fixture(
            function(
                vec![
                    op(65, 0, 0, 0),
                    op(15, 0, 0, 4),
                    op(3, 2, 1, 0),
                    op(14, 0, 0, 0),
                    op(16, 2, 0, 0),
                    op(3, 1, 1, 0), // unreachable fallthrough
                ],
                4,
            ),
            4,
        );
        assert_eq!(
            rows(&f),
            [
                (0, Entry, vec![3]),
                (1, Jump, vec![0, 1]),
                (1, Normal, vec![2]),
                (4, Exit, vec![2]),
            ]
        );
    }

    #[test]
    fn sequence_third_operand_last_slot_and_overlapping_redefinition() {
        let mut f = fixture(
            function(
                vec![
                    op(0, 255, 0, 0),
                    op(82, 0, 1, 255),
                    op(3, 0, 0, 0),
                    op(16, 0, 0, 0),
                ],
                256,
            ),
            2,
        );
        let reps = f.register_reps.as_mut().unwrap();
        reps[1] = Rep::Number;
        reps[255] = Rep::String;
        assert_eq!(rows(&f), [(1, Normal, vec![255]), (3, Exit, vec![0])]);
    }

    #[test]
    fn throw_writes_only_innermost_handler_then_rethrows_to_outer_handler() {
        let mut f = function(vec![op(27, 0, 0, 0), op(27, 1, 0, 0), op(16, 2, 0, 0)], 3);
        f.handlers.push(Handler {
            start: 0,
            end: 2,
            catch_pc: 2,
            register: 2,
        });
        f.handlers.push(Handler {
            start: 0,
            end: 1,
            catch_pc: 1,
            register: 1,
        });
        let f = fixture(f, 1);
        assert_eq!(
            rows(&f),
            [(0, Catch, vec![0]), (1, Catch, vec![1]), (2, Exit, vec![2]),]
        );
    }

    #[test]
    fn uncaught_call_unwinds_without_killing_a_live_replacement_on_success() {
        let f = fixture(function(vec![op(33, 0, 0, 2 << 16), op(16, 0, 0, 0)], 2), 2);
        assert_eq!(
            rows(&f),
            [
                (0, Unwind, vec![0, 1]),
                (0, Normal, vec![1]),
                (1, Exit, vec![0]),
            ]
        );
    }

    #[test]
    fn string_moves_require_definite_final_reads_and_no_later_writes() {
        let packed = |mut f: Function| {
            f.register_reps = Some(vec![Rep::String; f.registers].into_boxed_slice());
            f.prepare_final_moves();
            f
        };
        let mov = op(3, 1, 0, 0);
        let ret = op(16, 1, 0, 0);
        let store = op(0, 0, 0, 0);
        assert!(packed(fixture(function(vec![mov, ret], 2), 1)).transfers_string(0));

        for (mut f, arity) in [
            (function(vec![mov, op(16, 0, 0, 0)], 2), 1),
            (function(vec![mov, store, ret], 2), 1),
            (function(vec![mov, op(33, 2, 0, 2 << 16), ret], 3), 1),
            (function(vec![op(65, 0, 0, 0), mov, op(14, 0, 0, 0)], 2), 1),
            (function(vec![mov, op(15, 2, 0, 3), ret, store, ret], 3), 3),
            (function(vec![op(3, 0, 0, 0), ret], 2), 2),
            (function(vec![ret, mov], 2), 2),
        ] {
            f = packed(fixture(f, arity));
            assert!(f.final_moves.is_empty());
        }
        let mut f = fixture(function(vec![mov, ret], 2), 1);
        f.prepare_final_moves();
        assert!(!f.transfers_string(0));
        assert_eq!(f.move_operand(0), crate::aot::MOVE_LAST_LEAF);
        f.is_async = true;
        assert!(packed(f).transfers_string(0)); // no await
    }

    #[test]
    fn string_moves_allow_box_and_opaque_destinations_only_from_verified_strings() {
        for opcode in [3, 69] {
            for (source, destination, eligible) in [
                (Rep::String, Rep::Dyn, true),
                (Rep::Dyn, Rep::Dyn, false),
                (Rep::Number, Rep::Dyn, false),
            ] {
                let mut f = fixture(function(vec![op(opcode, 1, 0, 0), op(16, 1, 0, 0)], 2), 1);
                f.register_reps = Some(Box::new([source, destination]));
                f.prepare_final_moves();
                assert_eq!(f.transfers_string(0), eligible);
            }
        }
    }

    #[test]
    fn leaf_moves_require_final_sources_and_stable_destinations_on_all_edges() {
        let mov = op(3, 1, 0, 0);
        let ret = op(16, 1, 0, 0);
        for (code, expected) in [
            (vec![mov, ret], true),
            (vec![op(69, 1, 0, 0), ret], true),
            (vec![mov, op(0, 1, 0, 0), ret], false),
            (vec![mov, op(0, 0, 0, 0), ret], false),
            (vec![mov, op(33, 3, 0, 2 << 16), ret], false),
            (vec![op(65, 0, 0, 0), mov, op(14, 0, 0, 0)], false),
            (vec![mov, op(15, 2, 0, 3), ret, op(0, 1, 0, 0), ret], false),
        ] {
            let mut f = fixture(function(code, 4), 3);
            f.prepare_final_moves();
            assert_eq!(f.move_operand(0) == crate::aot::MOVE_LAST_LEAF, expected);
            if !expected {
                assert!(f.final_moves.is_empty());
            }
        }
        for (catch, result, eligible) in [(2, 1, true), (1, 1, false), (0, 1, false), (2, 0, false)] {
            let mut f = function(
                vec![mov, op(33, 3, 0, (2 << 16) | 1), ret, op(16, result, 0, 0)],
                4,
            );
            f.handlers.push(Handler { start: 1, end: 2, catch_pc: 3, register: catch });
            let mut f = fixture(f, 3);
            f.prepare_final_moves();
            assert_eq!(f.move_operand(0) == crate::aot::MOVE_LAST_LEAF, eligible);
        }
        let mut f = function(vec![mov, op(42, 3, 2, 0), ret], 4);
        f.is_async = true;
        let mut f = fixture(f, 3);
        f.prepare_final_moves();
        assert!(f.final_moves.is_empty());
    }

    #[test]
    fn string_moves_stop_at_await_including_catch_only_paths_and_resume_on_both_tails() {
        let mut f = function(
            vec![
                op(69, 3, 0, 0), // source never reused, but the call can throw into an await
                op(33, 4, 0, (2 << 16) | 1),
                op(16, 3, 0, 0),
                op(42, 4, 2, 0),
                op(69, 3, 1, 0), // fulfilled
                op(16, 3, 0, 0),
                op(3, 3, 1, 0), // rejected
                op(16, 3, 0, 0),
            ],
            5,
        );
        f.is_async = true;
        for (start, catch_pc) in [(1, 3), (3, 6)] {
            f.handlers.push(Handler {
                start,
                end: start + 1,
                catch_pc,
                register: 4,
            });
        }
        let mut f = fixture(f, 3);
        f.register_reps.as_mut().unwrap()[..2].fill(Rep::String);
        f.prepare_final_moves();
        assert!(!f.transfers_string(0));
        assert!(f.transfers_string(4));
        assert!(f.transfers_string(6));
    }

    #[test]
    fn string_moves_require_no_future_generator_snapshot() {
        let mut f = function(
            vec![
                op(69, 3, 0, 0),
                op(62, 0, 0, 0),
                op(69, 3, 1, 0),
                op(63, 4, 3, 5),
                op(69, 3, 2, 0),
                op(16, 3, 0, 0),
            ],
            6,
        );
        f.is_generator = true;
        let mut f = fixture(f, 3);
        f.register_reps.as_mut().unwrap()[..3].fill(Rep::String);
        f.prepare_final_moves();
        assert!(!f.transfers_string(0));
        assert!(!f.transfers_string(2));
        assert!(f.transfers_string(4));
    }

    #[test]
    fn string_moves_preserve_exception_paths_and_source_slot_charges() {
        for (catch_register, result) in [(3, 0), (0, 1), (3, 1)] {
            let mut f = function(
                vec![
                    op(3, 1, 0, 0),
                    op(33, 3, 0, (2 << 16) | 1),
                    op(16, 1, 0, 0),
                    op(16, result, 0, 0),
                ],
                4,
            );
            f.handlers.push(Handler {
                start: 1,
                end: 2,
                catch_pc: 3,
                register: catch_register,
            });
            f = fixture(f, 3);
            f.register_reps = Some(Box::new([Rep::String, Rep::String, Rep::Dyn, Rep::Dyn]));
            f.prepare_final_moves();
            assert_eq!(f.transfers_string(0), catch_register != 0 && result != 0);
        }
    }

    #[test]
    fn borrow_report_requires_one_read_sequence_and_a_live_owner_in_one_block() {
        fn candidates(code: Vec<crate::Instruction>) -> Vec<(usize, usize)> {
            let mut f = fixture(function(code, 4), 1);
            f.register_reps = Some(Box::new([Rep::Dyn, Rep::Dyn, Rep::Primitive(6), Rep::Primitive(6)]));
            let mut found = Vec::new();
            Proof::compute(&f).borrow_candidates(|pc, read| {
                found.push((pc, read));
                Ok(())
            }).unwrap();
            assert!(f.final_moves.is_empty() && f.releases.is_empty());
            found
        }

        let copy = || op(3, 1, 0, 0);
        let inspect = || op(68, 2, 1, 1 << 2);
        let finish = || op(16, 0, 0, 0);
        assert_eq!(candidates(vec![copy(), inspect(), finish()]), [(0, 1)]);
        assert_eq!(candidates(vec![copy(), op(0, 3, 0, 0), inspect(), finish()]), [(0, 2)]);
        assert!(candidates(vec![copy(), inspect(), inspect(), finish()]).is_empty());
        let field = || op(73, 2, 1, 12 << 16);
        let setup = || op(0, 3, 0, 0);
        assert_eq!(candidates(vec![copy(), setup(), field(), field(), finish()]), [(0, 3)]);
        assert_eq!(candidates(vec![copy(), field(), op(3, 3, 2, 0), field(), finish()]), [(0, 3)]);
        let add = |b, c:usize| op(60, 2, b, (c << 16) | 0x106);
        let read = || op(73, 2, 1, 6 << 16);
        assert_eq!(candidates(vec![copy(), read(), add(2, 2), read(), finish()]), [(0, 3)]);
        for word in [0x606, 0xf06] {
            assert_eq!(candidates(vec![copy(), read(), op(60, 2, 2, word), read(), finish()]), [(0, 3)]);
        }
        // A second operand on a unary instruction is invalid even before
        // lifetime analysis. The AOT mutation test checks it independently.
        let malformed = function(vec![copy(), read(), op(60, 2, 2, 0x20606), read(), finish()], 4);
        let error = verify_function_full(&malformed, 1, 0, None, 1, &[Some(2)], &[]).unwrap_err();
        assert!(error.contains("invalid instruction in test at 2"));
        for bad in [op(60, 2, 0, 0xf06), op(60, 2, 2, 0x605),
                    add(0, 2), add(2, 1), op(60, 2, 2, (2 << 16) | 0x406),
                    op(60, 2, 2, (2 << 16) | 0x105)] {
            assert!(candidates(vec![copy(), read(), bad, read(), finish()]).is_empty());
        }
        assert!(candidates(vec![copy(), field(), inspect(), finish()]).is_empty());
        assert!(candidates(vec![copy(), field(), op(65, 0, 0, 0), field(), finish()]).is_empty());
        assert!(candidates(vec![copy(), field(), op(3, 3, 1, 0), field(), finish()]).is_empty());
        assert!(candidates(vec![copy(), field(), op(16, 1, 0, 0)]).is_empty());
        assert!(candidates(vec![copy(), field(), field(), op(16, 2, 0, 0)]).is_empty());
        assert!(candidates(vec![copy(), op(15, 0, 0, 4), copy(), field(), field(), finish()]).is_empty());
        assert!(candidates(vec![copy(), inspect(), op(16, 2, 0, 0)]).is_empty());
        assert!(candidates(vec![copy(), op(0, 0, 0, 0), inspect(), finish()]).is_empty());
        assert!(candidates(vec![copy(), op(65, 0, 0, 0), inspect(), finish()]).is_empty());
        assert!(candidates(vec![copy(), op(15, 0, 0, 3), copy(), inspect(), finish()]).is_empty());
    }

    #[test]
    fn borrow_report_requires_the_comparison_result_and_float_width() {
        for (kind, rep) in [(0, Rep::Number), (6, Rep::Primitive(6)), (9, Rep::Primitive(9))] {
            for selector in [1, 2, 3, 6, 12, 13, 14] {
                let field = if kind == 0 { 11 } else { kind };
                let rhs = if selector == 6 { 0 } else { 2 << 16 };
                let mut f = function(vec![
                    op(3, 1, 0, 0), op(73, 2, 1, field << 16),
                    op(60, 3, 2, rhs | selector << 8 | kind),
                    op(73, 2, 1, field << 16), op(16, 0, 0, 0),
                ], 4);
                f.arity = 1;
                f.machine_numbers = true;
                prepare_handlers(&mut f).unwrap();
                verify_function_full(&f, 1, 0, None, 1, &[Some(2)], &[]).unwrap();
                let mut supported = |input, output| {
                    f.register_reps = Some(Box::new([Rep::Dyn, Rep::Dyn, input, output]));
                    let mut found = Vec::new();
                    Proof::compute(&f).borrow_candidates(|pc, read| {
                        found.push((pc, read));
                        Ok(())
                    }).unwrap();
                    found
                };
                let output = if selector >= 12 { Rep::Bool } else { rep };
                assert_eq!(supported(rep, output), [(0, 3)]);
                assert!(supported(rep, if selector >= 12 { rep } else { Rep::Bool }).is_empty());
                assert!(supported(Rep::Dyn, output).is_empty());
            }
        }
    }

    #[test]
    fn untyped_packages_are_never_analyzed() {
        let mut output = Vec::new();
        let error = crate::tests_v3::serial_package()
            .describe_lifetimes(&mut output)
            .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidInput);
        assert!(output.is_empty());
    }
}
