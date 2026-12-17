// uVM prototype. Project license has not yet been selected.
// Independent fixtures verify typed properties and VM-enforced hidden navigation.
use super::assets::{Asset, ImageRef};
use super::hardware::{Connection, Display};
use super::tests::{encode, fixture, function, instruction};
use super::tests_v3::serial_package;
use super::*;

fn widget(kind: u8, parent: Option<usize>) -> Widget {
    Widget {
        kind,
        parent,
        text: "".into(),
        style: "{}".into(),
        style_revision: 0,
        visible: None,
        progress: None,
        enabled: true,
        control: None,
    }
}

fn screens() -> Package {
    let mut package = fixture();
    package.constants.extend([
        Value::Bool(true),
        Value::Bool(false),
        Value::String("visible".into()),
        Value::String("level".into()),
        Value::Number(25.0),
        Value::Number(100.0),
        Value::Number(101.0),
        Value::Number(-1.0),
    ]);
    package.states.extend([
        State {
            name: "visible".into(),
            initial: Value::Bool(true),
        },
        State {
            name: "level".into(),
            initial: Value::Number(25.0),
        },
    ]);
    package.functions.extend([
        function(vec![instruction(0, 0, 3, 0), instruction(16, 0, 0, 0)], 1), //2 startup
        function(
            vec![
                instruction(1, 0, 1, 0),
                instruction(12, 0, 0, 0),
                instruction(2, 0, 1, 0),
                instruction(16, 0, 0, 0),
            ],
            1,
        ), //3 toggle
        function(vec![instruction(1, 0, 1, 0), instruction(16, 0, 0, 0)], 1), //4 visible
        function(vec![instruction(0, 0, 7, 0), instruction(16, 0, 0, 0)], 1), //5 inner visible
        function(vec![instruction(1, 0, 2, 0), instruction(16, 0, 0, 0)], 1), //6 progress
        function(
            vec![
                instruction(1, 0, 2, 0),
                instruction(0, 1, 5, 0),
                instruction(4, 0, 0, 1),
                instruction(2, 0, 2, 0),
                instruction(16, 0, 0, 0),
            ],
            2,
        ), //7 level++
        function(
            vec![
                instruction(1, 0, 2, 0),
                instruction(2, 0, 2, 0),
                instruction(16, 0, 0, 0),
            ],
            1,
        ), //8 unchanged
    ]);
    package.startup = Some(2);
    package.widgets = vec![
        widget(0, None),
        widget(2, Some(0)),
        widget(0, Some(0)),
        widget(1, Some(2)),
        widget(2, Some(2)),
        widget(0, Some(2)),
        widget(2, Some(5)),
        widget(4, Some(2)),
        widget(4, Some(0)),
        widget(2, Some(0)),
        widget(2, Some(0)),
    ];
    package.widgets[7].progress = Some(Progress {
        variant: 0,
        value: 0.0,
    });
    package.widgets[8].progress = Some(Progress {
        variant: 1,
        value: 0.0,
    });
    package.events = vec![
        None,
        Some(3),
        None,
        None,
        Some(1),
        None,
        Some(1),
        None,
        None,
        Some(7),
        Some(8),
    ];
    package.bindings = vec![
        Binding {
            widget: 3,
            function: 0,
            property: Property::Text,
        },
        Binding {
            widget: 2,
            function: 4,
            property: Property::Visible,
        },
        Binding {
            widget: 5,
            function: 5,
            property: Property::Visible,
        },
        Binding {
            widget: 7,
            function: 6,
            property: Property::Value,
        },
        Binding {
            widget: 8,
            function: 6,
            property: Property::Value,
        },
    ];
    let mut hardware = serial_package().hardware.unwrap();
    hardware.uarts.clear();
    hardware.display = Some(Display {
        orientation: None,
        driver: "virtual".into(),
        width: 320,
        height: 240,
        connection: Connection::Virtual,
    });
    package.hardware = Some(hardware);
    package
}

