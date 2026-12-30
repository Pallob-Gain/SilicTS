// SilicTS scalar replacement of local record reads. Project license not selected.
use super::{Analysis, Constant, Constructors, Function, Kind, Operation, Program};
use crate::values::{writes, NativeUses};
use std::fmt::Write;

pub(super) struct Read {
    site: usize,
    register: usize,
    kind: Kind,
    widened: bool,
}

impl Constructors {
    /// A scalar-only allocation still happens at its original PC and its
    /// actual owner still moves, drops and remains comparable. Within a
    /// straight-line interval the values just stored are already in SSA.
    /// Keep those bits, never an address into an owner or register arena.
    pub(super) fn plan_forwards(&mut self, p: &Program, f: &Function, a: &Analysis, join: &[bool]) {
        if self.sites.is_empty()
            || f.is_generator
            || !f
                .blocks
                .iter()
                .any(|b| matches!(b.operation, Operation::Value { opcode: 73, .. }))
        {
            return;
        }
        // Even a pure kernel can take a depth fallback through its frame.
        // Check managed consumers along every edge, including backedges.
        let managed: Vec<_> = f
            .blocks
            .iter()
            .map(|b| {
                !a.pure[b.pc]
                    || matches!(
                        b.operation,
                        Operation::Call { .. } | Operation::Value { opcode: 70, .. }
                    )
            })
            .collect();
        let Some(uses) = NativeUses::managed(f, &managed) else {
            return;
        };
        for (&site, stores) in &self.sites {
            let Operation::Value {
                a: owner, b: id, ..
            } = f.blocks[site].operation
            else {
                continue;
            };
            let Constant::RecordLayout(fields, _) = &p.constants[id] else {
                continue;
            };
            let mut aliases = vec![false; f.registers];
            aliases[owner] = true;
            // Limit live ranges. Never cross an independent entry, a call,
            // a mutation or a publication of this object.
            for block in f.blocks[site + 1..].iter().take(32) {
                let pc = block.pc;
                if join[pc] {
                    break;
                }
                for row in f.releases_at(pc) {
                    let mut bits = row.dead;
                    while bits != 0 {
                        let reg = usize::from(row.first) + bits.trailing_zeros() as usize;
                        if let Some(flag) = aliases.get_mut(reg) {
                            *flag = false;
                        }
                        bits &= bits - 1;
                    }
                }
                match block.operation {
                    Operation::Value {
                        opcode: 3,
                        a: dst,
                        b: src,
                        c,
                    } => {
                        let copied = aliases[src];
                        if c != 0 {
                            aliases[src] = false;
                        }
                        aliases[dst] = copied;
                        continue;
                    }
                    Operation::Value {
                        opcode: 73,
                        a: dst,
                        b: src,
                        c,
                    } if aliases[src] => {
                        // The high byte is a checked ordinal hint. Match the
                        // exact key and kind too, just as checked_field does.
                        let Some(Constant::String(key)) = p.constants.get(c & 0xffff) else {
                            break;
                        };
                        let Some(i) = fields
                            .iter()
                            .position(|(name, tag)| name == key && *tag == (c >> 16) as u8)
                        else {
                            break;
                        };
                        if c >> 24 != 0 && c >> 24 != i + 1 {
                            break;
                        }
                        let kind = super::super::field_kind(c);
                        if dst < f.arity
                            || super::super::verified_kind(f, dst) != Some(kind)
                            || a.kinds[dst] != kind
                            || uses.needs(pc + 1, dst)
                        {
                            break;
                        }
                        self.forwarded.insert(
                            pc,
                            Read {
                                site,
                                register: stores[i].register,
                                kind,
                                widened: stores[i].kind == Kind::UInt32,
                            },
                        );
                    }
                    // No alias may escape into a callee, closure or cell.
                    // A D7 receiver loan is also a boundary (ProvenUnwrap):
                    // keep its checked reads for the independent owner audit.
                    Operation::Value { .. } if a.pure[pc] => {}
                    _ => break,
                }
                for r in writes(block.operation).into_iter().flatten() {
                    aliases[r] = false;
                }
            }
        }
    }

    pub(in crate::scalar) fn forwards(&self, pc: usize) -> bool {
        self.forwarded.contains_key(&pc)
    }

