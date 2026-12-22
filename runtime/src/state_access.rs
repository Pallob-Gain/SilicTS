// SilicTS proofs for direct state access in native code. Project license not selected.
use crate::{typed, Package};

/// What a reached state operation knows about one per-invocation mask.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StateMask {
    /// Every invocation has a null mask, so nothing is recorded.
    Absent,
    /// Every invocation has a mask that covers all states.
    Present,
    Unknown,
}

/// The invocations that can run one function.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StateAccess {
    /// Only a binding records what it reads.
    pub reads: StateMask,
    /// Events and owner turns record what they change. Startup does not.
    pub writes: StateMask,
    /// A worker owns no states. Its access must reach the helper and trap.
    pub worker: bool,
}

fn reachable(edges: &[Vec<usize>], roots: impl IntoIterator<Item = usize>) -> Vec<bool> {
    let mut seen = vec![false; edges.len()];
    let mut work: Vec<_> = roots.into_iter().collect();
    while let Some(id) = work.pop() {
        if !std::mem::replace(&mut seen[id], true) {
            work.extend_from_slice(&edges[id]);
        }
    }
    seen
}

fn classify(binding: bool, startup: bool, event: bool, indirect: bool, threads: bool) -> StateAccess {
    StateAccess {
        reads: match (binding, startup || event, indirect) {
            (true, false, false) => StateMask::Present,
            (false, _, false) => StateMask::Absent,
            _ => StateMask::Unknown,
        },
        writes: if event && !startup && !binding && !indirect { StateMask::Present } else { StateMask::Unknown },
        worker: indirect && threads,
    }
}

impl Package {
    /// The slot tag of each state that always holds one storage-free kind.
    /// The initial constant fixes it: see `typed::state_rep`.
    pub fn aot_state_tags(&self) -> Vec<Option<u8>> {
        use typed::Rep;
        self.states.iter().map(|state| match typed::state_rep(&state.initial) {
            rep @ (Rep::Number | Rep::Bool | Rep::Primitive(1..=9)) => Some(rep.id()),
            _ => None,
        }).collect()
    }

    /// Follow direct calls from the entries of the host. A closure can run in
    /// any invocation, and a suspended body can resume in a later owner turn.
    pub fn aot_state_access(&self) -> Vec<StateAccess> {
        let mut edges = vec![Vec::new(); self.functions.len()];
        let mut indirect = Vec::new();
        for (id, function) in self.functions.iter().enumerate() {
            if function.is_async || function.is_generator { indirect.push(id); }
            for op in &function.code {
                match op.opcode {
                    33 => edges[id].push(op.b),
                    36 | 41 | 61 => indirect.push(op.b),
                    _ => {}
                }
            }
        }
        let indirect = reachable(&edges, indirect);
        let binding = reachable(&edges, self.bindings.iter().map(|binding| binding.function));
        let startup = reachable(&edges, self.startup);
        let event = reachable(&edges, crate::external_entries(None, &self.events, &[],
            self.on_data.as_deref(), self.hardware.as_ref()));
        let threads = self.native_imports.iter().any(|import| import.name() == "silicts.thread.spawn");
        (0..self.functions.len())
            .map(|id| classify(binding[id], startup[id], event[id], indirect[id], threads))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_mask_is_certain_only_when_every_caller_agrees() {
        use StateMask::{Absent, Present, Unknown};
        let of = |binding, startup, event, indirect| {
            let access = classify(binding, startup, event, indirect, true);
            assert_eq!(access.worker, indirect);
            (access.reads, access.writes)
        };
        assert_eq!(of(true, false, false, false), (Present, Unknown));
        assert_eq!(of(false, false, true, false), (Absent, Present));
        assert_eq!(of(false, true, false, false), (Absent, Unknown));
        assert_eq!(of(false, true, true, false), (Absent, Unknown));
        for (startup, event) in [(true, false), (false, true)] {
            assert_eq!(of(true, startup, event, false), (Unknown, Unknown));
        }
        for roots in 0..8 {
            assert_eq!(of(roots & 1 != 0, roots & 2 != 0, roots & 4 != 0, true), (Unknown, Unknown));
        }
        assert!(!classify(false, false, true, true, false).worker);
    }

    #[test]
    fn calls_carry_their_entry_to_every_callee() {
        let edges = [vec![1], vec![2, 1], vec![], vec![2]];
        assert_eq!(reachable(&edges, [0]), [true, true, true, false]);
        assert_eq!(reachable(&edges, [3]), [false, false, true, true]);
        assert_eq!(reachable(&edges, []), [false; 4]);
    }
}