fn mount(package: &Package) -> Runtime {
    Runtime::new(
        Package::from_bytes(&encode(package)).unwrap(),
        DEFAULT_BUDGET,
    )
    .unwrap()
}

fn repair_header(bytes: &mut [u8]) {
    let length = (bytes.len() - 16) as u32;
    bytes[8..12].copy_from_slice(&length.to_le_bytes());
    let checksum = crc32(&bytes[16..]);
    bytes[12..16].copy_from_slice(&checksum.to_le_bytes());
}

fn suffix_offset(bytes: &[u8], package: &Package) -> usize {
    bytes.len()
        - 2
        - package
            .widgets
            .iter()
            .filter(|widget| widget.progress.is_some())
            .count()
            * 3
        - 2
        - package
            .bindings
            .iter()
            .filter(|binding| binding.property != Property::Text)
            .count()
            * 5
}

#[test]
fn binding_refresh_reuses_text_without_losing_updates_or_string_charges() {
    let mut runtime = mount(&screens());
    let dependencies = runtime.dependencies.clone();
    runtime.clear_command();
    let initial = runtime.live_strings;
    let ptr = runtime.widgets[3].text.as_ptr();
    let mask = runtime.dependencies[0].as_ptr();
    let mut scratch = None;
    for count in 1..=10 {
        runtime.command("click 4");
        let text = format!("Count: {count}");
        assert_eq!(runtime.widgets[3].text, text);
        if count < 10 {
            assert_eq!(runtime.widgets[3].text.as_ptr(), ptr);
        }
        assert_eq!(runtime.dependencies, dependencies);
        assert_eq!(runtime.dependencies[0].as_ptr(), mask);
        assert_eq!(runtime.change_mask.len(), 1);
        assert_eq!(*scratch.get_or_insert(runtime.change_mask.as_ptr()), runtime.change_mask.as_ptr());
        assert_eq!(runtime.live_strings, initial - "Count: 0".len() + 2 * text.len());
        assert_eq!(runtime.updates, [(3, Property::Text, Value::String(text.as_str().into()))]);
        runtime.clear_command();
        assert_eq!(runtime.live_strings, initial - "Count: 0".len() + text.len());
    }
}

#[test]
fn binding_refresh_keeps_scalar_text_spelling_and_releases_large_labels() {
    let mut package = screens();
    package.functions[0] = function(vec![instruction(1, 0, 0, 0), instruction(16, 0, 0, 0)], 1);
    const LARGE_LABEL: usize = 4096;
    package.widgets[3].text = "x".repeat(LARGE_LABEL).into();
    let mut runtime = Runtime::new(package, DEFAULT_BUDGET).unwrap();
    assert_eq!(runtime.widgets[3].text, "0");
    // A fixed label needs no owned buffer. Scalar formatting may also
    // allocate a small String with capacity rounded up by the allocator.
    if let std::borrow::Cow::Owned(s) = &runtime.widgets[3].text {
        assert!(s.capacity() < LARGE_LABEL);
    }
    runtime.clear_command();
    let other_strings = runtime.live_strings - "0".len();
    for value in [
        Value::Number(-0.0),
        Value::Bool(true),
        Value::Number(f64::NAN),
        Value::Number(f64::INFINITY),
        Value::Number(f64::NEG_INFINITY),
        Value::Number(-1.375),
    ] {
        runtime.clear_command();
        let text = value.display();
        let unchanged = runtime.widgets[3].text == text;
        runtime.states[0] = value;
        runtime.flush(Some(&[1])).unwrap();
        assert_eq!(runtime.widgets[3].text, text);
        assert_eq!(runtime.updates.is_empty(), unchanged);
        assert_eq!(runtime.live_strings, other_strings + text.len() * if unchanged { 1 } else { 2 });
    }
}

