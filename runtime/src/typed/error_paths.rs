// SilicTS releases at the end of error paths and before loops, build host only. Project license not selected.
use super::liveness::{definitions, difference, through, union, Proof, EMPTY};
use crate::gc_proof::components;
use crate::{can_throw, set_bit, successors, Function, Registers};

/// The successors of an instruction that completes. An error takes the others.
fn normal(f: &Function, pc: usize) -> [Option<usize>; 2] {
    let [first, second] = successors(f, pc);
    let op = &f.code[pc];
    match op.opcode {
        27 => [None, None],
        _ if can_throw(op) => [first, None],
        _ => [first, second],
    }
}

/// The references that each register may hold before each instruction, with or
/// without the paths that start with an error. None marks unreachable code.
fn held(f: &Function, proof: &Proof, releases: &[Registers], errors: bool) -> Vec<Option<Registers>> {
    let mut before = vec![None; f.code.len()];
    let mut entry = EMPTY;
    for r in 0..f.arity {
        set_bit(&mut entry, r);
    }
    before[0] = Some(std::array::from_fn(|i| entry[i] & proof.references[i]));
    let mut work = vec![0];
    while let Some(pc) = work.pop() {
        let kept = difference(before[pc].unwrap(), releases[pc]);
        let next = if errors { successors(f, pc) } else { normal(f, pc) };
        for (edge, next) in next.into_iter().enumerate() {
            let Some(next) = next else { continue };
            // A suspended frame gives up what no continuation reads, also not
            // the handler. The native plan does not count on that for a
            // rejected Promise.
            let kept = if f.code[pc].opcode == 42 && edge == 0 {
                let live = through::<false>(f, pc, &proof.before);
                std::array::from_fn(|i| kept[i] & live[i])
            } else {
                kept
            };
            let written = definitions(f, pc, edge);
            let written = std::array::from_fn(|i| written[i] & proof.references[i]);
            let after = union(before[next].unwrap_or(EMPTY), union(kept, written));
            if before[next] != Some(after) {
                before[next] = Some(after);
                work.push(next);
            }
        }
    }
    before
}

/// Whether each instruction lies on a cycle of the given edges, and its
/// component in the graph.
fn cycles(edges: &[Vec<usize>]) -> (Vec<bool>, Vec<usize>) {
    let component = components(edges);
    let mut cyclic = vec![false; edges.len()];
    for (pc, next) in edges.iter().enumerate() {
        if next.iter().any(|&next| component[next] == component[pc]) {
            cyclic[component[pc]] = true;
        }
    }
    (component.iter().map(|&c| cyclic[c]).collect(), component)
}

/// The instruction before the entry of a loop that can release these values
/// once. A loop over a table without an iterator needs its creation free.
pub(super) fn entry(f: &Function, proof: &Proof, edges: &[Vec<usize>], pc: usize, dead: Registers) -> Option<(usize, Registers)> {
    if f.code[pc].opcode != 55 || f.code[pc].b != 173 {
        return Some((pc, dead));
    }
    let before = pc.checked_sub(1).filter(|&at| proof.reachable[at] && f.code[at].opcode != 42)?;
    let entered = (0..edges.len()).any(|at| at != before && edges[at].contains(&pc));
    (!entered && successors(f, before) == [Some(pc), None])
        .then(|| (before, difference(dead, union(proof.before[before], definitions(f, before, 0)))))
}

