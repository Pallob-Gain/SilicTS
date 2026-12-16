// SilicTS fixed AOT record initialization. Project license not selected.
//! Bind the layout to the allocation site. The MCU reserves the object and
//! charges its quota, but never walks the field descriptors to construct it.
use super::{Analysis, Constant, Function, Kind, Operation, Program};
use crate::values::{reads, writes};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write;
use uvm_runtime::aot::{FixedLayout, TRAP};

struct Store {
    offset: u16,
    register: usize,
    kind: Kind,
    temporary: bool,
}

#[derive(Default)]
pub(super) struct Constructors {
    sites: BTreeMap<usize, Vec<Store>>,
    markers: BTreeSet<usize>,
    array_sites: BTreeSet<usize>,
}

impl Constructors {
    pub(super) fn analyze(program: &Program, f: &Function, analysis: &Analysis) -> Self {
        use Operation::Value as V;
        let mut result = Self::default();
        if analysis.suspends
            || f.verified_tags.is_empty()
            || !f
                .blocks
                .iter()
                .any(|b| matches!(b.operation, V { opcode: 72, .. }))
        {
            return result;
        }
        // At a join, a lexical last writer is not necessarily the reaching
        // writer. Forget all origins there. Reuse across a join would also
        // require proving the same lifetime on *every* exceptional edge.
        let mut join = vec![false; f.blocks.len()];
        let mut uses = vec![0u32; f.registers];
        let mut defs = vec![0u32; f.registers];
        for b in &f.blocks {
            match b.operation {
                Operation::Branch { when_false: t, .. } | Operation::Jump { target: t } => {
                    join[t] = true
                }
                _ => {}
            }
            if let Some(c) = b.catch {
                join[c.block] = true;
                defs[c.register] += 1;
            }
            reads(b.operation, |r| uses[r] += 1);
            for r in writes(b.operation).into_iter().flatten() {
                defs[r] += 1;
            }
        }
        let private = |r: usize| r >= f.arity && defs[r] == 1 && uses[r] == 1;
        let mut last = vec![None; f.registers];
        let mut start = 0;
        for b in &f.blocks {
            let pc = b.pc;
            if join[pc] {
                start = pc;
            }
            if let V {
                opcode: 72,
                a: dst,
                b: layout,
                c,
                ..
            } = b.operation
            {
                let base = c & 0xffff;
                let build = || {
                    let Constant::RecordLayout(fields, _) = program.constants.get(layout)? else {
                        return None;
                    };
                    let marker: usize = last[base]?;
                    if marker < start || fields.len() + 1 != c >> 16 {
                        return None;
                    }
                    // Only the literal undefined marker means sealed storage.
                    // Null and class prototypes have observable identity.
                    let V {
                        opcode: 0,
                        b: literal,
                        ..
                    } = f.blocks[marker].operation
                    else {
                        return None;
                    };
                    if !matches!(program.constants[literal], Constant::Undefined) {
                        return None;
                    }
                    let offsets = FixedLayout::offsets(fields).ok()?;
                    let mut stores = Vec::with_capacity(fields.len());
                    for (i, ((_, tag), offset)) in fields.iter().zip(offsets).enumerate() {
                        let r = base + i + 1;
                        let def = last[r]?;
                        let kind = analysis.kinds[r];
                        if def < start
                            || !analysis.pure[def]
                            || analysis.omitted[def].is_some()
                            || !kind.native()
                            || match kind {
                                Kind::UInt32 => *tag != 11,
                                _ => kind.tag() != u32::from(*tag),
                            }
                        {
                            return None;
                        }
                        stores.push(Store {
                            offset,
                            register: r,
                            kind,
                            temporary: private(r),
                        });
                    }
                    Some((marker, stores))
                };
                if let Some((marker, stores)) = build() {
                    if private(base) {
                        result.markers.insert(marker);
                    }
                    if join.get(pc + 1) == Some(&false) && matches!(f.blocks.get(pc + 1).map(|b| b.operation),
                        Some(V { opcode: 82, c, .. }) if c == dst) {
                        result.array_sites.insert(pc);
                    }
                    result.sites.insert(pc, stores);
                }
            }
            for r in writes(b.operation).into_iter().flatten() {
                last[r] = Some(pc);
            }
        }
        result
    }

    pub(super) fn store_source(&self, f: &Function, pc: usize, r: usize) -> usize {
        if pc > 0 && self.array_sites.contains(&(pc - 1)) && f.releases_at(pc + 1).any(|row| {
            r.checked_sub(row.first as usize).is_some_and(|bit| bit < 32 && row.dead & (1 << bit) != 0)
        }) {
            r | uvm_runtime::aot::ARRAY_MOVE_SOURCE as usize
        } else { r }
    }

    pub(super) fn temporary(&self, pc: usize, register: usize) -> bool {
        self.sites
            .get(&pc)
            .is_some_and(|fields| fields.iter().any(|s| s.register == register && s.temporary))
    }

    pub(super) fn emit(
        &self,
        out: &mut String,
        pc: usize,
        dst: usize,
        layout: usize,
        next: &str,
    ) -> bool {
        if self.markers.contains(&pc) {
            // The load still occupies its source PC and instruction charge.
            writeln!(out, "  br label %{next}").unwrap();
            return true;
        }
        let Some(fields) = self.sites.get(&pc) else {
            return false;
        };
        let dst = if self.array_sites.contains(&pc) {
            dst | uvm_runtime::aot::ARRAY_CONSTRUCTION as usize
        } else { dst };
        writeln!(
            out,
            "  %object_{pc} = call ptr @uvm_aot_alloc_scalar(ptr %ctx, i32 {dst}, i32 {layout})
  %allocated_{pc} = icmp ne ptr %object_{pc}, null
  br i1 %allocated_{pc}, label %init_{pc}, label %alloc_failed_{pc}, !prof !3
alloc_failed_{pc}:
  store i32 {TRAP}, ptr %exit_status
  br label %exit
init_{pc}:"
        )
        .unwrap();
        // The returned address has a single owner until the next boundary.
        // No calls, re-entry or trapping operations are allowed in the stores.
        for &Store {
            offset,
            register: r,
            kind,
            temporary,
        } in fields
        {
            let native = kind.llvm();
            let id = format!("{pc}_{r}");
            writeln!(out, "  %init_src_{id} = load {native}, ptr %r{r}").unwrap();
            let (ty, value) = match kind {
                Kind::Bool => {
                    writeln!(out, "  %init_bit_{id} = zext i1 %init_src_{id} to i8").unwrap();
                    ("i8", format!("%init_bit_{id}"))
                }
                Kind::UInt32 => {
                    writeln!(
                        out,
                        "  %init_num_{id} = uitofp i32 %init_src_{id} to double"
                    )
                    .unwrap();
                    ("double", format!("%init_num_{id}"))
                }
                _ => (native, format!("%init_src_{id}")),
            };
            let align = match ty {
                "i8" => 1,
                "i16" => 2,
                _ => 4,
            };
            writeln!(
                out,
                "  %init_ptr_{id} = getelementptr i8, ptr %object_{pc}, i32 {offset}
  store {ty} {value}, ptr %init_ptr_{id}, align {align}, !noalias !2"
            )
            .unwrap();
            if temporary {
                writeln!(out, "  store i1 false, ptr %dirty_{r}").unwrap();
            }
        }
        writeln!(out, "  br label %{next}").unwrap();
        true
    }
}
