// uVM LLVM AOT backend. Project license not yet selected.
//! Compile verified uVM functions into LLVM functions and explicit control flow.
//! Dynamic value operations use shared runtime services through the AOT ABI;
//! generated code never fetches bytecode or enters an opcode dispatch loop.
mod bindings;
mod plain_callbacks;
pub use plain_callbacks::emit_plain_callbacks;
mod heap;
mod integer;
mod intloop;
pub mod ir;
pub mod layout;
use uvm_runtime::kernel::layout::Layout10;
mod loopemit;
mod primitive;
mod property;
mod refs;
mod scalar;
mod table_capacity;
mod tables;
use scalar::budgeted;
mod values;

use ir::{CatchTarget, Operation, Program};
use std::fmt::Write;
use std::path::Path;

pub const MINIMUM_LLVM_MAJOR: u32 = 17;
pub const MAX_LLVM_BYTES: usize = 128 * 1024 * 1024;
const LLVM_SIZE_ERROR: &str = "generated LLVM IR exceeds 128 MiB";

/// All current application helpers may read the source position and change
/// retained storage. Future exceptions must be proven independently for both
/// columns. Bindings use the same conservative contract as managed calls.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PositionEffect { Reads }
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StorageEffect { NonNeutral }

pub fn helper_effects(name: &str) -> Option<(PositionEffect, StorageEffect)> {
    use std::collections::BTreeSet;
    use std::sync::OnceLock;
    let conservative = (PositionEffect::Reads, StorageEffect::NonNeutral);
    if matches!(name, "uvm_kernel_alloc_str" | "uvm_kernel_free" |
        "uvm_str_store" | "uvm_str_assign" | "uvm_sref_retain" | "uvm_sref_release" | "uvm_str_add" | "uvm_str_integer" |
        "uvm_str_at" | "uvm_str_code" | "uvm_str_next" |
        "uvm_str_is" | "uvm_str_is_byte" | "uvm_str_count" | "uvm_str_light" | "uvm_str_ascii" | "uvm_str_follow" |
        "uvm_str_hold" | "uvm_str_get" | "uvm_str_set" | "uvm_str_put" |
        "uvm_str_find" | "uvm_str_fits" | "uvm_str_cut" | "uvm_str_whole" |
        "uvm_sview_of" | "uvm_fnv1a" | "uvm_sview_eq_bytes" | "uvm_str_eq" | "uvm_str_eq_lit") {
        return Some(conservative);
    }
    let name = name.strip_prefix("uvm_aot_")?;
    if name.strip_prefix("abi2_").is_some_and(|id| !id.is_empty() && id.bytes().all(|c| c.is_ascii_digit())) {
        return Some(conservative);
    }
    static HELPERS: OnceLock<BTreeSet<String>> = OnceLock::new();
    let helpers = HELPERS.get_or_init(|| {
        let mut names = [
            "collect_if_due", "strings_grow", "tick", "condition", "return", "throw", "catch", "prepare_call", "finish_call", "finish_call_discard",
            "attend", "open_call", "own_arguments", "close_call", "close_value", "read_scalars",
            "open_closure", "close_closure", "save_turn", "restore_turn",
            "resume_pc", "register_initialized", "fast_enabled", "enter", "account", "release",
            "return_counted", "enter_strict", "try_get_number", "try_get_bool", "try_get_primitive",
            "checkpoint", "set_number", "set_bool", "is_undefined", "closure_function", "list_function", "list_capture", "set_primitive", "call_depth",
            "call_depth_trap", "try_property_call", "try_property_scalar", "forward_ref",
            "try_length_call", "try_field_call", "clock_i64", "byte_window", "byte_store_window",
            "packed_window", "numeric_window", "packed_windows", "packed_mix", "number_window",
            "list_pair_room2", "get_number", "value_scalar", "enter_slots", "enter_scalars",
            "finish_call_scalar", "seq_get_scalar", "seq_at_scalar", "buffer_get_scalar",
            "machine_length_scalar", "seq_get_open", "field_get_open", "value_window", "hold", "slot_open", "seq_push_bits", "lane_list_window", "list_table", "machine_view_window",
            "primitive_scalar", "unbox_scalar", "alloc_scalar", "place_scalar", "place_record", "place_fields", "cell_view", "try_emplace_scalar", "try_emplace_run", "scalar_field_slot", "try_scalar_field", "record_view", "slot_view",
            "return_scalar_counted", "field_get_scalar", "dense_window", "json_parse_typed_scalar", "json_literal", "json_record",
            "property_set", "map_set_i32", "set_add_i32", "private_i32_run", "cursor_numbers", "cursor_row", "table_rows", "cursor_window", "class_id", "slot_class", "dataview_get", "view_read", "sequence_read",
        ].into_iter().map(str::to_owned).collect::<BTreeSet<_>>();
        names.extend((0..=u8::MAX).filter_map(operation_name).map(str::to_owned));
        for selector in 0..=255 {
            if let Some(op) = direct_value_name(selector) {
                names.insert(op.to_owned());
            }
            for opcode in [54, 55] {
                if let Some(op) = direct_read_name(opcode, selector) {
                    names.insert(op.to_owned());
                }
                if let Some(op) = direct_scalar_name(opcode, selector) {
                    names.insert(format!("{op}_scalar"));
                }
            }
        }
        for op in ["dataview_get", "view_read", "sequence_read", "map_get", "map_has", "set_has"] {
            names.insert(format!("{op}_number"));
        }
        for op in ["map_get", "map_has", "set_has"] {
            names.insert(format!("{op}_word"));
        }
        names
    });
    helpers.contains(name).then_some(conservative)
}

fn check_helper_declarations(module: &str) -> Result<(), String> {
    for line in module.lines().filter(|line| line.starts_with("declare ")) {
        let Some((_, declaration)) = line.split_once('@') else { continue };
        let Some((symbol, _)) = declaration.split_once('(') else { continue };
        if (symbol.starts_with("uvm_aot_") || symbol.starts_with("uvm_kernel_"))
            && helper_effects(symbol).is_none()
        {
            return Err(format!("missing helper effects for {symbol}"));
        }
    }
    // Only json_record understands the slot that json_literal leaves behind.
    let calls = |name| module.matches(name).count();
    if calls("call i32 @uvm_aot_json_literal(") > calls("call i32 @uvm_aot_json_record(") {
        return Err("a printed literal lost its JSON.stringify".into());
    }
    Ok(())
}

#[test]
fn helper_table_covers_generated_and_literal_declarations() {
    // Include optional declarations even if no current package uses them.
    let source = include_str!("lib.rs");
    for declaration in source.split("declare ").skip(1) {
        let Some((result, name)) = declaration.split_once(" @uvm_") else { continue };
        if !matches!(result, "i32" | "i64" | "void" | "ptr" | "double") { continue; }
        let Some((suffix, _)) = name.split_once('(') else { continue };
        if !suffix.contains('{') {
            assert!(helper_effects(&format!("uvm_{suffix}")).is_some(), "{suffix}");
        }
    }
    assert!(check_helper_declarations("declare i32 @uvm_aot_abi2_42(ptr)").is_ok());
    assert!(check_helper_declarations("declare ptr @uvm_kernel_free(ptr)").is_ok());
    assert!(check_helper_declarations(concat!("declare void ", "@uvm_aot_unclassified(ptr)")).is_err());
}

fn operation_name(opcode: u8) -> Option<&'static str> {
    Some(match opcode {
        0 => "const",
        1 => "load_state",
        2 => "store_state",
        3 => "move",
        4 => "add",
        5 => "sub",
        6 => "mul",
        7 => "div",
        8 => "mod",
        9 => "eq",
        10 => "lt",
        11 => "le",
        12 => "not",
        13 => "neg",
        17 => "text",
        18 => "log",
        19 => "gpio_write",
        20 => "gpio_read",
        21 => "serial_read",
        22 => "serial_write",
        23 => "new_error",
        24 => "error_message",
        25 => "error_name",
        26 => "is_error",
        28 => "log_error",
        29 => "serial_data",
        30 => "buffer_length",
        31 => "buffer_get",
        32 => "buffer_text",
        34 => "gpio_handle",
        35 => "native_call",
        36 => "closure",
        37 => "cell",
        38 => "cell_get",
        39 => "cell_set",
        40 => "invoke",
        41 => "async_call",
        42 => "await",
        43 => "promise_new",
        44 => "promise_resolve",
        45 => "promise_reject",
        46 => "set_timer",
        47 => "clear_timer",
        48 => "date_now",
        49 => "monotonic_us",
        50 => "date_new",
        51 => "date_get",
        52 => "date_parse",
        53 => "date_utc",
        54 => "buffer_op",
        55 => "value_op",
        56 => "invoke_array",
        57 => "invoke_method",
        58 => "invoke_method_array",
        59 => "promise_op",
        60 => "primitive_op",
        61 => "generator_call",
        62 => "generator_start",
        63 => "generator_yield",
        64 => "generator_resume",
        66 => "panic",
        67 => "unwrap",
        68 => "tag_test",
        70 => "unbox",
        72 => "struct_new",
        73 => "field_get",
        74 => "field_set",
        81 => "seq_get",
        82 => "seq_set",
        83 => "seq_at",
        84 => "seq_op",
        85 => "function_test",
        86 => "closure_capture",
        _ => return None,
    })
}

// Verified readers use independent entry points so a fixed image can
// discard the generic dispatcher and every unreferenced selector.
fn direct_read_name(opcode: u8, selector: usize) -> Option<&'static str> {
    Some(match (opcode, selector) {
        (54, 3) => "view_length",
        (54, 7) => "view_at",
        (54, 26) => "dataview_get_register",
        (54, 36) => "view_get",
        (54, 38) => "view_get_38",
        (54, 39) => "view_get_39",
        (54, 40) => "view_get_40",
        (54, 41) => "view_get_41",
        (54, 42) => "view_get_42",
        (54, 43) => "view_get_43",
        (54, 44) => "view_get_44",
        (54, 45) => "view_get_45",
        (54, 46) => "view_get_46",
        (55, 1) => "property_get",
        (55, 211) => "switch_string",
        (55, 213) => "number_pop_or",
        _ => return None,
    })
}

fn direct_scalar_name(opcode: u8, selector: usize) -> Option<&'static str> {
    if opcode == 55 && matches!(selector, 161 | 163 | 169) {
        return direct_value_name(selector);
    }
    direct_read_name(opcode, selector)
}

fn indexed_readers(program: &Program) -> std::collections::BTreeSet<&'static str> {
    program.functions.iter().flat_map(|f| &f.blocks).filter_map(|block| match block.operation {
        Operation::Value { opcode: 54, b: 26, .. } => Some("dataview_get"),
        Operation::Value { opcode: 54, b: 36 | 38..=46, .. } => Some("view_read"),
        Operation::Value { opcode: 81 | 83, .. } => Some("sequence_read"),
        _ => None,
    }).collect()
}

fn scalar_readers(program: &Program) -> std::collections::BTreeSet<&'static str> {
    program.functions.iter().flat_map(|f| &f.blocks).filter_map(|block| {
        if let Operation::Value { opcode, b, .. } = block.operation {
            direct_scalar_name(opcode, b)
        } else {
            None
        }
    }).collect()
}

// Raw ABI v8 keeps its own operation contract. UVM38 fixes both the collection
// operation and the argument register numbers at compile time.
fn direct_value_name(selector: usize) -> Option<&'static str> {
    Some(match selector {
        // Fixed-arity calls left outside the planned N1 inline Math set.
        99 => "math_round",
        103 => "math_sqrt",
        104 => "math_sign",
        105 => "math_sin",
        106 => "math_cos",
        107 => "math_tan",
        108 => "math_log",
        109 => "math_exp",
        110 => "math_imul",
        111 => "math_clz32",
        114 => "math_parse_int",
        115 => "math_parse_float",
        128 => "json_stringify",
        129 => "json_parse",
        209 => "json_parse_typed",
        210 => "json_decode",
        160 => "map_new",
        161 => "map_get",
        162 => "map_set",
        163 => "map_has",
        164 => "map_delete",
        165 => "map_clear",
        166 => "map_size",
        167 => "set_new",
        168 => "set_add",
        169 => "set_has",
        170 => "set_delete",
        171 => "set_clear",
        172 => "set_size",
        173 => "iterator_new",
        174 => "iterator_next",
        175 => "is_map",
        176 => "is_set",
        177 => "is_iterator",
        178 => "map_entry",
        179 => "collection_callback",
        214 => "cursor_next",
        215 => "cursor_done",
        216 => "cursor_key",
        217 => "cursor_value",
        218 => "class_tag",
        219 => "primitive_list_new",
        _ => return None,
    })
}

/// The entry point of one selector with its first two argument registers.
fn direct_value_call(selector: usize, c: usize) -> Option<(&'static str, usize, usize)> {
    let source = c & 0xffff;
    direct_value_name(selector).map(|name| (name, source, if c >> 16 == 2 { source + 1 } else { 0 }))
}

/// The first operand of a generic helper. A printed literal names both its
/// result and the record slot, because its other operands are the window.
fn native_destination(function: &ir::Function, typed: bool, pc: usize, opcode: u8, a: usize, c: usize) -> usize {
    if typed && opcode == 55 && pc != 0 && function.bindings.json_literal(pc - 1) {
        a | (c & 0xffff) << 16
    } else { a }
}

fn native_operation<'a>(function: &'a ir::Function, program: Option<&Program>, pc: usize, opcode: u8, b: usize, c: usize) -> Option<(&'a str, usize, usize)> {
    let typed = program.is_some();
    if typed && opcode == 72 && function.bindings.json_literal(pc) {
        return Some(("json_literal", b, c));
    }
    if typed && opcode == 55 && pc != 0 && function.bindings.json_literal(pc - 1) {
        let Operation::Value { b, c, .. } = function.blocks[pc - 1].operation else { return None };
        return Some(("json_record", b, c));
    }
    if typed && opcode == 35 {
        if let Some(name) = function.bindings.direct(b, c) {
            return Some((name, c & 0xffff, 0));
        }
    }
    if typed {
        if let Some(name) = direct_read_name(opcode, b) {
            return Some((name, c, 0));
        }
        if (opcode, b) == (55, 2) {
            return Some(("property_set", c, 0));
        }
    }
    if typed && opcode == 55 {
        if let Some((name, source, second)) = direct_value_call(b, c) {
            let hinted = matches!(b, 162 | 168);
            return Some((name, source, if hinted { table_capacity::hint(program?, function, pc).map_or(0, |hint| hint.general) } else { second }));
        }
    }
    Some((operation_name(opcode)?, b, c))
}

// Additive entry points keep ABI v8's opaque frame and status contract. Emit
// declarations and registration signature checks only when really required.
fn typed_operations(program: &Program) -> impl Iterator<Item = &'static str> {
    let mut used = [false; 256];
    let mut reads = [false; 256];
    let mut fixed = std::collections::BTreeSet::new();
    for block in program.functions.iter().flat_map(|function| &function.blocks) {
        if program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION {
            if let Operation::Value { opcode, b, .. } = block.operation {
                if let Some(name) = direct_read_name(opcode, b) {
                    fixed.insert(name);
                } else if (opcode, b) == (55, 2) {
                    fixed.insert("property_set");
                }
            }
        }
        match block.operation {
            Operation::Value { opcode: 55, b, .. }
                if program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION
                    && direct_value_name(b).is_some() => reads[b] = true,
            Operation::Panic { .. } => used[66] = true,
            Operation::Value { opcode, .. } if opcode > 64 => used[opcode as usize] = true,
            _ => {}
        }
    }
    if prints_literals(program) { fixed.extend(["json_literal", "json_record"]); }
    (65..=u8::MAX)
        .filter(move |&op| used[op as usize])
        .filter_map(operation_name)
        .chain((96..=219).filter(move |&op| reads[op]).filter_map(direct_value_name))
        .chain(fixed)
}

fn typed_heap(program: &Program) -> bool {
    program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION &&
        program.functions.iter().flat_map(|function| &function.blocks).any(|block|
            matches!(block.operation, Operation::Value { opcode: 72..=74, .. }))
}

fn prints_literals(program: &Program) -> bool {
    program.functions.iter().any(|function| !function.bindings.json_literals.is_empty())
}

