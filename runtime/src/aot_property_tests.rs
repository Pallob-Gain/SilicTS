// SilicTS native property guards and exact call accounting. No license selected.
use super::*;
use crate::tests::{function, instruction};
const GET: aot::PropertyKernel = aot::PropertyKernel {
    version: 1,
    operation: 1,
    instructions: 10,
    operation_pc: 8,
    return_pc: 9,
    key_copies: 3,
};
const SET: aot::PropertyKernel = aot::PropertyKernel {
    version: 1,
    operation: 2,
    instructions: 11,
    operation_pc: 9,
    return_pc: 10,
    key_copies: 3,
};
unsafe extern "C" fn unused(_: *mut Context) -> i32 {
    panic!("guard unit tests never invoke native fallback")
}
fn with_machine(test: impl FnOnce(&mut Machine<'_>)) {
    let assets = Assets::default();
    let functions = [
        function(vec![instruction(16, 0, 0, 0)], 12),
        function(vec![instruction(16, 0, 0, 0)], 15),
        function(vec![instruction(16, 0, 0, 0)], 16),
    ];
    let compiled = unsafe {
        CompiledProgram::new_with_kernels(0, vec![unused; 3], vec![None; 3], &[(0, GET), (1, SET)])
    };
    let mut native = NativeState::default();
    let record = native.values.operation(0, &[&Value::Null], 0).unwrap();
    native
        .values
        .operation(
            2,
            &[&record, &Value::String("value".into()), &Value::Number(7.)],
            0,
        )
        .unwrap();
    let mut metrics = Metrics::default();
    let mut live = 0;
    let mut machine = Machine {
        assets: &assets,
        functions: &functions,
        imports: &[],
        constants: &[],
        states: &mut [],
        changed: &mut [],
        budget: 0,
        metrics: &mut metrics,
        live_strings: &mut live,
        native: &mut native,
        function_id: 2,
        registers: vec![None; 16].into(),
        retained_storage: None,
        suspended: Vec::new(),
        suspended_strings: 0,
        dependencies: Vec::new(),
        returned: None,
        error: None,
        invocation: aot::Invocation::new(2, 7, 0),
        resume: 0,
        turn_jobs: 0,
        repeat_admitted: false,
        base_depth: 0,
        compiled: Some(&compiled),
        completion: None,
        generator: None,
    };
    machine.publish_invocation();
    machine.assign(0, record).unwrap();
    machine.assign(1, Value::String("value".into())).unwrap();
    machine.assign(2, Value::Bool(true)).unwrap();
    test(&mut machine);
}
#[test]
fn native_slot_get_set_preserve_identity_and_charge_original_helper_instructions() {
    with_machine(|m| {
        let reference = m.registers[0].as_ref().unwrap().clone();
        assert_eq!(m.try_property_call(0, 4, 2 << 16), OK);
        assert_eq!(m.registers[4], Some(Value::Number(7.)));
        assert_eq!(m.metrics.instructions, 10);
        // The kernel's return PC as after an interpreted call, but the record
        // names the caller again: fast code stores only PCs.
        assert_eq!(m.invocation.position, aot::Position::at(2, GET.return_pc as usize));
        assert_eq!(m.try_property_call(1, 4, 3 << 16), OK);
        assert_eq!(m.metrics.instructions, 21);
        assert_eq!(m.registers[4], Some(Value::Bool(true)));
        assert_eq!(
            m.native
                .values
                .operation(1, &[&reference, &Value::String("value".into())], 0)
                .unwrap(),
            Value::Bool(true)
        );
        assert_eq!(m.registers[0], Some(reference));
        assert!(m.suspended.is_empty());
    });
}

#[test]
fn native_scalar_field_bridge_preserves_exact_kind_bits_and_declines_without_effects() {
    for (value, tag, expected) in [
        (Value::Number(-0.0), 11, (-0.0f64).to_bits()),
        (Value::Number(f64::NAN), 11, f64::NAN.to_bits()),
        (Value::Bool(true), 12, 1),
        (
            Value::primitive(primitives::Primitive::new(7, 9_007_199_254_740_993).unwrap()),
            7,
            9_007_199_254_740_993,
        ),
        (
            Value::primitive(primitives::Primitive::new(9, 1).unwrap()),
            9,
            1,
        ),
    ] {
        with_machine(|m| {
            let object = m.registers[0].as_ref().unwrap().clone();
            m.native
                .values
                .operation(2, &[&object, &Value::String("value".into()), &value], 0)
                .unwrap();
            m.retained_storage = None;
            let mut bits = 0xabab;
            for wrong_tag in [0, if tag == 11 { 12 } else { 11 }, 99] {
                assert_eq!(
                    m.try_property_scalar(0, 4, 2 << 16, wrong_tag, &mut bits),
                    4
                );
                assert_eq!(bits, 0xabab);
                assert_eq!(m.metrics.instructions, 0);
                assert!(m.registers[4].is_none());
            }
            assert_eq!(m.try_property_scalar(1, 4, 3 << 16, tag, &mut bits), 4);
            assert_eq!(m.try_property_scalar(0, 4, 2 << 16, tag, &mut bits), OK);
            assert_eq!(bits, expected);
            assert_eq!(m.metrics.instructions, 10);
            assert!(m.registers[4].is_some());
            assert!(m.suspended.is_empty());
        });
    }
}

#[test]
fn strict_continuation_selects_current_function_pc_without_charging() {
    with_machine(|m| {
        assert_eq!(m.enter_strict(0), OK);
        assert_eq!(m.resume_pc(), 0);
        assert_eq!(m.metrics.instructions, 0);
        assert_eq!(m.enter_strict(1), TRAP);
        assert_eq!(m.metrics.instructions, 0);
    });
}
#[test]
fn native_slot_guards_decline_budgets_depth_computed_key_and_managed_payloads() {
    with_machine(|m| {
        for budget in [1, 10, 1000] {
            m.budget = budget;
            assert_eq!(m.try_property_call(0, 4, 2 << 16), 4);
        }
        m.budget = 0;
        m.base_depth = 31;
        assert_eq!(m.try_property_call(1, 4, 3 << 16), 4);
        m.base_depth = 0;
        assert_eq!(m.try_property_call(0, 4, 2 << 16), OK);
        let count = m.metrics.instructions;
        m.assign(1, Value::String("missing".into())).unwrap();
        assert_eq!(m.try_property_call(0, 4, 2 << 16), 4);
        m.assign(1, Value::String("value".into())).unwrap();
        m.assign(2, Value::String("new".into())).unwrap();
        assert_eq!(m.try_property_call(1, 4, 3 << 16), 4);
        assert_eq!(m.metrics.instructions, count);
        let reference = m.registers[0].as_ref().unwrap().clone();
        m.native
            .values
            .operation(
                2,
                &[
                    &reference,
                    &Value::String("value".into()),
                    &Value::String("managed".into()),
                ],
                0,
            )
            .unwrap();
        m.retained_storage = None;
        assert_eq!(m.try_property_call(0, 4, 2 << 16), 4);
    });
}
#[test]
fn native_slot_peak_key_quota_declines_before_mutation_and_allows_exact_boundary() {
    with_machine(|m| {
        let retained = m.native.retained_storage_bytes();
        *m.live_strings = MAX_STRING_STORAGE_BYTES - retained - m.invocation.register_strings - 15 + 1;
        assert_eq!(m.try_property_call(1, 4, 3 << 16), 4);
        assert_eq!(m.metrics.instructions, 0);
        *m.live_strings -= 1;
        assert_eq!(m.try_property_call(1, 4, 3 << 16), OK);
        assert_eq!(m.metrics.instructions, 11);
        *m.live_strings = 0;
    });
}
#[test]
fn native_slot_invalidates_after_delete_descriptor_or_prototype_change() {
    for operation in [20, 22, 24, 25] {
        with_machine(|m| {
            assert_eq!(m.try_property_call(0, 4, 2 << 16), OK);
            let object = m.registers[0].as_ref().unwrap().clone();
            let key = Value::String("value".into());
            match operation {
                20 => {
                    m.native
                        .values
                        .operation(
                            20,
                            &[&object, &key, &Value::Undefined, &Value::Undefined],
                            0,
                        )
                        .unwrap();
                }
                22 => {
                    m.native
                        .values
                        .operation(22, &[&object, &Value::Null], 0)
                        .unwrap();
                }
                24 => {
                    m.native
                        .values
                        .operation(
                            24,
                            &[
                                &object,
                                &key,
                                &Value::Number(8.),
                                &Value::Bool(false),
                                &Value::Bool(true),
                                &Value::Bool(true),
                            ],
                            0,
                        )
                        .unwrap();
                }
                _ => {
                    m.native.values.operation(25, &[&object, &key], 0).unwrap();
                }
            }
            m.retained_storage = None;
            assert_eq!(m.try_property_call(0, 4, 2 << 16), 4);
            assert_eq!(m.metrics.instructions, 10);
        });
    }
}

#[test]
fn packed_scalar_bridge_avoids_boxing_and_releases_old_destination_roots() {
    with_machine(|m| {
        let layout = crate::record_layout::LayoutRef::new(crate::record_layout::Layout::new(vec![("value".into(), 7)]).unwrap());
        let object = m.native.values.new_record(layout, 0).unwrap();
        let initial = Value::primitive(primitives::Primitive::new(7, u64::MAX).unwrap());
        m.native
            .values
            .set(&object, "value".into(), initial, 0)
            .unwrap();
        m.assign(0, object.clone()).unwrap();
        m.assign(4, Value::String("old".repeat(64).into())).unwrap();
        let before = m.invocation.register_strings;
        let mut bits = 0;
        assert_eq!(m.try_property_scalar(0, 4, 2 << 16, 7, &mut bits), OK);
        assert_eq!(bits, u64::MAX);
        assert_eq!(m.registers[4], Some(Value::Undefined));
        assert_eq!(m.invocation.register_strings, before - 192);
        let Value::Object(reference) = &object else {
            unreachable!()
        };
        assert!(reference.borrow().properties.is_packed());
        let updated = Value::primitive(primitives::Primitive::new(7, 7).unwrap());
        m.assign(2, updated.clone()).unwrap();
        assert_eq!(m.try_property_call(1, 4, 3 << 16), OK);
        assert_eq!(
            reference.borrow().properties.native_scalar("value", 7),
            Some(7)
        );
        assert_eq!(m.registers[4], Some(updated));
        let charged = m.metrics.instructions;
        m.assign(2, Value::Number(3.0)).unwrap();
        assert_eq!(m.try_property_call(1, 4, 3 << 16), 4);
        assert_eq!(m.metrics.instructions, charged);
        assert!(reference.borrow().properties.is_packed());
    });
}