    /// Whether a later read takes a field from the native code of this site.
    pub(super) fn forwards_from(&self, site: usize) -> bool { self.forwarded.values().any(|read| read.site == site) }

    /// Grouped construction covers several iterations at one label.
    pub(in crate::scalar) fn has_runs(&self) -> bool {
        !self.runs.is_empty()
    }

    pub(in crate::scalar) fn forward(
        &self,
        out: &mut String,
        pc: usize,
        dst: usize,
        next: &str,
    ) -> bool {
        let Some(read) = self.forwarded.get(&pc) else {
            return false;
        };
        let field = if read.widened { "num" } else { "src" };
        // The destination has no previous owner or future managed reader.
        // The usual effect PC, releases and charge already ran before this.
        writeln!(
            out,
            "  store {} %init_{field}_{}_{}, ptr %r{dst}
  store i1 false, ptr %dirty_{dst}
  br label %{next}",
            read.kind.llvm(),
            read.site,
            read.register
        )
        .unwrap();
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scalar::tests::guard_program;
    use Operation::Value as V;

    fn fixture(extra: Operation) -> Program {
        let mut p = guard_program(
            vec![
                V {
                    opcode: 0,
                    a: 0,
                    b: 1,
                    c: 0,
                },
                V {
                    opcode: 0,
                    a: 1,
                    b: 0,
                    c: 0,
                },
                V {
                    opcode: 72,
                    a: 2,
                    b: 6,
                    c: 2 << 16,
                },
                V {
                    opcode: 3,
                    a: 3,
                    b: 2,
                    c: 0,
                },
                extra,
                V {
                    opcode: 73,
                    a: 4,
                    b: 3,
                    c: (1 << 24) | (11 << 16) | 3,
                },
                V {
                    opcode: 5,
                    a: 5,
                    b: 4,
                    c: 1,
                },
                Operation::Return { register: 5 },
            ],
            6,
            0,
        );
        p.constants
            .push(Constant::RecordLayout(vec![("x".into(), 11)], 0));
        p.functions[0].verified_tags = vec![None, Some(1), None, None, Some(1), Some(1)];
        p
    }

    fn forwards(p: &Program) -> bool {
        let f = &p.functions[0];
        let mut a = Analysis::plain(f);
        for r in [1, 4, 5] {
            a.kinds[r] = Kind::Number;
        }
        a.pure[1] = true;
        a.pure[6] = true;
        Constructors::analyze(p, f, &a).forwarded.contains_key(&5)
    }

    #[test]
    fn read_requires_the_same_live_alias_key_kind_and_slot() {
        let mut p = fixture(V {
            opcode: 3,
            a: 2,
            b: 3,
            c: 0,
        });
        assert!(forwards(&p));
        for c in [2 << 24 | 11 << 16 | 3, 12 << 16 | 3, 11 << 16 | 4] {
            p.functions[0].blocks[5].operation = V {
                opcode: 73,
                a: 4,
                b: 3,
                c,
            };
            assert!(!forwards(&p));
        }
        for op in [
            V {
                opcode: 3,
                a: 3,
                b: 0,
                c: 0,
            },
            V {
                opcode: 3,
                a: 2,
                b: 3,
                c: uvm_runtime::aot::MOVE_OWNED,
            },
            V {
                opcode: 74,
                a: 2,
                b: 1,
                c: (11 << 16) | 3,
            },
            Operation::Jump { target: 5 },
        ] {
            assert!(!forwards(&fixture(op)));
        }
        let mut released = fixture(V {
            opcode: 3,
            a: 2,
            b: 3,
            c: 0,
        });
        released.functions[0]
            .releases
            .push(uvm_runtime::aot::SuspendMask {
                pc: 5,
                first: 0,
                dead: 1 << 3,
            });
        assert!(!forwards(&released));
    }

    #[test]
    fn no_shortcut_across_a_second_entry_or_to_a_managed_result() {
        let mut p = fixture(V {
            opcode: 3,
            a: 2,
            b: 3,
            c: 0,
        });
        p.functions[0].blocks[7].operation = Operation::Return { register: 4 };
        assert!(!forwards(&p));
        p.functions[0].blocks[7].operation = Operation::Jump { target: 5 };
        assert!(!forwards(&p));
    }
}