#[cfg(feature = "native-widgets")]
#[test]
fn binding_refresh_enforces_native_storage_only_on_growth() {
    let mut package = fixture();
    package.constants[6] = Value::String("x".into());
    package.functions[0] = function(vec![instruction(0, 0, 6, 0), instruction(16, 0, 0, 0)], 1);
    package.bindings[0].property = Property::InputText;
    let mut field = widget(6, Some(0));
    field.control = Some(widgets::parse(6, &[0, 0, 0, 4, 0]).unwrap());
    package.widgets[1] = field.clone();
    // Reserve all but one byte of aggregate control storage using valid
    // 1024-character UTF-8 fields. The live binding consumes the last byte.
    for index in 0..widgets::MAX_CONFIG_STORAGE / 4096 {
        let mut text = "\u{10000}".repeat(1023);
        text.push(if index == 0 { '\u{800}' } else { '\u{10000}' });
        field.control.as_mut().unwrap().data = widgets::Data::Text(text);
        package.widgets.push(field.clone());
        package.events.push(None);
    }
    widgets::validate_tree(&mut package.widgets).unwrap();
    let mut runtime = Runtime::new(package, DEFAULT_BUDGET).unwrap();
    assert!(!runtime.is_faulted());
    runtime.package.constants[6] = Value::String("y".into());
    runtime.flush(None).unwrap();
    runtime.package.constants[6] = Value::String("zz".into());
    let failure = runtime.flush(None).unwrap_err();
    assert!(matches!(failure.error, ExecutionError::Trap(message) if message.contains("128 KiB")));
    assert_eq!(runtime.widgets[1].control.as_ref().unwrap().data, widgets::Data::Text("y".into()));
}

#[test]
fn property_snapshots_and_updates_preserve_boolean_and_numeric_types() {
    let mut runtime = mount(&screens());
    assert!(!runtime.is_faulted());
    assert_eq!(runtime.metrics.bindings_evaluated, 5);
    assert_eq!(runtime.metrics.instructions, 14);
    assert_eq!(runtime.updates.len(), 5);
    assert_eq!(runtime.widgets[0].visible, None);
    assert_eq!(runtime.widgets[2].visible, Some(true));
    assert_eq!(runtime.widgets[7].progress.as_ref().unwrap().value, 25.0);
    let snapshot = runtime.snapshot_json().unwrap();
    assert!(snapshot.contains("\"visible\":true"));
    assert!(snapshot.contains("\"value\":25,\"variant\":\"bar\""));
    assert!(snapshot.contains("\"value\":25,\"variant\":\"ring\""));
    assert!(snapshot.contains("{\"id\":2,\"property\":\"visible\",\"value\":true}"));
    assert!(snapshot.contains("{\"id\":7,\"property\":\"value\",\"value\":25}"));
    runtime.command("click 9");
    assert_eq!(
        runtime.updates,
        vec![
            (7, Property::Value, Value::Number(26.0)),
            (8, Property::Value, Value::Number(26.0))
        ]
    );
    assert_eq!(runtime.metrics.bindings_evaluated, 2);
    assert_eq!(runtime.metrics.instructions, 9);
    assert_eq!(runtime.widgets[3].text, "Count: 0");
    runtime.command("click 10");
    assert!(runtime.updates.is_empty());
    assert_eq!(runtime.metrics.bindings_evaluated, 0);
}

