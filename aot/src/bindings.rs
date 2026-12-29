// SilicTS compiler-selected, exact-width C/C++ entries. Project license not selected.
use super::{ir::Program, Operation};
use std::{collections::{BTreeMap, BTreeSet}, fmt::Write, sync::Arc};
use uvm_runtime::{native::{Binding, Type}, Package};

#[derive(Debug)]
pub(crate) struct Entry {
    name: String,
    binding: &'static Binding,
}

// Only Program::from_package populates this table. Lowering raw IR, including
// unverified or legacy IR with identical numeric import indices, has no entries.
#[derive(Clone, Debug, Default)]
pub(crate) struct Bindings {
    pub clock: Option<usize>,
    pub machine_numbers: bool,
    /// The fixed runtime omits the primitive-list window without a constructor.
    pub primitive_lists: bool,
    /// The same for the operations of any compact list.
    pub compact_lists: bool,
    /// Set per function only after checking all package entry points.
    pub direct_only: bool,
    /// AOT-only sink PCs, populated solely by the verified package path.
    pub discarded_calls: Vec<usize>,
    pub stringify: Vec<usize>,
    /// PCs of STRUCT_NEW whose record only the next JSON.stringify reads.
    pub json_literals: Vec<usize>,
    /// JSON inputs whose result only passes through a temporary. Each pair
    /// is the PC and the destination of the MOVE that follows it.
    pub json_moves: Vec<(usize, usize)>,
    pub metadata: Option<([usize; 2], usize, usize)>,
    pub widget_links: Option<Arc<(Vec<(u16, u16, u8)>, Vec<(u16, u16)>)>>,
    /// None for raw, legacy and otherwise unverified program views.
    pub depth_bound: Option<usize>,
    /// Registers that hold only checked records, for the native audit.
    pub records: Vec<usize>,
    /// The verified layout constant of the record in each register.
    pub record_layouts: Vec<Option<usize>>,
    /// Layouts whose records this program also builds as ordinary objects.
    pub open_layouts: Arc<BTreeSet<usize>>,
    /// Constant lists that no instruction of the program can change.
    pub tables: Vec<crate::tables::Table>,
    /// The constant tag of each closed scalar state.
    pub state_tags: Arc<[Option<u8>]>,
    /// Set per function with the entries that can reach it.
    pub state_access: Option<uvm_runtime::StateAccess>,
    /// The constant tag of the captured variable in each register.
    pub cell_tags: Vec<Option<u8>>,
    /// What a direct call of this function leaves alone.
    pub keeps: crate::scalar::keeps::Keeps,
    exact: Arc<BTreeMap<usize, Entry>>,
}

impl Bindings {
    pub fn verified(package: &Package, program: &Program) -> Self {
        let exact = package.aot_exact_imports()
            .map(|(id, binding)| (id, Entry { name: format!("abi2_{id}"), binding }))
            .collect();
        // A read alone can target an ordinary array. Only VALUE_OP 219
        // creates a PrimitiveList, matching firmware feature selection.
        let makes = |wanted: &[usize]| program.functions.iter().flat_map(|f| &f.blocks).any(|block|
            matches!(block.operation, Operation::Value { opcode: 55, b, .. } if wanted.contains(&b)));
        Self { machine_numbers: package.aot_machine_numbers(), keeps: Default::default(), primitive_lists: makes(&[219]),
            compact_lists: makes(&[212, 213, 219]),
            clock: package.aot_clock_import(), exact: Arc::new(exact), direct_only: false, depth_bound: None,
            discarded_calls: Vec::new(), records: Vec::new(), record_layouts: Vec::new(), open_layouts: Arc::default(), tables: Vec::new(), stringify: Vec::new(), json_literals: Vec::new(), json_moves: Vec::new(),
            state_tags: package.aot_state_tags().into(), state_access: None, cell_tags: Vec::new(),
            metadata: package.aot_metadata(), widget_links: package.aot_widget_links().map(Arc::new) }
    }

    pub fn discards(&self, pc: usize) -> bool {
        self.discarded_calls.binary_search(&pc).is_ok()
    }

    pub fn json_literal(&self, pc: usize) -> bool {
        self.json_literals.binary_search(&pc).is_ok()
    }

    pub fn json_move(&self, pc: usize) -> Option<usize> {
        self.json_moves.binary_search_by_key(&pc, |&(at, _)| at).ok().map(|i| self.json_moves[i].1)
    }

    pub fn direct(&self, id: usize, window: usize) -> Option<&str> {
        let entry = self.exact.get(&id)?;
        (window >> 16 == entry.binding.parameters.len()).then_some(entry.name.as_str())
    }
}

