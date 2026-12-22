// uVM prototype. Project license has not yet been selected.
pub(crate) use super::tests_package::encode;
use super::tests_package::wrap;
use super::*;

// Synthetic payloads for the individual parser tests below. Never built
// into the simulator, the AOT toolchain or firmware.
pub(super) fn fixture_version(magic: &[u8], header: &mut Reader<'_>) -> Result<usize> {
    let digits = b"123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabc";
    let version = magic.strip_prefix(b"UVM")
        .and_then(|suffix| digits.iter().position(|&c| suffix == [c]))
        .ok_or("invalid package magic")? + 1;
    if header.u16()? != version || header.u16()? != version {
        return Err("unsupported package version or native ABI".into());
    }
    Ok(version)
}

pub(super) fn instruction(opcode: u8, a: usize, b: usize, c: usize) -> Instruction {
    Instruction { opcode, a, b, c }
}

pub(super) fn function(code: Vec<Instruction>, registers: usize) -> Function {
    Function {
        arity: 0,
        captures: 0,
        is_async: false,
        is_generator: false,
        receives_this: false,
        rest_index: None,
        modern_values: false,
        machine_numbers: false,
        name: "test".into(),
        registers,
        #[cfg(not(target_os = "espidf"))]
        register_reps: None,
        #[cfg(not(target_os = "espidf"))]
        final_moves: Box::default(),
        suspension_masks: Box::default(),
        releases: Box::default(),
        handler_at: vec![None; code.len()],
        handlers: Vec::new(),
        instruction_count: code.len(),
        fixed: None,
        code,
    }
}

pub(crate) fn root() -> Widget {
    Widget {
        visible: None,
        progress: None,
        enabled: true,
        control: None,
        kind: 0,
        parent: None,
        text: Default::default(),
        style: Default::default(),
        style_revision: 0,
    }
}

pub(super) fn fixture() -> Package {
    Package {
        identity: aot::Identity::Checked(aot::fingerprint, false),
        fixed_constants: None,
        #[cfg(not(target_os = "espidf"))]
        filesystem_source: None,
        startup: None,
        hardware: None,
        assets: Assets::default(),
        on_data: None,
        callables: None,
        native_imports: Vec::new(),
        constants: vec![
            Value::String("".into()),
            Value::String("{}".into()),
            Value::String("count".into()),
            Value::Number(0.0),
            Value::String("test".into()),
            Value::Number(1.0),
            Value::String("Count: ".into()),
        ],
        states: vec![State {
            name: "count".into(),
            initial: Value::Number(0.0),
        }],
        functions: vec![
            function(
                vec![
                    instruction(1, 0, 0, 0),
                    instruction(0, 1, 6, 0),
                    instruction(4, 2, 1, 0),
                    instruction(16, 2, 0, 0),
                ],
                3,
            ),
            function(
                vec![
                    instruction(1, 0, 0, 0),
                    instruction(0, 1, 5, 0),
                    instruction(4, 0, 0, 1),
                    instruction(2, 0, 0, 0),
                    instruction(16, 0, 0, 0),
                ],
                2,
            ),
        ],
        widgets: vec![
            root(),
            Widget {
                visible: None,
                progress: None,
                enabled: true,
                control: None,
                kind: 1,
                parent: Some(0),
                text: Default::default(),
                style: Default::default(),
                style_revision: 0,
            },
            Widget {
                visible: None,
                progress: None,
                enabled: true,
                control: None,
                kind: 2,
                parent: Some(0),
                text: Default::default(),
                style: Default::default(),
                style_revision: 0,
            },
        ],
        bindings: vec![Binding {
            property: Property::Text,
            widget: 1,
            function: 0,
        }],
        events: vec![None, None, Some(1)],
    }
}

