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
    pub metadata: Option<([usize; 2], usize, usize)>,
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
            discarded_calls: Vec::new(),
            metadata: package.aot_metadata() }
    }

    pub fn discards(&self, pc: usize) -> bool {
        self.discarded_calls.binary_search(&pc).is_ok()
    }

    pub fn direct(&self, id: usize, window: usize) -> Option<&str> {
        let entry = self.exact.get(&id)?;
        (window >> 16 == entry.binding.parameters.len()).then_some(entry.name.as_str())
    }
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