/// Layouts of the records that keep a prototype. Only a literal undefined in
/// the same straight run of code marks a sealed record.
pub(crate) fn open_layouts(program: &Program) -> BTreeSet<usize> {
    let mut open = BTreeSet::new();
    for function in &program.functions {
        if !function.blocks.iter().any(|b| matches!(b.operation, Operation::Value { opcode: 72, .. })) { continue; }
        let entry = jump_targets(function);
        let mut undefined = BTreeSet::new();
        for (pc, block) in function.blocks.iter().enumerate() {
            if entry[pc] { undefined.clear(); }
            if let Operation::Value { opcode: 72, b: layout, c: window, .. } = block.operation {
                if !undefined.contains(&(window & 0xffff)) { open.insert(layout); }
            }
            let sealed = match block.operation {
                Operation::Value { opcode: 0, b, .. } =>
                    matches!(program.constants.get(b), Some(uvm_runtime::aot::Constant::Undefined)),
                Operation::Value { opcode: 3, b, .. } => undefined.contains(&b),
                _ => false,
            };
            for r in crate::values::writes(block.operation).into_iter().flatten() {
                if sealed { undefined.insert(r); } else { undefined.remove(&r); }
            }
        }
    }
    open
}

/// Instructions that control flow can reach other than by falling through.
pub(crate) fn jump_targets(function: &crate::ir::Function) -> Vec<bool> {
    let mut entry = vec![false; function.blocks.len()];
    for block in &function.blocks {
        match block.operation {
            Operation::Jump { target } | Operation::Branch { when_false: target, .. } => entry[target] = true,
            _ => {}
        }
        if let Some(catch) = block.catch { entry[catch.block] = true; }
    }
    entry
}

/// Find JSON inputs whose temporary the next instruction gives up. The
/// checked ownership of that MOVE proves the temporary dead afterwards.
/// Nothing may enter between the two or release anything other than the
/// previous value of the variable. The input entries write their destination
/// last and only on success, so a handler still finds that value.
pub(crate) fn json_moves(function: &crate::ir::Function) -> Vec<(usize, usize)> {
    use Operation::Value;
    let mut pairs: Vec<_> = function.blocks.windows(2).enumerate().filter_map(|(pc, pair)| {
        let Value { opcode: 55, a: temporary, b: 129 | 209 | 210, .. } = pair[0].operation else { return None };
        let Value { opcode: 3, a, b, c: uvm_runtime::aot::MOVE_OWNED } = pair[1].operation else { return None };
        (b == temporary && a != b && a <= 0xffff && b <= 0x7fff
            && function.releases_at(pc + 1).all(|row| (0..32).all(|bit|
                row.dead & (1 << bit) == 0 || row.first as usize + bit == a))).then_some((pc, a))
    }).collect();
    if !pairs.is_empty() {
        let entry = jump_targets(function);
        pairs.retain(|&(pc, _)| !entry[pc + 1]);
    }
    pairs
}

/// Find records that exist only to be printed by the next instruction. The
/// pair must be adjacent with a single entry, so nothing can run or suspend
/// between them, and no path may read the record afterwards. The second half
/// reads the initializer window again. It must therefore survive the first
/// one: neither the result slot nor an early release may touch it.
pub(crate) fn json_literals(function: &crate::ir::Function) -> Vec<usize> {
    use crate::values::{reads, successors, writes};
    use Operation::Value;
    let candidates: Vec<_> = function.blocks.windows(2).enumerate().filter_map(|(pc, pair)| {
        let Value { opcode: 72, a: record, c: window, .. } = pair[0].operation else { return None };
        let Value { opcode: 55, a: result, b: 128, c } = pair[1].operation else { return None };
        let (first, count) = (window & 0xffff, window >> 16);
        let inputs = first..first + count;
        if c != 1 << 16 | record || inputs.contains(&record) { return None; }
        let kept = function.releases_at(pc + 1).all(|row| (0..32).all(|bit| {
            let register = row.first as usize + bit;
            row.dead & (1 << bit) == 0 || register != record && !inputs.contains(&register)
        }));
        kept.then_some((pc, record, result))
    }).collect();
    if candidates.is_empty() { return Vec::new(); }
    let entry = jump_targets(function);
    candidates.into_iter().filter(|&(pc, record, result)| {
        if entry[pc + 1] { return false; }
        if result == record { return true; }
        let mut seen = vec![false; function.blocks.len()];
        let mut work = Vec::new();
        successors(function, pc + 1, |next| work.push(next));
        while let Some(at) = work.pop() {
            if std::mem::replace(&mut seen[at], true) { continue; }
            let block = &function.blocks[at];
            let mut read = false;
            reads(block.operation, |register| read |= register == record);
            if read { return false; }
            // A handler can still see the old value of an unfinished write.
            if let Some(catch) = block.catch { work.push(catch.block); }
            if !writes(block.operation).contains(&Some(record)) {
                successors(function, at, |next| work.push(next));
            }
        }
        true
    }).map(|(pc, _, _)| pc).collect()
}