#[test]
fn fixed_registration_keeps_all_escaping_entries_even_with_direct_callers() {
    let mut package = fixture();
    // Binding 0, event 1, startup 2, UART data 3, and the three
    // function-valued instructions all take precedence over CALL.
    package.startup = Some(2);
    package.on_data = Some(vec![Some(3)]);
    for _ in 2..9 {
        package.functions.push(function(vec![instruction(16, 0, 0, 0)], 1));
    }
    let code = &mut package.functions[2].code;
    code.extend((0..8).map(|id| instruction(33, 0, id, 0)));
    code.extend([instruction(36, 0, 4, 0), instruction(41, 0, 5, 0), instruction(61, 0, 6, 0)]);
    assert!(!package.aot_direct_only().contains(&true));
    package.identity = aot::Identity::Checked(aot::fingerprint, true);
    assert_eq!(package.aot_direct_only(), [false, false, false, false, false, false, false, true, false]);
    assert!(package.description_json().contains("\"directCallsOnly\":[7]"));
}

#[test]
fn crc_matches_standard_check_vector() {
    assert_eq!(crc32(b"123456789"), 0xcbf43926);
}

#[test]
fn valid_counter_roundtrips_and_reacts() {
    let package = Package::from_bytes(&encode(&fixture())).unwrap();
    let mut runtime = Runtime::new(package, DEFAULT_BUDGET).unwrap();
    assert_eq!(runtime.widgets[1].text, "Count: 0");
    assert_eq!(runtime.metrics.instructions, 6);
    assert_eq!(runtime.metrics.bindings_evaluated, 1);
    assert!(runtime.command("click 2").unwrap().contains("Count: 1"));
    assert_eq!(runtime.states[0], Value::Number(1.0));
    assert_eq!(runtime.metrics.instructions, 9);
    assert_eq!(runtime.metrics.bindings_evaluated, 1);
    assert_eq!(
        runtime.updates,
        vec![(1, Property::Text, Value::String("Count: 1".into()))]
    );
    assert!(runtime
        .command("snapshot")
        .unwrap()
        .contains("\"updates\":[]"));
    assert_eq!(runtime.metrics.instructions, 0);
}

#[test]
fn empty_application_valid_and_disposal_reset_clean() {
    let mut package = fixture();
    package.states.clear();
    package.functions.clear();
    package.widgets = vec![root()];
    package.bindings.clear();
    package.events = vec![None];
    let mut runtime = Runtime::new(Package::from_bytes(&encode(&package)).unwrap(), 100).unwrap();
    assert!(runtime
        .command("dispose")
        .unwrap()
        .contains("\"widgets\":[]"));
    assert!(runtime
        .command("snapshot")
        .unwrap()
        .contains("\"disposed\":true"));
    assert!(runtime
        .command("click 0")
        .unwrap()
        .contains("\"type\":\"error\""));
    assert!(runtime
        .command("reset")
        .unwrap()
        .contains("\"widgetCount\":1"));
}

#[test]
fn all_truncated_prefixes_are_rejected() {
    let bytes = encode(&fixture());
    for length in 0..bytes.len() {
        assert!(
            Package::from_bytes(&bytes[..length]).is_err(),
            "prefix {length}"
        );
    }
}

#[test]
fn header_corruption_and_trailing_bytes_rejected() {
    let bytes = encode(&fixture());
    for position in [0, 4, 6, 8, 12, 17] {
        let mut malformed = bytes.clone();
        malformed[position] ^= 1;
        assert!(Package::from_bytes(&malformed).is_err());
    }
    let mut malformed = bytes;
    malformed.push(0);
    assert!(Package::from_bytes(&malformed).is_err());
}

#[test]
fn payload_corruption_never_panics() {
    let bytes = encode(&fixture());
    for position in 16..bytes.len() {
        for replacement in [0, 1, 255] {
            let mut payload = bytes[16..].to_vec();
            payload[position - 16] = replacement;
            let _ = Package::from_bytes(&wrap(&payload));
        }
    }
}

#[test]
fn malformed_constants_rejected() {
    for payload in [
        vec![1, 0, 99],
        vec![1, 0, 2, 2],
        vec![1, 0, 3, 1, 0, 0, 0, 255],
    ] {
        assert!(Package::from_bytes(&wrap(&payload)).is_err());
    }
    let mut package = fixture();
    package.constants.push(Value::Number(f64::INFINITY));
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("non-finite"));
}