/// An await in a loop clears in every pass what the code before the loop left
/// in dead registers. Release these values once, where the loop is entered.
/// The compiler gives such an entry a jump of its own if the instruction
/// before it is part of another loop (`error-exits.mjs`).
fn release_before_loops(f: &Function, proof: &Proof, masks: &mut [Registers]) -> bool {
    let count = f.code.len();
    let all: Vec<Vec<usize>> = (0..count)
        .map(|pc| if proof.reachable[pc] { successors(f, pc).into_iter().flatten().collect() } else { Vec::new() })
        .collect();
    let held_at = held(f, proof, masks, true);
    let mut added = vec![EMPTY; count];
    let mut edges = all.clone();
    // Each round finds the loops of one depth, then opens them at their
    // heads. What is still a cycle lies inside of them.
    loop {
        let (cyclic, component) = cycles(&edges);
        if !cyclic.contains(&true) {
            break;
        }
        let mut waits = vec![false; count];
        let mut written = vec![EMPTY; count];
        let mut heads = vec![false; count];
        heads[0] = true;
        for pc in 0..count {
            let own = component[pc];
            for &next in &all[pc] {
                heads[next] |= component[next] != own;
            }
            if !cyclic[pc] {
                continue;
            }
            waits[own] |= f.code[pc].opcode == 42;
            for (edge, _) in successors(f, pc).into_iter().enumerate().filter(|(_, next)| next.is_some()) {
                written[own] = union(written[own], definitions(f, pc, edge));
            }
        }
        for pc in 0..count {
            let Some(left) = held_at[pc].filter(|_| !cyclic[pc] && f.code[pc].opcode != 42) else { continue };
            for next in normal(f, pc).into_iter().flatten().filter(|&next| cyclic[next] && waits[component[next]]) {
                // An expanded method in the loop would release what a register
                // still holds from here in every pass, before it is replaced.
                let replaced = if f.expanded { EMPTY } else { written[component[next]] };
                let kept = union(proof.before[pc], definitions(f, pc, 0));
                let dead = difference(left, union(union(kept, masks[pc]), replaced));
                if let Some((at, dead)) = entry(f, proof, &all, pc, dead) {
                    added[at] = union(added[at], dead);
                }
            }
        }
        for (pc, next) in edges.iter_mut().enumerate() {
            next.retain(|&next| component[next] != component[pc] || !heads[next]);
        }
    }
    if added.iter().all(|mask| *mask == EMPTY) {
        return false;
    }
    // An outer loop or an earlier one can already have released a value.
    let both: Vec<_> = masks.iter().zip(&added).map(|(&mask, &more)| union(mask, more)).collect();
    let left = held(f, proof, &both, true);
    let mut changed = false;
    for pc in 0..count {
        let held = left[pc].unwrap_or(EMPTY);
        let more: Registers = std::array::from_fn(|i| added[pc][i] & held[i]);
        changed |= more != EMPTY;
        masks[pc] = union(masks[pc], more);
    }
    changed
}

