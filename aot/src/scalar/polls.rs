// SilicTS fixed native collection-point analysis. Project license not selected.
// This concerns cycle collection only. Checkpoints, failure observation,
// cancellation and Operation::Poll are emitted exactly as before.
use super::{borrows::Borrows, lookup, seq, Analysis, Function, Operation};
use crate::values::successors;
use std::collections::VecDeque;
use uvm_runtime::aot::GC_FRESH;

#[derive(Default)]
pub(super) struct Polls {
    fresh: Vec<bool>,
    breaks: Vec<bool>,
}

impl Polls {
    pub(super) fn plan(
        f: &Function, analysis: &Analysis, mixed: bool, buffers: &seq::Loops, dense: &lookup::Dense, borrows: &Borrows,
    ) -> Self {
        let text = |r: usize| f.verified_tags.get(r) == Some(&Some(3));
        Self::flow(f, &analysis.resumes, |pc, incoming| {
            let op = f.blocks[pc].operation;
            match op {
                // On their successful edges these helpers have polled and
                // cannot grow storage. A skipped poll already implies freshness.
                _ if f.clock_binding(op).is_some() => true,
                // A borrowed record gives its class without a poll.
                Operation::Value { opcode: 55, b: 218, .. } if borrows.tests(pc) => incoming,
                Operation::Value { opcode: 55, b: 215 | 218, .. } => true,
                // Text lengths, code units, searches and switches. Their direct forms
                // poll as well, and no result can own storage.
                Operation::Value { opcode: 55, b: 64 | 66 | 69..=72 | 211 | 236, a, .. } if f.storage_free(a) => true,
                // So does the direct form of parseInt.
                Operation::Value { opcode: 55, b: 114, a, .. } if f.storage_free(a) => true,
                // A character or a piece is no node of the collector either.
                Operation::Value { opcode: 55, b: 65 | 67 | 68 | 237, a, .. } if text(a) => true,
                Operation::Value { opcode: 81, a, b, .. } if text(a) && text(b) => true,
                Operation::Value { opcode: 84, a, b, c: 0 } if f.storage_free(a) && text(b) => incoming,
                // A text replaces another text.
                Operation::Value { opcode: 9, a, .. } if f.storage_free(a) => incoming,
                Operation::Value { opcode: 0 | 3 | 38, a, .. } if text(a) => incoming,
                Operation::Value { opcode: 55, a, b, .. }
                    if matches!(b, 163 | 169) || matches!(b, 161 | 217) && f.storage_free(a) =>
                {
                    // A pinned window may bypass the helper altogether.
                    incoming || !dense.can_bypass(pc)
                }
                Operation::Value { opcode: 54, b: 3 | 7 | 26 | 36 | 38..=46, .. } => {
                    incoming || !buffers.can_bypass_reads()
                }
                Operation::Poll | Operation::Jump { .. } | Operation::Branch { .. }
                | Operation::KnownTagTest { .. } | Operation::ProvenUnwrap => incoming,
                Operation::Value { opcode: 3 | 85, a, .. } if f.storage_free(a) => incoming,
                Operation::Value { opcode: 0 | 3 | 5..=13 | 60 | 68 | 70, .. }
                    if analysis.pure[pc] => incoming,
                // A mixed read can join a managed expression (string ADD).
                Operation::Value { opcode: 4, .. } if analysis.pure[pc] && !mixed => incoming,
                // Includes calls, suspension and all mutating or unknown
                // selectors. In particular, 214/216 can allocate a pair or
                // signal storage pressure on the ordinary cursor fallback.
                _ => false,
            }
        })
    }

    // A fact is true only when all reaching paths agree. Each PC is first
    // reached once and can subsequently lose freshness at most once. A
    // successful numeric cursor projection also goes directly to its end
    // with fresh=true (poll then arithmetic only), so that extra predecessor
    // cannot weaken the meet on the ordinary path.
    fn flow(f: &Function, resumes: &[usize], transfer: impl Fn(usize, bool) -> bool) -> Self {
        let mut states = vec![None; f.blocks.len()];
        let mut work = VecDeque::new();
        let catches = f.blocks.iter().filter_map(|block| block.catch.map(|catch| catch.block));
        for pc in std::iter::once(0).chain(resumes.iter().copied()).chain(catches) {
            if states[pc].replace(false).is_none() {
                work.push_back(pc);
            }
        }
        while let Some(pc) = work.pop_front() {
            let outgoing = transfer(pc, states[pc].unwrap());
            successors(f, pc, |next| {
                if states[next].is_none() || states[next] == Some(true) && !outgoing {
                    states[next] = Some(outgoing);
                    work.push_back(next);
                }
            });
        }
        Self {
            fresh: states.into_iter().map(|state| state == Some(true)).collect(),
            breaks: (0..f.blocks.len()).map(|pc| !transfer(pc, true)).collect(),
        }
    }

    /// Can this instruction make a collection due?
    pub(super) fn breaks(&self, pc: usize) -> bool { self.breaks[pc] }

    pub(super) fn hint(&self, pc: usize) -> usize {
        if self.fresh.get(pc) == Some(&true) { GC_FRESH } else { 0 }
    }
}