#[test]
fn hidden_ancestor_clicks_do_not_execute_or_fault_and_retained_state_updates() {
    let mut package = screens();
    package.hardware.as_mut().unwrap().uarts = serial_package().hardware.unwrap().uarts;
    package.hardware.as_mut().unwrap().uarts[0].on_readable = Some(1); // Increment hidden page's counter.
    let mut runtime = mount(&package);
    let widgets = runtime.widgets.as_ptr();
    let dependencies = runtime.dependencies.clone();
    runtime.command("click 1");
    assert_eq!(
        runtime.updates,
        vec![(2, Property::Visible, Value::Bool(false))]
    );
    assert_eq!(runtime.widgets[5].visible, Some(true));
    for id in [4, 6] {
        let reply = runtime.command(&format!("click {id}")).unwrap();
        assert!(reply.starts_with("{\"type\":\"error\""));
        assert!(reply.contains("hidden"));
        assert!(!runtime.is_faulted());
        assert_eq!(runtime.states[0], Value::Number(0.0));
        assert_eq!(runtime.metrics.instructions, 0);
        assert_eq!(runtime.metrics.bindings_evaluated, 0);
    }
    runtime.command("serial 1 00");
    assert_eq!(runtime.widgets[3].text, "Count: 1");
    assert_eq!(runtime.widgets[2].visible, Some(false));
    assert_eq!(
        runtime.updates,
        vec![(3, Property::Text, Value::String("Count: 1".into()))]
    );
    assert_eq!(runtime.dependencies, dependencies);
    runtime.command("click 1");
    assert_eq!(runtime.widgets[2].visible, Some(true));
    runtime.command("click 6");
    assert_eq!(runtime.widgets[3].text, "Count: 2");
    assert_eq!(runtime.widgets.as_ptr(), widgets);
    runtime.command("reset");
    assert_eq!(runtime.states[0], Value::Number(0.0));
    assert_eq!(runtime.widgets[2].visible, Some(true));
    assert_eq!(runtime.widgets[7].progress.as_ref().unwrap().value, 25.0);
}

#[test]
fn initially_hidden_view_is_inactive_before_the_first_click() {
    let mut package = screens();
    package.states[1].initial = Value::Bool(false);
    let mut runtime = mount(&package);
    assert_eq!(runtime.widgets[2].visible, Some(false));
    assert!(runtime.command("click 4").unwrap().contains("hidden"));
    assert_eq!(runtime.states[0], Value::Number(0.0));
    runtime.command("click 1");
    assert!(!runtime
        .command("click 4")
        .unwrap()
        .contains("\"type\":\"error\""));
    assert_eq!(runtime.states[0], Value::Number(1.0));
}

#[test]
fn progress_ranges_are_strict_and_nonfinite_results_panic() {
    for value in [
        Value::Number(-1.0),
        Value::Number(101.0),
        Value::Bool(true),
        Value::String("Count: ".into()),
    ] {
        let mut package = screens();
        package.states[2].initial = value;
        let runtime = mount(&package);
        assert!(runtime.is_faulted());
        let failure = runtime.failure.unwrap();
        assert_eq!(failure.phase, "binding");
        assert_eq!(failure.pc, 1);
        assert!(failure.message.contains("finite number from 0 to 100"));
        assert!(runtime.updates.is_empty() && runtime.widgets.is_empty());
    }
    for numerator in [3, 5] {
        let mut package = screens();
        package.functions[6] = function(
            vec![
                instruction(0, 0, numerator, 0),
                instruction(0, 1, 3, 0),
                instruction(7, 0, 0, 1),
                instruction(16, 0, 0, 0),
            ],
            2,
        );
        assert!(mount(&package)
            .failure
            .unwrap()
            .message
            .contains("finite number"));
    }
    for value in [0.0, 0.5, 100.0] {
        let mut package = screens();
        package.constants.push(Value::Number(value));
        package.states[2].initial = Value::Number(value);
        let runtime = mount(&package);
        assert!(!runtime.is_faulted());
        assert_eq!(runtime.widgets[7].progress.as_ref().unwrap().value, value);
    }
}

#[test]
fn visibility_uses_strict_booleans_without_truthiness() {
    for value in [
        Value::Number(0.0),
        Value::Number(1.0),
        Value::String("Count: ".into()),
    ] {
        let mut package = screens();
        package.states[1].initial = value;
        let runtime = mount(&package);
        assert!(runtime.is_faulted());
        assert!(runtime
            .failure
            .as_ref()
            .unwrap()
            .message
            .contains("must return a boolean"));
        assert_eq!(runtime.failure.as_ref().unwrap().phase, "binding");
    }
}