#[test]
fn invalid_instructions_are_rejected_even_when_unreachable() {
    for instruction in [
        instruction(0, 0, 65535, 0),
        instruction(3, 0, 256, 0),
        instruction(4, 0, 0, 256),
        instruction(16, 0, 0, 1),
        instruction(14, 0, 0, 99),
        instruction(99, 0, 0, 0),
    ] {
        let code = function(vec![instruction], 1);
        assert!(verify_function(&code, 10, 1).is_err());
    }
    let code = function(
        vec![
            instruction(0, 0, 0, 0),
            instruction(16, 0, 0, 0),
            instruction(99, 0, 0, 0),
        ],
        1,
    );
    assert!(verify_function(&code, 1, 0).is_err());
}

#[test]
fn definite_initialization_checks_both_branch_paths_and_back_edges() {
    let invalid = function(
        vec![
            instruction(0, 0, 0, 0),
            instruction(15, 0, 0, 3),
            instruction(0, 1, 0, 0),
            instruction(16, 1, 0, 0),
        ],
        2,
    );
    assert!(verify_function(&invalid, 1, 0)
        .unwrap_err()
        .contains("uninitialized"));
    let invalid_loop = function(
        vec![
            instruction(3, 0, 1, 0),
            instruction(0, 1, 0, 0),
            instruction(14, 0, 0, 0),
        ],
        2,
    );
    assert!(verify_function(&invalid_loop, 1, 0)
        .unwrap_err()
        .contains("uninitialized"));
    let valid = function(
        vec![
            instruction(0, 0, 0, 0),
            instruction(15, 0, 0, 4),
            instruction(0, 1, 0, 0),
            instruction(14, 0, 0, 5),
            instruction(0, 1, 0, 0),
            instruction(16, 1, 0, 0),
        ],
        2,
    );
    verify_function(&valid, 1, 0).unwrap();
}

#[test]
fn reachable_fallthrough_rejected_but_infinite_loop_valid() {
    assert!(
        verify_function(&function(vec![instruction(0, 0, 0, 0)], 1), 1, 0)
            .unwrap_err()
            .contains("fallthrough")
    );
    verify_function(&function(vec![instruction(14, 0, 0, 0)], 1), 0, 0).unwrap();
}

#[test]
fn impure_bindings_and_invalid_parent_are_rejected() {
    let mut package = fixture();
    package.bindings[0].function = 1;
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("STORE_STATE"));
    let mut package = fixture();
    package.widgets[2].parent = Some(1);
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("earlier View"));
    package.widgets[2].parent = Some(99);
    assert!(Package::from_bytes(&encode(&package)).is_err());
}

#[test]
fn budget_is_shared_by_event_and_bindings_and_fault_requires_reset() {
    let mut runtime = Runtime::new(Package::from_bytes(&encode(&fixture())).unwrap(), 8).unwrap();
    assert!(runtime
        .command("click 2")
        .unwrap()
        .contains("budget exhausted"));
    assert!(runtime.states.is_empty());
    assert!(runtime.widgets.is_empty());
    assert!(runtime
        .command("snapshot")
        .unwrap()
        .contains("\"faulted\":true"));
    assert!(runtime
        .command("click 2")
        .unwrap()
        .contains("reset required"));
    assert!(runtime.command("reset").unwrap().contains("Count: 0"));
}

#[test]
fn valid_infinite_event_is_bounded() {
    let mut package = fixture();
    package.functions[1] = function(vec![instruction(65, 0, 0, 0), instruction(14, 0, 0, 0)], 1);
    let mut runtime = Runtime::new(Package::from_bytes(&encode(&package)).unwrap(), 25).unwrap();
    assert!(runtime
        .command("click 2")
        .unwrap()
        .contains("budget exhausted"));
    assert_eq!(runtime.metrics.instructions, 25);
}