/// These host-only hints select which *descriptors* get a writer. They
/// never specialize a variable's identity. If a value changes shape, its
/// live descriptor still selects the general serializer. In particular,
/// walking through a JSON call follows the schema input, not the text.
pub(crate) fn stringify_layouts(
    function: &crate::ir::Function,
    exact: impl Fn(usize) -> Option<usize>,
) -> Vec<usize> {
    use crate::values::{Definition, Values};
    use Operation::Value;
    let sites = function.blocks.iter().filter_map(|block| match block.operation {
        Value { opcode: 55, b: 128, c, .. } if c >> 16 == 1 => Some((block.pc, c & 0xffff)),
        _ => None,
    });
    if sites.clone().next().is_none() { return Vec::new(); }
    let values = Values::new(function);
    // The web of a live register contains every reaching definition,
    // independent of register reuse. A joined value may select different
    // descriptors. Generate a writer for each concrete producer and let the
    // actual owner select the writer, including after a dynamic shape change.
    let mut first = vec![None; values.len()];
    let mut next = vec![None; function.blocks.len()];
    for (definition, id) in values.definitions(function) {
        if let Definition::Instruction(pc, 0) = definition {
            next[pc] = first[id].replace(pc);
        }
    }
    let mut selected = std::collections::BTreeSet::new();
    let mut visited = vec![[false; 2]; values.len()];
    let mut pending: Vec<_> = sites.map(|(pc, reg)| (pc, reg, false)).collect();
    while let Some((pc, reg, schema)) = pending.pop() {
        let Some(id) = values.read(pc, reg) else { continue };
        if !schema {
            if let Some(index) = exact(reg) { selected.insert(index); }
        }
        // Distinguish a schema operand from a serialized application value.
        // Each definition is walked at most twice, even through loop phis.
        if std::mem::replace(&mut visited[id][schema as usize], true) { continue; }
        let mut input = first[id];
        while let Some(source) = input {
            input = next[source];
            match function.blocks[source].operation {
                Value { opcode: 3, b, .. } => pending.push((source, b, schema)),
                Value { opcode: 72, b, c, .. } if !schema => {
                    // A printed literal needs no writer for its own layout.
                    if !function.bindings.json_literal(source) { selected.insert(b); }
                    // A nested record may itself contain records. The first
                    // value is the prototype, which stringify never emits.
                    let start = c & 0xffff;
                    let count = (c >> 16).min(function.registers.saturating_sub(start));
                    for field in 1..count { pending.push((source, start + field, false)); }
                }
                Value { opcode: 55, b: 209, c, .. } if !schema && c >> 16 == 2 => {
                    pending.push((source, (c & 0xffff) + 1, true));
                }
                Value { opcode: 0, b, .. } if schema => { selected.insert(b); }
                _ => {}
            }
        }
    }
    selected.into_iter().collect()
}

fn entries(program: &Program) -> BTreeMap<usize, &Entry> {
    let mut used = BTreeMap::new();
    if program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION {
        for function in &program.functions {
            if function.bindings.exact.is_empty() { continue; }
            for block in &function.blocks {
                if let Operation::Value { opcode: 35, b, c, .. } = block.operation {
                    if function.bindings.direct(b, c).is_some() {
                        used.insert(b, &function.bindings.exact[&b]);
                    }
                }
            }
        }
    }
    used
}

pub fn declarations(out: &mut String, program: &Program) {
    for entry in entries(program).values() {
        writeln!(out, "declare i32 @uvm_aot_{}(ptr, i32, i32, i32)", entry.name).unwrap();
    }
}

pub fn registration(out: &mut String, program: &Program, registry: bool) -> Result<(), String> {
    for entry in entries(program).values() {
        if !registry { return Err("ABI2 entries require a native registry module".into()); }
        let binding = entry.binding;
        let n = binding.parameters.len();
        let buffers = binding.parameters.iter().filter(|ty| **ty == Type::Buffer).count();
        let types = binding.parameters.iter().map(|ty| format!("Type::{ty:?}"))
            .collect::<Vec<_>>().join(", ");
        // Pass only the start register. Arity, buffer guards and the linked
        // function pointer are constants. Reordering the registry is harmless.
        writeln!(out, r#"#[unsafe(no_mangle)]
pub unsafe extern "C" fn uvm_aot_{}(ctx: *mut Context, dst: u32, first: u32, _: u32) -> i32 {{
    use uvm_runtime::native::{{ExactBinding, Type}};
    const ENTRY: ExactBinding = ExactBinding::resolve(native_bindings::BINDINGS,
        {:?}, {}, {:?}, &[{types}], Type::{:?});
    unsafe {{ uvm_runtime::aot::invoke_exact::<{n}, {buffers}>(ctx, dst, first, ENTRY) }}
}}"#, entry.name, binding.name, binding.version, binding.library, binding.result).unwrap();
    }
    Ok(())
}
