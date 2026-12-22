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

    /// For each register of each function, the slot tag of the captured variables
    /// whose cells it can hold. All their writes have one scalar or string kind, and
    /// no access of theirs can come before the first assignment.
    pub fn aot_cell_tags(&self) -> Vec<Vec<Option<u8>>> {
        use typed::{cells::Cells, Rep};
        let external: Vec<_> = crate::external_entries(self.startup, &self.events, &self.bindings,
            self.on_data.as_deref(), self.hardware.as_ref()).collect();
        Cells::new(&self.functions, &external).assigned_kinds(&self.functions).into_iter()
            .map(|slots| slots.into_iter().map(|kind| match kind {
                Some(rep @ (Rep::Number | Rep::Bool | Rep::String | Rep::Primitive(1..=9))) => Some(rep.id()),
                _ => None,
            }).collect()).collect()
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
    fn a_package_gives_every_function_the_masks_of_its_entries() {
        use crate::tests::{fixture, function, instruction};
        use StateMask::{Absent, Present, Unknown};
        // The operations that name another function.
        const CALL: u8 = 33;
        const CLOSURE: u8 = 36;
        const ASYNC_CALL: u8 = 41;
        const GENERATOR: u8 = 61;
        let bodies: [(&str, &[(u8, usize)], _, _); 15] = [
            ("0 binding", &[(CALL, 1), (CALL, 5)], Present, Unknown),
            ("1 binding helper", &[(CALL, 2)], Present, Unknown),
            ("2 inner binding helper", &[], Present, Unknown),
            ("3 event", &[(CALL, 4), (CALL, 5)], Absent, Present),
            ("4 event helper", &[], Absent, Present),
            ("5 shared helper", &[(CALL, 6)], Unknown, Unknown),
            ("6 inner shared helper", &[], Unknown, Unknown),
            ("7 startup", &[(CALL, 8), (CLOSURE, 9), (ASYNC_CALL, 11), (GENERATOR, 12)], Absent, Unknown),
            ("8 startup helper", &[], Absent, Unknown),
            ("9 event and closure", &[(CALL, 10)], Unknown, Unknown),
            ("10 closure helper", &[], Unknown, Unknown),
            ("11 async target", &[], Unknown, Unknown),
            ("12 generator target", &[], Unknown, Unknown),
            ("13 suspending event", &[], Unknown, Unknown),
            ("14 data handler", &[], Absent, Present),
        ];
        let mut package = fixture();
        package.functions = bodies.iter().map(|(_, targets, ..)| {
            let mut code: Vec<_> = targets.iter().map(|&(opcode, target)| instruction(opcode, 0, target, 0)).collect();
            code.push(instruction(16, 0, 0, 0));
            function(code, 1)
        }).collect();
        package.functions[13].is_async = true;
        package.bindings[0].function = 0;
        package.events = vec![None, Some(3), Some(9), Some(13)];
        package.startup = Some(7);
        package.on_data = Some(vec![None, Some(14)]);
        let check = |package: &Package, threads: bool| {
            let found = package.aot_state_access();
            for (id, ((name, _, reads, writes), found)) in bodies.iter().zip(&found).enumerate() {
                let worker = threads && (9..=13).contains(&id);
                assert_eq!(*found, StateAccess { reads: *reads, writes: *writes, worker }, "{name}");
            }
        };
        check(&package, false);
        // Only a program that starts threads can run a closure in a worker.
        #[cfg(feature = "threading")]
        {
            package.native_imports = vec![crate::native::Import::Thread(crate::threading::Operation::Spawn)];
            check(&package, true);
        }
    }

    #[test]
    fn calls_carry_their_entry_to_every_callee() {
        let edges = [vec![1], vec![2, 1], vec![], vec![2]];
        assert_eq!(reachable(&edges, [0]), [true, true, true, false]);
        assert_eq!(reachable(&edges, [3]), [false, false, true, true]);
        assert_eq!(reachable(&edges, []), [false; 4]);
    }
}