#[test]
fn static_scalar_types_checked_at_execution() {
    let mut package = fixture();
    package.functions[1] = function(
        vec![
            instruction(0, 0, 6, 0),
            instruction(2, 0, 0, 0),
            instruction(16, 0, 0, 0),
        ],
        1,
    );
    let mut runtime = Runtime::new(
        Package::from_bytes(&encode(&package)).unwrap(),
        DEFAULT_BUDGET,
    )
    .unwrap();
    assert!(runtime
        .command("click 2")
        .unwrap()
        .contains("changes its scalar type"));
    let mut package = fixture();
    package.functions[1] = function(
        vec![
            instruction(0, 0, 6, 0),
            instruction(12, 0, 0, 0),
            instruction(16, 0, 0, 0),
        ],
        1,
    );
    let mut runtime = Runtime::new(
        Package::from_bytes(&encode(&package)).unwrap(),
        DEFAULT_BUDGET,
    )
    .unwrap();
    assert!(runtime
        .command("click 2")
        .unwrap()
        .contains("expected a boolean"));
}

#[test]
fn invalid_commands_do_not_fault_or_execute() {
    let mut runtime = Runtime::new(
        Package::from_bytes(&encode(&fixture())).unwrap(),
        DEFAULT_BUDGET,
    )
    .unwrap();
    for command in [
        "",
        "click",
        "click -1",
        "click 1",
        "click 9000",
        "click 2 extra",
        "reset extra",
        "quit extra",
    ] {
        assert!(runtime
            .command(command)
            .unwrap()
            .contains("\"type\":\"error\""));
        assert!(!runtime.faulted);
        assert_eq!(runtime.states[0], Value::Number(0.0));
        assert_eq!(runtime.metrics.instructions, 0);
    }
    assert!(runtime.command("click 2").unwrap().contains("Count: 1"));
    assert!(runtime.command("quit").is_none());
}

#[test]
fn unchanged_state_skips_bindings_and_unchanged_text_skips_updates() {
    let mut package = fixture();
    package.functions[1] = function(
        vec![
            instruction(0, 0, 3, 0),
            instruction(2, 0, 0, 0),
            instruction(16, 0, 0, 0),
        ],
        1,
    );
    let mut runtime = Runtime::new(
        Package::from_bytes(&encode(&package)).unwrap(),
        DEFAULT_BUDGET,
    )
    .unwrap();
    runtime.command("click 2");
    assert_eq!(runtime.metrics.bindings_evaluated, 0);
    assert!(runtime.updates.is_empty());
    let mut package = fixture();
    package.functions[0] = function(
        vec![
            instruction(1, 0, 0, 0),
            instruction(0, 0, 6, 0),
            instruction(16, 0, 0, 0),
        ],
        1,
    );
    let mut runtime = Runtime::new(
        Package::from_bytes(&encode(&package)).unwrap(),
        DEFAULT_BUDGET,
    )
    .unwrap();
    runtime.command("click 2");
    assert_eq!(runtime.metrics.bindings_evaluated, 1);
    assert!(runtime.updates.is_empty());
}

#[test]
fn signed_zero_state_changes_recompute_reciprocal() {
    let mut package = fixture();
    package.functions[0] = function(
        vec![
            instruction(0, 0, 5, 0),
            instruction(1, 1, 0, 0),
            instruction(7, 0, 0, 1),
            instruction(16, 0, 0, 0),
        ],
        2,
    );
    package.functions[1] = function(
        vec![
            instruction(0, 0, 3, 0),
            instruction(13, 0, 0, 0),
            instruction(2, 0, 0, 0),
            instruction(16, 0, 0, 0),
        ],
        1,
    );
    let mut runtime = Runtime::new(
        Package::from_bytes(&encode(&package)).unwrap(),
        DEFAULT_BUDGET,
    )
    .unwrap();
    assert_eq!(runtime.widgets[1].text, "Infinity");
    runtime.command("click 2");
    assert_eq!(runtime.widgets[1].text, "-Infinity");
    assert!(runtime.states[0].number().unwrap().is_sign_negative());
    assert_eq!(runtime.metrics.bindings_evaluated, 1);
    runtime.command("click 2");
    assert_eq!(runtime.metrics.bindings_evaluated, 0);
    assert!(runtime.updates.is_empty());
    // EQ's strict equality retains +0 == -0 and NaN != NaN.
    assert_eq!(Value::Number(0.0), Value::Number(-0.0));
    assert_ne!(Value::Number(f64::NAN), Value::Number(f64::NAN));
}

