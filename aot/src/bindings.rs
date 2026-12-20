// SilicTS compiler-selected, exact-width C/C++ entries. Project license not selected.
use super::{ir::Program, Operation};
use std::{collections::BTreeMap, fmt::Write, sync::Arc};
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
    /// Set per function only after checking all package entry points.
    pub direct_only: bool,
    /// AOT-only sink PCs, populated solely by the verified package path.
    pub discarded_calls: Vec<usize>,
    pub stringify: Vec<usize>,
    pub metadata: Option<([usize; 2], usize, usize)>,
    pub widget_links: Option<Arc<(Vec<(u16, u16, u8)>, Vec<(u16, u16)>)>>,
    /// None for raw, legacy and otherwise unverified program views.
    pub depth_bound: Option<usize>,
    exact: Arc<BTreeMap<usize, Entry>>,
}

impl Bindings {
    pub fn verified(package: &Package, program: &Program) -> Self {
        let exact = package.aot_exact_imports()
            .map(|(id, binding)| (id, Entry { name: format!("abi2_{id}"), binding }))
            .collect();
        // A read alone can target an ordinary array. Only VALUE_OP 219
        // creates a PrimitiveList, matching firmware feature selection.
        let primitive_lists = program.functions.iter().flat_map(|f| &f.blocks).any(|block|
            matches!(block.operation, Operation::Value { opcode: 55, b: 219, .. }));
        Self { machine_numbers: package.aot_machine_numbers(), primitive_lists,
            clock: package.aot_clock_import(), exact: Arc::new(exact), direct_only: false, depth_bound: None,
            discarded_calls: Vec::new(), stringify: Vec::new(),
            metadata: package.aot_metadata(), widget_links: package.aot_widget_links().map(Arc::new) }
    }

    pub fn discards(&self, pc: usize) -> bool {
        self.discarded_calls.binary_search(&pc).is_ok()
    }

    pub fn direct(&self, id: usize, window: usize) -> Option<&str> {
        let entry = self.exact.get(&id)?;
        (window >> 16 == entry.binding.parameters.len()).then_some(entry.name.as_str())
    }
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
    // Prefer the verifier's record proof, including across calls. For
    // dynamic slots follow only a single reaching definition across moves.
    let mut producer = vec![None; values.len()];
    for (definition, id) in values.definitions(function) {
        let pc = match definition {
            Definition::Instruction(pc, 0) => pc,
            _ => usize::MAX,
        };
        producer[id] = Some(if producer[id].is_none() { pc } else { usize::MAX });
    }
    let mut selected = Vec::new();
    for (mut pc, mut reg) in sites {
        let mut schema = false;
        for _ in 0..24 {
            if !schema {
                if let Some(index) = exact(reg) { selected.push(index); break; }
            }
            let Some(id) = values.read(pc, reg) else { break };
            let Some(source) = producer[id].and_then(|i| function.blocks.get(i)) else { break };
            pc = source.pc;
            match source.operation {
                Value { opcode: 3, b, .. } => reg = b,
                Value { opcode: 72, b, .. } if !schema => { selected.push(b); break; }
                Value { opcode: 55, b: 209, c, .. } if !schema && c >> 16 == 2 => {
                    schema = true;
                    reg = (c & 0xffff) + 1;
                }
                Value { opcode: 0, b, .. } if schema => { selected.push(b); break; }
                _ => break,
            }
        }
    }
    selected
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
