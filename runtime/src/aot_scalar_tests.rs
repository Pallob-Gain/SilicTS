// SilicTS native scalar ABI tests. Project license not yet selected.
use super::*;
use crate::aot::*;
use crate::tests::{function, instruction};

fn with_machine(registers: Vec<Option<Value>>, budget: u64, test: impl FnOnce(&mut Machine<'_>)) {
    with_compiled_machine(registers, budget, None, test)
}

fn with_compiled_machine(
    registers: Vec<Option<Value>>,
    budget: u64,
    compiled: Option<&CompiledProgram>,
    test: impl FnOnce(&mut Machine<'_>),
) {
    let mut functions = [function(vec![instruction(16, 0, 0, 0)], registers.len())];
    if let Some(kernel) = compiled.and_then(|compiled| compiled.scalar_kernels.get(0).copied()) {
        functions[0].arity = kernel.parameters.len();
    }
    with_function_machine(&functions, registers, budget, compiled, test)
}

pub(super) fn with_function_machine(
    functions: &[crate::Function],
    registers: Vec<Option<Value>>,
    budget: u64,
    compiled: Option<&CompiledProgram>,
    test: impl FnOnce(&mut Machine<'_>),
) {
    let assets = Assets::default();
    let mut metrics = Metrics::default();
    let mut native = NativeState::default();
    let mut live_strings = 0;
    let register_strings = registers.iter().flatten().map(Value::string_bytes).sum();
    let mut machine = Machine {
        assets: &assets,
        functions,
        imports: &[],
        constants: &[],
        states: &mut [],
        changed: &mut [],
        budget,
        metrics: &mut metrics,
        live_strings: &mut live_strings,
        native: &mut native,
        function_id: 0,
        registers: registers.into(),
        retained_storage: None,
        suspended: Vec::new(),
        suspended_strings: 0,
        dependencies: Vec::new(),
        returned: None,
        error: None,
        invocation: aot::Invocation::new(0, 0, register_strings),
        resume: 0,
        turn_jobs: 0,
        repeat_admitted: false,
        base_depth: 0,
        compiled,
        completion: None,
        generator: None,
    };
    machine.publish_invocation();
    test(&mut machine);
}

// Follow the hinted and the plain construction through the same events.
#[cfg(feature = "reuse-scalar-block")]
#[test]
fn constructing_on_an_open_page_keeps_quota_collection_and_failure_order() {
    use crate::record_layout::{Layout, LayoutRef};
    let layout = |names: &[&str]| Value::RecordLayout(
        LayoutRef::new(Layout::new(names.iter().map(|&n| (n.into(), 11)).collect()).unwrap()));
    let constants: &'static [Value] = Box::leak(Box::new([layout(&["x"]), layout(&["x", "y"]), Value::Null]));
    let run = |hint: bool| {
        let mut trace = Vec::new();
        with_machine(vec![None; 40], 0, |m| {
            m.constants = constants;
            let mut paged = 0;
            for i in 0..36 {
                let id = usize::from(i % 12 > 8);
                paged += usize::from(m.native.values.record_page_open(id));
                if i == 20 { m.retained_storage = None; }
                if i == 25 { m.native.values.request_collection(); }
                let address = m.alloc_scalar(i, id, hint, false).unwrap();
                unsafe { address.cast::<crate::primitives::Bits>().write(crate::primitives::Bits(i as u64)) };
                trace.push((m.retained_storage, m.native.values.container_slots(), None));
            }
            assert_eq!(paged > 8, hint);
            // An occupied destination releases its old value after admission.
            m.registers[36] = Some(Value::String("some text which is long".into()));
            m.invocation.register_strings = 23;
            m.alloc_scalar(36, 0, hint, false).unwrap();
            trace.push((m.retained_storage, m.invocation.register_strings, None));
            m.alloc_scalar(36, 0, hint, false).unwrap();
            assert_eq!(m.native.values.container_slots(), 37);
            // Constants which are not layouts, and registers out of range.
            let wrong = m.alloc_scalar(37, 2, hint, false).unwrap_err();
            let missing = m.alloc_scalar(37, 9, hint, false).unwrap_err();
            let outside = m.alloc_scalar(99, 0, hint, false).unwrap_err();
            trace.push((None, 0, Some([wrong, missing, outside].join("/"))));
            // The last byte fits. The next record fails and leaves its slot.
            let used = m.native.retained_storage_bytes();
            *m.live_strings = MAX_STRING_STORAGE_BYTES - used - 16;
            m.alloc_scalar(38, 0, hint, false).unwrap();
            let error = m.alloc_scalar(39, 0, hint, false).unwrap_err();
            assert!(m.registers[39].is_none());
            trace.push((None, m.native.retained_storage_bytes(), Some(error)));
            *m.live_strings = 0;
            for i in 0..36 {
                let Some(Value::Heap(record)) = &m.registers[i] else { panic!("missing record") };
                assert_eq!(record.access("x", 11, None).unwrap(), Value::Number(f64::from_bits(i as u64)));
            }
        });
        trace
    };
    assert_eq!(run(true), run(false));
}

#[test]
fn insertion_owner_hint_never_skips_a_checked_assignment() {
    let raw = unsafe { CompiledProgram::new(0, vec![]) };
    for abi in [None, Some(&raw)] {
        with_compiled_machine(vec![None; 2], 0, abi, |m| {
            assert_eq!(m.collection_build::<160>(0, 0, 0), OK);
            assert_eq!(m.collection_insert_i32::<162>(1 | SAME_RECEIVER, 0, 0, 4, 8), TRAP);
            assert!(m.registers[1].is_none());
            assert!(matches!(&m.error, Some(ExecutionError::Trap(s)) if s == "invalid collection receiver flag"));
        });
    }
    let typed = raw.with_typed_features(FEATURE_TYPED | FEATURE_STRINGS).unwrap();
    with_compiled_machine(vec![None; 3], 0, Some(&typed), |m| {
        assert_eq!(m.collection_build::<160>(0, 0, 0), OK);
        assert_eq!(m.collection_insert_i32::<162>(1, 0, 0, 4, 8), OK);
        assert!(m.retained_storage.is_some());
        // An incorrect proof would leave destination 2 empty on the
        // second, already-reserved insertion. Checked hosts ignore it.
        let dst = 2 | SAME_RECEIVER | GC_FRESH;
        assert_eq!(m.collection_insert_i32::<162>(dst, 0, 1, 5, 8), OK);
        assert_eq!(m.registers[2], m.registers[0]);
    });
}

#[test]
fn gc_operand_rejects_raw_flags_and_keeps_the_first_collection_point() {
    // No native body is invoked. The two registrations exercise ABI selection.
    let raw = unsafe { CompiledProgram::new(0, vec![]) };
    for abi in [None, Some(&raw)] {
        with_compiled_machine(vec![None; 2], 0, abi, |m| {
            assert_eq!(m.gc_operand(GC_FRESH | 1), GC_FRESH | 1);
            assert_eq!(m.read_clock_i64::<false>(false, &mut 0), TRAP);
            assert!(m.registers[1].is_none());
        });
    }
    let typed = raw.with_typed_features(FEATURE_TYPED | FEATURE_STRINGS).unwrap();
    with_compiled_machine(vec![None; 2], 0, Some(&typed), |m| {
        let bound = m.native.retained_storage_bytes();
        let cycle = m.native.values.new_array(vec![None], 0).unwrap();
        if let Value::Array(array) = &cycle {
            array.borrow_mut().items[0] = Some(cycle.clone());
        }
        drop(cycle);
        m.retained_storage = Some(m.native.retained_storage_bytes());
        m.native.values.gc_requested.set(true);
        assert_eq!(m.read_clock_i64::<false>(true, &mut 0), OK);
        assert_eq!(m.native.gc.attempts, 1);
        assert!(m.retained_storage.is_none());
        assert_eq!(m.native.retained_storage_bytes(), bound);

        // With no tracked graph this artificial flag observes a would-be
        // repeated poll without causing a second collection.
        m.native.values.gc_requested.set(true);
        assert_eq!(m.read_clock_i64::<false>(false, &mut 0), OK);
        assert!(m.registers[1].is_none());
        assert!(m.native.values.gc_requested.get());
        assert_eq!(m.read_clock_i64::<false>(true, &mut 0), OK);
        assert!(!m.native.values.gc_requested.get());
        assert_eq!(m.native.gc.attempts, 1);
    });
}

#[test]
fn exported_constants_preserve_numeric_bits_and_own_strings() {
    let mut package = crate::tests::fixture();
    package.constants = vec![
        Value::Undefined,
        Value::Null,
        Value::Number(-0.0),
        Value::Number(f64::from_bits(0x7ff8_0000_0000_1234)),
        Value::Bool(true),
        Value::String("literal".into()),
    ];
    let mut ir = package.aot_ir();
    assert_eq!(ir.abi_version, crate::aot::ABI_VERSION);
    assert!(matches!(ir.constants[0], Constant::Undefined));
    assert!(matches!(ir.constants[1], Constant::Null));
    assert!(matches!(ir.constants[2], Constant::Number(n) if n.to_bits() == (-0.0_f64).to_bits()));
    assert!(matches!(ir.constants[3], Constant::Number(n) if n.to_bits() == 0x7ff8_0000_0000_1234));
    assert!(matches!(ir.constants[4], Constant::Bool(true)));
    ir.constants[5] = Constant::String("edited snapshot".into());
    assert_eq!(package.constants[5], Value::String("literal".into()));
}

#[test]
fn uvm38_native_tag_checks_preserve_root_and_charge_on_mismatch() {
    with_machine(
        vec![Some(Value::String("held".into())), Some(Value::Number(3.0))],
        0,
        |machine| unsafe {
            let ctx = (machine as *mut Machine<'_>).cast::<Context>();
            assert_eq!(uvm_aot_unbox(ctx, 0, 0, 3), OK);
            assert_eq!(machine.invocation.register_strings, 4);
            assert_eq!(uvm_aot_unbox(ctx, 0, 1, 15), TRAP);
            assert_eq!(machine.invocation.register_strings, 4);
            assert_eq!(machine.registers[0], Some(Value::String("held".into())));
            assert!(matches!(&machine.error, Some(ExecutionError::Trap(message)) if message == "panic: typed violation"));
        },
    );
    with_machine(vec![Some(Value::String("drop".into()))], 0, |machine| unsafe {
        let ctx = (machine as *mut Machine<'_>).cast::<Context>();
        assert_eq!(uvm_aot_tag_test(ctx, 0, 0, 1 << 3), OK);
        assert_eq!(machine.registers[0], Some(Value::Bool(true)));
        assert_eq!(machine.invocation.register_strings, 0);
    });
}

#[test]
fn primitive_abi_preserves_exact_bits_and_guards_kind_without_side_effects() {
    let wide = primitives::Primitive::new(7, u64::MAX).unwrap();
    with_machine(
        vec![
            Some(Value::primitive(wide)),
            Some(Value::String("old".into())),
        ],
        0,
        |machine| unsafe {
            let ctx = (machine as *mut Machine<'_>).cast::<Context>();
            let mut bits = 42;
            assert_eq!(uvm_aot_try_get_primitive(ctx, 0, 7, &mut bits), 1);
            assert_eq!(bits, u64::MAX);
            assert_eq!(uvm_aot_try_get_primitive(ctx, 0, 8, &mut bits), 0);
            assert_eq!(bits, u64::MAX);
            assert!(machine.error.is_none());
            assert_eq!(uvm_aot_set_primitive(ctx, 1, 7, bits), OK);
            assert_eq!(machine.invocation.register_strings, 0);
            assert!(
                matches!(machine.registers[1],Some(Value::Primitive(7, bits)) if bits.0 == u64::MAX)
            );
            assert_eq!(machine.metrics.instructions, 0);
            assert_eq!(uvm_aot_set_primitive(ctx, 1, 1, 256), TRAP);
        },
    );
    let mut package = crate::tests::fixture();
    package.constants.push(Value::primitive(wide));
    assert!(matches!(
        package.aot_ir().constants.last(),
        Some(Constant::Primitive {
            kind: 7,
            bits: u64::MAX
        })
    ));
    let before = package.aot_ir().fingerprint;
    package
        .constants
        .last_mut()
        .map(|value| *value = Value::primitive(primitives::Primitive::new(8, u64::MAX).unwrap()));
    assert_ne!(
        package.aot_ir().fingerprint,
        before,
        "kind participates in executable identity"
    );
}

#[test]
fn primitive_instruction_dispatch_runs_conversions_and_wrapping_arithmetic() {
    with_machine(vec![Some(Value::Number(255.)), None, None], 0, |machine| {
        assert_eq!(machine.perform::<60>(1, 0, 1), OK);
        assert!(
            matches!(machine.registers[1],Some(Value::Primitive(1, bits)) if bits.0 == 255)
        );
        assert_eq!(
            machine.set_scalar(
                0,
                Value::primitive(primitives::Primitive::new(1, 1).unwrap())
            ),
            OK
        );
        assert_eq!(machine.perform::<60>(2, 1, 1 | (1 << 8)), OK);
        assert!(
            matches!(machine.registers[2],Some(Value::Primitive(1, bits)) if bits.0 == 0)
        );
    });
}

#[test]
fn async_unbox_scalar_checks_the_original_tag_before_writing_either_result() {
    let input = Some(Value::primitive(primitives::Primitive::new(6, u32::MAX.into()).unwrap()));
    let old = Some(Value::String("old".into()));
    for rep in [10, 11] {
        with_machine(vec![input.clone(), old.clone()], 0, |machine| unsafe {
            let ctx = (machine as *mut Machine<'_>).cast::<Context>();
            let mut bits = 77;
            let result = uvm_aot_unbox_scalar(ctx, 1, 0, rep, 6, &mut bits);
            if rep == 11 {
                assert_eq!(result, OK);
                assert_eq!(bits, u64::from(u32::MAX));
                assert_eq!(machine.registers[1], input);
                assert_eq!(machine.invocation.register_strings, 0);
            } else {
                assert_eq!(result, TRAP);
                assert_eq!(bits, 77);
                assert_eq!(machine.registers[1], old);
                assert_eq!(machine.invocation.register_strings, 3);
            }
        });
    }
}

#[test]
fn primitive_scalar_delivers_exact_results_after_assigning_the_frame_once() {
    let wide = 9_007_199_254_740_993u64;
    let typed = |bits| Some(Value::primitive(primitives::Primitive::new(7, bits).unwrap()));
    with_machine(
        vec![typed(wide), typed(2), Some(Value::String("old".into()))], 0,
        |machine| unsafe {
            let ctx = (machine as *mut Machine<'_>).cast::<Context>();
            let mut bits = 77;
            let binary = |op: u32| 7 | (op << 8) | (1 << 16);
            assert_eq!(uvm_aot_primitive_scalar(ctx, 2, 0, binary(1), 7, &mut bits), OK);
            assert_eq!(bits, wide + 2);
            assert_eq!(machine.try_primitive(2, 7), Some(bits));
            assert_eq!(machine.invocation.register_strings, 0);

            // The destination aliases the left operand. A wrong tag still
            // commits one addition and leaves the output untouched.
            bits = 77;
            assert_eq!(uvm_aot_primitive_scalar(ctx, 0, 0, binary(1), 8, &mut bits), SCALAR_MISMATCH);
            assert_eq!(machine.try_primitive(0, 7), Some(wide + 2));
            assert_eq!(bits, 77);
            assert_eq!(uvm_aot_primitive_scalar(ctx, 1, 0, binary(13), 12, &mut bits), OK);
            assert_eq!(bits, 0);
            assert_eq!(machine.try_bool(1), Some(false));

            machine.assign(2, Value::Number(-0.0)).unwrap();
            assert_eq!(uvm_aot_primitive_scalar(ctx, 2, 2, 9, 9, &mut bits), OK);
            assert_eq!(bits, u64::from((-0.0f32).to_bits()));
            assert_eq!(machine.try_primitive(2, 9), Some(bits));
            assert_eq!(machine.metrics.instructions, 0);
        },
    );
}

#[test]
fn primitive_scalar_traps_leave_both_destinations_unchanged() {
    let typed = |bits| Some(Value::primitive(primitives::Primitive::new(1, bits).unwrap()));
    for (left, op, message) in [
        (typed(8), 1 | (4 << 8) | (1 << 16), "primitive integer division by zero"),
        (Some(Value::Number(256.0)), 1, "primitive integer conversion is out of range"),
        (Some(Value::Number(8.0)), 1 | (1 << 8) | (3 << 16), "uninitialized register"),
    ] {
        let old = Some(Value::String("old".into()));
        with_machine(vec![left, typed(0), old.clone()], 0, |machine| unsafe {
            let ctx = (machine as *mut Machine<'_>).cast::<Context>();
            let mut bits = 77;
            assert_eq!(uvm_aot_primitive_scalar(ctx, 2, 0, op, 1, &mut bits), TRAP);
            assert!(matches!(&machine.error, Some(ExecutionError::Trap(error)) if error == message));
            assert_eq!(bits, 77);
            assert_eq!(machine.registers[2], old);
            assert_eq!(machine.invocation.register_strings, 3);
        });
    }
}

#[test]
fn buffer_scalar_respects_checked_indices_and_missing_values() {
    let caller = function(vec![instruction(16, 0, 0, 0)], 3);
    with_function_machine(&[caller], vec![None; 3], 0, None, |machine| unsafe {
        let bytes = machine.native.buffers.copy_bytes(&[255], 1, 0).unwrap();
        machine.assign(0, bytes).unwrap();
        machine.assign(1, Value::Number(0.0)).unwrap();
        let mut bits = 77;
        let ctx = (machine as *mut Machine<'_>).cast::<Context>();
        #[cfg(feature = "profiling")]
        {
            assert_eq!(uvm_aot_view_at_scalar(ctx, 2, 2 << 16, 11, &mut bits), OK);
            assert_eq!(bits, 255f64.to_bits());
        }
        assert_eq!(uvm_aot_buffer_get_scalar(ctx, 1, 7, 2 << 16, 11, &mut bits), OK);
        assert_eq!(bits, 255f64.to_bits());
        assert_eq!(machine.try_number(1), Some(255.0));
        for (tag, status) in [(11, SCALAR_MISMATCH), (SCALAR_OPTIONAL | 11, SCALAR_NULLISH)] {
            assert_eq!(uvm_aot_buffer_get_scalar(ctx, 2, 7, 2 << 16, tag, &mut bits), status);
            assert_eq!(machine.registers[2], Some(Value::Undefined));
            assert_eq!(bits, 255f64.to_bits());
        }
        machine.assign(2, Value::Bool(false)).unwrap();
        assert_eq!(uvm_aot_buffer_get_scalar(ctx, 2, 36, 2 << 16, 11, &mut bits), TRAP);
        assert_eq!(machine.try_bool(2), Some(false));
        assert_eq!(bits, 255f64.to_bits());
        #[cfg(feature = "profiling")]
        assert_eq!(machine.native.profiler.buffer_reads.rows()
            .map(|(name, n, samples, _)| (name, n, samples)).collect::<Vec<_>>(),
            [("index", 0, 0), ("data-view", 0, 0), ("register", 1, 1), ("general", 4, 1)]);
    });
}

#[test]
fn native_scalar_transfer_preserves_bits_and_releases_previous_string_accounting() {
    for bits in [
        (-0.0_f64).to_bits(),
        f64::INFINITY.to_bits(),
        0x7ff8_0000_0000_1234,
    ] {
        with_machine(
            vec![
                Some(Value::Number(f64::from_bits(bits))),
                Some(Value::String("old payload".into())),
            ],
            0,
            |machine| unsafe {
                let ctx = (machine as *mut Machine<'_>).cast::<Context>();
                let mut value = 0.0;
                assert_eq!(uvm_aot_get_number(ctx, 0, &mut value), OK);
                assert_eq!(value.to_bits(), bits);
                assert_eq!(uvm_aot_set_number(ctx, 1, value), OK);
                assert_eq!(
                    machine.registers[1]
                        .as_ref()
                        .unwrap()
                        .number()
                        .unwrap()
                        .to_bits(),
                    bits
                );
                assert_eq!(machine.invocation.register_strings, 0);
                assert_eq!(uvm_aot_set_bool(ctx, 1, 1), OK);
                assert_eq!(uvm_aot_condition(ctx, 1), 1);
                assert_eq!(uvm_aot_set_bool(ctx, 1, 0), OK);
                assert_eq!(uvm_aot_condition(ctx, 1), 0);
                assert_eq!(
                    machine.metrics.instructions, 0,
                    "boundary transfers do not execute source instructions"
                );
            },
        );
    }
}

#[test]
fn native_scalar_transfer_rejects_wrong_types_uninitialized_slots_and_invalid_booleans() {
    for registers in [vec![Some(Value::Bool(true))], vec![None]] {
        with_machine(registers, 0, |machine| unsafe {
            let ctx = (machine as *mut Machine<'_>).cast::<Context>();
            let mut unchanged = 42.0;
            assert_eq!(uvm_aot_get_number(ctx, 0, &mut unchanged), TRAP);
            assert_eq!(unchanged, 42.0);
        });
    }
    with_machine(vec![Some(Value::Bool(false))], 0, |machine| unsafe {
        let ctx = (machine as *mut Machine<'_>).cast::<Context>();
        assert_eq!(uvm_aot_set_bool(ctx, 0, 2), TRAP);
        assert_eq!(machine.registers[0], Some(Value::Bool(false)));
    });
    with_machine(vec![None], 0, |machine| unsafe {
        let ctx = (machine as *mut Machine<'_>).cast::<Context>();
        assert_eq!(uvm_aot_set_number(ctx, 1, 1.0), TRAP);
    });
}

#[test]
fn scalar_entry_packs_sparse_registers_and_rejects_budgeted_entry_before_writing() {
    let mut registers = vec![None; 32];
    registers[0] = Some(Value::Number(-0.0));
    registers[1] = Some(Value::Number(123.0)); // Not part of the mask.
    registers[2] = Some(Value::Bool(true));
    registers[4] = Some(Value::String("kept".into()));
    registers[31] = Some(Value::primitive(primitives::Primitive::new(7, u64::MAX).unwrap()));
    for budget in [0, 1] {
        with_machine(registers.clone(), budget, |machine| unsafe {
            let ctx = (machine as *mut Machine<'_>).cast::<Context>();
            let mut bits = [17; 6];
            let mut tags = [99; 6];
            let position = uvm_aot_enter_scalars(
                ctx, 0, 0x8000_001d, bits.as_mut_ptr(), tags.as_mut_ptr(),
            );
            if budget == 0 {
                assert!(!position.is_null());
                assert_eq!(tags, [11, 12, 0, 0, 7, 99]);
                assert_eq!(bits, [(-0.0f64).to_bits(), 1, 0, 0, u64::MAX, 17]);
            } else {
                assert!(position.is_null());
                assert_eq!(tags, [99; 6]);
                assert_eq!(bits, [17; 6]);
            }
            assert_eq!(machine.registers[..], registers);
            assert_eq!(machine.metrics.instructions, 0);
        });
    }
}

#[test]
fn scalar_entry_slots_preserve_list_order_and_check_the_resume_pc_before_writing() {
    let mut registers = vec![None; 128];
    registers[0] = Some(Value::Number(-0.0));
    registers[33] = Some(Value::Bool(true));
    registers[63] = Some(Value::String("kept".into()));
    registers[127] = Some(Value::primitive(primitives::Primitive::new(7, u64::MAX).unwrap()));
    let functions = [function(vec![instruction(0, 0, 0, 0), instruction(16, 0, 0, 0)], 128)];
    for (budget, resume) in [(0, 1), (0, 2), (1, 0)] {
        with_function_machine(&functions, registers.clone(), budget, None, |machine| unsafe {
            let ctx = (machine as *mut Machine<'_>).cast::<Context>();
            let slots = [127, 0, 63, 32, 255, 33];
            let mut bits = [17; 7];
            let mut tags = [99; 7];
            machine.resume = resume;
            let position = uvm_aot_enter_slots(
                ctx, 0, slots.as_ptr(), slots.len() as u32, bits.as_mut_ptr(), tags.as_mut_ptr(),
            );
            if budget == 0 && resume == 1 {
                assert!(!position.is_null());
                assert_eq!(*position, Position::at(0, 1));
                assert_eq!(tags, [7, 11, 0, 0, 0, 12, 99]);
                assert_eq!(bits, [u64::MAX, (-0.0f64).to_bits(), 0, 0, 0, 1, 17]);
            } else {
                assert!(position.is_null());
                assert_eq!(tags, [99; 7]);
                assert_eq!(bits, [17; 7]);
            }
            assert_eq!(machine.registers[..], registers);
            assert_eq!(machine.metrics.instructions, 0);
        });
    }
}

#[test]
fn scalar_entry_slots_bound_the_full_byte_register_space() {
    let mut registers = vec![None; 256];
    registers[255] = Some(Value::Number(2.5));
    with_machine(registers, 0, |machine| unsafe {
        let ctx = (machine as *mut Machine<'_>).cast::<Context>();
        let slots = std::array::from_fn::<_, 256, _>(|i| i as u8);
        let mut bits = [17; 256];
        let mut tags = [99; 256];
        assert!(!uvm_aot_enter_slots(
            ctx, 0, slots.as_ptr(), 256, bits.as_mut_ptr(), tags.as_mut_ptr(),
        ).is_null());
        assert_eq!((tags[255], bits[255]), (11, 2.5f64.to_bits()));
        assert!(!uvm_aot_enter_slots(
            ctx, 0, std::ptr::null(), 0, std::ptr::null_mut(), std::ptr::null_mut(),
        ).is_null());
        assert!(uvm_aot_enter_slots(
            ctx, 0, std::ptr::null(), 257, std::ptr::null_mut(), std::ptr::null_mut(),
        ).is_null());
        assert!(matches!(machine.error, Some(ExecutionError::Trap(_))));
    });
}

#[test]
fn scalar_entry_checks_the_saved_continuation_before_transferring_values() {
    let functions = [function(vec![instruction(0, 0, 0, 0), instruction(16, 0, 0, 0)], 1)];
    with_function_machine(&functions, vec![Some(Value::Number(2.5))], 0, None, |machine| unsafe {
        let ctx = (machine as *mut Machine<'_>).cast::<Context>();
        let (mut bits, mut tag) = (0, 0);
        machine.resume = 1;
        let position = uvm_aot_enter_scalars(ctx, 0, 1, &mut bits, &mut tag);
        assert!(!position.is_null());
        assert_eq!(*position, Position::at(0, 1));
        assert_eq!((bits, tag), (2.5f64.to_bits(), 11));
        machine.resume = 2;
        tag = 99;
        assert!(uvm_aot_enter_scalars(ctx, 0, 1, &mut bits, &mut tag).is_null());
        assert_eq!(tag, 99);
        assert_eq!(machine.metrics.instructions, 0);
    });
}

#[test]
fn scalar_entry_guards_do_not_change_the_generic_fallback_state() {
    with_machine(
        vec![
            Some(Value::String("42".into())),
            None,
            Some(Value::Bool(true)),
            Some(Value::Number(-0.0)),
        ],
        0,
        |machine| unsafe {
            let ctx = (machine as *mut Machine<'_>).cast::<Context>();
            for register in [0, 1, 2, 4] {
                let mut output = 17.0;
                assert_eq!(uvm_aot_try_get_number(ctx, register, &mut output), 0);
                assert_eq!(output, 17.0);
            }
            for register in [0, 1, 3, 4] {
                let mut output = 99;
                assert_eq!(uvm_aot_try_get_bool(ctx, register, &mut output), 0);
                assert_eq!(output, 99);
            }
            let mut boolean = 99;
            assert_eq!(uvm_aot_try_get_bool(ctx, 2, &mut boolean), 1);
            assert_eq!(boolean, 1);
            let mut number = 17.0;
            assert_eq!(uvm_aot_try_get_number(ctx, 3, &mut number), 1);
            assert_eq!(number.to_bits(), (-0.0_f64).to_bits());
            assert!(machine.error.is_none());
            assert_eq!(machine.metrics.instructions, 0);
            assert_eq!(machine.invocation.register_strings, 2);
            assert_eq!(machine.registers[0], Some(Value::String("42".into())));
        },
    );
}

#[test]
fn undefined_guard_accepts_only_initialized_undefined_without_effects() {
    with_machine(
        vec![
            None,
            Some(Value::Undefined),
            Some(Value::Null),
            Some(Value::String("undefined".into())),
            Some(Value::Number(0.0)),
            Some(Value::Bool(false)),
        ],
        0,
        |machine| unsafe {
            let ctx = (machine as *mut Machine<'_>).cast::<Context>();
            machine.error = Some(ExecutionError::Trap("existing error".into()));
            machine.metrics.instructions = 17;
            let before = machine.registers.to_vec();
            assert_eq!(uvm_aot_is_undefined(ctx, 1), 1);
            // Absent (omitted direct-call argument), out-of-range and every
            // other kind, including null and falsy values, are not undefined.
            for register in [0, 2, 3, 4, 5, 6, u32::MAX] {
                assert_eq!(uvm_aot_is_undefined(ctx, register), 0);
            }
            assert_eq!(machine.registers[..], before);
            assert_eq!(machine.metrics.instructions, 17);
            assert!(matches!(
                &machine.error,
                Some(ExecutionError::Trap(message)) if message == "existing error"
            ));
        },
    );
}

#[test]
fn register_presence_distinguishes_missing_slots_from_initialized_non_scalar_values() {
    with_machine(
        vec![
            None,
            Some(Value::Undefined),
            Some(Value::Null),
            Some(Value::String("strict fallback".into())),
            Some(Value::Number(42.0)),
            Some(Value::Bool(false)),
        ],
        0,
        |machine| unsafe {
            let ctx = (machine as *mut Machine<'_>).cast::<Context>();
            machine.error = Some(ExecutionError::Trap("existing error".into()));
            machine.metrics.instructions = 17;
            let before = machine.registers.to_vec();
            for register in [0, 6, u32::MAX] {
                assert_eq!(uvm_aot_register_initialized(ctx, register), 0);
            }
            for register in 1..=5 {
                assert_eq!(uvm_aot_register_initialized(ctx, register), 1);
            }
            let mut output = 99.0;
            assert_eq!(uvm_aot_try_get_number(ctx, 3, &mut output), 0);
            assert_eq!(uvm_aot_register_initialized(ctx, 3), 1);
            assert_eq!(output, 99.0);
            assert_eq!(machine.registers[..], before);
            assert_eq!(machine.metrics.instructions, 17);
            assert_eq!(machine.invocation.register_strings, "strict fallback".len());
            assert!(matches!(
                &machine.error,
                Some(ExecutionError::Trap(message)) if message == "existing error"
            ));
        },
    );
}

#[test]
fn optimized_checkpoints_observe_watchdog_expiry_without_feeding_it() {
    with_machine(vec![None], 0, |machine| unsafe {
        let _watchdog = machine.native.watchdog_start(&Value::Number(10.0)).unwrap();
        let ctx = (machine as *mut Machine<'_>).cast::<Context>();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        let status = loop {
            let status = uvm_aot_checkpoint(ctx, 0, 0, 1);
            if status != OK || std::time::Instant::now() >= deadline {
                break status;
            }
            std::thread::sleep(std::time::Duration::from_millis(1));
        };
        assert_eq!(
            status, TRAP,
            "frequent checkpoints must not keep a watchdog alive"
        );
        assert!(
            matches!(&machine.error, Some(ExecutionError::Trap(message)) if message == "application watchdog timeout")
        );
    });
}

#[test]
fn optimized_checkpoints_account_completed_work_before_observing_cancellation() {
    with_machine(vec![None], 0, |machine| unsafe {
        let ctx = (machine as *mut Machine<'_>).cast::<Context>();
        assert_eq!(uvm_aot_fast_enabled(ctx), 1);
        assert_eq!(uvm_aot_checkpoint(ctx, 0, 0, 0), OK);
        assert_eq!(uvm_aot_checkpoint(ctx, 0, 0, 256), OK);
        assert_eq!(machine.metrics.instructions, 256);
        machine.native.system.control.cancel();
        assert_eq!(uvm_aot_checkpoint(ctx, 0, 0, 12), TRAP);
        assert_eq!(machine.metrics.instructions, 268);
        assert!(
            matches!(&machine.error, Some(ExecutionError::Trap(message)) if message == "application execution cancelled")
        );
    });
}

#[test]
fn optimized_checkpoints_reject_budgets_invalid_positions_and_unbounded_regions() {
    with_machine(vec![None], 10, |machine| unsafe {
        let ctx = (machine as *mut Machine<'_>).cast::<Context>();
        assert_eq!(uvm_aot_fast_enabled(ctx), 0);
        assert_eq!(uvm_aot_checkpoint(ctx, 0, 0, 3), TRAP);
        assert_eq!(machine.metrics.instructions, 0);
    });
    for (function, pc, executed) in [(1, 0, 0), (0, 1, 0), (0, 0, 257)] {
        with_machine(vec![None], 0, |machine| unsafe {
            let ctx = (machine as *mut Machine<'_>).cast::<Context>();
            assert_eq!(uvm_aot_checkpoint(ctx, function, pc, executed), TRAP);
            assert_eq!(machine.metrics.instructions, 0);
        });
    }
}

#[test]
fn fast_frames_store_positions_and_settle_deferred_charges() {
    with_machine(vec![Some(Value::Number(4.0))], 0, |machine| unsafe {
        let ctx = (machine as *mut Machine<'_>).cast::<Context>();
        let position = uvm_aot_enter(ctx, 0, 0);
        assert!(!position.is_null());
        assert_eq!(*position, Position::at(0, 0));
        assert_eq!(machine.metrics.instructions, 0);
        // Native code records a position with plain stores, no helper call;
        // a later trap reports exactly that position.
        (*position).pc = 0;
        (*position).function = 0;
        assert_eq!(position, Machine::position(machine));
        // Deferred charges are settled without observing control...
        machine.native.system.control.cancel();
        uvm_aot_account(ctx, 5);
        assert_eq!(machine.metrics.instructions, 5);
        assert!(machine.error.is_none());
        // ...and a counted return charges the frame, including its RETURN.
        assert_eq!(uvm_aot_return_counted(ctx, 0, 3), OK);
        assert_eq!(machine.metrics.instructions, 8);
        assert_eq!(machine.returned, Some(Value::Number(4.0)));
        // Entry observes cancellation and charges nothing.
        assert!(uvm_aot_enter(ctx, 0, 0).is_null());
        assert_eq!(machine.metrics.instructions, 8);
        assert!(
            matches!(&machine.error, Some(ExecutionError::Trap(message)) if message == "application execution cancelled")
        );
    });
    for (function, pc) in [(1, 0), (0, 1)] {
        with_machine(vec![None], 0, |machine| unsafe {
            let ctx = (machine as *mut Machine<'_>).cast::<Context>();
            assert!(uvm_aot_enter(ctx, function, pc).is_null());
            assert!(
                matches!(&machine.error, Some(ExecutionError::Trap(message)) if message == "instruction pointer out of bounds")
            );
        });
    }
    with_machine(vec![Some(Value::Number(1.0))], 0, |machine| unsafe {
        let ctx = (machine as *mut Machine<'_>).cast::<Context>();
        assert_eq!(uvm_aot_return_counted(ctx, 0, 257), TRAP);
        assert_eq!(machine.metrics.instructions, 0);
        assert!(machine.returned.is_none());
    });
    with_machine(vec![Some(Value::Number(1.0))], 10, |machine| unsafe {
        let ctx = (machine as *mut Machine<'_>).cast::<Context>();
        assert!(uvm_aot_enter(ctx, 0, 0).is_null());
        assert_eq!(uvm_aot_return_counted(ctx, 0, 1), TRAP);
        assert_eq!(machine.metrics.instructions, 0);
    });
}

/// The layout that generated code uses for a closed state.
#[test]
fn an_invocation_publishes_the_states_and_only_the_masks_of_its_entry() {
    let layout = crate::kernel::layout::TARGET;
    for (reading, writing) in [(true, false), (false, true), (false, false)] {
        with_machine(vec![None], 0, |machine| unsafe {
            let mut states = vec![Value::Bool(false); 69];
            let mut changed = vec![0u64; if writing { 2 } else { 0 }];
            states[66] = Value::Number(-0.0);
            states[67] = Value::primitive(crate::primitives::Primitive::new(9, 0x7fc0_1234).unwrap());
            states[68] = Value::Bool(true);
            // The machine borrows both for one call only.
            machine.states = std::slice::from_raw_parts_mut(states.as_mut_ptr(), states.len());
            machine.changed = std::slice::from_raw_parts_mut(changed.as_mut_ptr(), changed.len());
            machine.dependencies = vec![0; if reading { 2 } else { 0 }];
            machine.publish_invocation();
            machine.assert_invocation();
            let position = Machine::position(machine).cast::<u8>();
            let pointer = |offset: u32| position.add(offset as usize).cast::<*mut u8>().read();
            let cell = |id: usize, offset: u32| pointer(layout.invocation_states).add(id * layout.stride as usize + offset as usize);
            assert_eq!(u32::from(cell(66, 0).read()), layout.tag_number);
            assert_eq!(cell(66, layout.number_offset).cast::<u64>().read_unaligned(), (-0.0f64).to_bits());
            assert_eq!(cell(67, layout.primitive_kind).read(), 9);
            assert_eq!(cell(67, layout.primitive_bits).cast::<u32>().read_unaligned(), 0x7fc0_1234);
            assert_eq!(cell(68, layout.bool_offset).read(), 1);
            for (offset, present) in [(layout.invocation_reads, reading), (layout.invocation_writes, writing)] {
                assert_eq!(!pointer(offset).is_null(), present);
                // State 66 is bit 2 of the first half of the second word.
                if present { *pointer(offset).add(8).cast::<u32>() |= 4; }
            }
            assert_eq!(machine.dependencies.get(1).copied(), reading.then_some(4));
            assert_eq!(machine.changed.get(1).copied(), writing.then_some(4));
            machine.states = &mut [];
            machine.changed = &mut [];
        });
    }
}

#[test]
fn projected_scalar_return_preserves_bits_charges_and_existing_roots() {
    for (tag, bits) in [
        (1, 0xff), (3, 0xfedc), (7, u64::MAX), (9, 0x7fc0_1234),
        (11, (-0.0f64).to_bits()), (11, 0x7ff8_0000_0000_1234), (12, 1),
    ] {
        let root = Value::String("held".into());
        with_machine(vec![Some(root.clone())], 0, |machine| unsafe {
            let ctx = (machine as *mut Machine<'_>).cast::<Context>();
            assert_eq!(uvm_aot_return_scalar_counted(ctx, tag, bits, 7), OK);
            assert_eq!(scalar_bits(machine.returned.as_ref().unwrap(), tag), Some(bits));
            assert_eq!(machine.registers[0], Some(root));
            assert_eq!(machine.invocation.register_strings, 4);
            assert_eq!(machine.metrics.instructions, 7);
        });
    }
    let root = Value::String("held".into());
    with_machine(vec![Some(root.clone())], 0, |machine| unsafe {
        let ctx = (machine as *mut Machine<'_>).cast::<Context>();
        assert_eq!(uvm_aot_return_scalar_counted(ctx, RETURN_UNDEFINED, 0, 4), OK);
        assert_eq!(machine.returned, Some(Value::Undefined));
        assert_eq!(machine.registers[0], Some(root));
        assert_eq!(machine.metrics.instructions, 4);
    });
    for (budget, tag, bits, charge, expected) in [
        (1, 11, 0, 1, 0), (0, 11, 0, 257, 0),
        (0, 12, 2, 3, 3), (0, 1, 256, 2, 2), (0, 13, 1, 1, 1), (0, 14, 0, 1, 1),
    ] {
        with_machine(vec![None], budget, |machine| unsafe {
            let ctx = (machine as *mut Machine<'_>).cast::<Context>();
            assert_eq!(uvm_aot_return_scalar_counted(ctx, tag, bits, charge), TRAP);
            assert_eq!(machine.metrics.instructions, expected);
            assert!(machine.returned.is_none());
        });
    }
}

#[test]
fn scalar_completion_publishes_bits_only_after_a_matching_successful_return() {
    let functions = [
        function(vec![instruction(33, 1, 1, 1 << 16), instruction(16, 1, 0, 0)], 2),
        function(vec![instruction(16, 0, 0, 0)], 1),
    ];
    let wide = Value::primitive(primitives::Primitive::new(7, u64::MAX).unwrap());
    for (value, tag, expected) in [
        (Value::Number(-0.0), 11, Ok((-0.0f64).to_bits())),
        (Value::Bool(false), 12, Ok(0)),
        (wide.clone(), 7, Ok(u64::MAX)),
        (wide.clone(), SCALAR_OPTIONAL | 7, Ok(u64::MAX)),
        (wide, 8, Err(SCALAR_MISMATCH)),
        (Value::String("different".into()), 11, Err(SCALAR_MISMATCH)),
        (Value::Null, 11, Err(SCALAR_MISMATCH)),
        (Value::Undefined, 11, Err(SCALAR_MISMATCH)),
        (Value::Null, SCALAR_OPTIONAL | 11, Err(SCALAR_NULLISH)),
        (Value::Undefined, SCALAR_OPTIONAL | 11, Err(SCALAR_NULLISH)),
        (Value::Bool(false), SCALAR_OPTIONAL | 11, Err(SCALAR_MISMATCH)),
        (Value::Bool(false), SCALAR_OPTIONAL | 12, Ok(0)),
    ] {
        let registers = vec![Some(value.clone()), Some(Value::String("old".into()))];
        with_function_machine(&functions, registers, 0, None, |machine| unsafe {
            let ctx = (machine as *mut Machine<'_>).cast::<Context>();
            let mut bits = 123;
            assert_eq!(uvm_aot_prepare_call(ctx, 1, 1, 1 << 16), OK);
            assert!(!uvm_aot_enter(ctx, 1, 0).is_null());
            assert_eq!(uvm_aot_return_counted(ctx, 0, 1), OK);
            let result = uvm_aot_finish_call_scalar(ctx, OK, tag, &mut bits);
            assert_eq!(result, expected.err().unwrap_or(OK));
            assert_eq!(bits, expected.unwrap_or(123));
            assert_eq!(machine.registers[1].as_ref(), Some(&value));
            assert_eq!(machine.invocation.register_strings, 2 * value.string_bytes());
            assert_eq!(machine.invocation.position, Position::at(0, 0));
            assert_eq!(machine.metrics.instructions, 1);
            assert!(machine.suspended.is_empty());
        });
    }
}

/// Everything that a call can change and native code or a host can see.
#[derive(Debug, PartialEq)]
struct Observed {
    registers: Vec<Option<Value>>,
    strings: (usize, usize, Option<usize>),
    /// The place of a frame in the arena is no part of the contract.
    frames: (usize, usize),
    position: Position,
    instructions: u64,
    error: Option<String>,
}

fn observe(machine: &Machine<'_>) -> Observed {
    machine.assert_invocation();
    Observed {
        registers: machine.registers.to_vec(),
        strings: (machine.invocation.register_strings, machine.suspended_strings, machine.retained_storage),
        frames: (machine.function_id, machine.suspended.len()),
        position: machine.invocation.position,
        instructions: machine.metrics.instructions,
        error: machine.error.as_ref().map(|error| match error {
            ExecutionError::Trap(message) => message.to_string(),
            _ => "thrown".into(),
        }),
    }
}

/// The operands of a native call for a window of the general call.
struct NativeCall {
    frame: u32,
    texts: u32,
    owned: u32,
    /// The registers of the callee that can own something, after their count.
    registers: Vec<u8>,
}

impl NativeCall {
    fn new(window: usize, counted: bool) -> Self {
        use crate::aot::{BORROW_SUFFIX, CALL_LENT_MASK, CALL_OWNER_MASK, CALL_OWNER_SHIFT, CALL_STORAGE_PROOF, CALL_TAKE_MIXED};
        let first = window & if window & CALL_STORAGE_PROOF != 0 { 0xff } else { 0xffff };
        let count = window >> 16 & 0x3f;
        let all = (1u32 << count) - 1;
        let owners = ((window & CALL_OWNER_MASK) >> CALL_OWNER_SHIFT) as u32;
        let borrow = window & BORROW_SUFFIX != 0;
        let mask = if borrow { all } else { owners };
        let lent = if borrow && counted { count as u8 } else if mask != 0 { CALL_LENT_MASK | mask as u8 } else { 0 };
        let owner = if borrow || window & CALL_TAKE_MIXED != 0 { owners as u8 } else { 0 };
        let list: Vec<u8> = (0..5).filter(|&register| mask & 1 << register == 0).collect();
        Self {
            frame: crate::aot::open_frame(first as u8, lent, 1, owner),
            texts: 0b110 & all,
            owned: all & !mask,
            registers: std::iter::once(list.len() as u8).chain(list).collect(),
        }
    }

    unsafe fn open(&self, ctx: *mut Context) -> i32 {
        let status = uvm_aot_open_call(ctx, 1, 5, self.frame, self.texts);
        if status == OK { crate::aot::uvm_aot_own_arguments(ctx, self.owned); }
        status
    }
}

unsafe fn general_open(ctx: *mut Context, window: usize) -> i32 {
    match uvm_aot_prepare_call(ctx, 1, 1, window as u32) {
        OK if uvm_aot_enter(ctx, 1, 0).is_null() => uvm_aot_finish_call(ctx, TRAP),
        status => status,
    }
}

#[test]
fn a_native_call_opens_and_closes_the_frame_of_the_general_call() {
    use crate::aot::{BORROW_SUFFIX, CALL_OWNER_SHIFT, CALL_STORAGE_PROOF, CALL_STORAGE_SHIFT, CALL_TAKE_MIXED};
    let functions = [
        function(vec![instruction(16, 0, 0, 0)], 7),
        function(vec![instruction(16, 0, 0, 0)], 5),
    ];
    let cell = crate::variable::CellRef::new(Value::Number(4.0));
    let returned = crate::variable::CellRef::new(Value::Number(5.0));
    let arguments = [Some(Value::Number(-0.0)), Some(Value::String("abcd".into())), Some(Value::Cell(cell.clone()))];
    let window = |first: usize, count: usize| first | count << 16;
    let marked = |mask: usize| CALL_STORAGE_PROOF | mask << CALL_STORAGE_SHIFT;
    let mut lent = 0;
    for (call, counted) in [
        (window(0, 0), false),
        (window(4, 3), false),
        (window(4, 3) | marked(0b110), false),
        (window(4, 1) | marked(0), false),
        (window(4, 3) | BORROW_SUFFIX, false),
        (window(4, 3) | BORROW_SUFFIX, true),
        (window(4, 3) | marked(0b110) | BORROW_SUFFIX | 0b10 << CALL_OWNER_SHIFT, false),
        (window(4, 3) | marked(0b110) | BORROW_SUFFIX | 0b10 << CALL_OWNER_SHIFT, true),
        (window(4, 2) | BORROW_SUFFIX, false),
        (window(4, 3) | marked(0b110) | 0b100 << CALL_OWNER_SHIFT, false),
        (window(4, 3) | marked(0b110) | 0b110 << CALL_OWNER_SHIFT | CALL_TAKE_MIXED, false),
    ] {
        for (stop, depth, live) in [
            (false, 0, 0), (true, 0, 0), (false, crate::MAX_CALL_DEPTH - 2, 0), (false, crate::MAX_CALL_DEPTH - 1, 0),
            (false, 0, MAX_STRING_STORAGE_BYTES - 7),
        ] {
            // The callee ends without a result, with one of its registers, or with a trap.
            for source in [None, Some(0), Some(1), Some(2), Some(3), Some(4), Some(usize::MAX)] {
                let run = |native: bool| {
                    let mut registers = vec![Some(Value::String("own".into())), None, None, Some(Value::Null)];
                    registers.extend(arguments.iter().cloned());
                    let mut steps = Vec::new();
                    with_function_machine(&functions, registers, 0, None, |machine| unsafe {
                        machine.base_depth = depth;
                        *machine.live_strings = live;
                        if stop { machine.native.system.control.cancel(); }
                        let ctx = (machine as *mut Machine<'_>).cast::<Context>();
                        machine.invocation.position = Position::at(0, 6);
                        let form = NativeCall::new(call, counted);
                        let status = if native { form.open(ctx) } else { general_open(ctx, call) };
                        steps.push((status, observe(machine)));
                        if status != OK { return; }
                        // A callee can write every register that is no argument.
                        let count = call >> 16 & 0x3f;
                        if count <= 3 { assert_eq!((*machine).assign(3, Value::Cell(returned.clone())), Ok(())); }
                        if count <= 2 && live == 0 { assert_eq!((*machine).assign(2, Value::String("result".into())), Ok(())); }
                        (*machine).invocation.position.pc = 3;
                        let list = form.registers.as_ptr();
                        let status = match (source, native) {
                            (None, true) => { uvm_aot_close_call(ctx, 9, list); OK }
                            (None, false) => {
                                assert_eq!(uvm_aot_return_scalar_counted(ctx, crate::aot::RETURN_UNDEFINED, 0, 9), OK);
                                crate::aot::uvm_aot_finish_call_discard(ctx, OK)
                            }
                            (Some(usize::MAX), _) => {
                                crate::aot::uvm_aot_account(ctx, 9);
                                machine.trap("broken");
                                uvm_aot_finish_call(ctx, TRAP)
                            }
                            (Some(source), true) => crate::aot::uvm_aot_close_value(ctx, 9, list, source as u32, 1),
                            (Some(source), false) => {
                                let status = crate::aot::uvm_aot_return_counted(ctx, source as u32, 9);
                                uvm_aot_finish_call(ctx, status)
                            }
                        };
                        let mut after = observe(machine);
                        // An empty register ends in the same trap. Its charges
                        // are the only ones that the native form still settles.
                        if after.error.as_deref() == Some(crate::typed::panic::UNASSIGNED_REGISTER) { after.instructions = 0; }
                        steps.push((status, after));
                    });
                    steps
                };
                let (native, general) = (run(true), run(false));
                assert_eq!(native, general, "window {call:#x}, stop {stop}, depth {depth}, live {live}, source {source:?}");
                assert_ne!(general[0].1.error.as_deref(), Some(crate::typed::panic::BAD_CALL_WINDOW));
                let last = &general.last().unwrap().1;
                assert_eq!(last.registers.len(), 7);
                for (index, argument) in arguments.iter().enumerate() {
                    // Only a returned argument whose slot dies with the call moves on.
                    if last.registers[4 + index].is_none() { lent += 1; } else { assert_eq!(&last.registers[4 + index], argument); }
                }
            }
        }
    }
    assert!(lent > 0, "one form hands its owner on");
    drop(arguments);
    assert_eq!(crate::variable::CellRef::strong_count(&cell), 1);
    assert_eq!(crate::variable::CellRef::strong_count(&returned), 1);
}

#[test]
fn a_native_frame_may_hold_the_numbers_of_an_earlier_one() {
    let functions = [
        function(vec![instruction(16, 0, 0, 0)], 7),
        function(vec![instruction(16, 0, 0, 0)], 5),
    ];
    let cell = crate::variable::CellRef::new(Value::Number(4.0));
    with_function_machine(&functions, vec![Some(Value::Cell(cell.clone())); 7], 0, None, |machine| unsafe {
        let ctx = (machine as *mut Machine<'_>).cast::<Context>();
        // The first frames make the storage grow while others are open.
        for round in 0..3 {
            for depth in 0..crate::MAX_CALL_DEPTH - 1 {
                let first = if depth == 0 { 2 } else { 0 };
                assert_eq!(uvm_aot_open_call(ctx, 1, 5, crate::aot::open_frame(first, crate::aot::CALL_LENT_MASK | 0b10, 0, 0), 0), OK);
                crate::aot::uvm_aot_own_arguments(ctx, 1);
                assert!(matches!(&(*machine).registers[1], Some(Value::Cell(_))));
                for register in 2..5 {
                    let left = &(*machine).registers[register];
                    assert_eq!(left, &(round > 0).then_some(Value::Number(7.0)), "round {round}, depth {depth}");
                    (*machine).registers[register] = Some(Value::Number(7.0));
                }
                assert_eq!(crate::variable::CellRef::strong_count(&cell), 9 + depth);
            }
            for _ in 0..crate::MAX_CALL_DEPTH - 1 { uvm_aot_close_call(ctx, 0, [1, 0].as_ptr()); }
            assert_eq!(crate::variable::CellRef::strong_count(&cell), 8);
        }
        // The frame of a general call starts without them.
        assert_eq!(general_open(ctx, 0), OK);
        assert!((*machine).registers.iter().all(Option::is_none));
        assert_eq!(uvm_aot_finish_call(ctx, machine.trap("end")), TRAP);
    });
    assert_eq!(crate::variable::CellRef::strong_count(&cell), 1);
}

#[test]
fn a_native_body_reads_selected_scalars_without_a_second_entry() {
    let registers = vec![Some(Value::Number(2.5)), Some(Value::Null), Some(Value::Bool(true)), None];
    with_machine(registers, 0, |machine| unsafe {
        let ctx = (machine as *mut Machine<'_>).cast::<Context>();
        machine.invocation.position = Position::at(0, 5);
        let (mut bits, mut tags) = ([7; 4], [9; 4]);
        crate::aot::uvm_aot_read_scalars(ctx, 0b1111, bits.as_mut_ptr(), tags.as_mut_ptr());
        let (mut expected, mut kinds) = ([7; 4], [9; 4]);
        assert!(!uvm_aot_enter_scalars(ctx, 0, 0b1111, expected.as_mut_ptr(), kinds.as_mut_ptr()).is_null());
        assert_eq!((bits, tags), (expected, kinds));
        assert_eq!(bits[0], 2.5f64.to_bits());
    });
}

#[test]
fn scalar_at_preserves_relative_indices_holes_and_completed_nullish_values() {
    with_machine(vec![None; 3], 0, |machine| unsafe {
        let list = machine.native.values.new_array(vec![
            Some(Value::Null), None, Some(Value::Bool(false)), Some(Value::Number(-0.0)),
        ], 0).unwrap();
        machine.assign(0, list).unwrap();
        let tag = SCALAR_OPTIONAL | 11;
        for (index, request, result, expected) in [
            (-1.0, tag, OK, Value::Number(-0.0)),
            (0.0, tag, SCALAR_NULLISH, Value::Null),
            (1.0, tag, SCALAR_NULLISH, Value::Undefined),
            (2.0, tag, SCALAR_MISMATCH, Value::Bool(false)),
            (4.0, tag, SCALAR_NULLISH, Value::Undefined),
            (4.0, 11, SCALAR_MISMATCH, Value::Undefined),
        ] {
            machine.assign(1, Value::Number(index)).unwrap();
            machine.assign(2, Value::String("old".into())).unwrap();
            let ctx = (machine as *mut Machine<'_>).cast::<Context>();
            let mut bits = 77;
            assert_eq!(uvm_aot_seq_at_scalar(ctx, 2, 0, 1, request, &mut bits), result);
            assert_eq!(bits, if result == OK { (-0.0f64).to_bits() } else { 77 });
            assert_eq!(machine.registers[2].as_ref(), Some(&expected));
            assert_eq!(machine.invocation.register_strings, 0);
            assert_eq!(machine.metrics.instructions, 0);
        }
        // Required reads keep their own bounds fault even for optional tags.
        let ctx = (machine as *mut Machine<'_>).cast::<Context>();
        let mut bits = 77;
        assert_eq!(uvm_aot_seq_get_scalar(ctx, 2, 0, 1, tag, &mut bits), TRAP);
        assert_eq!(bits, 77);
    });
}

#[test]
fn scalar_completion_preserves_the_throw_or_trap_without_publishing_output() {
    let functions = [
        function(vec![instruction(33, 1, 1, 1 << 16), instruction(16, 1, 0, 0)], 2),
        function(vec![instruction(27, 0, 0, 0)], 1),
    ];
    for throwing in [true, false] {
        let registers = vec![Some(Value::Number(3.0)), None];
        with_function_machine(&functions, registers, 0, None, |machine| unsafe {
            let ctx = (machine as *mut Machine<'_>).cast::<Context>();
            assert_eq!(uvm_aot_prepare_call(ctx, 1, 1, 1 << 16), OK);
            assert!(!uvm_aot_enter(ctx, 1, 0).is_null());
            let mut bits = 123;
            // An OK completion with no returned value is a trap.
            let status = if throwing { uvm_aot_throw(ctx, 0) } else { OK };
            let result = uvm_aot_finish_call_scalar(ctx, status, 11, &mut bits);
            assert_eq!(result, if throwing { THROWN } else { TRAP });
            assert_eq!(bits, 123);
            assert!(machine.registers[1].is_none());
            assert_eq!(machine.invocation.position, Position::at(1, 0));
            assert!(machine.suspended.is_empty());
        });
    }
}

#[test]
fn invocation_republishes_the_slot_window_and_constants_across_growth() {
    let functions = [
        function(vec![instruction(33, 1, 1, 1 << 16), instruction(16, 1, 0, 0)], 16),
        function(vec![instruction(16, 0, 0, 0)], 256),
    ];
    let constants = [Value::Number(73.)];
    let mut native = NativeState::default();
    super::accounting_tests::with_function(&mut native, &[], &constants, &functions, |m| unsafe {
        m.assign(0, Value::Number(42.)).unwrap();
        let ctx = (m as *mut Machine<'_>).cast::<Context>();
        let inv = uvm_aot_enter(ctx, 0, 0).cast::<Invocation>();
        assert!(!inv.is_null());
        assert_eq!((*inv).base, 0);
        assert_eq!((*inv).constants, constants.as_ptr());
        assert_eq!(uvm_aot_prepare_call(ctx, 1, 1, 1 << 16), OK);
        assert_eq!(uvm_aot_enter(ctx, 1, 0).cast::<Invocation>(), inv);
        assert_eq!((*inv).base, 16);
        assert_eq!((*inv).slots.add(16).as_ref().unwrap(), &Some(Value::Number(42.)));
        assert_eq!(uvm_aot_return(ctx, 0), OK);
        assert_eq!(uvm_aot_finish_call(ctx, OK), OK);
        assert_eq!((*inv).base, 0);
        assert_eq!((*inv).slots.add(1).as_ref().unwrap(), &Some(Value::Number(42.)));
    });
}

#[test]
fn invocation_growth_refreshes_stale_bounds_and_preserves_charge_on_failure() {
    with_machine(vec![Some(Value::String("abc".into()))], 0, |m| unsafe {
        *m.live_strings = MAX_STRING_STORAGE_BYTES - 12;
        m.suspended_strings = 4;
        m.retained_storage = Some(MAX_STRING_STORAGE_BYTES);
        let ctx = (m as *mut Machine<'_>).cast::<Context>();
        let inv = uvm_aot_enter(ctx, 0, 0).cast::<Invocation>();
        assert!(!inv.is_null());
        assert_eq!((*inv).register_strings, 3);
        assert_eq!(uvm_aot_strings_grow(ctx, 6), 2);
        assert_eq!((*inv).register_strings, 6);
        assert_eq!(uvm_aot_strings_grow(ctx, 8), 0);
        assert_eq!(uvm_aot_strings_grow(ctx, 9), -i64::from(TRAP));
        assert_eq!((*inv).register_strings, 8);
        assert_eq!((*inv).position, Position::at(0, 0));
        assert!(matches!(&m.error, Some(ExecutionError::Trap(message))
            if message == "live string storage exceeds 4 MiB"));
    });
}

#[test]
fn completed_nested_frames_give_the_position_back_to_the_caller() {
    // Fast code stores only PCs, so a callee (or kernel) that completes on
    // this Machine must leave the caller's function in the record.
    let functions = [
        function(
            vec![instruction(33, 1, 1, 1 << 16), instruction(16, 1, 0, 0)],
            3,
        ),
        function(vec![instruction(27, 0, 0, 0), instruction(16, 0, 0, 0)], 1),
    ];
    let registers = vec![Some(Value::Number(2.0)), None, None];
    with_function_machine(&functions, registers, 0, None, |machine| unsafe {
        let ctx = (machine as *mut Machine<'_>).cast::<Context>();
        let position = uvm_aot_enter(ctx, 0, 0);
        assert!(!position.is_null());
        assert_eq!(uvm_aot_prepare_call(ctx, 1, 1, 1 << 16), OK);
        assert_eq!(uvm_aot_enter(ctx, 1, 0), position);
        (*position).pc = 1;
        assert_eq!(uvm_aot_return_counted(ctx, 0, 1), OK);
        assert_eq!(*position, Position::at(1, 1));
        assert_eq!(uvm_aot_finish_call(ctx, OK), OK);
        assert_eq!(*position, Position::at(0, 1));
        // An exception keeps the thrower's position (an uncaught throw reports
        // it) until a handler in this frame catches it.
        assert_eq!(uvm_aot_prepare_call(ctx, 1, 1, 1 << 16), OK);
        assert!(!uvm_aot_enter(ctx, 1, 0).is_null());
        assert_eq!(uvm_aot_throw(ctx, 0), THROWN);
        assert_eq!(uvm_aot_finish_call(ctx, THROWN), THROWN);
        assert_eq!(*position, Position::at(1, 0));
        assert_eq!(uvm_aot_catch(ctx, 2), OK);
        assert_eq!(*position, Position::at(0, 0));
        // A failed completion keeps the callee's position, as the interpreter.
        assert_eq!(uvm_aot_prepare_call(ctx, 1, 1, 1 << 16), OK);
        assert!(!uvm_aot_enter(ctx, 1, 0).is_null());
        assert_eq!(uvm_aot_finish_call(ctx, OK), TRAP);
        assert_eq!(*position, Position::at(1, 0));
    });
}

unsafe extern "C" fn scalar_add(ctx: *mut Context) -> i32 {
    if uvm_aot_fast_enabled(ctx) == 1 {
        let status = uvm_aot_checkpoint(ctx, 0, 0, 0);
        if status != OK {
            return status;
        }
        // Verified, pure CONST/CONST/ADD region. Only the live result needs to be
        // materialized before the runtime return operation.
        let status = uvm_aot_set_number(ctx, 2, 42.0);
        if status != OK {
            return status;
        }
        let status = uvm_aot_checkpoint(ctx, 0, 3, 3);
        if status != OK {
            return status;
        }
    } else {
        for pc in 0..3 {
            let status = uvm_aot_tick(ctx, 0, pc);
            if status != OK {
                return status;
            }
            let status = match pc {
                0 => uvm_aot_const(ctx, 0, 0, 0),
                1 => uvm_aot_const(ctx, 1, 1, 0),
                _ => uvm_aot_add(ctx, 2, 0, 1),
            };
            if status != OK {
                return status;
            }
        }
    }
    let status = uvm_aot_tick(ctx, 0, 3);
    if status != OK {
        return status;
    }
    uvm_aot_return(ctx, 2)
}

#[test]
fn optimized_and_strict_native_execution_match_interpreter_budget_boundaries() {
    let functions = [function(
        vec![
            instruction(0, 0, 0, 0),
            instruction(0, 1, 1, 0),
            instruction(4, 2, 0, 1),
            instruction(16, 2, 0, 0),
        ],
        3,
    )];
    let constants = [Value::Number(17.0), Value::Number(25.0)];
    // Trusted native implementation of the exact four instructions above.
    let compiled = unsafe { CompiledProgram::new(0, vec![scalar_add]) };
    for budget in [0, 1, 2, 3, 4] {
        for native in [None, Some(&compiled)] {
            let mut metrics = Metrics::default();
            let result = execute_arguments(
                &functions,
                0,
                &[],
                &[],
                &constants,
                &mut [],
                &mut [],
                budget,
                &mut metrics,
                &mut 0,
                &mut NativeState::default(),
                &Assets::default(),
                native,
            );
            if budget == 0 || budget == 4 {
                assert_eq!(result.unwrap().0, Value::Number(42.0));
                assert_eq!(metrics.instructions, 4);
            } else {
                let failure = result.unwrap_err();
                assert_eq!(failure.pc, budget as usize);
                assert_eq!(metrics.instructions, budget);
                assert!(
                    matches!(failure.error, ExecutionError::Trap(message) if message == "instruction budget exhausted")
                );
            }
        }
    }
}

unsafe extern "C" fn echo_scalar(arguments: *const RawScalar, result: *mut RawScalar) -> i32 {
    *result = *arguments;
    OK
}

unsafe extern "C" fn decline_scalar(_: *const RawScalar, _: *mut RawScalar) -> i32 {
    SCALAR_DECLINED
}

unsafe extern "C" fn invalid_scalar(_: *const RawScalar, result: *mut RawScalar) -> i32 {
    *result = RawScalar {
        tag: 1,
        bits: 256,
        reserved: 0,
    };
    OK
}

fn scalar_table(invoke: ScalarFunction, result: u32) -> CompiledProgram {
    // SAFETY: tests call only this exact pure one-instruction adapter, with
    // copied u64 arguments; the managed function pointer is never invoked.
    unsafe {
        CompiledProgram::new_with_scalar_kernels(
            0,
            vec![scalar_add],
            vec![Some(ScalarKernel {
                version: SCALAR_KERNEL_VERSION,
                parameters: &[7],
                result,
                instructions: 1,
                return_pc: 0,
                depth: 1,
                invoke,
            })],
        )
    }
}

#[test]
fn counted_callback_charges_only_executed_work_and_rejects_invalid_counts() {
    unsafe extern "C" fn counted(args: *const RawScalar, result: *mut RawScalar) -> i32 {
        *result = *args;
        (*result).reserved = (*args).bits as u32;
        OK
    }
    let mut compiled = scalar_table(counted, 7);
    let kernel = compiled.scalar_kernels.owned_mut()[0].as_mut().unwrap();
    kernel.version = SCALAR_COUNTED_KERNEL_VERSION;
    kernel.instructions = 5;
    kernel.return_pc = 4;
    let functions = [function(vec![instruction(16, 0, 0, 0); 5], 1)];
    for work in [0, 3, 5, 6] {
        with_function_machine(&functions, vec![None], 0, Some(&compiled), |m| {
            let arg = Value::primitive(primitives::Primitive::new(7, work).unwrap());
            let result = m.try_scalar_call(0, std::slice::from_ref(&arg)).unwrap();
            if work == 0 || work > 5 {
                assert!(result.is_err());
                assert_eq!(m.failure_pc(), 4);
                assert_eq!(m.metrics.instructions, 0);
            } else {
                assert_eq!(result.unwrap(), arg);
                assert_eq!(m.metrics.instructions, work);
                assert_eq!(m.failure_pc(), 0);
                assert!(m.suspended.is_empty());
            }
        });
    }
}

#[test]
fn raw_scalar_layout_is_stable_and_guards_preserve_exact_bits() {
    assert_eq!(std::mem::size_of::<RawScalar>(), 16);
    assert_eq!(std::mem::align_of::<RawScalar>(), 8);
    assert_eq!(std::mem::offset_of!(RawScalar, tag), 8);
    assert_eq!(std::mem::offset_of!(RawScalar, reserved), 12);
    let compiled = scalar_table(echo_scalar, 7);
    let wide = Value::primitive(primitives::Primitive::new(7, u64::MAX).unwrap());
    with_compiled_machine(vec![None], 0, Some(&compiled), |machine| {
        assert!(machine.try_scalar_call(0, &[Value::Number(1.0)]).is_none());
        assert!(machine.try_scalar_call(0, &[]).is_none());
        assert_eq!(machine.metrics.instructions, 0);
        assert_eq!(
            machine
                .try_scalar_call(0, &[wide.clone()])
                .unwrap()
                .unwrap(),
            wide
        );
        assert_eq!(machine.metrics.instructions, 1);
        assert_eq!(machine.registers[..], vec![None]);
        assert!(machine.suspended.is_empty());
    });
    with_compiled_machine(vec![None], 100, Some(&compiled), |machine| {
        assert!(machine.try_scalar_call(0, &[wide.clone()]).is_none());
        assert_eq!(machine.metrics.instructions, 0);
    });
}

#[test]
fn scalar_callbacks_pack_only_declared_arguments() {
    unsafe extern "C" fn check<const N: usize>(args: *const RawScalar, out: *mut RawScalar) -> i32 {
        // SAFETY: exercise installs exactly N parameters with this adapter.
        let args = unsafe { std::slice::from_raw_parts(args, N) };
        let valid = args.iter().enumerate().all(|(i, arg)| {
            arg.tag == 11 && arg.bits == (i as f64).to_bits() && arg.reserved == 0
        });
        unsafe {
            *out = RawScalar {
                bits: u64::from(valid),
                tag: 12,
                reserved: 0,
            };
        }
        OK
    }

    fn exercise<const N: usize>() {
        let mut compiled = scalar_table(decline_scalar, 12);
        let kernel = compiled.scalar_kernels.owned_mut()[0].as_mut().unwrap();
        kernel.parameters = &[11; N];
        kernel.invoke = check::<N>;
        with_compiled_machine(vec![None; N.max(1)], 0, Some(&compiled), |machine| {
            let mut values: Vec<_> = (0..N).map(|i| Value::Number(i as f64)).collect();
            if let Some(last) = values.pop() {
                assert!(machine.try_scalar_call(0, &values).is_none());
                values.push(Value::Bool(true));
                assert!(machine.try_scalar_call(0, &values).is_none());
                values.pop();
                values.push(last);
            }
            assert_eq!(machine.metrics.instructions, 0);
            assert_eq!(
                machine.try_scalar_call(0, &values).unwrap().unwrap(),
                Value::Bool(true)
            );
            assert_eq!(machine.metrics.instructions, 1);
            if N < MAX_CALL_ARGUMENTS {
                values.push(Value::String("ignored".into()));
                assert_eq!(
                    machine.try_scalar_call(0, &values).unwrap().unwrap(),
                    Value::Bool(true)
                );
                assert_eq!(machine.metrics.instructions, 2);
            }
            // A closure supplies its immutable prefix, the caller supplies
            // only the trailing register window or an event slice.
            let end = N.min(2);
            let (captures, args) = values.split_at_mut(end);
            for (slot, value) in machine.registers.iter_mut().zip(args.iter()) {
                *slot = Some(value.clone());
            }
            let window = CallbackArgs::Window(0..N - end);
            assert_eq!(
                machine.try_scalar_inputs(0, captures, &window).unwrap().unwrap(),
                Value::Bool(true)
            );
            let event = CallbackArgs::Event(args);
            assert_eq!(
                machine.try_scalar_inputs(0, captures, &event).unwrap().unwrap(),
                Value::Bool(true)
            );
            if let Some(first) = captures.first_mut() {
                *first = Value::Bool(false);
                let count = machine.metrics.instructions;
                assert!(machine.try_scalar_inputs(0, captures, &window).is_none());
                assert_eq!(machine.metrics.instructions, count);
            }
        });
    }

    exercise::<0>();
    exercise::<1>();
    exercise::<2>();
    exercise::<3>();
    exercise::<MAX_CALL_ARGUMENTS>();
}

#[test]
fn scalar_adapters_keep_cancellation_depth_and_canonical_result_checks() {
    let compiled = scalar_table(echo_scalar, 7);
    let wide = Value::primitive(primitives::Primitive::new(7, 1).unwrap());
    with_compiled_machine(vec![None], 0, Some(&compiled), |machine| {
        machine.base_depth = 31;
        assert!(machine.try_scalar_call(0, &[wide.clone()]).is_none());
        assert_eq!(machine.metrics.instructions, 0);
        machine.base_depth = 0;
        machine.native.system.control.cancel();
        let error = machine
            .try_scalar_call(0, &[wide.clone()])
            .unwrap()
            .unwrap_err();
        assert!(matches!(error, ExecutionError::Trap(message) if message.contains("cancelled")));
        assert_eq!(machine.metrics.instructions, 0);
    });
    let invalid = scalar_table(invalid_scalar, 1);
    with_compiled_machine(vec![None], 0, Some(&invalid), |machine| {
        assert!(machine
            .try_scalar_call(0, &[wide.clone()])
            .unwrap()
            .is_err());
        assert_eq!(machine.metrics.instructions, 1);
        assert_eq!(machine.registers[..], vec![None]);
    });
    let declined = scalar_table(decline_scalar, 7);
    with_compiled_machine(vec![None], 0, Some(&declined), |machine| {
        assert!(machine.try_scalar_call(0, &[wide.clone()]).is_none());
        assert_eq!(machine.metrics.instructions, 0);
    });
}

#[test]
fn scalar_registration_rejects_mismatched_version_identity_and_metadata() {
    let mut package = crate::tests::fixture();
    package.functions = vec![function(vec![instruction(16, 0, 0, 0)], 1)];
    package.functions[0].arity = 1;
    let mut compiled = scalar_table(echo_scalar, 7);
    assert!(compiled.validate(&package).is_err());
    compiled.fingerprint = package.aot_ir().fingerprint;
    assert!(compiled.validate(&package).is_ok());
    for field in 0..5 {
        let mut invalid = compiled.clone();
        let kernel = invalid.scalar_kernels.owned_mut()[0].as_mut().unwrap();
        match field {
            0 => kernel.version += 1,
            1 => kernel.instructions = 129,
            2 => kernel.parameters = &[],
            3 => kernel.result = 13,
            _ => invalid.scalar_kernels.owned_mut().clear(),
        }
        assert!(invalid.validate(&package).is_err());
    }
    // The compatible constructor has an all-empty scalar table.
    let ordinary = unsafe { CompiledProgram::new(package.aot_ir().fingerprint, vec![scalar_add]) };
    assert!(ordinary.validate(&package).is_ok());
    assert!(ordinary.scalar_kernels.get(0).is_none());
}

#[test]
fn managed_frame_transitions_preserve_or_refresh_retained_upper_bounds() {
    with_machine(
        vec![Some(Value::String("length".into())), None, None],
        0,
        |machine| {
            machine.retained_storage = Some(1024);
            assert_eq!(machine.prepare_call(0, 2, 1 << 16), OK);
            assert_eq!(machine.retained_storage, Some(1024));
            assert_eq!(machine.return_value(0), OK);
            assert_eq!(machine.finish_call(OK), OK);
            assert_eq!(machine.retained_storage, Some(1024));
            assert_eq!(machine.invocation.register_strings, 12);
            assert_eq!(machine.registers[2], Some(Value::String("length".into())));

            // Dropped roots can make a previously valid bound too high. A
            // prospective rejection refreshes it instead of rejecting early.
            machine.retained_storage = Some(MAX_STRING_STORAGE_BYTES);
            assert_eq!(machine.prepare_call(0, 2, 1 << 16), OK);
            assert_eq!(machine.retained_storage, Some(0));
            assert_eq!(machine.return_value(0), OK);
            assert_eq!(machine.finish_call(OK), OK);

            // A genuinely over-quota frame remains rejected before cloning its
            // parameters, with the same error and unchanged caller registers.
            *machine.live_strings = MAX_STRING_STORAGE_BYTES - 12;
            assert_eq!(machine.prepare_call(0, 2, 1 << 16), TRAP);
            assert!(machine.suspended.is_empty());
            assert!(matches!(&machine.error, Some(ExecutionError::Trap(message))
                if message == "live string storage exceeds 4 MiB"));
        },
    );
}

#[test]
fn existing_scalar_array_slots_preserve_bounds_and_growth_invalidates_them() {
    with_machine(vec![None; 4], 0, |machine| {
        let array = machine
            .native
            .values
            .new_array(vec![None, Some(Value::String("old".into()))], 0)
            .unwrap();
        machine.assign(0, array.clone()).unwrap();
        machine.assign(1, Value::Number(0.0)).unwrap();
        machine
            .assign(
                2,
                Value::primitive(primitives::Primitive::new(7, u64::MAX).unwrap()),
            )
            .unwrap();
        let bound = machine.native.retained_storage_bytes();
        machine.retained_storage = Some(bound);
        assert_eq!(machine.perform::<55>(3, 2, 3 << 16), OK);
        assert_eq!(machine.retained_storage, Some(bound));
        let Value::Array(array) = array else {
            unreachable!()
        };
        assert_eq!(array.borrow().items[0], machine.registers[2]);

        // Replacing a string with a scalar shrinks payload; a conservative old
        // bound survives, and a would-be quota rejection refreshes it later.
        machine.assign(1, Value::Number(1.0)).unwrap();
        assert_eq!(machine.perform::<55>(3, 2, 3 << 16), OK);
        assert_eq!(machine.retained_storage, Some(bound));
        assert_eq!(machine.native.retained_storage_bytes(), bound - 3);
        machine.retained_storage = Some(MAX_STRING_STORAGE_BYTES + 1);
        assert_eq!(machine.perform::<55>(3, 2, 3 << 16), OK);
        assert_eq!(machine.retained_storage, Some(bound - 3));

        // A new index must take the generic checked growth path.
        machine.assign(1, Value::Number(4.0)).unwrap();
        assert_eq!(machine.perform::<55>(3, 2, 3 << 16), OK);
        assert!(machine.retained_storage.is_none());
        assert_eq!(array.borrow().items.len(), 5);
        machine.retained_storage = Some(machine.native.retained_storage_bytes());
        machine.assign(1, Value::Number(0.0)).unwrap();
        machine
            .assign(2, Value::String("new retained payload".into()))
            .unwrap();
        assert_eq!(machine.perform::<55>(3, 2, 3 << 16), OK);
        assert_eq!(
            machine.retained_storage,
            Some(machine.native.retained_storage_bytes())
        );

        // Resizing through a managed call also dirties the parent's bound.
        machine.assign(1, Value::String("length".into())).unwrap();
        machine.assign(2, Value::Number(1.0)).unwrap();
        assert_eq!(machine.prepare_call(0, 3, 3 << 16), OK);
        assert_eq!(machine.perform::<55>(3, 2, 3 << 16), OK);
        assert!(machine.retained_storage.is_none());
        assert_eq!(machine.return_value(3), OK);
        assert_eq!(machine.finish_call(OK), OK);
        assert!(machine.retained_storage.is_none());
        assert_eq!(array.borrow().items.len(), 1);
    });
}

#[test]
fn guarded_scalar_array_store_keeps_exact_quota_failure_and_gc_invalidation() {
    with_machine(vec![None; 4], 0, |machine| {
        let array = machine.native.values.new_array(vec![None], 0).unwrap();
        machine.assign(0, array.clone()).unwrap();
        machine.assign(1, Value::Number(0.0)).unwrap();
        machine.assign(2, Value::Number(9.0)).unwrap();
        let bound = machine.native.retained_storage_bytes();
        machine.retained_storage = Some(bound);
        *machine.live_strings = MAX_STRING_STORAGE_BYTES;
        assert_eq!(machine.perform::<55>(3, 2, 3 << 16), TRAP);
        assert!(matches!(&machine.error, Some(ExecutionError::Trap(message))
            if message == "managed value storage exceeds 4 MiB"));
        let Value::Array(array) = array else {
            unreachable!()
        };
        assert!(array.borrow().items[0].is_none());
        *machine.live_strings = 0;
        machine.error = None;

        let cycle = machine.native.values.new_array(vec![None], 0).unwrap();
        if let Value::Array(cycle_array) = &cycle {
            cycle_array.borrow_mut().items[0] = Some(cycle.clone());
        }
        drop(cycle);
        machine.retained_storage = Some(machine.native.retained_storage_bytes());
        machine.native.values.gc_requested.set(true);
        assert_eq!(machine.perform::<55>(3, 1, 2 << 16), OK);
        assert!(machine.retained_storage.is_none());
        assert_eq!(machine.native.retained_storage_bytes(), bound);

        // Promise.resolve invalidates the prior bound, then republishes a
        // fresh owner bound after settlement. Distinguish a refresh from
        // accidentally preserving an older conservative upper bound.
        machine.retained_storage = Some(bound + 1024);
        assert_eq!(machine.perform::<44>(3, 2, 0), OK);
        assert_eq!(machine.retained_storage, Some(bound));
        assert_eq!(machine.native.owner_retained_storage_bytes(), bound);
        // The scalar clock read cannot grow owner-managed retained payload.
        machine.imports = &[native::Import::ClockMicroseconds];
        assert_eq!(machine.perform::<35>(3, 0, 0), OK);
        assert_eq!(machine.retained_storage, Some(bound));
    });
}

#[test]
fn owned_call_arguments_keep_string_storage_and_async_result_identity() {
    let mut target = function(vec![instruction(16, 0, 0, 0)], 1);
    target.arity = 1;
    for asynchronous in [false, true] {
        with_function_machine(&[target.clone()], vec![None], 0, None, |machine| {
            let text = crate::text::Str::from("owned call argument".repeat(128));
            let original = text.as_ptr();
            let result = machine
                .call_values(0, vec![Value::String(text)], asynchronous)
                .unwrap();
            if let Value::String(text) = result {
                assert!(!asynchronous);
                assert_eq!(
                    text.as_ptr(),
                    original,
                    "callee must retain the original text allocation"
                );
            } else if let Value::Promise(promise) = result {
                assert!(asynchronous);
                let promise = promise.borrow();
                let async_state::PromiseState::String { value: text, .. } = &promise.state else {
                    panic!("expected fulfilled string");
                };
                assert_eq!(
                    text.as_ptr(),
                    original,
                    "async completion must retain the transferred allocation"
                );
            } else {
                panic!("expected String or Promise");
            }
            assert_eq!(machine.native.asynchronous.depth, 0);
            assert_eq!(machine.invocation.register_strings, 0);
        });
    }
    with_function_machine(&[target], vec![None], 0, None, |machine| {
        *machine.live_strings = MAX_STRING_STORAGE_BYTES - 2;
        assert!(
            matches!(machine.call_values(0, vec![Value::String("long".into())], false),
            Err(ExecutionError::Trap(message)) if message == "live string storage exceeds 4 MiB")
        );
        assert_eq!(machine.native.asynchronous.depth, 0);
    });
}

#[test]
fn owned_call_arguments_and_unused_extras_remain_gc_roots_during_callee() {
    // A native fixture forces collection while the owned parameters and unused
    // argument are the only external roots of their respective cycles.
    unsafe extern "C" fn collect_in_callee(ctx: *mut Context) -> i32 {
        let machine = &mut *ctx.cast::<Machine<'_>>();
        let collection = machine.native.collect_cycles();
        assert!(!collection.deferred);
        assert_eq!(collection.reclaimed_nodes, 0);
        machine.return_value(0)
    }
    let mut target = function(vec![instruction(16, 0, 0, 0)], 1);
    target.arity = 1;
    let compiled = unsafe { CompiledProgram::new(0, vec![collect_in_callee]) };
    with_function_machine(&[target], vec![None], 0, Some(&compiled), |machine| {
        let used = machine.native.values.new_array(Vec::new(), 0).unwrap();
        let extra = machine.native.values.new_array(Vec::new(), 0).unwrap();
        let weak = |value: &Value| {
            let Value::Array(array) = value else {
                unreachable!()
            };
            array.borrow_mut().items.push(Some(value.clone()));
            Rc::downgrade(array)
        };
        let used_weak = weak(&used);
        let extra_weak = weak(&extra);
        // The fixture grew both arrays directly; rescan as a charged mutation would.
        machine.native.values.storage_bytes();
        machine.native.values.gc_requested.set(true);
        let result = machine.call_values(0, vec![used, extra], false).unwrap();
        let stats = machine.native.collect_cycles();
        assert_eq!(
            stats.reclaimed_nodes, 1,
            "unused extra becomes unreachable after call returns"
        );
        assert!(extra_weak.upgrade().is_none());
        assert!(used_weak.upgrade().is_some());
        drop(result);
        assert_eq!(machine.native.collect_cycles().reclaimed_nodes, 1);
        assert!(used_weak.upgrade().is_none());
    });
}

#[test]
fn synchronous_receiver_calls_preserve_bounds_with_captures_returns_and_throws() {
    unsafe extern "C" fn store_return(ctx: *mut Context) -> i32 {
        let status = uvm_aot_value_op(ctx, 4, 2, (3 << 16) | 1);
        if status != OK {
            return status;
        }
        uvm_aot_return(ctx, 4)
    }
    unsafe extern "C" fn store_throw(ctx: *mut Context) -> i32 {
        let status = uvm_aot_value_op(ctx, 4, 2, (3 << 16) | 1);
        if status != OK {
            return status;
        }
        uvm_aot_throw(ctx, 4)
    }
    for native in [false, true] {
        for throws in [false, true] {
            let mut target = function(
                vec![
                    instruction(55, 4, 2, (3 << 16) | 1),
                    instruction(if throws { 27 } else { 16 }, 4, 0, 0),
                ],
                5,
            );
            target.arity = 4;
            target.captures = 1;
            target.receives_this = true;
            let compiled = unsafe {
                CompiledProgram::new(0, vec![if throws { store_throw } else { store_return }])
            };
            with_function_machine(
                &[target],
                vec![None; 5],
                0,
                native.then_some(&compiled),
                |machine| {
                    let object = machine.native.values.new_object(None, 0).unwrap();
                    let key = Value::String("color".into());
                    machine
                        .native
                        .values
                        .operation(2, &[&object, &key, &Value::String("#8673ff".into())], 0)
                        .unwrap();
                    let callable = machine
                        .native
                        .asynchronous
                        .callable(async_state::Callable::Function {
                            function: 0,
                            captures: vec![Value::String("captured".into())],
                        })
                        .unwrap();
                    machine.assign(0, callable).unwrap();
                    machine.assign(1, object.clone()).unwrap();
                    machine.assign(2, key.clone()).unwrap();
                    machine.assign(3, Value::String("#cfc8f0".into())).unwrap();
                    // A deliberately loose, valid upper bound distinguishes
                    // reuse from a full exact heap scan at either call boundary.
                    let bound = machine.native.owner_retained_storage_bytes() + 1024;
                    machine.retained_storage = Some(bound);
                    let status = machine.perform::<57>(4, 0, (3 << 16) | 1);
                    assert_eq!(status, if throws { THROWN } else { OK });
                    assert_eq!(machine.retained_storage, Some(bound));
                    if throws {
                        assert!(matches!(&machine.error,
                            Some(ExecutionError::Thrown(Value::String(text))) if text == "#cfc8f0"));
                    } else {
                        assert_eq!(machine.registers[4], Some(Value::String("#cfc8f0".into())));
                    }
                    assert_eq!(
                        machine
                            .native
                            .values
                            .operation(1, &[&object, &key], 0)
                            .unwrap(),
                        Value::String("#cfc8f0".into())
                    );
                    assert_eq!(machine.native.asynchronous.depth, 0);
                },
            );
        }
    }
}

#[test]
fn synchronous_allocating_calls_return_invalidation_on_success_and_throw() {
    unsafe extern "C" fn array_return(ctx: *mut Context) -> i32 {
        let status = uvm_aot_value_op(ctx, 1, 5, 1 << 16);
        if status != OK {
            return status;
        }
        uvm_aot_return(ctx, 1)
    }
    unsafe extern "C" fn array_throw(ctx: *mut Context) -> i32 {
        let status = uvm_aot_value_op(ctx, 1, 5, 1 << 16);
        if status != OK {
            return status;
        }
        uvm_aot_throw(ctx, 1)
    }
    for native in [false, true] {
        for throws in [false, true] {
            let mut target = function(
                vec![
                    instruction(55, 1, 5, 1 << 16),
                    instruction(if throws { 27 } else { 16 }, 1, 0, 0),
                ],
                2,
            );
            target.arity = 1;
            let compiled = unsafe {
                CompiledProgram::new(0, vec![if throws { array_throw } else { array_return }])
            };
            with_function_machine(
                &[target],
                vec![None; 2],
                0,
                native.then_some(&compiled),
                |machine| {
                    machine.retained_storage = Some(0);
                    let result =
                        machine.call_values(0, vec![Value::String("payload".into())], false);
                    let value = match result {
                        Ok(value) if !throws => value,
                        Err(ExecutionError::Thrown(value)) if throws => value,
                        other => panic!("unexpected call result: {other:?}"),
                    };
                    assert!(matches!(value, Value::Array(_)));
                    let retained = machine.native.retained_storage_bytes();
                    assert!(retained > 0);
                    assert!(
                        machine.retained_storage.is_none_or(|bound| bound >= retained),
                        "growth in the callee must reach the caller's bound"
                    );
                    *machine.live_strings = MAX_STRING_STORAGE_BYTES - retained - 1;
                    assert_eq!(
                        machine.assign(0, Value::String("more".into())).unwrap_err(),
                        "live string storage exceeds 4 MiB"
                    );
                    assert!(machine.registers[0].is_none());
                    drop(value);
                },
            );
        }
    }
}

#[test]
fn synchronous_frame_entry_refreshes_stale_bounds_and_charges_captured_arguments() {
    let mut target = function(vec![instruction(16, 1, 0, 0)], 2);
    target.arity = 2;
    target.captures = 1;
    with_function_machine(&[target], vec![None; 2], 0, None, |machine| {
        let callable = machine
            .native
            .asynchronous
            .callable(async_state::Callable::Function {
                function: 0,
                captures: vec![Value::String("captured".into())],
            })
            .unwrap();
        machine.assign(0, callable.clone()).unwrap();
        machine.assign(1, Value::String("argument".into())).unwrap();
        machine.retained_storage = Some(MAX_STRING_STORAGE_BYTES);
        assert_eq!(
            machine
                .invoke_values(callable.clone(), vec![Value::String("argument".into())])
                .unwrap(),
            Value::String("argument".into())
        );
        assert_eq!(
            machine.retained_storage,
            Some(machine.native.owner_retained_storage_bytes())
        );
        // The stored capture, caller argument, and both copied callee slots are
        // all still charged even though frame entry reused the owner-heap bound.
        *machine.live_strings = MAX_STRING_STORAGE_BYTES
            - machine.native.retained_storage_bytes()
            - machine.invocation.register_strings
            - 15;
        assert!(
            matches!(machine.invoke_values(callable, vec![Value::String("argument".into())]),
            Err(ExecutionError::Trap(message)) if message == "live string storage exceeds 4 MiB")
        );
        assert_eq!(machine.native.asynchronous.depth, 0);
    });
}

#[test]
fn synchronous_frame_entry_discards_inherited_bound_after_cycle_collection() {
    let mut target = function(vec![instruction(16, 0, 0, 0)], 1);
    target.arity = 1;
    with_function_machine(&[target], vec![None], 0, None, |machine| {
        let cycle = machine.native.values.new_array(vec![None], 0).unwrap();
        let Value::Array(array) = &cycle else {
            unreachable!()
        };
        array.borrow_mut().items[0] = Some(cycle.clone());
        let weak = Rc::downgrade(array);
        machine.retained_storage = Some(machine.native.owner_retained_storage_bytes() + 1024);
        drop(cycle);
        machine.native.values.gc_requested.set(true);
        assert_eq!(
            machine
                .call_values(0, vec![Value::Number(42.0)], false)
                .unwrap(),
            Value::Number(42.0)
        );
        assert!(weak.upgrade().is_none());
        assert_eq!(machine.retained_storage, Some(0));
    });
}

#[test]
fn async_await_reuses_owner_bound_only_for_direct_uncharged_completions() {
    unsafe extern "C" fn identity(ctx: *mut Context) -> i32 {
        uvm_aot_return(ctx, 0)
    }
    let compiled = unsafe { CompiledProgram::new(0, vec![identity]) };
    for native in [false, true] {
        let mut target = function(vec![instruction(16, 0, 0, 0)], 1);
        target.arity = 1;
        target.is_async = true;
        with_function_machine(&[target], vec![None; 2], 0, native.then_some(&compiled), |m| {
            let next = m.native.asynchronous.callable(async_state::Callable::Function {
                function: 0,
                captures: vec![],
            }).unwrap();
            let record = m.native.values.new_object(None, 0).unwrap();
            // A deliberately conservative bound makes an unnecessary owner
            // rescan distinguishable from passing the existing bound through.
            let cached = m.native.owner_retained_storage_bytes() + 1024;
            m.retained_storage = Some(cached);
            for input in [Value::Bool(true), record.clone(), Value::Null] {
                let result = m.invoke_values(next.clone(), vec![input.clone()]).unwrap();
                let Value::Promise(p) = result else { panic!() };
                assert!(matches!(async_state::settlement(&p),
                    async_state::Settlement::Fulfilled(v) if v == input));
                assert_eq!(m.retained_storage, Some(cached));
                assert!(m.native.owner_retained_storage_bytes() <= cached);
            }
            let pending = m.native.asynchronous.promise().unwrap();
            let adopted = m.invoke_values(next.clone(), vec![Value::Promise(pending)]).unwrap();
            assert!(matches!(adopted, Value::Promise(_)));
            assert!(m.retained_storage.is_none());
            // Near the quota even a stale large upper bound must refresh
            // before checking captured arguments and the fulfilled value.
            m.retained_storage = Some(MAX_STRING_STORAGE_BYTES);
            let charged = m.invoke_values(next, vec![Value::String("value".into())]).unwrap();
            assert!(matches!(charged, Value::Promise(_)));
            assert!(m.retained_storage.is_none());
            *m.live_strings = MAX_STRING_STORAGE_BYTES - m.native.retained_storage_bytes();
            assert!(m.assign(1, Value::String("x".into())).is_err());
        });
    }
}

#[test]
fn async_await_counter_updates_and_direct_calls_preserve_safe_owner_headroom() {
    let mut target = function(vec![instruction(16, 0, 0, 0)], 1);
    target.arity = 1;
    target.is_async = true;
    with_function_machine(&[target], vec![None; 4], 0, None, |m| {
        let cell = m.native.asynchronous.cell(Value::String("old".into())).unwrap();
        m.assign(0, cell).unwrap();
        let bound = m.native.owner_retained_storage_bytes() + 1024;
        m.retained_storage = Some(bound);
        for (value, freed) in [(Value::String("new".into()), 0), (Value::Number(1.0), 3), (Value::Number(2.0), 3)] {
            m.assign(1, value.clone()).unwrap();
            assert_eq!(m.perform::<39>(0, 1, 0), OK);
            assert_eq!(m.perform::<38>(2, 0, 0), OK);
            assert_eq!(m.registers[2], Some(value));
            assert_eq!(m.retained_storage, Some(bound - freed));
        }
        let bound = bound - 3;
        assert_eq!(m.perform::<41>(3, 0, 1 | 1 << 16), OK);
        assert_eq!(m.retained_storage, Some(bound));
        assert!(m.native.owner_retained_storage_bytes() <= bound);
        m.assign(1, Value::String("growing".into())).unwrap();
        assert_eq!(m.perform::<39>(0, 1, 0), OK);
        assert_eq!(m.retained_storage, Some(bound + 7));
        assert_eq!(m.native.asynchronous.storage_bound(), 7);
    });
}

#[test]
fn scalar_stores_match_a_full_assignment_for_every_previous_slot() {
    unsafe extern "C" fn unused(_: *mut Context) -> i32 { panic!("stores run no application code") }
    let compiled = unsafe { CompiledProgram::new(0, vec![unused]) };
    let word = |kind, bits| Value::primitive(primitives::Primitive::new(kind, bits).unwrap());
    let shared: std::rc::Rc<[u8]> = std::rc::Rc::from(vec![7u8; 9]);
    let previous = [
        None, Some(Value::Number(-0.0)), Some(Value::Bool(true)), Some(Value::Null),
        Some(Value::Undefined), Some(word(7, u64::MAX)), Some(Value::String("four".into())),
        Some(Value::String("x".repeat(90).into())), Some(Value::Buffer(shared.clone())),
    ];
    for old in previous {
        for new in [Value::Number(f64::NAN), Value::Bool(false), word(1, 255), word(8, 1 << 63)] {
            let run = |stored: bool| {
                let mut result = None;
                with_function_machine(&[function(vec![instruction(16, 0, 0, 0)], 1)], vec![None; 3], 0, Some(&compiled), |m| {
                    m.assign(0, Value::String("neighbour".into())).unwrap();
                    if let Some(old) = &old { m.assign(1, old.clone()).unwrap(); }
                    let status = if stored { m.set_scalar(1, new.clone()) } else {
                        m.assign(1, new.clone()).unwrap();
                        OK
                    };
                    assert_eq!(status, OK);
                    assert_eq!(m.registers[0], Some(Value::String("neighbour".into())));
                    let bits = aot::scalar_parts(m.registers[1].as_ref().unwrap());
                    result = Some((bits, m.invocation.register_strings, std::rc::Rc::strong_count(&shared)));
                });
                result.unwrap()
            };
            assert_eq!(run(true), run(false));
            assert_eq!(run(true).1, "neighbour".len());
        }
    }
    with_function_machine(&[function(vec![instruction(16, 0, 0, 0)], 1)], vec![None; 3], 0, Some(&compiled), |m| {
        assert_eq!(m.set_scalar(3, Value::Bool(true)), TRAP);
        let ctx = (m as *mut Machine<'_>).cast::<Context>();
        assert_eq!(unsafe { uvm_aot_set_primitive(ctx, 1, 0, 1) }, TRAP);
        assert_eq!(unsafe { uvm_aot_set_primitive(ctx, 1, 300, 1) }, TRAP);
        assert_eq!(unsafe { uvm_aot_set_primitive(ctx, 1, 1, 256) }, TRAP);
        assert!(m.registers[1].is_none());
    });
}

#[test]
fn growing_a_captured_string_keeps_the_exact_quota_without_a_scan() {
    // The live registers, the cell and unrelated retained data share one limit.
    for (spare, inflated, fits) in [(5, 0, true), (4, 0, false), (5, 4096, true), (4, 4096, false)] {
        with_function_machine(&[function(vec![instruction(16, 0, 0, 0)], 1)], vec![None; 4], 0, None, |m| {
            let cell = m.native.asynchronous.cell(Value::String("abc".into())).unwrap();
            let _other = m.native.asynchronous.cell(Value::String("unrelated".into())).unwrap();
            m.assign(0, cell.clone()).unwrap();
            m.assign(1, Value::String("abcdefgh".into())).unwrap();
            // A dead payload can leave the bound above the exact figure.
            m.retained_storage = Some(m.native.owner_retained_storage_bytes() + inflated);
            *m.live_strings = MAX_STRING_STORAGE_BYTES - m.native.retained_storage_bytes()
                - m.invocation.register_strings - spare;
            let status = m.perform::<39>(0, 1, 0);
            assert_eq!(status == OK, fits, "spare {spare} inflated {inflated}");
            if !fits {
                assert!(matches!(&m.error, Some(ExecutionError::Trap(e)) if e == "live string storage exceeds 4 MiB"));
            }
            *m.live_strings = 0;
        });
    }
}

#[test]
fn captured_payload_bounds_never_fall_below_the_exact_total() {
    with_function_machine(&[function(vec![instruction(16, 0, 0, 0)], 1)], vec![None; 8], 0, None, |m| {
        for register in 0..3 {
            let cell = m.native.asynchronous.cell(Value::Undefined).unwrap();
            m.assign(register, cell).unwrap();
        }
        m.native.asynchronous.storage_bytes();
        let mut seed = 0x9e37_79b9u32;
        let mut kept = Vec::new();
        for step in 0..4000 {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            let size = (seed >> 8) as usize % 200;
            let value = match seed % 4 {
                0 => Value::Number(size as f64),
                1 => Value::Buffer(std::rc::Rc::from(vec![1u8; size])),
                _ => Value::String("x".repeat(size).into()),
            };
            m.assign(4, value).unwrap();
            match seed >> 28 {
                0 => {
                    let captures = vec![m.registers[4].clone().unwrap()];
                    kept.push(m.native.asynchronous.callable(async_state::Callable::Function {
                        function: 0, captures,
                    }).unwrap());
                    m.retained_storage = None;
                }
                1 => {
                    let value = m.registers[4].clone().unwrap();
                    kept.push(m.native.asynchronous.cell(value).unwrap());
                    m.retained_storage = None;
                }
                2 => kept.clear(),
                _ => assert_eq!(m.perform::<39>((seed >> 4) as usize % 3, 4, 0), OK),
            }
            // storage_bound() itself asserts the exact scan in debug builds.
            let owner = m.native.owner_retained_storage_bound();
            let exact: usize = m.native.asynchronous.cells.iter().filter_map(std::rc::Weak::upgrade)
                .map(|cell| cell.borrow().string_bytes()).sum();
            assert!(owner >= exact, "step {step}");
            if let Some(bound) = m.retained_storage {
                assert!(bound >= exact, "step {step}");
            }
        }
        kept.clear();
        for register in 0..3 {
            m.assign(4, Value::Null).unwrap();
            assert_eq!(m.perform::<39>(register, 4, 0), OK);
        }
        // Balanced differences return to zero instead of drifting upwards.
        m.retained_storage = None;
        assert_eq!(m.native.asynchronous.storage_bytes(), 0);
    });
}

#[test]
fn async_await_exports_the_saved_frame_bound_only_on_suspension() {
    for suspend in [false, true] {
        let code = if suspend {
            vec![instruction(42, 1, 0, 0), instruction(16, 1, 0, 0)]
        } else {
            vec![instruction(27, 0, 0, 0)]
        };
        let mut target = function(code, 2);
        target.arity = 1;
        target.is_async = true;
        with_function_machine(&[target], vec![None; 2], 0, None, |m| {
            m.retained_storage = Some(1024);
            let promise = m.call_values(0, vec![Value::String("live".into())], true).unwrap();
            assert!(matches!(promise, Value::Promise(_)));
            if suspend {
                let bytes = m.native.owner_retained_storage_bytes();
                assert_eq!(m.retained_storage, Some(1024 + bytes));
            } else {
                assert!(m.retained_storage.is_none());
            }
            assert_eq!(m.native.asynchronous.tasks.len(), usize::from(suspend));
            assert!(m.native.owner_retained_storage_bytes() >= 4);
        });
    }
}

#[test]
fn async_await_saved_and_wrapped_roots_are_both_charged_before_resuming() {
    for headroom in [7, 8, 48] {
        let mut target = function(vec![instruction(42, 1, 0, 0), instruction(16, 1, 0, 0)], 2);
        target.is_async = true;
        let slots = vec![Some(Value::String("live".into())), Some(Value::String("".into()))];
        with_function_machine(&[target], slots, 0, None, |m| {
            m.completion = Some(m.native.asynchronous.promise().unwrap());
            *m.live_strings = MAX_STRING_STORAGE_BYTES - headroom;
            m.retained_storage = Some(20);
            let status = m.perform::<42>(1, 0, 0);
            assert_eq!(status, if headroom < 8 { TRAP } else { SUSPENDED });
            assert_eq!(m.native.owner_retained_storage_bytes(), 8);
            assert_eq!(m.retained_storage, Some(if headroom < 28 { 8 } else { 28 }));
        });
    }
}

#[test]
fn async_child_suspends_in_its_task_and_leaves_the_owner_prefix_intact() {
    let mut child = function(vec![instruction(42, 1, 0, 0), instruction(16, 1, 0, 0)], 16);
    child.arity = 1;
    child.is_async = true;
    child.suspension_masks = vec![aot::SuspendMask { pc: 0, first: 0, dead: 0xffff }].into_boxed_slice();
    let owner = Value::String("parent".into());
    with_function_machine(&[child], vec![Some(owner.clone()); 16], 0, None, |m| {
        for pending in [false, true] {
            let input = if pending { Value::Promise(m.native.asynchronous.promise().unwrap()) }
                else { Value::Number(-0.0) };
            let result = m.call_values(0, vec![input], true).unwrap();
            assert!(matches!(result, Value::Promise(_)));
            let task = m.native.asynchronous.tasks.back().unwrap();
            assert_eq!(task.waiting.is_some(), pending);
            assert!(matches!(task.registers, async_state::SavedRegisters::Inline { .. }));
            assert!(m.registers.iter().all(|s| s.as_ref() == Some(&owner)));
        }
    });
}

#[test]
fn async_await_only_keeps_a_small_parent_dense_for_its_own_ready_child() {
    for (len, own, dense) in [(32, true, true), (33, true, false), (32, false, false)] {
        let mut target = function(vec![instruction(42, 1, 0, 0), instruction(16, 1, 0, 0)], len);
        target.arity = 1;
        target.is_async = true;
        with_function_machine(&[target], vec![None; len], 0, None, |m| {
            m.completion = Some(m.native.asynchronous.promise().unwrap());
            m.turn_jobs = 3;
            let child = m.call_values(0, vec![Value::Bool(true)], true).unwrap();
            let input = if own { child } else { Value::Promise(m.native.asynchronous.promise().unwrap()) };
            m.assign(0, input).unwrap();
            assert_eq!(m.perform::<42>(1, 0, 0), SUSPENDED);
            let tasks = &m.native.asynchronous.tasks;
            assert_eq!(tasks.len(), 2);
            assert!(tasks[0].waiting.is_none());
            assert_ne!(tasks[0].ready_order, 0);
            assert_eq!(tasks[1].ready_order, 0);
            assert_eq!(matches!(tasks[1].registers, async_state::SavedRegisters::Dense(..)), dense);
        });
    }
}

#[test]
fn async_await_charges_each_fulfilled_result_before_register_replacement() {
    let mut target = function(vec![instruction(16, 0, 0, 0)], 1);
    target.is_async = true;
    target.arity = 1;
    with_function_machine(&[target], vec![Some(Value::String("value".into())), None], 0, None, |m| {
        assert_eq!(m.perform::<41>(1, 0, 1 << 16), OK);
        assert_eq!(m.retained_storage, Some(5));
        assert_eq!(m.native.owner_retained_storage_bytes(), 5);
        *m.live_strings = MAX_STRING_STORAGE_BYTES - 10;
        // The first Promise remains rooted while the second is created.
        assert_eq!(m.perform::<44>(1, 0, 0), TRAP);
    });
}

#[test]
fn async_await_executor_rejection_replaces_the_intermediate_call_bound() {
    let mut target = function(vec![instruction(27, 0, 0, 0)], 3);
    target.arity = 3;
    target.captures = 1;
    with_function_machine(&[target], vec![None; 2], 0, None, |m| {
        let executor = m.native.asynchronous.callable(async_state::Callable::Function {
            function: 0,
            captures: vec![Value::String("failure".into())],
        }).unwrap();
        m.assign(0, executor).unwrap();
        assert_eq!(m.perform::<43>(1, 0, 0), OK);
        // The executor's capture and its rejected completion both retain
        // the payload, even though the executor frame has been released.
        assert_eq!(m.native.owner_retained_storage_bytes(), 14);
        assert_eq!(m.retained_storage, Some(14));
        *m.live_strings = MAX_STRING_STORAGE_BYTES - 14;
        assert!(m.assign(0, Value::String("x".into())).is_err());
    });
}

#[test]
fn async_rest_and_resolver_invocations_do_not_reuse_synchronous_bounds() {
    for (asynchronous, rest) in [(true, false), (false, true)] {
        let mut target = function(vec![instruction(16, 0, 0, 0)], 1);
        target.arity = 1;
        target.is_async = asynchronous;
        target.rest_index = rest.then_some(0);
        with_function_machine(&[target], vec![None], 0, None, |machine| {
            let callable = machine
                .native
                .asynchronous
                .callable(async_state::Callable::Function {
                    function: 0,
                    captures: vec![],
                })
                .unwrap();
            machine.retained_storage = Some(1024);
            let result = machine
                .invoke_values(callable, vec![Value::String("argument".into())])
                .unwrap();
            assert!(machine.retained_storage.is_none());
            if asynchronous {
                assert!(matches!(result, Value::Promise(_)));
            } else {
                assert!(matches!(result, Value::Array(_)));
            }
        });
    }
    with_machine(vec![None], 0, |machine| {
        let promise = machine.native.asynchronous.promise().unwrap();
        let resolver = machine
            .native
            .asynchronous
            .callable(async_state::Callable::Resolver {
                promise: promise.clone(),
                reject: false,
            })
            .unwrap();
        machine.retained_storage = Some(1024);
        machine
            .invoke_values(resolver, vec![Value::String("settled".into())])
            .unwrap();
        assert!(machine.retained_storage.is_none());
        assert!(matches!(&promise.borrow().state,
            async_state::PromiseState::String { value: text, .. } if text == "settled"));
    });
}

#[test]
fn language_constants_preserve_identity_and_never_pass_native_scalar_guards() {
    let mut package = crate::tests::fixture();
    let large = crate::bigint::BigInt::parse("18446744073709551616").unwrap();
    package.constants.push(Value::BigInt(large.clone()));
    let original = package.aot_ir();
    assert_eq!(
        original.constants.last(),
        Some(&Constant::BigInt("18446744073709551616".into()))
    );
    *package.constants.last_mut().unwrap() =
        Value::BigInt(large.add(&crate::bigint::BigInt::from_i64(1)).unwrap());
    assert_ne!(original.fingerprint, package.aot_ir().fingerprint);
    let mut bytes = b"RXP1".to_vec();
    bytes.extend_from_slice(&[0, 0, 0, 0, 1, 0, 0, 0, 4, 0]);
    bytes.extend_from_slice(b"(?:)");
    bytes.extend_from_slice(&[0; 8]);
    let program = crate::regexp::ProgramRef::local(crate::regexp::Program::decode(&bytes).unwrap());
    package
        .constants
        .push(Value::RegExpProgram(program.clone()));
    let original = package.aot_ir();
    assert_eq!(
        original.constants.last(),
        Some(&Constant::RegExp(bytes.clone()))
    );
    bytes[4] = 1;
    *package.constants.last_mut().unwrap() =
        Value::RegExpProgram(crate::regexp::ProgramRef::local(crate::regexp::Program::decode(&bytes).unwrap()));
    assert_ne!(original.fingerprint, package.aot_ir().fingerprint);
    for value in [Value::BigInt(large), Value::RegExpProgram(program)] {
        with_machine(vec![Some(value)], 0, |machine| unsafe {
            let context = (machine as *mut Machine<'_>).cast::<Context>();
            let mut number = 17.0;
            assert_eq!(uvm_aot_try_get_number(context, 0, &mut number), 0);
            assert_eq!(number, 17.0);
            let mut bits = 17;
            assert_eq!(uvm_aot_try_get_primitive(context, 0, 7, &mut bits), 0);
            assert_eq!(bits, 17);
            assert!(machine.error.is_none());
        });
    }
}

#[test]
fn scalar_call_graph_adapter_charges_expanded_work_and_declines_before_nested_depth_fault() {
    let mut compiled = scalar_table(echo_scalar, 7);
    let kernel = compiled.scalar_kernels.owned_mut()[0].as_mut().unwrap();
    kernel.instructions = 7;
    kernel.return_pc = 2;
    kernel.depth = 3;
    let wide = Value::primitive(primitives::Primitive::new(7, u64::MAX).unwrap());
    with_compiled_machine(vec![None], 0, Some(&compiled), |machine| {
        machine.base_depth = 29;
        assert!(machine.try_scalar_call(0, &[wide.clone()]).is_none());
        assert_eq!(machine.metrics.instructions, 0);
        assert_eq!(machine.registers[..], vec![None]);
        machine.base_depth = 28;
        assert_eq!(
            machine
                .try_scalar_call(0, &[wide.clone()])
                .unwrap()
                .unwrap(),
            wide
        );
        assert_eq!(machine.metrics.instructions, 7);
        // A completed callback kernel leaves the caller's position, as the
        // child Machine that runs the callback without a kernel would.
        assert_eq!(machine.invocation.position, Position::at(0, 0));
    });
}