// Field access can target an ordinary object in an image without packed
// storage. Only STRUCT_NEW may call the feature-gated scalar allocator.
fn constructs_records(program: &Program) -> bool {
    program.functions.iter().flat_map(|function| &function.blocks).any(|block|
        matches!(block.operation, Operation::Value { opcode: 72, .. }))
}

fn typed_transfers(program: &Program, dispatch: Dispatch) -> bool {
    program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION
        || (dispatch == Dispatch::FastOnly && program.functions.iter().any(|f| !f.verified_tags.is_empty()))
}

fn uses_clock(program: &Program) -> bool {
    program.functions.iter().any(|f| {
        f.blocks.iter().any(|block| f.clock_binding(block.operation).is_some())
    })
}

fn uses_tables(program: &Program) -> bool {
    program.functions.iter().any(|f| !f.bindings.tables.is_empty())
}

fn checked_triple(triple: &str) -> Result<(), String> {
    if triple.is_empty()
        || triple.len() > 128
        || !triple
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_-.".contains(&byte))
    {
        return Err(
            "target triple must contain only ASCII letters, digits, underscores, dots and hyphens"
                .into(),
        );
    }
    layout::require_little_endian(triple)
}

fn next_block(pc: usize, length: usize) -> String {
    if pc + 1 < length {
        format!("pc_{}", pc + 1)
    } else {
        "invalid_fallthrough".into()
    }
}

// One distinct domain per module. Only actual stores to Machine.failure
// get !alias.scope !2. The separate register slots, cursor scratch and heap
// payloads exposed as windows can carry !noalias !2. Two windows may still
// alias each other. Calls (including uvm_aot_enter) have neither annotation:
// helpers can observe or update the position. Never mark their results noalias.
//
// Reuse the weights for normal-first (!3) and failure-first (!4) branches
// rather than repeating a tuple at every generated status check.
const NATIVE_METADATA: &str = r#"!0 = distinct !{!0, !"silicts-position"}
!1 = distinct !{!1, !0, !"position"}
!2 = !{!1}
!3 = !{!"branch_weights", i32 2000, i32 1}
!4 = !{!"branch_weights", i32 1, i32 2000}

"#;

fn check_status(out: &mut String, status: &str, suffix: &str, next: &str) {
    writeln!(out, "  %ok_{suffix} = icmp eq i32 %{status}, 0\n  br i1 %ok_{suffix}, label %{next}, label %fail_{suffix}, !prof !3\nfail_{suffix}:\n  ret i32 %{status}").unwrap();
}

/// Calls finish restoring their own frame before taking this edge. All
/// throws to the same handler can then share one payload transfer and
/// cleanup, while preserving the throwing PC and each path's pending count.
#[derive(Default)]
struct Unwind<const DEFERRED: bool>(std::collections::BTreeSet<(usize, usize)>);

impl<const DEFERRED: bool> Unwind<DEFERRED> {
    fn status(&mut self, out: &mut String, pc: usize, status: &str, catch: Option<CatchTarget>, next: Option<&str>) {
        if let Some(next) = next {
            writeln!(out, "  %call_ok_{pc} = icmp eq i32 %{status}, 0\n  br i1 %call_ok_{pc}, label %{next}, label %exception_{pc}, !prof !3\nexception_{pc}:").unwrap();
        }
        if let Some(CatchTarget { block, register }) = catch {
            self.0.insert((block, register));
            writeln!(out, "  %thrown_{pc} = icmp eq i32 %{status}, 1\n  br i1 %thrown_{pc}, label %catch_{block}_{register}, label %unhandled_{pc}\nunhandled_{pc}:").unwrap();
        }
        if DEFERRED {
            writeln!(out, "  store i32 %{status}, ptr %exit_status\n  br label %exit").unwrap();
        } else {
            writeln!(out, "  ret i32 %{status}").unwrap();
        }
    }

    fn emit(self, out: &mut String, check: fn(&mut String, &str, &str, &str)) {
        for (block, register) in self.0 {
            let label = format!("catch_{block}_{register}");
            let result = format!("caught_{block}_{register}");
            writeln!(out, "{label}:\n  ; silicts-internal\n  %{result} = call i32 @uvm_aot_catch(ptr %ctx, i32 {register})").unwrap();
            check(out, &result, &label, &format!("pc_{block}"));
        }
    }
}

/// Emit opaque-pointer LLVM IR (LLVM 17 or newer). The target compiler supplies
/// the data layout. All public ABI integers have explicit widths on every CPU.
/// This function emits source text only. Structural checks do not authenticate
/// a caller-mutated fingerprint or replace full package verification. Building
/// trusted executable code requires an unmodified `Program::from_package` result
/// and the matching package; native attachment has a separate unsafe contract.
pub fn emit_llvm(program: &Program, triple: &str) -> Result<String, String> {
    emit_llvm_configured(program, triple, true)
}

/// `emit_llvm` with integer loop versions switched on or off
/// (`--no-integer-loops` passes false). Only the unlimited-budget bodies of
/// verified typed functions carry them; the explicit-budget bodies are
/// unchanged either way.
pub fn emit_llvm_configured(
    program: &Program,
    triple: &str,
    integer_loops: bool,
) -> Result<String, String> {
    let options = intloop::Options {
        enabled: integer_loops,
        ..Default::default()
    };
    emit_with_options(
        program,
        triple,
        MAX_LLVM_BYTES,
        Dispatch::Dual,
        options,
        None,
    )
}

/// Emit fast-only LLVM IR for fixed firmware, whose registration declares
/// `CompiledProgram::fast_only`. Each `uvm_aot_fn_N` is its unlimited-budget
/// body: there is no `uvm_aot_fast_enabled` dispatch, and a per-instruction
/// `_strict` copy exists only where that body can continue in it (a failed
/// specialization guard, a completed effect whose scalar result guard fails,
/// or a pure call at the call-depth limit). Explicit instruction budgets are
/// unsupported; the runtime rejects mounting such a program with one. The same
/// verification and pairing requirements as `emit_llvm` apply.
pub fn emit_fixed_llvm(program: &Program, triple: &str) -> Result<String, String> {
    emit_fixed_llvm_configured(program, triple, true)
}

/// `emit_fixed_llvm` with integer loop versions switched on or off. With
/// `integer_loops: false` (`--no-integer-loops`, the board A/B control) the
/// IR is exactly the lowering without NG1.
pub fn emit_fixed_llvm_configured(
    program: &Program,
    triple: &str,
    integer_loops: bool,
) -> Result<String, String> {
    let options = intloop::Options {
        enabled: integer_loops,
        ..Default::default()
    };
    emit_with_options(
        program,
        triple,
        MAX_LLVM_BYTES,
        Dispatch::FastOnly,
        options,
        None,
    )
}

/// `emit_fixed_llvm_configured` plus the integer loop coverage report
/// (`silicts-loop-coverage-v1` JSON, written by `intloop::Report`): every
/// loop nest of every fast body as finally emitted, with its class or the
/// reason it keeps only its binary64 lowering. The IR is identical to
/// `emit_fixed_llvm_configured`'s. `integer_loops: false` reports every
/// nest as disabled.
pub fn emit_fixed_llvm_with_loop_report(
    program: &Program,
    triple: &str,
    integer_loops: bool,
) -> Result<(String, String), String> {
    let options = intloop::Options {
        enabled: integer_loops,
        ..Default::default()
    };
    let mut report = intloop::Report::new(program, options);
    let llvm = emit_with_options(
        program,
        triple,
        MAX_LLVM_BYTES,
        Dispatch::FastOnly,
        options,
        Some(&mut report),
    )?;
    Ok((llvm, report.to_json()))
}

/// How exported native functions choose between unlimited-budget and
/// explicit-budget execution.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Dispatch {
    /// `uvm_aot_fast_enabled` selects `_fast` or the per-instruction `_strict`.
    Dual,
    /// Fixed firmware and its desktop test shape export the fast body itself.
    FastOnly,
}

#[cfg(test)]
fn emit_with_size_limit(
    program: &Program,
    triple: &str,
    limit: usize,
    dispatch: Dispatch,
) -> Result<String, String> {
    emit_with_options(
        program,
        triple,
        limit,
        dispatch,
        intloop::Options::default(),
        None,
    )
}

fn emit_with_options(
    program: &Program,
    triple: &str,
    limit: usize,
    dispatch: Dispatch,
    options: intloop::Options,
    report: Option<&mut intloop::Report>,
) -> Result<String, String> {
    emit_configured_inner(program, triple, limit, dispatch, options, report, None)
}

/// Typed native builds link the corresponding target prelude. Raw IR is also
/// available to consumers that do not link C code. Like emit_llvm, only
/// attach bodies emitted from the unchanged, verified Program.
pub fn emit_linked_llvm(
    program: &Program, triple: &str, integer_loops: bool, fast_only: bool,
    report_requested: bool, layout: Layout10,
) -> Result<(String, Option<String>), String> {
    if program.abi_version != uvm_runtime::aot::TYPED_ABI_VERSION {
        return Err("--emit-layout requires a typed program".into());
    }
    if layout != layout::for_target(triple, layout.features & uvm_runtime::kernel::layout::BIGINT != 0)? {
        return Err("native layout does not match the target".into());
    }
    let options = intloop::Options { enabled: integer_loops, ..Default::default() };
    let dispatch = if fast_only { Dispatch::FastOnly } else { Dispatch::Dual };
    let mut report = report_requested.then(|| intloop::Report::new(program, options));
    let llvm = emit_configured_inner(program, triple, MAX_LLVM_BYTES, dispatch, options,
        report.as_mut(), Some(layout))?;
    Ok((llvm, report.map(|r| r.to_json())))
}

fn emit_configured_inner(
    program: &Program, triple: &str, limit: usize, dispatch: Dispatch,
    options: intloop::Options, mut report: Option<&mut intloop::Report>,
    native_layout: Option<Layout10>,
) -> Result<String, String> {
    program.validate()?;
    checked_triple(triple)?;
    // Each attempt reports its own outcomes from scratch.
    let attempt =
        |optimize: bool, options: intloop::Options, report: Option<&mut intloop::Report>| {
            let report = report.map(|report| {
                *report = intloop::Report::new(program, options);
                report.specialized = optimize;
                report
            });
            emit_llvm_reporting(program, triple, optimize, dispatch, limit, options, report, native_layout)
        };
    match attempt(true, options, report.as_deref_mut()) {
        Err(error) if error == LLVM_SIZE_ERROR && options.enabled => {
            // Integer loop copies are optional too: first drop them alone,
            // then fall back as below.
            let without = intloop::Options {
                enabled: false,
                ..options
            };
            match attempt(true, without, report.as_deref_mut()) {
                Err(error) if error == LLVM_SIZE_ERROR => {
                    attempt(false, without, report.as_deref_mut())
                }
                result => result,
            }
        }
        Err(error) if error == LLVM_SIZE_ERROR => {
            // Optional specialization must not make a supported package fail
            // solely because it expanded the generated text. Keep the same
            // hard cap and retry without scalar specialization: dual dispatch
            // keeps only the strict native control flow, fast-only keeps
            // unspecialized fast bodies.
            attempt(false, options, report.as_deref_mut())
        }
        result => result,
    }
}

#[cfg(test)]
mod size_tests {
    use super::*;
    use uvm_runtime::aot::SuspendMask;