#[test]
fn property_failure_retains_logs_but_releases_widgets_serial_and_updates() {
    let mut package = screens();
    package.hardware.as_mut().unwrap().uarts = serial_package().hardware.unwrap().uarts;
    package.functions[7] = function(
        vec![
            instruction(0, 0, 6, 0),
            instruction(28, 0, 0, 0),
            instruction(22, 0, 0, 0),
            instruction(0, 0, 13, 0),
            instruction(2, 0, 2, 0),
            instruction(16, 0, 0, 0),
        ],
        1,
    );
    let mut runtime = mount(&package);
    let reply = runtime.command("click 9").unwrap();
    assert!(reply.contains("\"faulted\":true"));
    assert_eq!(runtime.failure.as_ref().unwrap().phase, "binding");
    assert_eq!(runtime.native.logs, ["Count: "]);
    assert_eq!(runtime.native.log_levels, ["error"]);
    assert!(
        runtime.updates.is_empty() && runtime.widgets.is_empty() && runtime.dependencies.is_empty()
    );
    assert!(runtime.native.serial.is_empty());
    assert_eq!(runtime.native.serial_tx_bytes, 0);
    runtime.command("reset");
    assert!(!runtime.is_faulted());
    assert_eq!(runtime.widgets[7].progress.as_ref().unwrap().value, 25.0);
}

#[test]
fn every_binding_kind_shares_the_command_instruction_budget() {
    let runtime = Runtime::new(Package::from_bytes(&encode(&screens())).unwrap(), 13).unwrap();
    assert!(runtime.is_faulted());
    assert_eq!(runtime.failure.as_ref().unwrap().phase, "binding");
    assert_eq!(runtime.metrics.instructions, 13);
    let mut runtime = Runtime::new(Package::from_bytes(&encode(&screens())).unwrap(), 14).unwrap();
    assert!(!runtime.is_faulted());
    runtime.budget = 8; // The handler needs5 instructions and its two value bindings need2 each.
    runtime.command("click 9");
    assert!(runtime.is_faulted());
    assert_eq!(runtime.metrics.instructions, 8);
    assert!(runtime.updates.is_empty());
}

#[test]
fn property_bindings_validate_kind_root_duplicates_functions_and_purity() {
    for (widget, property, function_id) in [
        (0, Property::Visible, 4),
        (1, Property::Visible, 4),
        (3, Property::Value, 6),
        (2, Property::Value, 6),
        (7, Property::Visible, 4),
        (65535, Property::Visible, 4),
        (2, Property::Visible, 999),
    ] {
        let mut package = screens();
        package.bindings[1] = Binding {
            widget,
            property,
            function: function_id,
        };
        assert!(Package::from_bytes(&encode(&package)).is_err());
    }
    let mut package = screens();
    package.bindings.push(Binding {
        widget: 2,
        function: 4,
        property: Property::Visible,
    });
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("duplicate"));
    for opcode in [2, 18, 19, 20, 21, 22, 23, 27, 28] {
        let mut package = screens();
        package.functions[4].code.push(instruction(opcode, 0, 0, 0)); // Unreachable effects are still forbidden.
        assert!(Package::from_bytes(&encode(&package))
            .unwrap_err()
            .contains("binding functions"));
    }
    let package = screens();
    let mut bytes = encode(&package);
    let offset = suffix_offset(&bytes, &package);
    bytes[offset + 4] = 2;
    repair_header(&mut bytes);
    assert!(Package::from_bytes(&bytes)
        .unwrap_err()
        .contains("property binding kind"));
    let mut package = screens();
    package.bindings.truncate(1);
    package.bindings.extend((0..4096).map(|_| Binding {
        widget: 2,
        property: Property::Visible,
        function: 4,
    }));
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("combined property bindings"));
}

