// SilicTS releases at the end of error paths, build host only. Project license not selected.
use super::liveness::{definitions, difference, union, Proof, EMPTY};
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
            // A suspended frame gives up what no continuation reads. The native
            // plan does not count on that for a rejected Promise.
            let kept = if f.code[pc].opcode == 42 && edge == 0 {
                std::array::from_fn(|i| kept[i] & proof.before[next][i])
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

/// The outermost loop around an instruction that only an error can enter, with
/// the one instruction before it. None if the loop has another entry.
fn error_loop(f: &Function, usual: &[Option<Registers>], pc: usize) -> Option<Result<(usize, usize), ()>> {
    let jumps = |at: usize| normal(f, at).into_iter().flatten();
    let (mut head, mut end) = (pc, pc);
    // Loops of a function follow the order of its code.
    loop {
        let wider = (0..f.code.len())
            .filter(|&at| usual[at].is_none() && at >= end)
            .flat_map(|at| jumps(at).map(move |to| (to, at)))
            .find(|&(to, at)| to <= head && usual[to].is_none() && (to, at) != (head, end));
        match wider {
            Some(found) => (head, end) = found,
            None => break,
        }
    }
    if (head, end) == (pc, pc) && !jumps(pc).any(|to| to == pc) {
        return None;
    }
    let inside = |at: usize| (head..=end).contains(&at);
    let entered = head > 0
        && usual[head - 1].is_none()
        && (0..f.code.len()).filter(|&at| !inside(at)).all(|at| {
            successors(f, at).into_iter().flatten().all(|to| !inside(to) || (at, to) == (head - 1, head))
        });
    Some(if entered { Ok((head, end)) } else { Err(()) })
}

impl Function {
    /// An error can leave values in registers that a pass without an error
    /// never fills: the Error, a rejected Promise, the values of the handler.
    /// If they were dead but still present after the handler, every await and
    /// every expanded method in a loop would clear them again, only because of
    /// the `try` block. Release them where the handler rejoins the other code.
    pub(crate) fn release_error_paths(&mut self) {
        let f = &*self;
        if f.register_reps.is_none()
            || f.handlers.is_empty()
            || !(f.expanded || f.code.iter().any(|op| op.opcode == 42))
        {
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
        for pc in 0..f.code.len() {
            let (Some(left), None) = (all[pc], usual[pc]) else { continue };
            for next in normal(f, pc).into_iter().flatten() {
                let Some(expected) = usual[next] else { continue };
                let kept = union(proof.before[pc], definitions(f, pc, 0));
                let mut dead = difference(difference(left, kept), union(expected, masks[pc]));
                if dead == EMPTY {
                    continue;
                }
                // A release in a loop would run in every pass. Release before
                // the loop what no pass makes, and leave the rest to the await.
                let at = match error_loop(f, &usual, pc) {
                    None => pc,
                    Some(Err(())) => continue,
                    Some(Ok((head, end))) => {
                        let (at, Some(present)) = (head - 1, all[head - 1]) else { continue };
                        dead = std::array::from_fn(|i| dead[i] & present[i]);
                        dead = difference(dead, union(proof.before[at], masks[at]));
                        for pc in at..=end {
                            for (edge, next) in successors(f, pc).into_iter().enumerate() {
                                if next.is_some() {
                                    dead = difference(dead, definitions(f, pc, edge));
                                }
                            }
                        }
                        at
                    }
                };
                early.push((at, dead));
            }
        }
        let changed = early.iter().any(|&(_, dead)| dead != EMPTY);
        for (at, dead) in early {
            masks[at] = union(masks[at], dead);
        }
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
    fn a_loop_of_an_error_path_keeps_its_releases_outside() {
        // The handler ends with a loop. Only its exit rejoins the other code.
        let code = vec![
            op(65, 0, 0, 0),
            op(15, 5, 0, 4),
            op(45, 1, 0, 0),
            op(27, 0, 0, 0),
            op(42, 4, 2, 0),
            op(14, 0, 0, 0),
            op(3, 5, 5, 0),
            op(65, 0, 0, 0),
            op(15, 5, 0, 0),
            op(3, 5, 5, 0),
            op(14, 0, 0, 7),
        ];
        assert_eq!(rows(code, 6), [(6, 1 << 1 | 1 << 3)]);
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