    #[test]
    fn fixed_layouts_share_exact_prefixes_and_linked_names_but_keep_class_ids() {
        use uvm_runtime::aot::{Constant, FixedField, FixedLayout};
        let base = vec![("é".to_owned(), 1), ("root".to_owned(), 13)];
        let mut extended = base.clone();
        extended.push(("rate".into(), 11));
        let mut distinct = base.clone();
        distinct[0].1 = 2; // Same name and width, different signedness.
        let constants = [
            Constant::RecordLayout(base.clone(), 8), Constant::Null,
            Constant::RecordLayout(extended, 11), Constant::RecordLayout(base, 0),
            Constant::RecordLayout(distinct, 9),
        ];
        let mut tables = String::new();
        let entries = emit_fixed_layout_tables(&mut tables, &constants, b"x\xc3\xa9!", &[(1, 2)], &Default::default()).unwrap();
        assert_eq!(tables.matches("static FIXED_FIELDS_").count(), 2);
        assert_eq!(tables.matches("FixedField::new(").count(), 5);
        assert_eq!(tables.matches("fixed_field_name(1, 2)").count(), 2);
        assert!(!tables.contains('é'));
        assert!(tables.contains(r#"FixedField::new("rate", 11, 8)"#));
        assert_eq!(entries.lines().map(str::trim).collect::<Vec<_>>(), [
            "uvm_runtime::aot::FixedLayout::with_class(FIXED_FIELDS_2.split_at(2).0, 8),",
            "uvm_runtime::aot::FixedLayout::with_class(&FIXED_FIELDS_2, 11),",
            "uvm_runtime::aot::FixedLayout::new(FIXED_FIELDS_2.split_at(2).0),",
            "uvm_runtime::aot::FixedLayout::with_class(&FIXED_FIELDS_1, 9),",
        ]);

        // Compile the generated form with const-stable operations. Neither
        // UTF-8 validation nor taking the shorter prefix runs at startup.
        const IMAGE: &[u8] = b"x\xc3\xa9!";
        static FIELDS: [FixedField; 3] = [
            FixedField::new(match core::str::from_utf8(IMAGE.split_at(1).1.split_at(2).0) {
                Ok(name) => name, Err(_) => panic!("bad field"),
            }, 1, 0),
            FixedField::new("root", 13, 0), FixedField::new("rate", 11, 8),
        ];
        static DESCRIPTORS: [FixedLayout; 2] = [
            FixedLayout::with_class(FIELDS.split_at(2).0, 8),
            FixedLayout::with_class(&FIELDS, 11),
        ];
        assert_eq!(DESCRIPTORS.len(), 2);
    }

    #[test]
    fn fixed_layout_tables_omit_unused_helpers_and_recheck_shared_prefixes() {
        use uvm_runtime::aot::Constant;
        let mut tables = String::new();
        assert!(emit_fixed_layout_tables(&mut tables, &[Constant::Null], &[], &[], &Default::default()).unwrap().is_empty());
        assert!(tables.is_empty());
        let full = Constant::RecordLayout(vec![("name".into(), 13), ("x".into(), 11)], 1);
        let prefix = Constant::RecordLayout(vec![("name".into(), 13)], 2);
        emit_fixed_layout_tables(&mut tables, std::slice::from_ref(&full), b"x1", &[(0, 2)], &Default::default()).unwrap();
        assert!(!tables.contains("fixed_field_name"));
        assert!(tables.contains(r#"FixedField::new("x", 11, 0)"#));
        tables.clear();
        let entries = emit_fixed_layout_tables(&mut tables, &[prefix, full.clone()], &[], &[], &Default::default()).unwrap();
        assert!(entries.contains("FIXED_FIELDS_1.split_at(1).0"));
        let empty = Constant::RecordLayout(Vec::new(), 2);
        assert!(emit_fixed_layout_tables(&mut tables, &[empty, full], &[], &[], &Default::default()).is_err());
    }

    #[test]
    fn fixed_bigint_pool_links_only_wide_magnitudes_in_image_order() {
        use uvm_runtime::aot::Constant;
        let big = |value: i128| Constant::BigInt(value.to_string());
        let min = i64::MIN as i128;
        let max = i64::MAX as i128;
        let mut tables = String::new();
        let small = [big(min), big(0), big(max)];
        assert!(!emit_fixed_bigints(&mut tables, &small, &[]).unwrap());
        assert!(tables.is_empty());
        let mut image = vec![0; 16];
        image.extend([
            4, 0,
            6, 1, 8, 0, 0, 0, 0, 0, 0, 0, 0, 128,
            6, 1, 8, 0, 1, 0, 0, 0, 0, 0, 0, 128,
            0,
            6, 0, 9, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1,
        ]);
        let pool = [big(min), big(min - 1), Constant::Null, big(1 << 64)];
        assert!(emit_fixed_bigints(&mut tables, &pool, &image).unwrap());
        assert_eq!(tables.matches("FIXED_IMAGE.split_at(").count(), 2);
        assert!(tables.contains("split_at(31).1.split_at(11)"));
        assert!(tables.contains("split_at(44).1.split_at(12)"));
        assert!(emit_fixed_bigints(&mut tables, &pool[..2], &image).is_err());
    }

    fn suspension_fixture(ops: &[Operation], generator: bool) -> ir::Function {
        let mut f = ir::Function {
            name: "physical suspension".into(), registers: 96, arity: 1,
            verified_tags: Vec::new(), suspensions: Vec::new(), releases: Vec::new(),
            bindings: Default::default(), captures: 0, is_async: !generator,
            is_generator: generator, receives_this: false, rest_index: None,
            handlers: Vec::new(), blocks: Vec::new(),
        };
        for (pc, &operation) in ops.iter().enumerate() {
            f.blocks.push(ir::Block { pc, operation, catch: None });
            if matches!(operation, Operation::Value { opcode: 42 | 62 | 63, .. }) {
                for first in [0, 32, 64] {
                    // Only the argument r0 stays live through each boundary.
                    let dead = if first == 0 { !1 } else { u32::MAX };
                    f.suspensions.push(SuspendMask { pc: pc as u16, first, dead });
                }
            }
        }
        f
    }

    #[test]
    fn writers_follow_verified_layouts_construction_and_typed_parse_only() {
        use Operation::*;
        use uvm_runtime::aot::Constant;
        let print = |reg: usize| Value { opcode: 55, a: 7, b: 128, c: (1 << 16) | reg };
        let f = suspension_fixture(&[
            print(0), // argument has a verifier-proved descriptor
            Value { opcode: 72, a: 1, b: 1, c: 1 << 16 },
            Value { opcode: 3, a: 2, b: 1, c: 0 }, print(2),
            Value { opcode: 0, a: 3, b: 2, c: 0 },
            Value { opcode: 3, a: 5, b: 3, c: 0 },
            Value { opcode: 3, a: 4, b: 0, c: 0 },
            Value { opcode: 55, a: 6, b: 209, c: (2 << 16) | 4 }, print(6),
            Value { opcode: 0, a: 2, b: 3, c: 0 }, print(2),
            Return { register: 7 },
        ], false);
        let writers = crate::bindings::stringify_layouts(&f, |r| (r == 0).then_some(0));
        assert_eq!(writers, vec![0, 1, 2]);
        let constants = [
            Constant::RecordLayout(vec![("x".into(), 5), ("text".into(), 13)], 17),
            Constant::RecordLayout(vec![("1".into(), 9)], 0), // integer key requires enumeration
            Constant::Null,
            Constant::RecordLayout(vec![("unused".into(), 1)], 0),
        ];
        let code = emit_fixed_layout_tables(&mut String::new(), &constants, &[], &[],
            &writers.into_iter().collect()).unwrap();
        assert_eq!(code.matches("FixedEncoder::new(").count(), 1);
        assert!(code.contains("writer.field::<5>()?;"));
        assert!(code.contains("writer.field::<13>()?;"));
        assert!(code.contains("FixedLayout::encoded(&PLAN, 17)"));
    }

    #[test]
    fn writers_follow_nested_constructors_and_joined_producers_without_selecting_prototypes() {
        use Operation::*;
        let f = suspension_fixture(&[
            Value { opcode: 72, a: 2, b: 99, c: 2 << 16 },
            Branch { register: 0, when_false: 4 },
            Value { opcode: 72, a: 3, b: 11, c: 2 << 16 },
            Jump { target: 5 },
            Value { opcode: 72, a: 3, b: 12, c: 2 << 16 },
            Value { opcode: 72, a: 4, b: 13, c: (2 << 16) | 2 },
            Value { opcode: 55, a: 5, b: 128, c: (1 << 16) | 4 },
            Return { register: 5 },
        ], false);
        let writers = crate::bindings::stringify_layouts(&f, |reg| (reg == 4).then_some(13));
        assert_eq!(writers, vec![11, 12, 13]);
    }

    #[test]
    fn literals_are_printed_directly_only_without_another_observer() {
        use Operation::*;
        let make = |a, c| Value { opcode: 72, a, b: 4, c };
        let print = |a, reg: usize| Value { opcode: 55, a, b: 128, c: (1 << 16) | reg };
        let copy = |a, b| Value { opcode: 3, a, b, c: 0 };
        let (window, end) = ((3 << 16) | 2, Return { register: 7 });
        let check = |ops: &[Operation]| crate::bindings::json_literals(&suspension_fixture(ops, false));
        // The result replaces the record, or no later path reads it.
        assert_eq!(check(&[make(7, window), print(7, 7), end]), [0]);
        assert_eq!(check(&[make(6, window), print(7, 6), end]), [0]);
        // Another iteration writes the slot before reading it.
        assert_eq!(check(&[make(6, window), print(7, 6), Branch { register: 1, when_false: 4 },
            Jump { target: 0 }, end]), [0]);
        // A later read, also on one path only.
        assert!(check(&[make(6, window), print(7, 6), copy(8, 6), end]).is_empty());
        assert!(check(&[make(6, window), print(7, 6), Branch { register: 1, when_false: 4 },
            print(7, 6), end]).is_empty());
        assert!(check(&[make(6, window), print(7, 6), Return { register: 6 }]).is_empty());
        // Another entry can bring a different record.
        assert!(check(&[make(6, window), print(7, 6), Branch { register: 1, when_false: 1 }, end]).is_empty());
        // The pair is not adjacent, or prints something else.
        assert!(check(&[make(6, window), copy(8, 1), print(7, 6), end]).is_empty());
        assert!(check(&[make(6, window), print(7, 5), end]).is_empty());
        // The record overwrites one of its own initializers.
        assert!(check(&[make(3, window), print(7, 3), end]).is_empty());
        // An early release empties an initializer or the marked slot.
        for (register, kept) in [(1, true), (2, false), (4, false), (5, true), (6, false)] {
            let mut f = suspension_fixture(&[make(6, window), print(7, 6), end], false);
            f.releases.push(SuspendMask { pc: 1, first: 0, dead: 1 << register });
            assert_eq!(!crate::bindings::json_literals(&f).is_empty(), kept, "r{register}");
        }
        // A handler of a later instruction still sees the record.
        let mut f = suspension_fixture(&[make(6, window), print(7, 6), copy(8, 1), end, Return { register: 6 }], false);
        assert_eq!(crate::bindings::json_literals(&f), [0]);
        f.blocks[2].catch = Some(ir::CatchTarget { block: 4, register: 9 });
        assert!(crate::bindings::json_literals(&f).is_empty());
        // Such a literal selects no writer for itself, only for its members.
        let mut f = suspension_fixture(&[
            Value { opcode: 72, a: 4, b: 11, c: (2 << 16) | 9 }, make(6, window), print(7, 6), end,
        ], false);
        assert_eq!(crate::bindings::stringify_layouts(&f, |_| None), [4, 11]);
        f.bindings.json_literals = crate::bindings::json_literals(&f);
        assert_eq!(crate::bindings::stringify_layouts(&f, |_| None), [11]);
    }

    #[test]
    fn json_results_skip_a_temporary_only_when_the_next_move_owns_it() {
        use uvm_runtime::aot::{MOVE_LAST_LEAF, MOVE_LAST_STRING, MOVE_OWNED};
        use Operation::{Branch, Jump, Return, Value};
        let parse = |a, b| Value { opcode: 55, a, b, c: (2 << 16) | 2 };
        let copy = |a, b, c| Value { opcode: 3, a, b, c };
        let end = Return { register: 7 };
        let check = |ops: &[Operation]| crate::bindings::json_moves(&suspension_fixture(ops, false));
        for selector in [129, 209, 210] {
            assert_eq!(check(&[parse(6, selector), copy(7, 6, MOVE_OWNED), end]), [(0, 7)]);
        }
        // The variable may be the input itself.
        assert_eq!(check(&[parse(6, 209), copy(2, 6, MOVE_OWNED), end]), [(0, 2)]);
        // Other results, and moves that leave the temporary alive.
        assert!(check(&[parse(6, 128), copy(7, 6, MOVE_OWNED), end]).is_empty());
        for hint in [0, MOVE_LAST_LEAF, MOVE_LAST_STRING] {
            assert!(check(&[parse(6, 209), copy(7, 6, hint), end]).is_empty());
        }
        assert!(check(&[parse(6, 209), copy(7, 5, MOVE_OWNED), end]).is_empty());
        assert!(check(&[parse(6, 209), copy(8, 1, 0), copy(7, 6, MOVE_OWNED), end]).is_empty());
        // Another path can enter the MOVE with a different result.
        assert!(check(&[parse(6, 209), copy(7, 6, MOVE_OWNED), Jump { target: 1 }]).is_empty());
        assert!(check(&[parse(6, 209), copy(7, 6, MOVE_OWNED), Branch { register: 1, when_false: 1 }, end]).is_empty());
        let mut f = suspension_fixture(&[parse(6, 209), copy(7, 6, MOVE_OWNED), copy(8, 1, 0), end], false);
        assert_eq!(crate::bindings::json_moves(&f), [(0, 7)]);
        f.blocks[2].catch = Some(ir::CatchTarget { block: 1, register: 9 });
        assert!(crate::bindings::json_moves(&f).is_empty());
        // A release between the two keeps its own place in the order, except
        // for the value that the MOVE replaces.
        for (pc, dead, kept) in [(0, 1 << 3, true), (1, 1 << 3, false), (2, 1 << 3, true), (1, 1 << 7, true), (1, 1 << 7 | 1 << 3, false)] {
            let mut f = suspension_fixture(&[parse(6, 209), copy(7, 6, MOVE_OWNED), end], false);
            f.releases.push(SuspendMask { pc, first: 0, dead });
            assert_eq!(!crate::bindings::json_moves(&f).is_empty(), kept, "{pc} {dead}");
        }
    }

    #[test]
    fn physical_suspensions_shift_and_merge_only_on_fixed_output() {
        use uvm_runtime::aot::FixedFunction;
        let source = vec![
            SuspendMask { pc: 0, first: 0, dead: 0xc000_0000 },
            SuspendMask { pc: 0, first: 32, dead: 0b101 },
            SuspendMask { pc: 1, first: 32, dead: 1 << 31 },
            SuspendMask { pc: 1, first: 64, dead: 0xffff_ffff },
            SuspendMask { pc: 2, first: 224, dead: 1 << 31 },
        ];
        let compact = compact_suspensions(source.clone());
        assert_eq!(compact, [
            SuspendMask { pc: 0, first: 30, dead: 0b10111 },
            SuspendMask { pc: 1, first: 63, dead: 1 },
            SuspendMask { pc: 1, first: 64, dead: 0xffff_ffff },
            SuspendMask { pc: 2, first: 255, dead: 1 },
        ]);
        let steps = |rows: &[SuspendMask]| rows.iter().map(|r| 32 - r.dead.leading_zeros()).sum::<u32>();
        assert_eq!((steps(&source), steps(&compact)), (131, 39));
        let fixed = FixedFunction {
            instructions: 3, handlers: &[], catches: &[], owners: &[3, 254],
            suspensions: Box::leak(compact.into_boxed_slice()),
        };
        assert!(!FixedFunction { suspensions: &[], owners: &[2, 5], ..fixed }.valid_suspensions(5));
        assert!(fixed.valid_suspensions(256));
        assert!(!fixed.valid_suspensions(255));
        static OVERLAP: &[SuspendMask] = &[
            SuspendMask { pc: 0, first: 30, dead: 0b10111 },
            SuspendMask { pc: 0, first: 32, dead: 1 },
        ];
        assert!(!FixedFunction { suspensions: OVERLAP, ..fixed }.valid_suspensions(256));
    }

    #[test]
    fn physical_suspensions_keep_exact_drop_order_for_any_pair_of_windows() {
        let slots = |rows: &[SuspendMask]| rows.iter().flat_map(|r| {
            (0..32).filter(move |i| r.dead & (1 << i) != 0)
                .map(move |i| (r.pc, usize::from(r.first) + i))
        }).collect::<Vec<_>>();
        for start in 0..32 {
            for end in 0..32 {
                let source = vec![
                    SuspendMask { pc: 1, first: 0, dead: u32::MAX << start },
                    SuspendMask { pc: 1, first: 32, dead: u32::MAX >> end },
                    SuspendMask { pc: 2, first: 64, dead: 1 },
                ];
                let output = compact_suspensions(source.clone());
                assert_eq!(slots(&source), slots(&output));
                assert_eq!(output.len(), if start + end >= 32 { 2 } else { 3 });
            }
        }
    }

    #[test]
    fn physical_suspensions_include_backedges_and_exceptional_writes() {
        use Operation::*;
        let mut f = suspension_fixture(&[
            Value { opcode: 0, a: 33, b: 0, c: 0 },
            Value { opcode: 42, a: 2, b: 0, c: 0 },
            KnownTagTest { destination: 63, result: true },
            Jump { target: 5 },
            KnownTagTest { destination: 1, result: false },
            Value { opcode: 42, a: 90, b: 0, c: 0 },
            Branch { register: 0, when_false: 9 },
            Call { target: 1, destination: 35, arguments: 0 },
            Jump { target: 5 },
            Return { register: 0 },
        ], false);
        f.blocks[1].catch = Some(CatchTarget { block: 4, register: 95 });
        let original = f.suspensions.clone();
        assert_eq!(physical_suspensions(&f), [
            SuspendMask { pc: 1, first: 32, dead: 1 << 1 },
            SuspendMask { pc: 5, first: 0, dead: 1 << 1 | 1 << 2 },
            SuspendMask { pc: 5, first: 32, dead: 1 << 1 | 1 << 3 | 1 << 31 },
            SuspendMask { pc: 5, first: 64, dead: 1 << 26 | 1 << 31 },
        ]);
        assert_eq!(f.suspensions, original);
    }

    #[test]
    fn physical_suspensions_keep_dead_scalars_across_an_immediate_await() {
        use Operation::*;
        let mut f = suspension_fixture(&[
            Value { opcode: 42, a: 2, b: 0, c: 0 },
            KnownTagTest { destination: 33, result: true },
            Value { opcode: 42, a: 3, b: 0, c: 0 },
            Value { opcode: 42, a: 4, b: 0, c: 0 },
            Return { register: 0 },
        ], false);
        f.verified_tags = vec![None; f.registers];
        f.verified_tags[33] = Some(2);
        // After initial admission, pc 2 can complete in place without
        // clearing r33. A real suspension at pc 3 must clear it.
        let rows = physical_suspensions(&f);
        for pc in [2, 3] {
            assert!(rows.contains(&SuspendMask { pc, first: 32, dead: 2 }));
        }
        // The next ready path still knows the old owner r2 was dropped.
        let owners = suspension_entries(&f, true).unwrap();
        assert_eq!(owners[3][0], 1 | 1 << 3);
        assert_eq!(owners[3][1], 0);
    }

    #[test]
    fn an_unconditional_move_leaves_no_owner_for_the_next_await() {
        use Operation::*;
        use uvm_runtime::aot::{MOVE_LAST_LEAF, MOVE_OWNED};
        for (selector, left) in [(MOVE_OWNED, 0), (MOVE_LAST_LEAF, 1 << 2), (0, 1 << 2)] {
            let f = suspension_fixture(&[
                Value { opcode: 4, a: 2, b: 0, c: 0 },
                Value { opcode: 3, a: 5, b: 2, c: selector },
                Value { opcode: 42, a: 3, b: 0, c: 0 },
                Return { register: 0 },
            ], false);
            let owners = suspension_entries(&f, true).unwrap();
            assert_eq!(owners[2], [1 | 1 << 5 | left, 0, 0, 0, 0, 0, 0, 0]);
        }
    }

    #[test]
    fn physical_suspensions_forget_cleared_slots_and_keep_both_yield_writes() {
        use Operation::*;
        let f = suspension_fixture(&[
            Value { opcode: 62, a: 0, b: 0, c: 0 },
            Value { opcode: 0, a: 1, b: 0, c: 0 },
            Value { opcode: 63, a: 31, b: 0, c: 39 },
            Value { opcode: 63, a: 43, b: 0, c: 71 },
            Return { register: 0 },
        ], true);
        assert_eq!(physical_suspensions(&f), [
            SuspendMask { pc: 2, first: 0, dead: 1 << 1 },
            SuspendMask { pc: 3, first: 0, dead: 1 << 31 },
            SuspendMask { pc: 3, first: 32, dead: 1 << 7 },
        ]);
    }

    #[test]
    fn optional_native_expansion_falls_back_without_increasing_module_limit() {
        let mut program = Program {
            fingerprint: 0,
            abi_version: uvm_runtime::aot::ABI_VERSION,
            constants: vec![uvm_runtime::aot::Constant::Number(1.0)],
            functions: vec![ir::Function {
                name: "size fixture".into(),
                registers: 1,
                arity: 0,
                verified_tags: Vec::new(),
                suspensions: Vec::new(),
                releases: Vec::new(),
                bindings: Default::default(),
                captures: 0,
                is_async: false,
                is_generator: false,
                receives_this: false,
                rest_index: None,
                handlers: Vec::new(),
                blocks: vec![
                    ir::Block {
                        pc: 0,
                        operation: Operation::Value {
                            opcode: 0,
                            a: 0,
                            b: 0,
                            c: 0,
                        },
                        catch: None,
                    },
                    ir::Block {
                        pc: 1,
                        operation: Operation::Return { register: 0 },
                        catch: None,
                    },
                ],
            }],
        };
        // Exercise inter-function references across a package, not just an
        // isolated function whose wrapper could accidentally remain behind.
        let template = program.functions[0].clone();
        for id in 0..32 {
            let mut function = template.clone();
            if id < 31 {
                function.registers = 2;
                function.blocks.insert(
                    1,
                    ir::Block {
                        pc: 1,
                        operation: Operation::Call {
                            target: id + 1,
                            destination: 1,
                            arguments: 0,
                        },
                        catch: None,
                    },
                );
                function.blocks[2].pc = 2;
                function.blocks[2].operation = Operation::Return { register: 1 };
            }
            if id == 0 {
                program.functions[0] = function;
            } else {
                program.functions.push(function);
            }
        }
        let triple = "x86_64-pc-windows-msvc";
        let strict =
            emit_llvm_inner(&program, triple, false, Dispatch::Dual, MAX_LLVM_BYTES).unwrap();
        let limited = emit_with_size_limit(&program, triple, strict.len(), Dispatch::Dual).unwrap();
        assert_eq!(limited, strict);
        assert!(!limited.contains("define internal i32 @uvm_aot_fn_0_fast"));
        assert!(limited.contains("Native scalar specialization omitted"));
        assert!(limited.contains("call i32 @uvm_aot_fn_31(ptr %ctx)"));
        assert!(limited.contains("define i32 @uvm_aot_fn_31(ptr %ctx)"));
        assert!(!limited.contains("_strict(ptr %ctx"));
        assert_eq!(
            emit_with_size_limit(&program, triple, strict.len() - 1, Dispatch::Dual).unwrap_err(),
            LLVM_SIZE_ERROR
        );
        // Fast-only firmware falls back to unspecialized fast bodies and still
        // never emits budget dispatch or a strict copy nothing can enter.
        let fast =
            emit_llvm_inner(&program, triple, false, Dispatch::FastOnly, MAX_LLVM_BYTES).unwrap();
        let limited =
            emit_with_size_limit(&program, triple, fast.len(), Dispatch::FastOnly).unwrap();
        assert_eq!(limited, fast);
        assert!(!limited.contains("uvm_aot_fast_enabled"));
        assert!(!limited.contains("_strict(ptr %ctx)"));
        assert!(!limited.contains("call i32 @uvm_aot_tick("));
        assert!(limited.contains("define i32 @uvm_aot_fn_31(ptr %ctx) {"));
    }
}

#[cfg(test)]
fn emit_llvm_inner(
    program: &Program,
    triple: &str,
    optimize: bool,
    dispatch: Dispatch,
    limit: usize,
) -> Result<String, String> {
    emit_llvm_reporting(
        program,
        triple,
        optimize,
        dispatch,
        limit,
        intloop::Options::default(),
        None,
        None,
    )
}

/// One emission attempt. `integer_loops` selects integer loop versions in
/// specialized fast bodies; `loops` also records every function's outcomes
/// as finally emitted. The report never changes the emitted IR.
fn emit_llvm_reporting(
    program: &Program,
    triple: &str,
    optimize: bool,
    dispatch: Dispatch,
    limit: usize,
    integer_loops: intloop::Options,
    mut loops: Option<&mut intloop::Report>,
    native_layout: Option<Layout10>,
) -> Result<String, String> {
    // Unspecialized bodies have no native numbers to keep in integers.
    let integer_loops = intloop::Options {
        enabled: integer_loops.enabled && optimize,
        ..integer_loops
    };
    let mut out = format!("; uVM LLVM AOT output. Project license not yet selected.\n; AOT ABI {}, program fingerprint {:016x}.\nsource_filename = \"uvm-aot\"\ntarget triple = \"{triple}\"\n\n", program.abi_version, program.fingerprint);
    if !optimize {
        out.push_str(
            "; Native scalar specialization omitted to preserve the LLVM module size limit.\n",
        );
    }
    if dispatch == Dispatch::FastOnly {
        out.push_str("; Fast-only native code: explicit instruction budgets are unsupported.\n");
    }
    out.push_str(NATIVE_METADATA);
    out.push_str("declare i32 @uvm_aot_tick(ptr, i32, i32)\ndeclare i32 @uvm_aot_condition(ptr, i32)\ndeclare i32 @uvm_aot_return(ptr, i32)\ndeclare i32 @uvm_aot_throw(ptr, i32)\ndeclare i32 @uvm_aot_catch(ptr, i32)\ndeclare i32 @uvm_aot_prepare_call(ptr, i32, i32, i32)\ndeclare i32 @uvm_aot_finish_call(ptr, i32)\ndeclare i32 @uvm_aot_finish_call_discard(ptr, i32)\n");
    out.push_str("declare i32 @uvm_aot_resume_pc(ptr)\ndeclare i32 @uvm_aot_register_initialized(ptr, i32)\n");
    if dispatch == Dispatch::Dual {
        out.push_str("declare i32 @uvm_aot_fast_enabled(ptr)\n");
    }
    out.push_str("declare ptr @uvm_aot_enter(ptr, i32, i32)\ndeclare void @uvm_aot_account(ptr, i32)\ndeclare void @uvm_aot_release(ptr, i32, i32)\ndeclare i32 @uvm_aot_return_counted(ptr, i32, i32)\n");
    let typed = program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION;
    if typed {
        out.push_str("; AOT feature STRINGS\ndeclare i32 @uvm_aot_return_scalar_counted(ptr, i32, i64, i32)\n");
    }
    if let Some(target) = native_layout {
        layout::append_llvm(&mut out, target);
        writeln!(out, "declare i64 @uvm_aot_strings_grow(ptr, i{})", target.pointer_bytes * 8).unwrap();
        out.push_str("declare void @uvm_sref_retain(ptr)\ndeclare void @uvm_sref_release(ptr)\n");
        out.push_str("declare void @llvm.memcpy.p0.p0.i32(ptr, ptr, i32, i1 immarg)\n");
        out.push_str("declare i32 @uvm_str_store(ptr, ptr, ptr, ptr, i32, i32)\n");
        out.push_str("declare i32 @uvm_str_assign(ptr, ptr)\n");
        out.push_str("declare i32 @uvm_str_add(ptr, ptr, ptr, ptr, ptr, i32)\n");
        out.push_str("declare i32 @uvm_str_integer(ptr, ptr, ptr, ptr, i32)\n");
        out.push_str("declare i32 @uvm_str_at(ptr, ptr, ptr, ptr, i32)\ndeclare i32 @uvm_str_code(ptr, ptr, ptr, i32)\n");
        out.push_str("declare i32 @uvm_str_next(ptr, ptr, ptr, ptr, i32)\n");
        out.push_str("declare i32 @uvm_str_is(ptr, ptr, i32, i32, i32)\ndeclare i32 @uvm_str_is_byte(ptr, i32)\n");
        out.push_str("declare i32 @uvm_str_count(ptr, i32)\ndeclare i32 @uvm_str_light(ptr)\ndeclare i32 @uvm_str_ascii(ptr)\n");
        out.push_str("declare void @uvm_str_follow(ptr, ptr)\ndeclare i32 @uvm_str_hold(ptr, ptr, ptr, i32, ptr)\n");
        out.push_str("declare void @uvm_str_put(ptr, i32)\ndeclare i32 @uvm_str_get(ptr, ptr, ptr, i32)\ndeclare i32 @uvm_str_set(ptr, ptr, ptr, i32, ptr)\n");
        out.push_str("declare i32 @uvm_str_find(ptr, ptr, i32)\ndeclare i32 @uvm_str_fits(ptr, ptr, i32, i32)\n");
        out.push_str("declare i32 @uvm_str_cut(ptr, ptr, ptr, ptr, i32, i32, i32)\ndeclare i32 @uvm_str_whole(ptr)\n");
        out.push_str("%uvm_sview = type { ptr, i32, i32, i32, i16 }\n");
        out.push_str("declare void @uvm_aot_collect_if_due(ptr)\ndeclare void @uvm_sview_of(ptr, ptr)\n");
        out.push_str("declare i32 @uvm_fnv1a(i32, ptr, i32)\ndeclare i32 @uvm_sview_eq_bytes(ptr, ptr, i32)\n");
        out.push_str("declare i32 @uvm_str_eq(ptr, ptr)\ndeclare i32 @uvm_str_eq_lit(ptr, ptr)\n");
    }
    if !typed {
        out.push_str("declare i32 @uvm_aot_enter_strict(ptr, i32)\n");
    }
    let reloads = !typed || dispatch == Dispatch::Dual;
    if reloads {
        RELOAD_HELPERS.iter().for_each(|(_, declaration)| out.push_str(declaration));
    }
    out.push_str("declare i32 @uvm_aot_checkpoint(ptr, i32, i32, i32)\ndeclare i32 @uvm_aot_set_number(ptr, i32, double)\ndeclare i32 @uvm_aot_set_bool(ptr, i32, i32)\ndeclare i32 @uvm_aot_is_undefined(ptr, i32)\ndeclare i32 @uvm_aot_closure_function(ptr, i32)\ndeclare i32 @uvm_aot_list_function(ptr, i32, i32, i32)\ndeclare i32 @uvm_aot_list_capture(ptr, i32, i32, i32, i32)\ndeclare i32 @uvm_aot_set_primitive(ptr, i32, i32, i64)\n");
    out.push_str("declare i32 @uvm_aot_call_depth(ptr)\ndeclare i32 @uvm_aot_call_depth_trap(ptr, i32, i32)\n");
    let mut property_kernels = property::kernels(program);
    if !optimize {
        // Unspecialized code never takes the guarded property bridges.
        property_kernels
            .iter_mut()
            .for_each(|kernel| *kernel = None);
    }
    if property_kernels.iter().any(Option::is_some) {
        writeln!(out, "; Verified own-data property kernels: {}\ndeclare i32 @uvm_aot_try_property_call(ptr, i32, i32, i32)\ndeclare i32 @uvm_aot_try_property_scalar(ptr, i32, i32, i32, i32, ptr)", property_kernels.iter().filter(|kernel| kernel.is_some()).count()).unwrap();
    }
    if typed_transfers(program, dispatch) {
        if typed {
            out.push_str("declare i32 @uvm_aot_forward_ref(ptr, i32, i32, i32, i32)\n");
            out.push_str("declare i32 @uvm_aot_try_length_call(ptr, i32, i32, i32, i32, i32, i32, i32, i32)\n");
            out.push_str("declare i32 @uvm_aot_try_field_call(ptr, i32, i32, i32, i32, i32, i32, i32, i32, i32, ptr)\n");
            for name in indexed_readers(program) {
                writeln!(out, "declare i32 @uvm_aot_{name}(ptr, i32, i64, i32, ptr)").unwrap();
                writeln!(out, "declare i32 @uvm_aot_{name}_number(ptr, i32, double, i32, ptr)").unwrap();
            }
            for name in scalar_readers(program) {
                writeln!(out, "declare i32 @uvm_aot_{name}_scalar(ptr, i32, i32, i32, ptr)").unwrap();
            }
            if uses_clock(program) {
                out.push_str("declare i32 @uvm_aot_clock_i64(ptr, i32, ptr)\n");
            }
            for width in [16, 32, 64] {
                writeln!(out, "declare i{width} @llvm.bswap.i{width}(i{width})").unwrap();
            }
            out.push_str("declare ptr @uvm_aot_byte_window(ptr, i32, ptr)\ndeclare ptr @uvm_aot_byte_store_window(ptr, i32, ptr)\n");
            out.push_str("declare ptr @uvm_aot_packed_window(ptr, i32, i32, ptr)\ndeclare ptr @uvm_aot_numeric_window(ptr, i32, i32, ptr)\n");
            out.push_str("declare void @uvm_aot_packed_windows(ptr, i32, i32, i32, ptr)\n");
            out.push_str("declare void @uvm_aot_packed_mix(ptr, i32, i32, i32, i32, ptr)\n");
            out.push_str("declare ptr @uvm_aot_number_window(ptr, i32, ptr)\n");
            out.push_str("declare i32 @uvm_aot_list_pair_room2(ptr, i32)\n");
            if dispatch == Dispatch::FastOnly && uses_tables(program) {
                out.push_str("declare i32 @uvm_aot_list_table(ptr, ptr, i32, i32, i32)\n");
            }
            out.push_str("declare i32 @uvm_aot_get_number(ptr, i32, ptr)\n");
            out.push_str("declare i32 @uvm_aot_value_scalar(ptr, i32, i32, i32, i32, ptr)\n");
        }
        out.push_str("declare ptr @uvm_aot_enter_slots(ptr, i32, ptr, i32, ptr, ptr)\ndeclare ptr @uvm_aot_enter_scalars(ptr, i32, i32, ptr, ptr)\ndeclare i32 @uvm_aot_finish_call_scalar(ptr, i32, i32, ptr)\ndeclare i32 @uvm_aot_seq_get_scalar(ptr, i32, i32, i32, i32, ptr)\ndeclare i32 @uvm_aot_seq_at_scalar(ptr, i32, i32, i32, i32, ptr)\ndeclare i32 @uvm_aot_buffer_get_scalar(ptr, i32, i32, i32, i32, ptr)\ndeclare i32 @uvm_aot_unbox_scalar(ptr, i32, i32, i32, i32, ptr)\ndeclare i32 @uvm_aot_primitive_scalar(ptr, i32, i32, i32, i32, ptr)\n");
    }
    if typed_heap(program) {
        if constructs_records(program) {
            out.push_str("declare ptr @uvm_aot_alloc_scalar(ptr, i32, i32)\ndeclare ptr @uvm_aot_place_scalar(ptr, i32, i32, i32, i32)\ndeclare i32 @uvm_aot_place_record(ptr, i32, i32, i32, i32, i32)\ndeclare ptr @uvm_aot_place_fields(ptr, i32, i32, i32, i32, i32)\ndeclare ptr @uvm_aot_try_emplace_scalar(ptr, i32, i32, i32, i32)\ndeclare ptr @uvm_aot_try_emplace_run(ptr, i32, i32, i32, i32, i32)\n");
        }
        out.push_str("; AOT feature HEAP\ndeclare ptr @uvm_aot_scalar_field_slot(ptr, i32, i32)\ndeclare ptr @uvm_aot_try_scalar_field(ptr, i32, i32)\ndeclare ptr @uvm_aot_record_view(ptr, i32, i32)\ndeclare ptr @uvm_aot_cell_view(ptr, i32, i32)\ndeclare ptr @uvm_aot_slot_view(ptr, ptr, i32)\ndeclare i32 @uvm_aot_field_get_scalar(ptr, i32, i32, i32, i32, ptr)\n");
    }
    bindings::declarations(&mut out, program);
    if typed_operations(program).any(|op| matches!(op, "map_set" | "set_add")) {
        out.push_str("declare i32 @uvm_aot_private_i32_run(ptr, i32, i32, i32)\n");
    }
    for op in typed_operations(program) {
        match op {
            "map_set" => out.push_str("declare i32 @uvm_aot_map_set_i32(ptr, i32, i32, i32, i32, i32)\n"),
            "set_add" => out.push_str("declare i32 @uvm_aot_set_add_i32(ptr, i32, i32, i32, i32)\n"),
            _ => {}
        }
    }
    if typed_operations(program).any(|op| matches!(op, "map_get" | "map_has" | "set_has")) {
        out.push_str("declare ptr @uvm_aot_dense_window(ptr, i32, i32, ptr)\n");
    }
    if typed_operations(program).any(|op| op == "json_parse_typed") {
        out.push_str("declare i32 @uvm_aot_json_parse_typed_scalar(ptr, i32, i32, i32, i32, ptr)\n");
    }
    if typed_operations(program).any(|op| matches!(op, "cursor_key" | "cursor_next")) {
        out.push_str("declare ptr @uvm_aot_cursor_numbers(ptr, i32, i64, ptr)\n");
        out.push_str("declare ptr @uvm_aot_cursor_window(ptr, i32, i32, i32)\n");
        out.push_str("declare ptr @uvm_aot_table_rows(ptr, i32, i64, ptr)\n");
        out.push_str("declare i32 @uvm_aot_cursor_row(ptr, i32, i64, ptr)\n");
    }
    primitive::declarations(&mut out);
    if program.machine_numbers() {
        scalar::machine::declarations(&mut out);
        out.push_str("declare i32 @uvm_aot_machine_length_scalar(ptr, i32, i32, i32, i32, ptr)\n");
        if program.primitive_lists() {
            out.push_str("declare ptr @uvm_aot_lane_list_window(ptr, i32, i32, ptr)\n");
        }
        if program.compact_lists() {
            out.push_str("declare i32 @uvm_aot_seq_push_bits(ptr, i32, i32, i64)\n");
        }
        out.push_str("declare ptr @uvm_aot_machine_view_window(ptr, i32, i32, ptr)\n");
        out.push_str("declare i32 @uvm_aot_seq_get_open(ptr, i32, i32, i32, i32, ptr)\n");
        out.push_str("declare ptr @uvm_aot_value_window(ptr, i32, ptr)\ndeclare void @uvm_aot_hold(ptr, i32, ptr)\ndeclare void @uvm_aot_slot_open(ptr, ptr, i32, ptr)\n");
        out.push_str("declare i32 @uvm_aot_field_get_open(ptr, i32, i32, i32, i32, ptr)\n");
    }
    let operations = (0..=64).filter_map(operation_name).chain(typed_operations(program));
    for name in operations {
        let attr = if name == "panic" { " cold" } else { "" };
        writeln!(out, "declare i32 @uvm_aot_{name}(ptr, i32, i32, i32){attr}").unwrap();
        if name == "class_tag" {
            out.push_str("declare i32 @uvm_aot_class_id(ptr, i32)\ndeclare i32 @uvm_aot_slot_class(ptr)\n");
        }
        if matches!(name, "map_get" | "map_has" | "set_has") {
            writeln!(out, "declare i32 @uvm_aot_{name}_number(ptr, i32, i32, double, i32, ptr)").unwrap();
            if program.machine_numbers() {
                writeln!(out, "declare i32 @uvm_aot_{name}_word(ptr, i32, i32, i32, i32, ptr)").unwrap();
            }
        }
    }
    check_helper_declarations(&out)?;
    let kernels = scalar::kernels(program);
    scalar::emit_kernels(&mut out, program, &scalar::adapters(program, &kernels), optimize, limit)?;
    let kernel_mask: Vec<bool> = kernels.iter().map(Option::is_some).collect();
    let bodies = if typed && optimize && dispatch == Dispatch::FastOnly && native_layout.is_some() {
        out.push_str("declare i32 @uvm_aot_open_call(ptr, i32, i32, i32, i32)\ndeclare void @uvm_aot_own_arguments(ptr, i32)\ndeclare void @uvm_aot_close_call(ptr, i32, ptr)\ndeclare i32 @uvm_aot_close_value(ptr, i32, ptr, i32, i32)\ndeclare void @uvm_aot_read_scalars(ptr, i32, ptr, ptr)\n");
        let bare = scalar::bare::plan(program, &kernels);
        if bare.iter().any(Option::is_some) { scalar::bare::declare(&mut out); }
        scalar::bare::emit(&mut out, program, &kernels, &bare, native_layout.expect("a fixed layout"));
        let bodies = scalar::calls::plan(program, &kernels, &bare);
        if scalar::calls::closures::exported(program) { scalar::calls::closures::declare(&mut out); }
        scalar::calls::lists(&mut out, program, &bodies);
        bodies
    } else { Vec::new() };
    // Only a final, single-body lowering can discharge the package selectors.
    // A size fallback starts a fresh emission without this proof.
    let mut native_bitwise = typed && optimize && dispatch == Dispatch::FastOnly
        && program.functions.iter().any(scalar::bitwise::present);
    let mut written = Vec::new();
    for (id, function) in program.functions.iter().enumerate() {
        let from = out.len();
        let mut request = loopemit::Request::new(integer_loops, &kernel_mask, loops.is_some());
        let fused;
        let mut fast_function = function;
        let specialized = if !optimize {
            None
        } else if let Some((body, analysis)) =
            scalar::Analysis::fused_checks(program, function, &kernels, &property_kernels)
        {
            fused = body;
            fast_function = &fused;
            Some(analysis)
        } else {
            scalar::Analysis::with_kernels(program, function, &kernels)
        };
        // Every function has an unlimited-budget body, specialized or not,
        // except in a size-limited dual module, which keeps strict code only.
        let analysis = specialized.or_else(|| {
            (optimize || dispatch == Dispatch::FastOnly).then(|| scalar::Analysis::plain(function))
        });
        match (analysis, dispatch) {
            (None, _) => emit_strict(
                &mut out,
                function,
                id,
                &format!("i32 @uvm_aot_fn_{id}"),
                &property_kernels,
                limit,
                None,
            )?,
            (Some(mut analysis), _) => {
                let dual = dispatch == Dispatch::Dual;
                let definition = if dual {
                    let budgeted = if typed { "budgeted" } else { "strict" };
                    writeln!(out, "\ndefine i32 @uvm_aot_fn_{id}(ptr %ctx) {{\nentry:\n  %fast = call i32 @uvm_aot_fast_enabled(ptr %ctx)\n  %enabled = icmp eq i32 %fast, 1\n  br i1 %enabled, label %fast_path, label %strict_path\nfast_path:\n  %native = call i32 @uvm_aot_fn_{id}_fast(ptr %ctx)\n  ret i32 %native\nstrict_path:\n  %strict = call i32 @uvm_aot_fn_{id}_{budgeted}(ptr %ctx)\n  ret i32 %strict\n}}").unwrap();
                    emit_strict(
                        &mut out,
                        function,
                        id,
                        &format!("internal i32 @uvm_aot_fn_{id}_{budgeted}"),
                        &property_kernels,
                        limit,
                        typed.then_some(program),
                    )?;
                    format!("internal i32 @uvm_aot_fn_{id}_fast")
                } else {
                    format!("i32 @uvm_aot_fn_{id}")
                };
                if dual && !typed {
                    scalar::emit(&mut out, program, fast_function, id, &analysis, &kernels,
                        &property_kernels, false, dispatch, false, &definition, None, None, &[]);
                    if out.len() > limit { return Err(LLVM_SIZE_ERROR.into()); }
                    continue;
                }
                let optional;
                if optimize {
                    if let Some((body, updated)) = analysis.fuse_optional_reads(
                        program, fast_function, &kernels, &property_kernels,
                    ) {
                        optional = body;
                        fast_function = &optional;
                        analysis = updated;
                    }
                    if let Some(updated) = analysis.literal_defaults(program, fast_function, &kernels) {
                        analysis = updated;
                    }
                }
                if native_layout.is_some() && optimize {
                    analysis.native_strings(program, fast_function, &kernels, &bodies);
                }
                analysis.keep_native_locals(program, fast_function, bodies.get(id).and_then(Option::as_ref), &bodies);
                if typed && dispatch == Dispatch::FastOnly {
                    // The audit derives a reason for each helper call from these facts.
                    writeln!(out, "\n; silicts-registers {} {}", function.register_facts(), analysis.native_locals(function.arity)).unwrap();
                }
                let start = out.len();
                let strict = scalar::emit(
                    &mut out,
                    program,
                    fast_function,
                    id,
                    &analysis,
                    &kernels,
                    &property_kernels,
                    !function.verified_tags.is_empty(),
                    dispatch,
                    triple.starts_with("xtensa-"),
                    &definition,
                    Some(&mut request),
                    native_layout,
                    &bodies,
                );
                if strict && typed {
                    // The speculative version needs a second body. Rebuild
                    // with dynamic operations at the unproven boundaries.
                    out.truncate(start);
                    let (body, mut closed) = match analysis.single_body(program, fast_function, &kernels) {
                        Some(updated) => (fast_function, updated),
                        None => {
                            // Use the original instructions if re-analysis
                            // invalidated a fused assertion or nullable span.
                            let plain = scalar::Analysis::plain(function);
                            (function, plain.single_body(program, function, &kernels).unwrap_or(plain))
                        }
                    };
                    if native_layout.is_some() && optimize {
                        closed.native_strings(program, body, &kernels, &bodies);
                    }
                    closed.keep_native_locals(program, body, bodies.get(id).and_then(Option::as_ref), &bodies);
                    native_bitwise = native_bitwise && scalar::bitwise::all_native(body, &closed);
                    if scalar::emit(&mut out, program, body, id, &closed, &kernels, &property_kernels,
                        !function.verified_tags.is_empty(), dispatch, triple.starts_with("xtensa-"), &definition,
                        Some(&mut request), native_layout, &bodies)
                    {
                        return Err(format!("typed function {id} still requires a strict continuation"));
                    }
                    if let Some(report) = loops.as_deref_mut() {
                        report.record(function, id, std::mem::take(&mut request.outcomes));
                    }
                } else if strict && !dual {
                    if let Some(report) = loops.as_deref_mut() {
                        report.record(function, id, std::mem::take(&mut request.outcomes));
                    }
                    native_bitwise = false;
                    emit_strict(
                        &mut out,
                        function,
                        id,
                        &format!("internal i32 @uvm_aot_fn_{id}_strict"),
                        &property_kernels,
                        limit,
                        None,
                    )?;
                } else {
                    if let Some(report) = loops.as_deref_mut() {
                        report.record(function, id, std::mem::take(&mut request.outcomes));
                    }
                    native_bitwise = native_bitwise && scalar::bitwise::all_native(fast_function, &analysis);
                }
            }
        }
        if out.len() > limit {
            return Err(LLVM_SIZE_ERROR.into());
        }
        written.push((id, from..out.len()));
    }
    // A function that only direct calls reach needs no managed entry, unless
    // one of them takes the general path.
    for (id, body) in bodies.iter().enumerate() {
        let (Some(body), Some(layout)) = (body, native_layout) else { continue };
        if !program.functions[id].bindings.direct_only || out.contains(&format!("call i32 @uvm_aot_fn_{id}(")) {
            body.entry(&mut out, id, layout);
        }
    }
    let closures = dispatch == Dispatch::FastOnly && scalar::calls::closures::exported(program);
    if closures { scalar::calls::closures::table(&mut out, program, &bodies, native_layout); }
    // Every caller of a function can use its form without a frame. The other
    // form can be the last caller of the next one.
    while let Some(at) = written.iter().position(|(id, _)| bodies.get(*id).and_then(Option::as_ref)
        .is_some_and(|body| body.has_bare()) && !out.contains(&format!("call i32 @uvm_aot_fn_{id}_body(")))
    {
        let (_, range) = written.remove(at);
        let size = range.len();
        for (_, other) in written.iter_mut().filter(|(_, other)| other.start >= range.end) {
            *other = other.start - size..other.end - size;
        }
        out.replace_range(range, "");
    }
    for (id, function) in program.functions.iter().enumerate() {
        for table in &function.bindings.tables {
            // A body without scalar lowering keeps the original instructions.
            if out.contains(&format!("ptr {},", table.symbol(id))) { table.data(&mut out, id); }
        }
    }
    if native_bitwise {
        out.insert_str(0, "; All bitwise operations lowered natively.\n");
    }
    scalar::bitwise::finish(&mut out);
    scalar::scaling::finish(&mut out);
    // Without the target layout, fixed code reloads an exact result through a helper.
    if !reloads {
        for (call, declaration) in RELOAD_HELPERS {
            if out.contains(call) { out.push_str(declaration); }
        }
    }
    if out.len() > limit {
        return Err(LLVM_SIZE_ERROR.into());
    }
    Ok(out)
}

/// The call and the declaration of each helper that reads a register of one exact kind.
const RELOAD_HELPERS: [(&str, &str); 3] = [
    ("call i32 @uvm_aot_try_get_number(", "declare i32 @uvm_aot_try_get_number(ptr, i32, ptr)\n"),
    ("call i32 @uvm_aot_try_get_bool(", "declare i32 @uvm_aot_try_get_bool(ptr, i32, ptr)\n"),
    ("call i32 @uvm_aot_try_get_primitive(", "declare i32 @uvm_aot_try_get_primitive(ptr, i32, i32, ptr)\n"),
];

fn emit_releases(out: &mut String, f: &ir::Function, pc: usize) {
    for row in f.releases_at(pc) {
        writeln!(out, "  call void @uvm_aot_release(ptr %ctx, i32 {}, i32 {})", row.first, row.dead).unwrap();
    }
}

/// Explicit-budget lowering: one `uvm_aot_tick` before every original
/// instruction, preserving exact budget exhaustion and failure PCs.
fn emit_strict(
    out: &mut String,
    function: &ir::Function,
    id: usize,
    definition: &str,
    property_kernels: &[Option<uvm_runtime::aot::PropertyKernel>],
    limit: usize,
    typed: Option<&Program>,
) -> Result<(), String> {
    let program = typed;
    let mut unwind = Unwind::<false>::default();
    let typed = typed.map(|p| budgeted::Islands::new(p, function));
    writeln!(out, "\ndefine {definition}(ptr %ctx) {{\nentry:").unwrap();
    if let Some(body) = &typed { body.entry(out); }
    out.push_str("  %resume_pc = call i32 @uvm_aot_resume_pc(ptr %ctx)\n  switch i32 %resume_pc, label %invalid_resume [\n");
    // A continuation re-enters native control flow directly. There is no
    // bytecode fetch, and the already-completed await is not charged again.
    for block in &function.blocks {
        if typed.as_ref().is_some_and(|body| !body.can_resume(block.pc)) { continue; }
        writeln!(out, "    i32 {}, label %pc_{}", block.pc, block.pc).unwrap();
    }
    out.push_str("  ]\n");
    for block in &function.blocks {
        let pc = block.pc;
        let next = next_block(pc, function.blocks.len());
        writeln!(
            out,
            "pc_{pc}:\n  %tick_{pc} = call i32 @uvm_aot_tick(ptr %ctx, i32 {id}, i32 {pc})"
        )
        .unwrap();
        check_status(
            out,
            &format!("tick_{pc}"),
            &format!("tick_{pc}"),
            &format!("op_{pc}"),
        );
        writeln!(out, "op_{pc}:").unwrap();
        emit_releases(out, function, pc);
        if typed.as_ref().is_some_and(|body| body.emit(out, pc, &next)) {
            if out.len() > limit { return Err(LLVM_SIZE_ERROR.into()); }
            continue;
        }
        match block.operation {
            Operation::Value { opcode, a, b, c } => {
                // Keep the selector for exception routing. Direct native
                // operands are source registers, including for JSON.parse<T>.
                let a = native_destination(function, program.is_some(), pc, opcode, a, c);
                let (name, source, second) = native_operation(function, program, pc, opcode, b, c)
                    .ok_or("control opcode in AOT value operation")?;
                writeln!(
                    out,
                    "  %value_{pc} = call i32 @uvm_aot_{name}(ptr %ctx, i32 {a}, i32 {source}, i32 {second})"
                )
                .unwrap();
                if matches!(opcode, 40..=43 | 56..=58 | 61..=64) || (opcode == 55 && b == 209) {
                    // Application throws use the same catch/finally edge as
                    // ordinary calls. Suspension status 3 returns intact to
                    // the scheduler and never enters an exception handler.
                    unwind.status(out, pc, &format!("value_{pc}"), block.catch, Some(&next));
                } else {
                    check_status(out, &format!("value_{pc}"), &format!("value_{pc}"), &next);
                }
            }
            Operation::Panic { kind } => {
                writeln!(out, "  %panic_{pc} = call i32 @uvm_aot_panic(ptr %ctx, i32 {kind}, i32 0, i32 0) cold\n  ret i32 %panic_{pc}").unwrap();
            }
            Operation::KnownTagTest { destination, result } => {
                writeln!(out, "  %value_{pc} = call i32 @uvm_aot_set_bool(ptr %ctx, i32 {destination}, i32 {})", u32::from(result)).unwrap();
                check_status(out, &format!("value_{pc}"), &format!("value_{pc}"), &next);
            }
            Operation::Poll | Operation::ProvenUnwrap => writeln!(out, "  br label %{next}").unwrap(),
            Operation::Jump { target } => {
                writeln!(out, "  br label %pc_{target}").unwrap();
            }
            Operation::Branch {
                register,
                when_false,
            } => {
                writeln!(out, "  %condition_{pc} = call i32 @uvm_aot_condition(ptr %ctx, i32 {register})\n  switch i32 %condition_{pc}, label %condition_trap_{pc} [\n    i32 0, label %pc_{when_false}\n    i32 1, label %{next}\n  ]\ncondition_trap_{pc}:\n  ret i32 2").unwrap();
            }
            Operation::Return { register } => {
                writeln!(out, "  %return_{pc} = call i32 @uvm_aot_return(ptr %ctx, i32 {register})\n  ret i32 %return_{pc}").unwrap();
            }
            Operation::Throw { register } => {
                let register = function.throw_operand(pc, register);
                writeln!(
                    out,
                    "  %throw_{pc} = call i32 @uvm_aot_throw(ptr %ctx, i32 {register})"
                )
                .unwrap();
                unwind.status(out, pc, &format!("throw_{pc}"), block.catch, None);
            }
            Operation::Call {
                target,
                destination,
                arguments,
            } => {
                if property_kernels[target].is_some() {
                    property::emit_try(out, pc, target, destination, arguments, &next, false);
                }
                let arguments = program.map_or(arguments, |p| p.prepared_window(function, target, arguments, pc, destination));
                writeln!(out, "  %prepare_{pc} = call i32 @uvm_aot_prepare_call(ptr %ctx, i32 {target}, i32 {destination}, i32 {arguments})").unwrap();
                check_status(
                    out,
                    &format!("prepare_{pc}"),
                    &format!("prepare_{pc}"),
                    &format!("call_{pc}"),
                );
                let suffix = if function.bindings.discards(pc) { "_discard" } else { "" };
                writeln!(out, "call_{pc}:\n  %callee_result_{pc} = call i32 @uvm_aot_fn_{target}(ptr %ctx)\n  %finish_{pc} = call i32 @uvm_aot_finish_call{suffix}(ptr %ctx, i32 %callee_result_{pc})").unwrap();
                unwind.status(out, pc, &format!("finish_{pc}"), block.catch, Some(&next));
            }
        }
        if out.len() > limit {
            return Err(LLVM_SIZE_ERROR.into());
        }
    }
    unwind.emit(out, check_status);
    // The verifier prohibits reachable fallthrough. Retaining an explicit
    // terminator also makes unreachable trailing bytecode well-formed IR.
    out.push_str("invalid_resume:\n  ret i32 2\ninvalid_fallthrough:\n  unreachable\n}\n");
    Ok(())
}

/// Emit the trusted host source for the same unmodified package-derived program
/// supplied to `emit_llvm`. This API cannot establish that an arbitrary path or
/// a caller-edited IR belongs to its copied fingerprint. The CLI validates the
/// package and derives both outputs together; other callers must do likewise.
pub fn emit_host(
    program: &Program,
    package_path: &Path,
    host_module: &Path,
) -> Result<String, String> {
    emit_host_with_registry(program, package_path, host_module, None)
}

pub fn emit_host_with_registry(
    program: &Program,
    package_path: &Path,
    host_module: &Path,
    registry_module: Option<&Path>,
) -> Result<String, String> {
    emit_host_with_registries(program, package_path, host_module, registry_module, None)
}

/// Emit a host with independent synchronous and asynchronous trusted registries.
pub fn emit_host_with_registries(
    program: &Program,
    package_path: &Path,
    host_module: &Path,
    registry_module: Option<&Path>,
    async_registry_module: Option<&Path>,
) -> Result<String, String> {
    let registration = emit_registration_with_registries(
        program,
        package_path,
        registry_module,
        async_registry_module,
    )?;
    finish_host(registration, host_module)
}

/// Link the firmware's fast-only LLVM shape into a desktop test host.
/// The host still loads a complete package through the checked desktop loader.
/// Pair this registration with `emit_fixed_llvm` for the same verified program.
pub fn emit_fixed_shape_host_with_registries(
    program: &Program,
    package_path: &Path,
    host_module: &Path,
    registry_module: Option<&Path>,
    async_registry_module: Option<&Path>,
) -> Result<String, String> {
    let registration = emit_registration_impl(
        program,
        package_path,
        registry_module,
        async_registry_module,
        Registration::Checked(Dispatch::FastOnly),
    )?;
    finish_host(registration, host_module)
}

fn finish_host(mut out: String, host_module: &Path) -> Result<String, String> {
    let host_module = host_module
        .to_str()
        .ok_or("host module path is not UTF-8")?;
    writeln!(out, "#[path = {host_module:?}]\nmod headless;\nfn main() {{ headless::embedded_main(compiled_package); }}").unwrap();
    Ok(out)
}

/// Emit a reusable package/native table factory for desktop or device hosts.
pub fn emit_registration(
    program: &Program,
    package_path: &Path,
    registry_module: Option<&Path>,
) -> Result<String, String> {
    emit_registration_with_registries(program, package_path, registry_module, None)
}

pub fn emit_registration_with_registries(
    program: &Program,
    package_path: &Path,
    registry_module: Option<&Path>,
    async_registry_module: Option<&Path>,
) -> Result<String, String> {
    emit_registration_impl(
        program,
        package_path,
        registry_module,
        async_registry_module,
        Registration::Checked(Dispatch::Dual),
    )
}

/// Emit a fixed MCU registration that embeds a stripped fixed-execution image.
///
/// This emits text, not a proof that `program` and `image_path` match. A trusted
/// executable build must derive the unmodified program and the image (with
/// `Package::from_bytes_with_fixed_image`) from the same package snapshot that
/// the checked loader verified, and link the image with its matching native
/// object. The CLI's --fixed-firmware path does this. `image` is that derived
/// image: the registration asserts at compile time that the file it
/// `include_bytes!` has the same length and header (including the source
/// package CRC32), so a stale or replaced image cannot be linked with it. The
/// device trusts the linked image without re-verifying it; the bootloader's
/// application image hash provides its integrity.
pub fn emit_fixed_registration_with_registries(
    program: &Program,
    image_path: &Path,
    image: &[u8],
    registry_module: Option<&Path>,
    async_registry_module: Option<&Path>,
) -> Result<String, String> {
    if image.len() < 16
        || image[..4] != uvm_runtime::aot::FIXED_IMAGE_MAGIC
        || u16::from_le_bytes([image[6], image[7]]) as u32 != uvm_runtime::aot::FIXED_EXECUTION_VERSION
        || u32::from_le_bytes(image[8..12].try_into().unwrap()) as usize != image.len() - 16
    {
        return Err("fixed registration requires a stripped fixed-execution image".into());
    }
    if program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION
        && (!program.machine_numbers() || u16::from_le_bytes([image[4], image[5]]) != 40)
    {
        return Err("typed AOT registration requires a UVM40 source image".into());
    }
    emit_registration_impl(
        program,
        image_path,
        registry_module,
        async_registry_module,
        Registration::Firmware(image),
    )
}

/// A logical dead set includes future locals. Only emit physical clears for
/// slots that may contain a value on entry to the suspension. Keep the full
/// verifier masks in IR for native spill/restore analysis and the same package
/// identity. This pass can only remove writes of None to already empty slots.
fn physical_suspensions(function: &ir::Function) -> Vec<uvm_runtime::aot::SuspendMask> {
    let mut rows = function.suspensions.clone();
    let Some(entry) = suspension_entries(function, false) else {
        return rows;
    };
    rows.retain_mut(|row| {
        row.dead &= entry[row.pc as usize][row.first as usize / 32];
        row.dead != 0
    });
    rows
}

// Upper bounds immediately before each instruction. The fixed descriptor
// needs every possibly populated slot. The immediate continuation only
// needs to know which slots might hold an owner, including a stale one.
fn suspension_entries(function: &ir::Function, roots_only: bool) -> Option<Vec<[u32; 8]>> {
    let rows = &function.suspensions;
    if rows.is_empty() || function.registers > 256 || rows.iter().any(|row|
        row.pc as usize >= function.blocks.len() || row.first as usize >= 256 || row.first % 32 != 0)
    {
        return None;
    }
    // The verified entry frame contains exactly the arguments, including
    // captures, the receiver and any packed rest argument. A release empties
    // its slots before the instruction runs, and an unconditional move empties
    // its source. Other moves can copy instead, so they count for nothing.
    type Slots = [u32; 8];
    let mark = |slots: &mut Slots, reg: usize| {
        if !roots_only || !function.storage_free(reg) {
            slots[reg / 32] |= 1 << (reg % 32);
        }
    };
    let mut entry = vec![[0; 8]; function.blocks.len()];
    for reg in 0..function.arity {
        mark(&mut entry[0], reg);
    }
    // Code that nothing reaches fills no register.
    let mut queued = vec![false; entry.len()];
    let mut reached = vec![false; entry.len()];
    let mut work = std::collections::VecDeque::from([0]);
    reached[0] = true;
    let mut visits = 1_000_000usize;
    while let Some(pc) = work.pop_front() {
        // Abandon the optional reduction, never publish a partial proof.
        if visits == 0 { return None; }
        visits -= 1;
        queued[pc] = false;
        let block = &function.blocks[pc];
        let mut before = entry[pc];
        if roots_only {
            for row in function.releases_at(pc) {
                before[row.first as usize / 32] &= !row.dead;
            }
        }
        let mut after = before;
        // A ready continuation may skip dead scalars, including scalars
        // in opaque slots. Only owners are then guaranteed to have been
        // cleared. A later queued await must still restore all dead holes.
        let clears = match block.operation {
            Operation::Value { opcode: 42, .. } => roots_only || function.verified_tags.is_empty(),
            Operation::Value { opcode: 62 | 63, .. } => true,
            _ => false,
        };
        if clears {
            let first = rows.partition_point(|row| (row.pc as usize) < pc);
            for row in rows[first..].iter().take_while(|row| row.pc as usize == pc) {
                after[row.first as usize / 32] &= !row.dead;
            }
        }
        if let Operation::Value { opcode: 3, a, b, c: uvm_runtime::aot::MOVE_OWNED } = block.operation {
            if roots_only && a != b { after[b / 32] &= !(1 << (b % 32)); }
        }
        // A successful resume writes its destination(s) after the clear.
        // Successful bare-scalar awaits cannot publish an owner. Do not
        // kill an old destination merely because a new definition is
        // scalar: LLVM can defer that write until the next spill.
        if !roots_only || !matches!(block.operation,
            Operation::Value { opcode: 42, b, .. } if function.storage_free(b))
        {
            for reg in values::writes(block.operation).into_iter().flatten() {
                mark(&mut after, reg);
            }
        }
        let mut merge = |next: usize, incoming: Slots| {
            let old = entry[next];
            let joined = std::array::from_fn(|i| old[i] | incoming[i]);
            if !std::mem::replace(&mut reached[next], true) || joined != old {
                entry[next] = joined;
                if !queued[next] {
                    queued[next] = true;
                    work.push_back(next);
                }
            }
        };
        values::successors(function, pc, |next| merge(next, after));
        if let Some(catch) = scalar::rejection(function, pc) {
            // A failed call or rejected await can preserve old destinations.
            // Conservatively keep all prior slots and add the catch write.
            let mut exceptional = before;
            mark(&mut exceptional, catch.register);
            merge(catch.block, exceptional);
        }
    }
    Some(entry)
}

// Only the final fixed registration uses shifted masks. Retain word-aligned
// liveness rows for all compiler proofs and spills. The MCU walks each row
// from bit zero through its last one, so skip leading empty slots here.
// Join consecutive windows only if doing so adds no empty positions.
fn compact_suspensions(mut rows: Vec<uvm_runtime::aot::SuspendMask>) -> Vec<uvm_runtime::aot::SuspendMask> {
    if rows.iter().any(|r| r.dead == 0 || r.first % 32 != 0)
        || rows.windows(2).any(|p| (p[0].pc, p[0].first) >= (p[1].pc, p[1].first))
    {
        // Do not repair malformed metadata before the registration check.
        return rows;
    }
    let mut len = 0;
    for read in 0..rows.len() {
        let mut row = rows[read];
        let skip = row.dead.trailing_zeros();
        row.first += skip as u8;
        row.dead >>= skip;
        if len != 0 {
            let prev = &mut rows[len - 1];
            let width = 32 - prev.dead.leading_zeros();
            if prev.pc == row.pc && u32::from(prev.first) + width == u32::from(row.first)
                && width <= row.dead.leading_zeros()
            {
                prev.dead |= row.dead << width;
                continue;
            }
        }
        rows[len] = row;
        len += 1;
    }
    rows.truncate(len);
    rows
}

// Ordered fields determine all offsets, independently of the class ID
// and any subsequent fields. In reverse lexicographic order each prefix
// immediately follows its extensions, so one maximal table can serve both
// identical layouts and base classes. The layout descriptors themselves
// stay in constant order and always have separate class identities.
fn emit_fixed_layout_tables(
    out: &mut String,
    constants: &[uvm_runtime::aot::Constant],
    image: &[u8],
    spans: &[(usize, usize)],
    writers: &std::collections::BTreeSet<usize>,
) -> Result<String, String> {
    use std::collections::BTreeMap;
    use uvm_runtime::aot::{Constant, FixedLayout};

    let layouts: Vec<_> = constants.iter().enumerate().filter_map(|(index, constant)| match constant {
        Constant::RecordLayout(fields, class_id) => Some((index, fields.as_slice(), *class_id)),
        _ => None,
    }).collect();
    if layouts.is_empty() { return Ok(String::new()); }

    // Match complete verified UTF-8 strings, never hashes or substrings.
    // A field name also used as a literal can borrow those same flash bytes.
    let mut names = BTreeMap::new();
    for &(start, len) in spans {
        let name = image.get(start..).and_then(|tail| tail.get(..len))
            .and_then(|bytes| std::str::from_utf8(bytes).ok())
            .ok_or("invalid fixed field name span")?;
        names.entry(name).or_insert((start, len));
    }
    let mut keys: Vec<_> = layouts.iter().map(|&(_, fields, _)| fields).collect();
    keys.sort_unstable_by(|a, b| b.cmp(a));
    keys.dedup();
    let mut tables = BTreeMap::new();
    let mut owner: &[(String, u8)] = &[];
    let mut table = 0;
    let mut linked_names = false;
    for fields in keys {
        // Validate every distinct layout, even a prefix that will share
        // a longer table. Root-only prefixes are valid, empty ones are not.
        let offsets = FixedLayout::offsets(fields)?;
        if !owner.starts_with(fields) {
            owner = fields;
            table += 1;
            writeln!(out, "static FIXED_FIELDS_{table}: [uvm_runtime::aot::FixedField; {}] = [", fields.len()).unwrap();
            for ((name, kind), offset) in fields.iter().zip(offsets) {
                if let Some((start, len)) = names.get(name.as_str()) {
                    linked_names = true;
                    writeln!(out, "    uvm_runtime::aot::FixedField::new(fixed_field_name({start}, {len}), {kind}, {offset}),").unwrap();
                } else {
                    writeln!(out, "    uvm_runtime::aot::FixedField::new({name:?}, {kind}, {offset}),").unwrap();
                }
            }
            out.push_str("];\n");
        }
        tables.insert(fields, (table, owner.len()));
    }
    if linked_names {
        // split_at and from_utf8 are const-stable, as in FixedString::from_image.
        out.push_str(r#"const fn fixed_field_name(start: usize, len: usize) -> &'static str {
    let (_, tail) = FIXED_IMAGE.split_at(start);
    let (bytes, _) = tail.split_at(len);
    match core::str::from_utf8(bytes) {
        Ok(name) => name,
        Err(_) => panic!("invalid linked field name"),
    }
}
"#);
    }
    let mut entries = String::new();
    for (index, fields, id) in layouts {
        let (table, width) = tables[fields];
        let slice = if fields.len() == width {
            format!("&FIXED_FIELDS_{table}")
        } else {
            format!("FIXED_FIELDS_{table}.split_at({}).0", fields.len())
        };
        if writers.contains(&index) {
            if let Some(entry) = uvm_runtime::aot::FixedEncoder::registration(fields, &slice, id) {
                writeln!(entries, "        {entry},").unwrap();
                continue;
            }
        }
        if id == 0 {
            writeln!(entries, "        uvm_runtime::aot::FixedLayout::new({slice}),").unwrap();
        } else {
            writeln!(entries, "        uvm_runtime::aot::FixedLayout::with_class({slice}, {id}),").unwrap();
        }
    }
    Ok(entries)
}

/// Emit original exception records plus maximal protected PC segments. Native
/// synchronous throws branch directly to their compiled catch blocks; only an
/// asynchronous rejection consults this sparse flash table. The stripped image
/// omits the package's own exception records, so these are the only copy.
fn emit_fixed_execution(
    out: &mut String, program: &Program, image: &[u8],
    writers: &std::collections::BTreeSet<usize>,
) -> Result<(), String> {
    let spans = uvm_runtime::aot::FixedString::spans(image)?;
    let layouts = emit_fixed_layout_tables(out, &program.constants, image, &spans, writers)?;
    // Both sides are build-time constants: a mismatched runtime fails to compile.
    writeln!(
        out,
        "const _: () = assert!(uvm_runtime::aot::FIXED_EXECUTION_VERSION == {}, \"fixed AOT registration targets another fixed-execution version\");",
        uvm_runtime::aot::FIXED_EXECUTION_VERSION
    )
    .unwrap();
    // The typed pool consumes these offsets entirely during const evaluation.
    // No parallel table of literal pointers is needed by the linked loader.
    out.push_str("const FIXED_STRINGS: &[uvm_runtime::aot::FixedString] = &[\n");
    for (start, _) in spans {
        let header = start - uvm_runtime::kernel::layout::TARGET.str_size as usize;
        writeln!(out, "    uvm_fixed_image.literal({header}),").unwrap();
    }
    out.push_str("];\n");
    out.push_str("static FIXED_EXECUTION: uvm_runtime::aot::FixedExecution = uvm_runtime::aot::FixedExecution {\n");
    writeln!(
        out,
        "    fingerprint: {}u64, functions: &[",
        program.fingerprint
    )
    .unwrap();
    let mut total_handlers = 0usize;
    for function in &program.functions {
        total_handlers += function.handlers.len();
        if total_handlers > 4096 {
            return Err("fixed AOT program exceeds 4096 handlers".into());
        }
        for handler in &function.handlers {
            if handler.start >= handler.end
                || handler.end > function.blocks.len()
                || handler.catch_pc >= function.blocks.len()
                || handler.register >= function.registers
                || (handler.start..handler.end).contains(&handler.catch_pc)
            {
                return Err("invalid fixed AOT exception handler".into());
            }
        }
        writeln!(
            out,
            "        uvm_runtime::aot::FixedFunction {{ instructions: {}, handlers: &[",
            function.blocks.len()
        )
        .unwrap();
        for handler in &function.handlers {
            writeln!(out, "            uvm_runtime::aot::Handler {{ start: {}, end: {}, catch_pc: {}, register: {} }},",
                handler.start, handler.end, handler.catch_pc, handler.register).unwrap();
        }
        out.push_str("        ], catches: &[\n");
        let mut segments: Vec<(usize, usize, usize)> = Vec::new();
        for block in &function.blocks {
            let id = function.protection(block.pc);
            if let Some(catch) = block.catch {
                let handler = &function.handlers[id.ok_or("fixed AOT catch has no verified handler")?];
                if handler.catch_pc != catch.block || handler.register != catch.register {
                    return Err("fixed AOT catch disagrees with verified handler".into());
                }
            }
            let Some(id) = id else { continue };
            if let Some(last) = segments
                .last_mut()
                .filter(|last| last.1 == block.pc && last.2 == id)
            {
                last.1 += 1;
            } else {
                segments.push((block.pc, block.pc + 1, id));
            }
        }
        if segments.len() > function.handlers.len().saturating_mul(2) {
            return Err("fixed AOT exception segments exceed the nesting bound".into());
        }
        for (start, end, handler) in segments {
            writeln!(out, "            uvm_runtime::aot::FixedCatch {{ start: {start}, end: {end}, handler: {handler} }},").unwrap();
        }
        out.push_str("        ], suspensions: &[\n");
        for row in compact_suspensions(physical_suspensions(function)) {
            writeln!(out, "            uvm_runtime::aot::SuspendMask {{ pc: {}, first: {}, dead: {} }},",
                row.pc, row.first, row.dead).unwrap();
        }
        writeln!(out, "        ], owners: &{:?} }},", scalar::await_owners(function)).unwrap();
    }
    let strings = if program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION { "&[]" } else { "FIXED_STRINGS" };
    writeln!(out, "    ],\n    strings: {strings},\n    layouts: &[").unwrap();
    out.push_str(&layouts);
    out.push_str("    ],\n    patterns: &[\n");
    for constant in &program.constants {
        let uvm_runtime::aot::Constant::RegExp(bytes) = constant else { continue };
        let pattern = uvm_runtime::aot::FixedRegExp::describe(bytes)?;
        writeln!(out, "        uvm_runtime::aot::FixedRegExp::new({:?}, {}, {}, {}, &[",
            pattern.source, pattern.flags, pattern.captures, pattern.start).unwrap();
        for (op, a, b, c) in pattern.instructions {
            writeln!(out, "            uvm_runtime::aot::FixedRegExpOp::new({op}, {a}, {b}, {c}),").unwrap();
        }
        out.push_str("        ], &[\n");
        for ranges in pattern.classes {
            writeln!(out, "            std::borrow::Cow::Borrowed(&{ranges:?}),").unwrap();
        }
        out.push_str("        ]),\n");
    }
    out.push_str("    ],\n};\n");
    // Check the linked rows against this function's verified register count
    // while compiling the firmware. No metadata scan on the MCU.
    for (index, function) in program.functions.iter().enumerate() {
        if !function.suspensions.is_empty() {
            writeln!(out, "const _: () = assert!(FIXED_EXECUTION.functions[{index}].valid_suspensions({}), \"invalid fixed AOT suspension mask\");",
                function.registers).unwrap();
        }
    }
    Ok(())
}

/// Embed the stripped image and assert, when the firmware compiles, that the
/// linked file is the image derived alongside this registration: the same
/// length and 16-byte header (magic, versions, body length and the source
/// package CRC32). No byte of this check reaches the device.
fn emit_fixed_image(out: &mut String, image_path: &str, image: &[u8]) {
    writeln!(
        out,
        "#[no_mangle]\n#[used]\nstatic uvm_fixed_image: uvm_runtime::aot::FixedImage<{}> = uvm_runtime::aot::FixedImage(*include_bytes!({image_path:?}));\nconst FIXED_IMAGE: &[u8] = &uvm_fixed_image.0;\nconst _: () = {{\n    let header: [u8; 16] = {:?};\n    assert!(FIXED_IMAGE.len() == {}, \"linked fixed image does not match this registration\");\n    let mut at = 0;\n    while at < header.len() {{\n        assert!(FIXED_IMAGE[at] == header[at], \"linked fixed image does not match this registration\");\n        at += 1;\n    }}\n}};",
        image.len(),
        &image[..16],
        image.len()
    )
    .unwrap();
}

// A stripped firmware image always implies fast-only lowering. Host parity
// builds can exercise the same dispatch without trusting a stripped image.
enum Registration<'a> {
    Checked(Dispatch),
    Firmware(&'a [u8]),
}

// The fixed image already contains canonical sign/length/magnitude records.
// Only values outside signed 64 bits need a static slice descriptor.
fn emit_fixed_bigints(
    out: &mut String,
    constants: &[uvm_runtime::aot::Constant],
    image: &[u8],
) -> Result<bool, String> {
    use uvm_runtime::aot::{Constant, FixedString};
    let bigints = constants.iter().filter_map(|value| match value {
        Constant::BigInt(decimal) => Some(decimal),
        _ => None,
    });
    if !bigints.clone().any(|decimal| decimal.parse::<i64>().is_err()) {
        return Ok(false);
    }
    let mut spans = FixedString::image_spans(image, 6)?.into_iter();
    out.push_str("static FIXED_BIGINTS: &[&[u8]] = &[\n");
    for decimal in bigints {
        let (start, len) = spans.next().ok_or("missing fixed BigInt")?;
        if decimal.parse::<i64>().is_err() {
            writeln!(out, "    FIXED_IMAGE.split_at({}).1.split_at({}).0,", start - 3, len + 3).unwrap();
        }
    }
    if spans.next().is_some() {
        return Err("unexpected fixed BigInt".into());
    }
    out.push_str("];\n");
    Ok(true)
}

fn emit_registration_impl(
    program: &Program,
    package_path: &Path,
    registry_module: Option<&Path>,
    async_registry_module: Option<&Path>,
    registration: Registration<'_>,
) -> Result<String, String> {
    program.validate()?;
    let (fixed, dispatch) = match registration {
        Registration::Checked(dispatch) => (None, dispatch),
        Registration::Firmware(image) => (Some(image), Dispatch::FastOnly),
    };
    let package_path = package_path.to_str().ok_or("package path is not UTF-8")?;
    // A single-return branch kernel can report exact path cost through
    // the counted adapter. Multiple return PCs still stay private.
    // A direct LLVM call keeps its own body alive. Do not let the
    // registration table pin unused copies after scalar specialization,
    // inlining or reference forwarding. Preserve IDs for fault locations.
    let direct = |id: usize| dispatch == Dispatch::FastOnly
        && program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION
        && program.functions[id].bindings.direct_only;
    let kernels: Vec<_> = scalar::adapters(program, &scalar::kernels(program)).into_iter().enumerate()
        .map(|(id, kernel)| kernel.filter(|k| !direct(id)
            && k.adapter_version(&program.functions[id]).is_some())).collect();
    let property_kernels = property::kernels(program);
    // Every scalar kernel ends at its original RETURN. Checked here, so fixed
    // firmware, which carries no instruction bytes, never has to re-read it.
    for (function, kernel) in program.functions.iter().zip(&kernels) {
        let Some(kernel) = kernel else { continue };
        if !function.blocks.get(kernel.return_pc).is_some_and(|block| {
            block.pc == kernel.return_pc && matches!(block.operation, Operation::Return { .. })
        }) {
            return Err("scalar kernel does not end at its RETURN instruction".into());
        }
    }
    let mut out = String::from("// uVM generated AOT registration. Project license not yet selected.\n#[allow(unused_imports)]\nuse uvm_runtime::{Package, aot::{CompiledProgram, Context, NativeFunction, RawScalar, ScalarKernel, PropertyKernel}};\n");
    if let Some(registry_module) = registry_module {
        let path = registry_module
            .to_str()
            .ok_or("native module path is not UTF-8")?;
        writeln!(out, "#[path = {path:?}]\nmod native_bindings;").unwrap();
    }
    if let Some(module) = async_registry_module {
        let path = module
            .to_str()
            .ok_or("async native module path is not UTF-8")?;
        writeln!(out, "#[path = {path:?}]\nmod native_async_bindings;").unwrap();
    }
    if (0..program.functions.len()).any(direct) {
        out.push_str("#[cold]\nunsafe extern \"C\" fn uvm_direct_only(_: *mut Context) -> i32 { uvm_runtime::aot::TRAP }\n");
    }
    out.push_str("extern \"C\" {\n");
    for id in 0..program.functions.len() {
        if direct(id) { continue; }
        writeln!(out, "    fn uvm_aot_fn_{id}(context: *mut Context) -> i32;").unwrap();
        if kernels[id].is_some() {
            writeln!(out, "    fn uvm_aot_scalar_adapter_{id}(arguments: *const RawScalar, result: *mut RawScalar) -> i32;").unwrap();
        }
    }
    out.push_str("}\n");
    if program.functions.iter().any(|f| !f.releases.is_empty()) {
        out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, u32) = uvm_runtime::aot::uvm_aot_release;\n");
    }
    let closures = if dispatch == Dispatch::FastOnly && scalar::calls::closures::exported(program) {
        scalar::calls::closures::registration(&mut out)
    } else { "" };
    bindings::registration(&mut out, program, registry_module.is_some())?;
    let typed_features = if program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION {
        for name in indexed_readers(program) {
            writeln!(out, "const _: unsafe extern \"C\" fn(*mut Context, u32, i64, u32, *mut u64) -> i32 = uvm_runtime::aot::uvm_aot_{name};").unwrap();
            writeln!(out, "const _: unsafe extern \"C\" fn(*mut Context, u32, f64, u32, *mut u64) -> i32 = uvm_runtime::aot::uvm_aot_{name}_number;").unwrap();
        }
        for name in scalar_readers(program) {
            writeln!(out, "const _: unsafe extern \"C\" fn(*mut Context, u32, u32, u32, *mut u64) -> i32 = uvm_runtime::aot::uvm_aot_{name}_scalar;").unwrap();
        }
        if uses_tables(program) {
            out.push_str("const _: unsafe extern \"C\" fn(*mut Context, *const uvm_runtime::aot::ListTable, u32, u32, u32) -> i32 = uvm_runtime::aot::uvm_aot_list_table;\n");
        }
        if uses_clock(program) {
            out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, *mut i64) -> i32 = uvm_runtime::aot::uvm_aot_clock_i64;\n");
        }
        out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, *mut u32) -> *const u8 = uvm_runtime::aot::uvm_aot_byte_window;\n");
        out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, u32, *mut u32) -> *mut u8 = uvm_runtime::aot::uvm_aot_numeric_window;\n");
        out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, u32, *mut u32) -> *const u8 = uvm_runtime::aot::uvm_aot_packed_window;\n");
        out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, u32, u32, *mut uvm_runtime::aot::PackedWindows) = uvm_runtime::aot::uvm_aot_packed_windows;\n");
        out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, u32, u32, u32, *mut uvm_runtime::aot::PackedMix) = uvm_runtime::aot::uvm_aot_packed_mix;\n");
        out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, *mut u32) -> *mut u8 = uvm_runtime::aot::uvm_aot_byte_store_window;\n");
        out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, *mut u32) -> *mut f64 = uvm_runtime::aot::uvm_aot_number_window;\n");
        out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32) -> i32 = uvm_runtime::aot::uvm_aot_list_pair_room2;\n");
        out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, u32, u32, u32, *mut u64) -> i32 = uvm_runtime::aot::uvm_aot_value_scalar;\n");
        if program.machine_numbers() {
            out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, u32, u32, u32, *mut u64) -> i32 = uvm_runtime::aot::uvm_aot_machine_length_scalar;\n");
            out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, u32, *mut u32) -> *const u8 = uvm_runtime::aot::uvm_aot_machine_view_window;\n");
            out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, u32, u32, u32, *mut uvm_runtime::aot::OpenElement) -> i32 = uvm_runtime::aot::uvm_aot_seq_get_open;\n");
            out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, *mut u32) -> *const u8 = uvm_runtime::aot::uvm_aot_value_window;\n");
            out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, *const u8) = uvm_runtime::aot::uvm_aot_hold;\n");
            out.push_str("const _: unsafe extern \"C\" fn(*mut Context, *const u8, u32, *mut uvm_runtime::aot::OpenElement) = uvm_runtime::aot::uvm_aot_slot_open;\n");
            if program.functions.iter().flat_map(|f| &f.blocks).any(|block|
                matches!(block.operation, ir::Operation::Value { opcode: 73, c, .. } if c >> 16 & 255 == 13))
            {
                out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, u32, u32, u32, *mut uvm_runtime::aot::OpenElement) -> i32 = uvm_runtime::aot::uvm_aot_field_get_open;\n");
            }
            if program.functions.iter().flat_map(|f| &f.blocks).any(|block| matches!(block.operation, ir::Operation::Value { opcode: 85, .. })) {
                out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, u32, i32) -> u32 = uvm_runtime::aot::uvm_aot_list_function;\nconst _: unsafe extern \"C\" fn(*mut Context, u32, u32, i32, u32) -> i32 = uvm_runtime::aot::uvm_aot_list_capture;\n");
            }
            if program.primitive_lists() {
                out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, u32, *mut u32) -> *const u8 = uvm_runtime::aot::uvm_aot_lane_list_window;\n");
            }
            if program.compact_lists() {
                out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, u32, u64) -> i32 = uvm_runtime::aot::uvm_aot_seq_push_bits;\n");
            }
        }
        out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, u64, u32) -> i32 = uvm_runtime::aot::uvm_aot_return_scalar_counted;\n");
        let mut features = uvm_runtime::aot::FEATURE_TYPED | uvm_runtime::aot::FEATURE_STRINGS;
        if typed_heap(program) {
            features |= uvm_runtime::aot::FEATURE_HEAP;
            out.push_str("const _: () = assert!(uvm_runtime::aot::FEATURE_HEAP == 2);\n");
            out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, u32) -> *mut u8 = uvm_runtime::aot::uvm_aot_scalar_field_slot;\n");
            out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, u32) -> *const u8 = uvm_runtime::aot::uvm_aot_try_scalar_field;\n");
            // A view names a layout, which also selects packed records.
            if program.constants.iter().any(|value| matches!(value, uvm_runtime::aot::Constant::RecordLayout(..))) {
                out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, u32) -> *mut u8 = uvm_runtime::aot::uvm_aot_record_view;\n");
                out.push_str("const _: unsafe extern \"C\" fn(*mut Context, *const u8, u32) -> *mut u8 = uvm_runtime::aot::uvm_aot_slot_view;\n");
                out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, u32) -> *mut u8 = uvm_runtime::aot::uvm_aot_cell_view;\n");
            }
            if constructs_records(program) {
                out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, u32) -> *mut u8 = uvm_runtime::aot::uvm_aot_alloc_scalar;\nconst _: unsafe extern \"C\" fn(*mut Context, u32, u32, u32, u32) -> *mut u8 = uvm_runtime::aot::uvm_aot_place_scalar;\nconst _: unsafe extern \"C\" fn(*mut Context, u32, u32, u32, u32, u32) -> i32 = uvm_runtime::aot::uvm_aot_place_record;\nconst _: unsafe extern \"C\" fn(*mut Context, u32, u32, u32, u32, u32) -> *mut u8 = uvm_runtime::aot::uvm_aot_place_fields;\nconst _: unsafe extern \"C\" fn(*mut Context, u32, u32, u32, u32) -> *mut u8 = uvm_runtime::aot::uvm_aot_try_emplace_scalar;\nconst _: unsafe extern \"C\" fn(*mut Context, u32, u32, u32, u32, u32) -> *mut u8 = uvm_runtime::aot::uvm_aot_try_emplace_run;\n");
            }
            out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, u32, u32, u32, *mut u64) -> i32 = uvm_runtime::aot::uvm_aot_field_get_scalar;\n");
        }
        writeln!(
            out,
            "const _: () = assert!(uvm_runtime::aot::TYPED_ABI_VERSION == {} && uvm_runtime::aot::FEATURE_TYPED == 1, \"typed AOT runtime ABI mismatch\");",
            program.abi_version
        )
        .unwrap();
        format!(".with_typed_features({features})?")
    } else {
        writeln!(
            out,
            "const _: () = assert!(uvm_runtime::aot::ABI_VERSION == {}, \"AOT runtime ABI mismatch\");",
            program.abi_version
        )
        .unwrap();
        String::new()
    };
    if typed_transfers(program, dispatch) {
        if program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION {
            out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, u32, u32, u32) -> i32 = uvm_runtime::aot::uvm_aot_forward_ref;\n");
            out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, u32, u32, u32, u32, u32, u32, u32) -> i32 = uvm_runtime::aot::uvm_aot_try_length_call;\n");
            out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, u32, u32, u32, u32, u32, u32, u32, u32, *mut u64) -> i32 = uvm_runtime::aot::uvm_aot_try_field_call;\n");
        }
        out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, u32, *mut u64, *mut u8) -> *mut uvm_runtime::aot::Position = uvm_runtime::aot::uvm_aot_enter_scalars;\n");
        out.push_str("const _: unsafe extern \"C\" fn(*mut Context, i32, u32, *mut u64) -> i32 = uvm_runtime::aot::uvm_aot_finish_call_scalar;\n");
        out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, *const u8, u32, *mut u64, *mut u8) -> *mut uvm_runtime::aot::Position = uvm_runtime::aot::uvm_aot_enter_slots;\n");
        for name in ["seq_get_scalar", "seq_at_scalar", "buffer_get_scalar", "primitive_scalar", "unbox_scalar"] {
            writeln!(out, "const _: unsafe extern \"C\" fn(*mut Context, u32, u32, u32, u32, *mut u64) -> i32 = uvm_runtime::aot::uvm_aot_{name};").unwrap();
        }
    }
    if typed_operations(program).any(|op| matches!(op, "map_get" | "map_has" | "set_has")) {
        out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, u32, *mut u32) -> *const u8 = uvm_runtime::aot::uvm_aot_dense_window;\n");
    }
    if typed_operations(program).any(|op| op == "json_parse_typed") {
        out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, u32, u32, u32, *mut u64) -> i32 = uvm_runtime::aot::uvm_aot_json_parse_typed_scalar;\n");
    }
    if typed_operations(program).any(|op| matches!(op, "cursor_key" | "cursor_next")) {
        out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, u64, *mut [f64; 3]) -> *mut f64 = uvm_runtime::aot::uvm_aot_cursor_numbers;\n");
        out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, u32, u32) -> *const u32 = uvm_runtime::aot::uvm_aot_cursor_window;\n");
        out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, u64, *mut [i32; 2]) -> *const u8 = uvm_runtime::aot::uvm_aot_table_rows;\n");
        out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, u64, *mut [u64; 2]) -> i32 = uvm_runtime::aot::uvm_aot_cursor_row;\n");
    }
    if typed_operations(program).any(|op| matches!(op, "map_set" | "set_add")) {
        out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, u32, u32) -> i32 = uvm_runtime::aot::uvm_aot_private_i32_run;\n");
    }
    for name in typed_operations(program) {
        writeln!(out, "const _: unsafe extern \"C\" fn(*mut Context, u32, u32, u32) -> i32 = uvm_runtime::aot::uvm_aot_{name};").unwrap();
        match name {
            "map_set" => out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, u32, u32, u32, u32) -> i32 = uvm_runtime::aot::uvm_aot_map_set_i32;\n"),
            "set_add" => out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32, u32, u32, u32) -> i32 = uvm_runtime::aot::uvm_aot_set_add_i32;\n"),
            _ => {}
        }
        if name == "class_tag" {
            out.push_str("const _: unsafe extern \"C\" fn(*mut Context, u32) -> u32 = uvm_runtime::aot::uvm_aot_class_id;\n");
            out.push_str("const _: unsafe extern \"C\" fn(*const u8) -> u32 = uvm_runtime::aot::uvm_aot_slot_class;\n");
        }
        if matches!(name, "map_get" | "map_has" | "set_has") {
            writeln!(out, "const _: unsafe extern \"C\" fn(*mut Context, u32, u32, f64, u32, *mut u64) -> i32 = uvm_runtime::aot::uvm_aot_{name}_number;").unwrap();
            if program.machine_numbers() {
                writeln!(out, "const _: unsafe extern \"C\" fn(*mut Context, u32, u32, u32, u32, *mut u64) -> i32 = uvm_runtime::aot::uvm_aot_{name}_word;").unwrap();
            }
        }
    }
    let flash_pool = fixed.is_some() && program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION;
    let json_plans = fixed.is_some() && program.constants.iter()
        .any(|entry| matches!(entry, uvm_runtime::aot::Constant::JsonSchema(_)));
    if let Some(image) = fixed {
        let writers = program.functions.iter().flat_map(|f| f.bindings.stringify.iter().copied()).collect();
        emit_fixed_execution(&mut out, program, image, &writers)?;
        if json_plans {
            use uvm_runtime::aot::{Constant, FixedJsonSchema, FixedString};
            let mut spans = FixedString::image_spans(image, 10)?.into_iter();
            out.push_str("use uvm_runtime::aot::{FixedJsonSchema as S, FixedJsonNode as N};\nstatic FIXED_JSON: &[S] = &[\n");
            for (index, constant) in program.constants.iter().enumerate() {
                let Constant::JsonSchema(wire) = constant else { continue };
                let (start, len) = spans.next().ok_or("missing fixed schema")?;
                if wire != &image[start..start + len] { return Err("mismatched fixed schema".into()); }
                out.push_str(&FixedJsonSchema::registration_with_encoding(wire, start, writers.contains(&index))?);
            }
            if spans.next().is_some() { return Err("unexpected fixed schema".into()); }
            out.push_str("];\n");
        }
        emit_fixed_image(&mut out, package_path, image);
        let rows = if flash_pool {
            let styles = uvm_runtime::aot::FixedString::widget_style_lengths(image)?;
            let mut rows = format!(".with_widget_rows(FIXED_IMAGE, &{styles:?})");
            if let Some((bindings, events)) = program.functions.first()
                .and_then(|f| f.bindings.widget_links.as_deref())
            {
                writeln!(out, "static FIXED_WIDGET_LINKS: uvm_runtime::aot::FixedWidgetLinks<{}, {}> = uvm_runtime::aot::FixedWidgetLinks::new({bindings:?}, &{events:?}, {});",
                    styles.len(), bindings.len(), program.functions.len()).unwrap();
                rows.push_str(".with_widget_links(&FIXED_WIDGET_LINKS)");
            }
            if let Some((starts, imports, resources)) = program.functions.first().and_then(|f| f.bindings.metadata) {
                let sync = if registry_module.is_some() { "native_bindings::BINDINGS" } else { "&[]" };
                let asynchronous = if async_registry_module.is_some() { "native_async_bindings::BINDINGS" } else { "&[]" };
                writeln!(out, "static FIXED_METADATA: uvm_runtime::aot::FixedMetadata<{imports}, {resources}> = uvm_runtime::aot::FixedMetadata::new(FIXED_IMAGE, {starts:?}, {sync}, {asynchronous});").unwrap();
                rows.push_str(".with_metadata(&FIXED_METADATA)");
            }
            rows
        } else { String::new() };
        if flash_pool && emit_fixed_bigints(&mut out, &program.constants, image)? {
            let schemas = if json_plans { "FIXED_JSON" } else { "&[]" };
            writeln!(out, "static FIXED_CONSTANTS: uvm_runtime::aot::FixedConstants<{}> = uvm_runtime::aot::FixedConstants::with_bigints(FIXED_IMAGE, FIXED_STRINGS, FIXED_EXECUTION.layouts, FIXED_EXECUTION.patterns, {schemas}, FIXED_BIGINTS){rows};", program.constants.len()).unwrap();
        } else if flash_pool && json_plans {
            writeln!(out, "static FIXED_CONSTANTS: uvm_runtime::aot::FixedConstants<{}> = uvm_runtime::aot::FixedConstants::from_plans(FIXED_IMAGE, FIXED_STRINGS, FIXED_EXECUTION.layouts, FIXED_EXECUTION.patterns, FIXED_JSON){rows};", program.constants.len()).unwrap();
        } else if flash_pool {
            writeln!(out, "static FIXED_CONSTANTS: uvm_runtime::aot::FixedConstants<{}> = uvm_runtime::aot::FixedConstants::from_descriptors(FIXED_IMAGE, FIXED_STRINGS, FIXED_EXECUTION.layouts, FIXED_EXECUTION.patterns){rows};", program.constants.len()).unwrap();
        }
    }
    out.push_str("pub fn compiled_package() -> Result<(Package, CompiledProgram), String> {\n");
    let loader = if fixed.is_some() {
        let registry = if registry_module.is_some() {
            "native_bindings::BINDINGS"
        } else {
            "&[]"
        };
        let async_registry = if async_registry_module.is_some() {
            "native_async_bindings::BINDINGS"
        } else {
            "&[]"
        };
        if json_plans && !flash_pool {
            format!("unsafe {{ Package::from_fixed_aot_with_schemas(bytes, &FIXED_EXECUTION, {registry}, {async_registry}, FIXED_JSON) }}?")
        } else if flash_pool {
            format!("unsafe {{ Package::from_fixed_aot_with_constants(bytes, &FIXED_EXECUTION, {registry}, {async_registry}, &FIXED_CONSTANTS) }}?")
        } else {
            format!("unsafe {{ Package::from_fixed_aot_execution_with_registries(bytes, &FIXED_EXECUTION, {registry}, {async_registry}) }}?")
        }
    } else {
        match (registry_module.is_some(), async_registry_module.is_some()) {
            (true, true) => "Package::from_reader_with_registries(std::io::Cursor::new(bytes), native_bindings::BINDINGS, native_async_bindings::BINDINGS)?",
            (false, true) => "Package::from_reader_with_registries(std::io::Cursor::new(bytes), &[], native_async_bindings::BINDINGS)?",
            (true, false) => "Package::from_reader_with_registry(std::io::Cursor::new(bytes), native_bindings::BINDINGS)?",
            (false, false) => "Package::from_reader(std::io::Cursor::new(bytes))?",
        }.into()
    };
    if fixed.is_some() {
        out.push_str("    // SAFETY: the trusted firmware builder fully verified the source package\n    // with the checked loader, derived this stripped fixed-execution image from\n    // it, and emitted the descriptor above and the native code from that same\n    // verified IR. Static hardware, bytecode and exception proofs ran there.\n    // The compile-time image assertion above guards include_bytes! input\n    // replacement; it is not authentication. The image is linked into the\n    // application, whose appended SHA-256 the bootloader checks before it\n    // runs; the loader only parses within bounds. Native ABI/identity and live\n    // operation checks remain active.\n");
        writeln!(out, "    let bytes: &'static [u8] = FIXED_IMAGE;").unwrap();
    } else {
        writeln!(
            out,
            "    let bytes: &'static [u8] = include_bytes!({package_path:?});"
        )
        .unwrap();
    }
    writeln!(out, "    let package = {loader};").unwrap();
    out.push_str(if fixed.is_some() {
        "    let functions: &'static [NativeFunction] = &[\n"
    } else {
        "    let functions: Vec<NativeFunction> = vec![\n"
    });
    for id in 0..program.functions.len() {
        if direct(id) {
            writeln!(out, "        uvm_direct_only, // fn {id}").unwrap();
        } else {
            writeln!(out, "        uvm_aot_fn_{id},").unwrap();
        }
    }
    out.push_str("    ];\n    // SAFETY: the trusted build must derive this table and native object from\n    // an unmodified Program::from_package result for these exact package bytes.\n    // It must link the matching generated functions and runtime ABI. The public\n    // text emitters and fingerprint alone do not prove this requirement.\n");
    let (constructor, borrow, count) = if fixed.is_some() {
        out.push_str("    let scalar_kernels: &'static [Option<&'static ScalarKernel>] = &[\n");
        ("new_with_fixed_kernels", "&", kernels.iter().rposition(Option::is_some).map_or(0, |last| last + 1))
    } else {
        out.push_str("    let scalar_kernels = vec![\n");
        ("new_with_kernels", "", kernels.len())
    };
    for (id, kernel) in kernels[..count].iter().enumerate() {
        if let Some(kernel) = kernel {
            let version = kernel.adapter_version(&program.functions[id]).expect("eligible scalar callback");
            writeln!(out, "        Some({borrow}ScalarKernel {{ version: {version}, parameters: &{:?}, result: {}, instructions: {}, return_pc: {}, depth: {}, invoke: uvm_aot_scalar_adapter_{id} }}),", kernel.parameter_tags(), kernel.result_tag(), kernel.instructions, kernel.return_pc, kernel.depth).unwrap();
        } else {
            out.push_str("        None,\n");
        }
    }
    out.push_str("    ];\n    let property_kernels: &'static [(u32, PropertyKernel)] = &[\n");
    for (id, kernel) in property_kernels.into_iter().enumerate() {
        if let Some(kernel) = kernel {
            writeln!(out, "        ({id}, PropertyKernel {{ version: {}, operation: {}, instructions: {}, operation_pc: {}, return_pc: {}, key_copies: {} }}),", kernel.version, kernel.operation, kernel.instructions, kernel.operation_pc, kernel.return_pc, kernel.key_copies).unwrap();
        }
    }
    // Both fast-only targets must reject budgets before mounting.
    let fast_only = match dispatch {
        Dispatch::Dual => "",
        Dispatch::FastOnly => ".fast_only()",
    };
    writeln!(out, "    ];\n    let compiled = unsafe {{ CompiledProgram::{constructor}({}u64, functions, scalar_kernels, property_kernels) }}{typed_features}{fast_only};\n{closures}    Ok((package, compiled))\n}}", program.fingerprint).unwrap();
    Ok(out)
}