#[test]
fn repeated_nan_state_assignment_does_not_dirty_bindings() {
    let mut package = fixture();
    package.functions[1] = function(
        vec![
            instruction(0, 0, 3, 0),
            instruction(7, 0, 0, 0),
            instruction(2, 0, 0, 0),
            instruction(16, 0, 0, 0),
        ],
        1,
    );
    let mut runtime = Runtime::new(
        Package::from_bytes(&encode(&package)).unwrap(),
        DEFAULT_BUDGET,
    )
    .unwrap();
    runtime.command("click 2");
    assert_eq!(runtime.widgets[1].text, "Count: NaN");
    assert_eq!(runtime.metrics.bindings_evaluated, 1);
    runtime.command("click 2");
    assert!(runtime.states[0].number().unwrap().is_nan());
    assert_eq!(runtime.metrics.bindings_evaluated, 0);
    assert!(runtime.updates.is_empty());
}

#[test]
fn dependency_tracking_switches_branches_and_releases_old_edges() {
    let mut package = fixture();
    package.constants.push(Value::Bool(true)); // 7
    package.constants.push(Value::String("flag".into())); // 8
    package.constants.push(Value::String("other".into())); // 9
    package.states.push(State {
        name: "flag".into(),
        initial: Value::Bool(true),
    });
    package.states.push(State {
        name: "other".into(),
        initial: Value::Number(0.0),
    });
    package.functions[0] = function(
        vec![
            instruction(1, 0, 1, 0),
            instruction(15, 0, 0, 4),
            instruction(1, 1, 0, 0),
            instruction(14, 0, 0, 5),
            instruction(1, 1, 2, 0),
            instruction(16, 1, 0, 0),
        ],
        2,
    );
    package.functions.push(function(
        vec![
            instruction(1, 0, 1, 0),
            instruction(12, 0, 0, 0),
            instruction(2, 0, 1, 0),
            instruction(16, 0, 0, 0),
        ],
        1,
    ));
    package.widgets.push(Widget {
        visible: None,
        progress: None,
        enabled: true,
        control: None,
        kind: 2,
        parent: Some(0),
        text: Default::default(),
        style: Default::default(),
        style_revision: 0,
    });
    package.events.push(Some(2));
    let mut runtime = Runtime::new(
        Package::from_bytes(&encode(&package)).unwrap(),
        DEFAULT_BUDGET,
    )
    .unwrap();
    assert_eq!(runtime.dependencies[0], vec![0b011]);
    runtime.command("click 3");
    assert_eq!(runtime.dependencies[0], vec![0b110]);
    runtime.command("click 2");
    assert_eq!(runtime.metrics.bindings_evaluated, 0);
    assert!(runtime.updates.is_empty());
    runtime.command("dispose");
    assert!(runtime.dependencies.is_empty());
    runtime.command("reset");
    assert_eq!(runtime.dependencies[0], vec![0b011]);
}

#[test]
fn string_limits_enforced_on_decoding_and_execution() {
    let mut package = fixture();
    package
        .constants
        .push(Value::String("a".repeat(MAX_STRING_BYTES + 1).into()));
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("65536"));
    package.constants.pop();
    package
        .constants
        .push(Value::String("a".repeat(MAX_STRING_BYTES).into()));
    package.functions[1] = function(
        vec![
            instruction(0, 0, 7, 0),
            instruction(4, 0, 0, 0),
            instruction(16, 0, 0, 0),
        ],
        1,
    );
    let mut runtime = Runtime::new(
        Package::from_bytes(&encode(&package)).unwrap(),
        DEFAULT_BUDGET,
    )
    .unwrap();
    assert!(runtime
        .command("click 2")
        .unwrap()
        .contains("produced string"));
}

