// SilicTS native calls of function values. Project license not selected.
// INVOKE and INVOKE_METHOD do not know their target. A table names the native
// body of every function that a CLOSURE instruction names. The runtime opens
// the frame, the caller runs the body, and the runtime closes the frame. A
// call that uvm_aot_open_closure declines is the general one, unchanged.
use super::{native, spills, Body, Returned};
use crate::ir::{Function, Operation, Program};
use std::fmt::Write;
use uvm_runtime::{aot::{self, CLOSURE_REGISTER, CLOSURE_SOURCE, NO_CLOSURE, RETURN_UNDEFINED}, kernel::layout::Layout10};

const DECLARATIONS: &str = "declare ptr @uvm_aot_open_closure(ptr, i32, i32, i32)
declare i32 @uvm_aot_close_closure(ptr, i32, ptr, i32)
declare i32 @uvm_aot_save_turn(ptr)
declare void @uvm_aot_restore_turn(ptr, i32)
";

/// Whether a fixed module of this program exports `uvm_aot_closures`. The
/// module and its registration both ask the program.
pub(crate) fn exported(program: &Program) -> bool {
    let any = |test: fn(u8) -> bool| program.functions.iter().flat_map(|f| &f.blocks)
        .any(|block| matches!(block.operation, Operation::Value { opcode, .. } if test(opcode)));
    program.abi_version == aot::TYPED_ABI_VERSION && any(|op| matches!(op, 40 | 57)) && any(|op| op == 36)
}

/// The functions that a closure names, if a call can reach them that way.
pub(super) fn named(program: &Program) -> Vec<bool> {
    let mut named = vec![false; program.functions.len()];
    if !exported(program) { return named; }
    for block in program.functions.iter().flat_map(|f| &f.blocks) {
        if let Operation::Value { opcode: 36, b, .. } = block.operation { named[b] = true; }
    }
    named
}

pub(crate) fn declare(out: &mut String) { out.push_str(DECLARATIONS); }

/// The text that attaches the table of the module to its registration.
pub(crate) fn registration(out: &mut String) -> &'static str {
    out.push_str("extern \"C\" {
    static uvm_aot_closures: uvm_runtime::aot::ClosureTable;
}
const _: unsafe extern \"C\" fn(*mut Context, u32, u32, u32) -> Option<uvm_runtime::aot::ClosureBody> = uvm_runtime::aot::uvm_aot_open_closure;
const _: unsafe extern \"C\" fn(*mut Context, u32, *const u64, u32) -> i32 = uvm_runtime::aot::uvm_aot_close_closure;
const _: unsafe extern \"C\" fn(*mut Context) -> u32 = uvm_runtime::aot::uvm_aot_save_turn;
const _: unsafe extern \"C\" fn(*mut Context, u32) = uvm_runtime::aot::uvm_aot_restore_turn;
");
    "    // SAFETY: the same module holds this table and the functions above.\n    let compiled = unsafe { compiled.with_closures(&uvm_aot_closures) };\n"
}

/// Whether some call of a function value can enter a body of the table.
pub(in crate::scalar) fn present(bodies: &[Option<Body>]) -> bool {
    bodies.iter().flatten().any(|body| body.closure)
}