#[test]
fn progress_descriptors_and_required_value_bindings_are_verified() {
    let mut package = screens();
    package.widgets[7].progress = None;
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("requires one value binding and descriptor"));
    let mut package = screens();
    package.bindings.retain(|binding| binding.widget != 7);
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("requires one value binding and descriptor"));
    let mut package = screens();
    package.widgets[7].progress.as_mut().unwrap().variant = 2;
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("Progress descriptor"));
    let mut package = screens();
    package.widgets[2].progress = Some(Progress {
        value: 0.0,
        variant: 0,
    });
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("Progress descriptor"));
    let package = screens();
    let mut bytes = encode(&package);
    let count = bytes.len() - 8;
    bytes[count..count + 2].copy_from_slice(&3u16.to_le_bytes());
    let duplicate = bytes[bytes.len() - 3..].to_vec();
    bytes.extend_from_slice(&duplicate);
    repair_header(&mut bytes);
    assert!(Package::from_bytes(&bytes)
        .unwrap_err()
        .contains("duplicate Progress"));
    let mut bytes = encode(&package);
    let record = bytes.len() - 3;
    bytes[record..record + 2].copy_from_slice(&65535u16.to_le_bytes());
    repair_header(&mut bytes);
    assert!(Package::from_bytes(&bytes)
        .unwrap_err()
        .contains("descriptor widget"));
}

#[test]
fn progress_widgets_are_leaves_and_do_not_accept_text_bindings_or_clicks() {
    let mut package = screens();
    package.widgets[7].text = "Count: ".into();
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("cannot contain text"));
    let mut package = screens();
    package.bindings.push(Binding {
        widget: 7,
        function: 0,
        property: Property::Text,
    });
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("text binding"));
    let mut package = screens();
    package.events[7] = Some(1);
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("click event"));
    let mut package = screens();
    package.widgets.push(widget(1, Some(7)));
    package.events.push(None);
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("earlier View"));
}

#[test]
fn v6_retains_embedded_assets_and_old_widget_snapshot_shapes() {
    let legacy = mount(&fixture()).snapshot_json().unwrap();
    assert!(!legacy.contains("\"visible\":") && !legacy.contains("\"variant\":"));
    let mut package = screens();
    package.widgets.push(widget(3, Some(2)));
    package.events.push(None);
    package.assets.items = vec![Asset {
        width: 1,
        height: 1,
        format: super::assets::PixelFormat::Rgba8,
        data: vec![255, 0, 0, 255],
    }];
    package.assets.images = (0..12).map(|_| None).collect();
    package.assets.images[11] = Some(ImageRef { asset: 0, fit: 0 });
    let mut runtime = mount(&package);
    let pixels = runtime.package.assets.items[0].data.as_ptr();
    runtime.command("click 1");
    let before = runtime.snapshot_json().unwrap();
    assert!(runtime.command("assets").unwrap().contains("/wAA/w=="));
    assert_eq!(runtime.snapshot_json().unwrap(), before);
    for command in ["reset", "dispose", "reset"] {
        runtime.command(command);
        assert_eq!(runtime.package.assets.items[0].data.as_ptr(), pixels);
    }
}

#[test]
fn v6_suffix_versions_truncations_and_mutations_are_checked() {
    let package = screens();
    let bytes = encode(&package);
    assert_eq!(&bytes[..8], b"UVM6\x06\x00\x06\x00");
    let mut older = bytes[..suffix_offset(&bytes, &package)].to_vec();
    older[3] = b'5';
    older[4] = 5;
    older[6] = 5;
    repair_header(&mut older);
    assert!(Package::from_bytes(&older)
        .unwrap_err()
        .contains("widget kind"));
    for length in 0..bytes.len() {
        assert!(Package::from_bytes(&bytes[..length]).is_err());
    }
    for position in 16..bytes.len() {
        let mut mutated = bytes.clone();
        mutated[position] ^= 255;
        repair_header(&mut mutated);
        let _ = Package::from_bytes(&mutated);
    }
}