#[test]
fn aggregate_strings_prevent_references_amplifying_memory_without_limit() {
    let mut package = fixture();
    package
        .constants
        .push(Value::String("a".repeat(MAX_STRING_BYTES).into()));
    for _ in 0..70 {
        package.widgets.push(Widget {
            visible: None,
            progress: None,
            enabled: true,
            control: None,
            kind: 1,
            parent: Some(0),
            text: "a".repeat(MAX_STRING_BYTES).into(),
            style: Default::default(),
            style_revision: 0,
        });
        package.events.push(None);
    }
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("4 MiB"));
    let mut package = fixture();
    package
        .constants
        .push(Value::String("a".repeat(MAX_STRING_BYTES).into()));
    let mut code: Vec<_> = (0..70)
        .map(|register| instruction(0, register, 7, 0))
        .collect();
    code.push(instruction(16, 0, 0, 0));
    package.functions[1] = function(code, 70);
    let mut runtime = Runtime::new(
        Package::from_bytes(&encode(&package)).unwrap(),
        DEFAULT_BUDGET,
    )
    .unwrap();
    assert!(runtime.command("click 2").unwrap().contains("4 MiB"));
}

#[test]
fn json_escapes_controls_quotes_and_preserves_unicode() {
    assert_eq!(
        error_json("雪\n\"\\\0\u{1f}"),
        "{\"type\":\"error\",\"message\":\"雪\\n\\\"\\\\\\u0000\\u001f\"}"
    );
    let mut json = String::new();
    Value::Number(f64::INFINITY).json(&mut json);
    assert_eq!(json, "\"Infinity\"");
    json.clear();
    Value::Number(f64::NAN).json(&mut json);
    assert_eq!(json, "\"NaN\"");
    assert_eq!(Value::Number(-0.0).display(), "0");
}

#[test]
fn compiled_style_records_are_validated() {
    use widget_records::StyleRecord;
    // width 160 (u16), flex 0.5 (f64), color #102030, textAlign right.
    let record = vec![
        4,
        1,
        160,
        0,
        3 | 0x80,
        0,
        0,
        0,
        0,
        0,
        0,
        0xe0,
        0x3f,
        9,
        0x10,
        0x20,
        0x30,
        0xff,
        16,
        2,
    ];
    let style = StyleRecord::new(record).unwrap();
    assert_eq!(
        style.json(),
        r##"{"width":160,"flex":0.5,"color":"#102030","textAlign":"right"}"##
    );
    assert_eq!(StyleRecord::default().json(), "{}");
    for bad in [
        vec![],
        vec![17],
        vec![1, 1, 0],
        vec![2, 2, 1, 0, 1, 1, 0],
        vec![1, 1, 0x01, 0x10],
        vec![1, 9 | 0x80, 0, 0, 0, 0],
        vec![1, 12, 2],
        vec![1, 7, 129, 0],
        vec![1, 6 | 0x80, 0, 0, 0, 0, 0, 0, 0xf8, 0x7f],
        vec![1, 17, 0],
        vec![0, 0],
    ] {
        assert!(StyleRecord::new(bad.clone()).is_err(), "{bad:?}");
    }
}

#[test]
fn native_input_scalars_use_the_typed_console_syntax() {
    assert!(matches!(widgets::input(" true "), Ok(Value::Bool(true))));
    assert!(matches!(widgets::input("false"), Ok(Value::Bool(false))));
    assert!(matches!(widgets::input("-1.5e2"), Ok(Value::Number(n)) if n == -150.0));
    match widgets::input("text a\" b\\ é😀") {
        Ok(Value::String(text)) => assert_eq!(&*text, "a\" b\\ é😀"),
        _ => panic!("text input"),
    }
    match widgets::input("text") {
        Ok(Value::String(text)) => assert_eq!(&*text, ""),
        _ => panic!("empty text input"),
    }
    match widgets::input("hex 610a62") {
        Ok(Value::String(text)) => assert_eq!(&*text, "a\nb"),
        _ => panic!("hex input"),
    }
    for bad in [
        "", "NaN", "inf", "1e999", "null", "[1]", "\"a\"", "0x10", "texts", "hex 6", "hex zz",
        "hex ff",
    ] {
        assert!(widgets::input(bad).is_err(), "{bad}");
    }
}