/// The table of the module, and the bodies that take their scalars from it.
/// A module without native bodies has an empty one.
pub(crate) fn table(out: &mut String, program: &Program, bodies: &[Option<Body>], layout: Option<Layout10>) {
    let mut entries = Vec::new();
    let mut index = Vec::new();
    for (id, body) in bodies.iter().enumerate() {
        let (Some(body), Some(layout)) = (body.as_ref().filter(|body| body.closure), layout) else { continue };
        let f = &program.functions[id];
        if !body.framed { body.unpack(out, id, layout); }
        let (result, source) = match (body.returned, body.source) {
            (Returned::Nothing, _) => (RETURN_UNDEFINED as u8, 0),
            (Returned::Scalar(kind), _) => (kind.tag() as u8, 0),
            (Returned::Managed, Some(source)) => (CLOSURE_SOURCE, source),
            (Returned::Managed, None) => (CLOSURE_REGISTER, 0),
        };
        index.resize(id, NO_CLOSURE);
        index.push(entries.len() as u16);
        entries.push(format!("%uvm_closure {{ ptr @{}, ptr @uvm_owned_{id}, i8 {}, i8 {}, i8 {}, i8 {}, i8 {result}, i8 {source} }}",
            body.symbol(id), f.registers, f.captures, f.arity, lend(f)));
    }
    out.push_str("\n%uvm_closure = type { ptr, ptr, i8, i8, i8, i8, i8, i8 }\n");
    let mut list = |name: &str, ty: &str, values: Vec<String>| {
        if values.is_empty() { return "null".to_owned(); }
        writeln!(out, "@uvm_closure_{name} = private unnamed_addr constant [{} x {ty}] [{}]", values.len(), values.join(", ")).unwrap();
        format!("@uvm_closure_{name}")
    };
    let (rows, ids) = (entries.len(), index.len());
    let entries = list("entries", "%uvm_closure", entries);
    let index = list("index", "i16", index.iter().map(|id| format!("i16 {id}")).collect());
    writeln!(out, "@uvm_aot_closures = constant {{ ptr, ptr, i32, i32 }} {{ ptr {entries}, ptr {index}, i32 {rows}, i32 {ids} }}").unwrap();
}

/// `ClosureEntry::lend`. The caller keeps the owners of the parameters that
/// the function only reads. It has no register for a captured variable.
fn lend(f: &Function) -> u8 {
    let parameters = (1u32 << aot::CALL_OWNER_BITS) - 1;
    let captured = if f.captures < 32 { (1u32 << f.captures) - 1 } else { u32::MAX };
    (f.lendable(f.arity) & parameters & !captured) as u8 | if f.receives_this { aot::CLOSURE_THIS } else { 0 }
}