impl Function {
    /// An error can leave values in registers that a pass without an error
    /// never fills: the Error, a rejected Promise, the values of the handler.
    /// If they were dead but still present after the handler, every await and
    /// every expanded method in a loop would clear them again, only because of
    /// the `try` block. Release them where the handler rejoins the other code.
    pub(crate) fn release_error_paths(&mut self) {
        let f = &*self;
        let waits = f.code.iter().any(|op| op.opcode == 42);
        if f.register_reps.is_none() || !(waits || f.expanded && !f.handlers.is_empty()) {
            return;
        }
        let proof = Proof::compute(f);
        let mut masks = vec![EMPTY; f.code.len()];
        for row in &f.releases {
            let shift = row.first as usize % 64;
            masks[row.pc as usize][row.first as usize / 64] |= u64::from(row.dead) << shift;
        }
        let usual = held(f, &proof, &masks, false);
        let all = held(f, &proof, &masks, true);
        let mut early = Vec::new();
        let edges: Vec<Vec<usize>> = (0..f.code.len()).map(|pc| normal(f, pc).into_iter().flatten().collect()).collect();
        let (repeats, _) = cycles(&edges);
        for pc in 0..f.code.len() {
            let (Some(left), None) = (all[pc], usual[pc]) else { continue };
            for next in normal(f, pc).into_iter().flatten() {
                let Some(expected) = usual[next] else { continue };
                let kept = union(proof.before[pc], definitions(f, pc, 0));
                let dead = difference(difference(left, kept), union(expected, masks[pc]));
                // A release in a loop would run in every pass. The compiler gives
                // the exit of such a loop a jump of its own (`error-exits.mjs`).
                if dead != EMPTY && !repeats[pc] {
                    early.push((pc, dead));
                }
            }
        }
        let mut changed = !early.is_empty();
        for (at, dead) in early {
            masks[at] = union(masks[at], dead);
        }
        changed |= waits && release_before_loops(f, &proof, &mut masks);
        if changed {
            let references = proof.references;
            self.set_releases(&masks, &references);
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::tests::{function, instruction as op};
    use crate::typed::Rep;
    use crate::{Handler, Instruction};

    fn rows(code: Vec<Instruction>, end: usize) -> Vec<(u16, u32)> {
        let mut f = function(code, 6);
        f.arity = 1;
        f.is_async = true;
        f.handler_at = (0..f.code.len()).map(|pc| (pc < end).then_some(0)).collect();
        f.handlers = vec![Handler { start: 0, end, catch_pc: end, register: 3 }];
        // Register 5 is a number, every other one can hold a reference.
        f.register_reps = Some((0..6).map(|r| if r == 5 { Rep::Number } else { Rep::Dyn }).collect());
        f.prepare_releases();
        f.release_error_paths();
        f.releases.iter().map(|row| (row.pc, row.dead)).collect()
    }

    // r1 is a Promise of the error path, r2 is awaited in every pass.
    fn body(last: Instruction) -> Vec<Instruction> {
        vec![
            op(65, 0, 0, 0),
            op(15, 5, 0, 4),
            op(45, 1, 0, 0),
            op(27, 0, 0, 0),
            op(42, 4, 2, 0),
            op(14, 0, 0, 0),
            op(3, 5, 5, 0),
            last,
            op(16, 5, 0, 0),
        ]
    }

    #[test]
    fn an_error_path_releases_its_values_before_it_rejoins() {
        // The Error in r3 and the Promise in r1 end with the jump back.
        assert_eq!(rows(body(op(14, 0, 0, 0)), 6), [(7, 1 << 1 | 1 << 3)]);
    }

    #[test]
    fn a_loop_of_an_error_path_releases_only_after_its_last_pass() {
        // The handler is a loop. `exit` is the instruction that its test leads to.
        let code = |exit| {
            vec![
                op(65, 0, 0, 0),
                op(15, 5, 0, 4),
                op(45, 1, 0, 0),
                op(27, 0, 0, 0),
                op(42, 4, 2, 0),
                op(14, 0, 0, 0),
                op(65, 0, 0, 0),
                op(15, 5, 0, exit),
                op(3, 5, 5, 0),
                op(14, 0, 0, 6),
                op(14, 0, 0, 0),
            ]
        };
        assert_eq!(rows(code(10), 6), [(10, 1 << 1 | 1 << 3)]);
        assert_eq!(rows(code(0), 6), []);
    }

    #[test]
    fn values_from_before_a_loop_with_an_await_end_at_its_entry() {
        // r0 is an argument and r1 a Promise. Nothing reads them after the
        // entry of a loop. The second loop runs in every pass of the first.
        let code = vec![
            op(45, 1, 2, 0),
            op(3, 5, 5, 0),
            op(65, 0, 0, 0),
            op(15, 5, 0, 10),
            op(45, 1, 2, 0),
            op(3, 5, 5, 0),
            op(65, 0, 0, 0),
            op(15, 5, 0, 2),
            op(42, 4, 2, 0),
            op(14, 0, 0, 6),
            op(16, 5, 0, 0),
        ];
        // The outer loop fills r1 and r4 itself. The inner one clears r1 at
        // its entry and fills only r4.
        assert_eq!(rows(code.clone(), 10), [(1, 1 << 0), (5, 1 << 1)]);
        // Without an await, no loop needs it.
        let mut code = code;
        code[8] = op(3, 5, 5, 0);
        assert_eq!(rows(code, 10), []);
    }

    #[test]
    fn a_loop_in_front_of_a_loop_with_an_await_stays_free_of_releases() {
        // The first loop has no await. Its test leads to the second one, at
        // `entry` either directly or with a jump of its own.
        let code = |entry| {
            vec![
                op(45, 1, 2, 0),
                op(65, 0, 0, 0),
                op(15, 5, 0, entry),
                op(3, 5, 5, 0),
                op(14, 0, 0, 1),
                op(14, 0, 0, 6),
                op(65, 0, 0, 0),
                op(15, 5, 0, 10),
                op(42, 4, 2, 0),
                op(14, 0, 0, 6),
                op(16, 5, 0, 0),
            ]
        };
        assert_eq!(rows(code(6), 0), []);
        assert_eq!(rows(code(5), 0), [(5, 1 << 0 | 1 << 1)]);
    }

    #[test]
    fn an_iterator_creation_stays_free_of_releases() {
        let mut code = vec![
            op(45, 1, 2, 0),
            op(3, 5, 5, 0),
            op(55, 3, 173, 1 << 16 | 2),
            op(65, 0, 0, 0),
            op(15, 5, 0, 7),
            op(42, 4, 3, 0),
            op(14, 0, 0, 3),
            op(16, 5, 0, 0),
        ];
        assert_eq!(rows(code.clone(), 0), [(1, 1 << 0 | 1 << 1)]);
        // The instruction before it is no place if a branch can pass it.
        code[1] = op(15, 5, 0, 2);
        assert_eq!(rows(code, 0), []);
    }

    #[test]
    fn a_path_that_leaves_the_function_releases_nothing() {
        assert_eq!(rows(body(op(16, 5, 0, 0)), 6), []);
    }

    #[test]
    fn a_value_that_the_last_instruction_reads_stays() {
        assert_eq!(rows(body(op(15, 3, 0, 0)), 6), [(7, 1 << 1)]);
    }
}