/// INVOKE or INVOKE_METHOD up to its status `%value_{pc}`, with the operands
/// of the general helper `name`. A body that can wait keeps its turn.
pub(in crate::scalar) fn call(
    out: &mut String, pc: usize, name: &str, method: bool, pauses: bool, (a, b, c): (usize, usize, usize),
) {
    let destination = a | if method { aot::CLOSURE_METHOD } else { 0 };
    writeln!(out, "  %closure_{pc} = call ptr @uvm_aot_open_closure(ptr %ctx, i32 {b}, i32 {c}, i32 {destination})
  %closure_open_{pc} = icmp ne ptr %closure_{pc}, null
  br i1 %closure_open_{pc}, label %closure_body_{pc}, label %closure_general_{pc}, !prof !3
closure_body_{pc}:").unwrap();
    if pauses { writeln!(out, "  %closure_turn_{pc} = call i32 @uvm_aot_save_turn(ptr %ctx)").unwrap(); }
    writeln!(out, "  %closure_end_{pc} = call i32 %closure_{pc}(ptr %ctx, ptr %position, ptr %produced_bits)
  %closure_status_{pc} = call i32 @uvm_aot_close_closure(ptr %ctx, i32 %closure_end_{pc}, ptr %produced_bits, i32 {pc})").unwrap();
    if pauses { writeln!(out, "  call void @uvm_aot_restore_turn(ptr %ctx, i32 %closure_turn_{pc})").unwrap(); }
    writeln!(out, "  br label %closure_done_{pc}
closure_general_{pc}:
  %closure_other_{pc} = call i32 @uvm_aot_{name}(ptr %ctx, i32 {a}, i32 {b}, i32 {c})
  br label %closure_done_{pc}
closure_done_{pc}:
  %value_{pc} = phi i32 [ %closure_status_{pc}, %closure_body_{pc} ], [ %closure_other_{pc}, %closure_general_{pc} ]").unwrap();
}

impl Body {
    /// The function that the table names.
    fn symbol(&self, id: usize) -> String {
        format!("uvm_aot_fn_{id}_{}", if self.framed { "body" } else { "closure" })
    }

    /// Direct calls pass scalars as native arguments. A closure has them in
    /// the frame.
    fn unpack(&self, out: &mut String, id: usize, layout: Layout10) {
        writeln!(out, "\ndefine internal i32 @{}(ptr %ctx, ptr %position, ptr %returned) {{\nentry:", self.symbol(id)).unwrap();
        let values = self.unframed(out, layout);
        writeln!(out, "  %status = {}\n  ret i32 %status\n}}", self.call(id, &values, "%returned")).unwrap();
    }

    /// The scalar parameters in the current frame as native arguments.
    pub(super) fn unframed(&self, out: &mut String, layout: Layout10) -> Vec<String> {
        self.parameters.iter().map(|&(register, kind)| {
            let name = format!("argument_{register}");
            let bits = spills::frame_bits(out, kind, register, &name, layout);
            native(out, kind, &bits, &name)
        }).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ir::{Block, CatchTarget, Operation::*};
    use aot::SuspendMask;

    fn text(program: &Program) -> String {
        let triple = "x86_64-pc-windows-msvc";
        let layout = crate::layout::for_target(triple, false).unwrap();
        crate::emit_linked_llvm(program, triple, false, true, false, layout).unwrap().0
    }

    fn has_table(ir: &str) -> bool { ir.contains("uvm_aot_closures") || ir.contains("open_closure") }

    fn blocks(operations: &[Operation]) -> Vec<Block> {
        operations.iter().enumerate().map(|(pc, &operation)| Block { pc, operation, catch: None }).collect()
    }

    /// Startup makes one function value and calls it with two arguments.
    fn fixture() -> Program {
        let function = |registers, arity, tags: &[(usize, u8)], operations: &[Operation]| {
            let mut verified_tags = vec![None; registers];
            for &(register, tag) in tags { verified_tags[register] = Some(tag); }
            Function {
                name: "app".into(), registers, arity, verified_tags, suspensions: vec![], releases: vec![],
                bindings: Default::default(), captures: 0, is_async: false, is_generator: false,
                receives_this: false, rest_index: None, handlers: vec![], blocks: blocks(operations),
            }
        };
        Program {
            constants: Vec::new(), fingerprint: 1, abi_version: aot::TYPED_ABI_VERSION,
            functions: vec![
                function(6, 0, &[], &[
                    Value { opcode: 36, a: 0, b: 1, c: 0 },
                    Value { opcode: 40, a: 5, b: 0, c: 2 << 16 | 1 },
                    Return { register: 5 },
                ]),
                function(4, 2, &[(1, 11)], &[Value { opcode: 3, a: 3, b: 1, c: 0 }, Return { register: 0 }]),
            ],
        }
    }

    #[test]
    fn only_read_parameters_can_be_lent() {
        let mut f = fixture().functions.pop().unwrap();
        (f.arity, f.registers) = (6, 40);
        f.blocks = blocks(&[Value { opcode: 3, a: 7, b: 1, c: 0 }, Return { register: 0 }]);
        assert_eq!((f.lendable(0), f.lendable(6), f.lendable(32)), (0, 0b11_1111, !(1 << 7)));
        f.blocks[0].operation = Value { opcode: 3, a: 2, b: 1, c: aot::MOVE_OWNED };
        assert_eq!(f.lendable(6), 0b11_1001, "one is written and one is emptied");
        f.blocks[0].catch = Some(CatchTarget { block: 1, register: 4 });
        f.releases.push(SuspendMask { pc: 1, first: 3, dead: 1 });
        assert_eq!(f.lendable(6), 0b10_0001);
        // The slots of the captured variables come first and have no lender.
        (f.captures, f.receives_this) = (1, false);
        assert_eq!(lend(&f), 0b10_0000);
        (f.captures, f.receives_this) = (0, true);
        assert_eq!(lend(&f), 0b10_0001 | aot::CLOSURE_THIS);
        (f.arity, f.blocks, f.releases) = (32, blocks(&[Return { register: 0 }]), vec![]);
        for captures in [7, 8, 32] {
            f.captures = captures;
            assert_eq!(lend(&f), aot::CLOSURE_THIS);
        }
        (f.captures, f.receives_this) = (6, false);
        assert_eq!(lend(&f), 0b100_0000);
    }

    #[test]
    fn the_table_names_the_body_that_a_function_value_enters() {
        let mut program = fixture();
        let ir = text(&program);
        assert!(ir.contains("{ ptr @uvm_aot_fn_1_body, ptr @uvm_owned_1, i8 4, i8 0, i8 2, i8 3, i8 14, i8 0 }"), "{ir}");
        assert!(ir.contains("@uvm_closure_index = private unnamed_addr constant [2 x i16] [i16 65535, i16 0]"), "{ir}");
        assert!(ir.contains("define internal i32 @uvm_aot_fn_1_body(ptr %ctx, ptr %position, ptr %returned)"));
        assert_eq!(ir.matches("call ptr @uvm_aot_open_closure(ptr %ctx, i32 0, i32 131073, i32 5)").count(), 1);
        assert_eq!(ir.matches("call i32 @uvm_aot_invoke(ptr %ctx, i32 5, i32 0, i32 131073)").count(), 1);
        assert!(!ir.contains("_closure(ptr %ctx, ptr"));
        // A direct call passes the number, so the function value needs an
        // entry of its own that reads it from the frame.
        program.functions[0].blocks[2].operation = Call { target: 1, destination: 5, arguments: 2 << 16 | 1 };
        program.functions[0].blocks.push(Block { pc: 3, operation: Return { register: 5 }, catch: None });
        let ir = text(&program);
        assert!(ir.contains("{ ptr @uvm_aot_fn_1_closure, ptr @uvm_owned_1,"), "{ir}");
        assert!(ir.contains("define internal i32 @uvm_aot_fn_1_closure(ptr %ctx, ptr %position, ptr %returned)"));
        assert!(ir.contains("define internal i32 @uvm_aot_fn_1_body(ptr %ctx, ptr %position, i32 %input_1"), "{ir}");
        // INVOKE_METHOD marks its receiver.
        program.functions[0].blocks[1].operation = Value { opcode: 57, a: 5, b: 0, c: 2 << 16 | 1 };
        assert!(text(&program).contains("call ptr @uvm_aot_open_closure(ptr %ctx, i32 0, i32 131073, i32 261)"));
    }

    #[test]
    fn functions_without_a_native_body_have_no_row() {
        for change in [
            |f: &mut Function| f.is_async = true,
            |f: &mut Function| f.rest_index = Some(1),
        ] {
            let mut program = fixture();
            change(&mut program.functions[1]);
            let ir = text(&program);
            assert!(ir.contains("@uvm_aot_closures = constant { ptr, ptr, i32, i32 } { ptr null, ptr null, i32 0, i32 0 }"), "{ir}");
            assert!(!ir.contains("call ptr @uvm_aot_open_closure("));
            assert_eq!(ir.matches("call i32 @uvm_aot_invoke(").count(), 1);
        }
        // Without a call or without a function value nothing is exported.
        for pc in [0, 1] {
            let mut program = fixture();
            program.functions[0].blocks[pc].operation = Value { opcode: 3, a: 5, b: 0, c: 0 };
            assert!(!has_table(&text(&program)), "{pc}");
        }
        // Checked hosts keep the general call.
        assert!(!has_table(&crate::emit_llvm(&fixture(), "x86_64-pc-windows-msvc").unwrap()));
    }

    #[test]
    fn a_body_that_can_wait_keeps_its_turn() {
        let mut out = String::new();
        call(&mut out, 7, "invoke", false, true, (1, 2, 3));
        let at = |part: &str| out.find(part).unwrap_or_else(|| panic!("{part} in {out}"));
        assert!(at("@uvm_aot_save_turn(") < at("call i32 %closure_7("));
        assert!(at("@uvm_aot_close_closure(") < at("@uvm_aot_restore_turn("));
        out.clear();
        call(&mut out, 7, "invoke", false, false, (1, 2, 3));
        assert!(!out.contains("turn"));
    }
}
