// SilicTS native control package, event and ABI regressions.
use super::tests::{function, instruction};
use super::*;

fn widget(kind: u8, parent: Option<usize>) -> Widget {
    Widget {
        kind,
        parent,
        text: Default::default(),
        style: "{}".into(),
        style_revision: 0,
        visible: None,
        progress: None,
        enabled: true,
        control: None,
    }
}
fn package(kind: u8, value: Value) -> Package {
    let mut p = super::tests_v18::slider_package();
    p.constants.push(value.clone());
    p.states.truncate(1);
    p.states[0].initial = value;
    p.functions = vec![
        function(vec![instruction(1, 0, 0, 0), instruction(16, 0, 0, 0)], 1),
        function(vec![instruction(2, 0, 0, 0), instruction(16, 0, 0, 0)], 1),
        function(vec![instruction(0, 0, 3, 0), instruction(16, 0, 0, 0)], 1),
    ];
    p.callables = Some(vec![None, Some(1), None]);
    p.startup = Some(2);
    p.native_imports.clear();
    p.widgets = vec![widget(0, None), widget(kind, Some(0))];
    p.events = vec![None, Some(1)];
    p.bindings = vec![Binding {
        widget: 1,
        function: 0,
        property: widgets::property(kind).unwrap(),
    }];
    p
}
fn bytes(p: &Package, configs: &[(usize, &str)]) -> Vec<u8> {
    let mut bytes = super::tests_v18::bytes(p);
    bytes.extend_from_slice(&(configs.len() as u16).to_le_bytes());
    for (id, config) in configs {
        bytes.extend_from_slice(&(*id as u16).to_le_bytes());
        bytes.extend_from_slice(&(config.len() as u32).to_le_bytes());
        bytes.extend_from_slice(config.as_bytes());
    }
    bytes[..4].copy_from_slice(b"UVMJ");
    bytes[4..8].copy_from_slice(&[19, 0, 19, 0]);
    let len = (bytes.len() - 16) as u32;
    bytes[8..12].copy_from_slice(&len.to_le_bytes());
    let checksum = crc32(&bytes[16..]);
    bytes[12..16].copy_from_slice(&checksum.to_le_bytes());
    bytes
}
fn mount(p: &Package, configs: &[(usize, &str)]) -> Runtime {
    Runtime::new(
        Package::from_bytes(&bytes(p, configs)).unwrap(),
        DEFAULT_BUDGET,
    )
    .unwrap()
}

const TEXT: &str = r#"{"placeholder":"Name","maxLength":12,"password":false,"keyboard":true}"#;
const OPTIONS: &str = r#"{"options":["One","Two"]}"#;
const DATE: &str = r#"{"minYear":1900,"maxYear":2100}"#;
const CHART: &str = r##"{"variant":"line","minimum":0,"maximum":100,"series":[{"name":"A","color":"#ff0000","points":[1,2]}]}"##;

#[test]
fn description_exposes_verified_widget_configs_without_running_startup() {
    let mut p = package(6, Value::String("old".into()));
    p.functions[p.startup.unwrap()] =
        function(vec![instruction(0, 0, 3, 0), instruction(27, 0, 0, 0)], 1);
    let verified = Package::from_bytes(&bytes(&p, &[(1, TEXT)])).unwrap();
    let description = verified.description_json();
    assert!(description.contains(&format!(
        "\"widgets\":[{{\"kind\":\"View\",\"config\":null}},{{\"kind\":\"TextInput\",\"config\":{TEXT}}}]"
    )));
    assert_eq!(verified.startup, p.startup);
    assert!(Runtime::new(verified, DEFAULT_BUDGET).unwrap().is_faulted());
}

#[test]
fn native_controls_dispatch_owned_typed_events_and_reset() {
    for (kind, initial, config, input, expected) in [
        (
            6,
            Value::String("old".into()),
            TEXT,
            "text new name",
            Value::String("new name".into()),
        ),
        (7, Value::Bool(false), "{}", "true", Value::Bool(true)),
        (
            8,
            Value::Bool(false),
            r#"{"label":"Accept"}"#,
            "true",
            Value::Bool(true),
        ),
        (9, Value::Number(0.0), OPTIONS, "1", Value::Number(1.0)),
        (
            10,
            Value::String("2000-01-01".into()),
            DATE,
            "text 2024-02-29",
            Value::String("2024-02-29".into()),
        ),
    ] {
        let p = package(kind, initial.clone());
        let mut runtime = mount(&p, &[(1, config)]);
        let snapshot = runtime.command(&format!("input 1 {input}")).unwrap();
        assert!(!runtime.is_faulted(), "{snapshot}");
        assert_eq!(runtime.states[0], expected);
        assert!(snapshot.contains("\"config\":"));
        assert!(snapshot.contains("\"enabled\":true"));
        runtime.command("dispose");
        assert!(runtime.widgets.is_empty());
        assert!(runtime
            .command(&format!("input 1 {input}"))
            .unwrap()
            .contains("disposed"));
        runtime.command("reset");
        assert_eq!(runtime.states[0], initial);
    }
}

#[test]
fn native_control_input_rejects_wrong_types_ranges_hidden_disabled_and_inactive_tabs() {
    for (kind, initial, config, invalid) in [
        (
            6,
            Value::String("".into()),
            TEXT,
            vec![
                "false",
                r#""too much text here""#,
                r#""NUL\u0000""#,
                r#"{"x":1}"#,
            ],
        ),
        (7, Value::Bool(false), "{}", vec!["0", "null", "[]"]),
        (
            9,
            Value::Number(0.0),
            OPTIONS,
            vec!["-1", "2", "0.5", "true"],
        ),
        (
            10,
            Value::String("2000-01-01".into()),
            DATE,
            vec![
                r#""1900-02-29""#,
                r#""2024-02-30""#,
                r#""2024-13-01""#,
                r#""2101-01-01""#,
            ],
        ),
    ] {
        let mut runtime = mount(&package(kind, initial.clone()), &[(1, config)]);
        for json in invalid {
            let reply = runtime.command(&format!("input 1 {json}")).unwrap();
            assert!(reply.contains("\"type\":\"error\""), "{reply}");
            assert_eq!(runtime.states[0], initial);
        }
        runtime.widgets[1].enabled = false;
        assert!(runtime
            .command("input 1 true")
            .unwrap()
            .contains("disabled"));
        runtime.widgets[1].enabled = true;
        runtime.widgets[0].visible = Some(false);
        assert!(runtime.command("input 1 true").unwrap().contains("hidden"));
    }
    let mut p = package(14, Value::Number(0.0));
    p.widgets
        .extend([widget(15, Some(1)), widget(15, Some(1)), widget(7, Some(3))]);
    p.constants.push(Value::Bool(false));
    p.states.push(State {
        name: "visible".into(),
        initial: Value::Bool(false),
    });
    p.functions.push(function(
        vec![instruction(1, 0, 1, 0), instruction(16, 0, 0, 0)],
        1,
    ));
    p.callables.as_mut().unwrap().push(None);
    p.bindings.push(Binding {
        widget: 4,
        function: 3,
        property: Property::Checked,
    });
    p.events.extend([None, None, Some(1)]);
    let mut runtime = mount(
        &p,
        &[
            (1, "{}"),
            (2, r#"{"title":"First"}"#),
            (3, r#"{"title":"Second"}"#),
            (4, "{}"),
        ],
    );
    assert!(runtime
        .command("input 4 true")
        .unwrap()
        .contains("inactive Tab"));
    assert!(!runtime
        .command("input 1 1")
        .unwrap()
        .contains("\"type\":\"error\""));
    assert!(runtime.check_widget_input(4).is_ok());
    assert!(runtime
        .command("input 1 2")
        .unwrap()
        .contains("invalid TabView"));
}

#[test]
fn descriptors_and_callback_metadata_are_strictly_validated() {
    let p = package(7, Value::Bool(false));
    for configs in [
        vec![],
        vec![(0, "{}")],
        vec![(1, "{}"), (1, "{}")],
        vec![(1, r#"{"unknown":1}"#)],
        vec![(1, "[]")],
    ] {
        assert!(Package::from_bytes(&bytes(&p, &configs)).is_err());
    }
    for change in [
        |p: &mut Package| p.bindings.clear(),
        |p: &mut Package| {
            p.bindings.push(Binding {
                widget: 1,
                function: 0,
                property: Property::Checked,
            })
        },
        |p: &mut Package| p.callables.as_mut().unwrap()[1] = Some(0),
        |p: &mut Package| p.functions[1].captures = 1,
        |p: &mut Package| p.widgets[1].kind = 16,
    ] {
        let mut p = package(7, Value::Bool(false));
        change(&mut p);
        assert!(Package::from_bytes(&bytes(&p, &[(1, "{}")])).is_err());
    }
    for (kind, config) in [
        (
            6,
            r#"{"placeholder":"","maxLength":1025,"password":false,"keyboard":true}"#,
        ),
        (9, r#"{"options":[]}"#),
        (9, r#"{"options":["line\nbreak"]}"#),
        (10, r#"{"minYear":2100,"maxYear":1900}"#),
        (12, r#"{"minimum":100,"maximum":0,"label":""}"#),
        (13, r#"{"direction":"diagonal"}"#),
    ] {
        assert!(widgets::parse_json(kind, config.into()).is_err());
    }
}

#[test]
fn enabled_and_value_bindings_coexist_and_invalid_values_panic_with_cleanup() {
    let mut p = package(7, Value::Bool(true));
    p.bindings.push(Binding {
        widget: 1,
        function: 0,
        property: Property::Enabled,
    });
    let mut runtime = mount(&p, &[(1, "{}")]);
    runtime.command("input 1 false");
    assert_eq!(runtime.widgets[1].enabled, false);
    assert!(runtime
        .command("input 1 true")
        .unwrap()
        .contains("disabled"));
    let mut runtime = mount(&package(7, Value::Number(1.0)), &[(1, "{}")]);
    assert!(runtime.is_faulted());
    assert!(runtime.widgets.is_empty());
    assert!(runtime.command("input 1 true").unwrap().contains("faulted"));
}

#[test]
fn chart_literal_arrays_are_pure_but_mutating_existing_arrays_is_rejected() {
    let mut p = package(11, Value::Number(10.0));
    p.events[1] = None;
    p.functions[0] = function(
        vec![
            instruction(55, 0, 5, 0),
            instruction(55, 1, 5, 0),
            instruction(3, 2, 1, 0),
            instruction(1, 3, 0, 0),
            instruction(55, 4, 6, (2 << 16) | 2),
            instruction(3, 2, 0, 0),
            instruction(3, 3, 1, 0),
            instruction(55, 4, 6, (2 << 16) | 2),
            instruction(16, 0, 0, 0),
        ],
        5,
    );
    let runtime = mount(&p, &[(1, CHART)]);
    assert!(
        !runtime.is_faulted(),
        "{}",
        runtime.snapshot_json().unwrap()
    );
    assert!(runtime
        .snapshot_json()
        .unwrap()
        .contains("\"value\":[[10]]"));
    p.functions[0].code[0] = instruction(1, 0, 0, 0);
    assert!(Package::from_bytes(&bytes(&p, &[(1, CHART)]))
        .unwrap_err()
        .contains("freshly"));
}

#[test]
fn native_widget_events_share_the_aot_callback_boundary() {
    use super::aot::*;
    unsafe extern "C" fn binding(ctx: *mut Context) -> i32 {
        if uvm_aot_tick(ctx, 0, 0) != OK
            || uvm_aot_load_state(ctx, 0, 0, 0) != OK
            || uvm_aot_tick(ctx, 0, 1) != OK
        {
            return TRAP;
        }
        uvm_aot_return(ctx, 0)
    }
    unsafe extern "C" fn event(ctx: *mut Context) -> i32 {
        if uvm_aot_tick(ctx, 1, 0) != OK
            || uvm_aot_store_state(ctx, 0, 0, 0) != OK
            || uvm_aot_tick(ctx, 1, 1) != OK
        {
            return TRAP;
        }
        uvm_aot_return(ctx, 0)
    }
    unsafe extern "C" fn startup(ctx: *mut Context) -> i32 {
        if uvm_aot_tick(ctx, 2, 0) != OK
            || uvm_aot_const(ctx, 0, 3, 0) != OK
            || uvm_aot_tick(ctx, 2, 1) != OK
        {
            return TRAP;
        }
        uvm_aot_return(ctx, 0)
    }
    let data = bytes(&package(6, Value::String("old".into())), &[(1, TEXT)]);
    let p = Package::from_bytes(&data).unwrap();
    let compiled =
        unsafe { CompiledProgram::new(p.aot_ir().fingerprint, vec![binding, event, startup]) };
    let mut native = Runtime::new_aot(p, DEFAULT_BUDGET, compiled).unwrap();
    let mut vm = Runtime::new(Package::from_bytes(&data).unwrap(), DEFAULT_BUDGET).unwrap();
    for command in [
        "snapshot",
        r#"input 1 "native text""#,
        r#"input 1 "too long string rejected""#,
        "dispose",
        "reset",
        r#"input 1 "restored""#,
    ] {
        assert_eq!(native.command(command), vm.command(command), "{command}");
    }
}

#[test]
fn descriptor_storage_and_native_value_limits_are_bounded() {
    let p = package(7, Value::Bool(false));
    assert!(Package::from_bytes(&bytes(&p, &[(1, &" ".repeat(8193))]))
        .unwrap_err()
        .contains("configuration storage limit"));
    let mut p = package(6, Value::String("".into()));
    let config = format!(
        r#"{{"placeholder":"{}","maxLength":12,"password":false,"keyboard":true}}"#,
        "a".repeat(1024)
    );
    for _ in 1..130 {
        let id = p.widgets.len();
        p.widgets.push(widget(6, Some(0)));
        p.events.push(None);
        p.bindings.push(Binding {
            widget: id,
            function: 0,
            property: Property::InputText,
        });
    }
    let configs: Vec<_> = (1..p.widgets.len())
        .map(|id| (id, config.as_str()))
        .collect();
    assert!(Package::from_bytes(&bytes(&p, &configs))
        .unwrap_err()
        .contains("configuration storage limit"));
    let chart = widgets::parse_json(11, CHART.into()).unwrap();
    let array = |numbers: Vec<f64>| {
        Value::Array(Rc::new(std::cell::RefCell::new(values::Array {
            items: numbers
                .into_iter()
                .map(|v| Some(Value::Number(v)))
                .collect(),
            ..Default::default()
        })))
    };
    assert!(chart.value(11, &array(vec![1.0; 256])).is_ok());
    assert!(chart.value(11, &array(vec![1.0; 257])).is_err());
    assert!(chart.value(11, &array(vec![f64::NAN])).is_err());
    assert!(chart.value(11, &array(vec![f64::INFINITY])).is_err());
    let input = widgets::parse_json(6, TEXT.into()).unwrap();
    assert!(input.value(6, &Value::String("é".repeat(12).into())).is_ok());
    assert!(input.value(6, &Value::String("é".repeat(13).into())).is_err());
}

#[test]
fn canvas_descriptor_validates_capacity_and_bounded_command_rows() {
    assert!(widgets::parse_json(16, r#"{"capacity":0}"#.into())
        .unwrap_err()
        .contains("capacity"));
    assert!(widgets::parse_json(16, r#"{"capacity":65}"#.into())
        .unwrap_err()
        .contains("capacity"));
    assert!(widgets::parse_json(16, r#"{"capacity":4,"extra":1}"#.into()).is_err());
    let canvas = widgets::parse_json(16, r#"{"capacity":2}"#.into()).unwrap();
    let numbers = |numbers: Vec<f64>| {
        Value::Array(Rc::new(std::cell::RefCell::new(values::Array {
            items: numbers
                .into_iter()
                .map(|v| Some(Value::Number(v)))
                .collect(),
            ..Default::default()
        })))
    };
    let rows = |rows: Vec<Vec<f64>>| {
        Value::Array(Rc::new(std::cell::RefCell::new(values::Array {
            items: rows.into_iter().map(|row| Some(numbers(row))).collect(),
            ..Default::default()
        })))
    };
    let line = vec![1.0, 4.0, 4.0, 90.0, 90.0, 0.0, 65535.0, 2.0];
    assert!(canvas.value(16, &rows(vec![line.clone()])).is_ok());
    assert!(canvas
        .value(16, &rows(vec![line.clone(), line.clone()]))
        .is_ok());
    // Capacity, row width, opcode, geometry, color, and width bounds.
    assert!(canvas
        .value(16, &rows(vec![line.clone(); 3]))
        .unwrap_err()
        .contains("capacity"));
    assert!(canvas.value(16, &rows(vec![vec![1.0; 7]])).is_err());
    assert!(canvas
        .value(
            16,
            &rows(vec![vec![4.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]])
        )
        .unwrap_err()
        .contains("opcode"));
    assert!(canvas
        .value(
            16,
            &rows(vec![vec![1.0, 5000.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]])
        )
        .unwrap_err()
        .contains("geometry"));
    assert!(canvas
        .value(
            16,
            &rows(vec![vec![1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 16777216.0, 0.0]])
        )
        .unwrap_err()
        .contains("color"));
    assert!(canvas
        .value(
            16,
            &rows(vec![vec![1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 257.0]])
        )
        .unwrap_err()
        .contains("width"));
    assert!(canvas.value(16, &numbers(vec![f64::NAN])).is_err());
}

#[test]
fn gauge_and_scroll_view_are_native_read_only_and_structural_controls() {
    let mut p = package(12, Value::Number(42.0));
    p.events[1] = None;
    p.widgets.push(widget(13, Some(0)));
    p.events.push(None);
    let mut runtime = mount(
        &p,
        &[
            (1, r#"{"minimum":0,"maximum":100,"label":"Speed"}"#),
            (2, r#"{"direction":"both"}"#),
        ],
    );
    let snapshot = runtime.snapshot_json().unwrap();
    assert!(snapshot.contains("\"kind\":\"Gauge\""));
    assert!(snapshot.contains("\"value\":42"));
    assert!(snapshot.contains("\"kind\":\"ScrollView\""));
    assert!(runtime
        .command("input 1 52")
        .unwrap()
        .contains("no native input event"));
    assert!(runtime
        .command("input 2 1")
        .unwrap()
        .contains("no native input event"));
}

#[test]
fn chart_purity_tracks_aliases_control_flow_and_transitive_calls() {
    // One incoming path allocates an array; the other supplies an existing
    // value. The join must not authorize PUSH based on the allocation path.
    let branch = function(
        vec![
            instruction(0, 4, 3, 0),
            instruction(15, 4, 0, 4),
            instruction(55, 0, 5, 0),
            instruction(14, 0, 0, 5),
            instruction(1, 0, 0, 0),
            instruction(3, 2, 0, 0),
            instruction(0, 3, 3, 0),
            instruction(55, 4, 6, (2 << 16) | 2),
            instruction(16, 0, 0, 0),
        ],
        5,
    );
    assert!(verify_binding_for(&branch, Property::ChartData).is_err());

    // Ordinary (non-chart) bindings do not gain mutable array operations.
    let constructor = function(vec![instruction(55, 0, 5, 0), instruction(16, 0, 0, 0)], 1);
    assert!(verify_binding_for(&constructor, Property::Text).is_err());
    assert!(verify_binding_for(&constructor, Property::ChartData).is_ok());

    // Even unreachable state writes are rejected, and malicious helpers
    // cannot hide an effect from the transitive call graph analysis.
    let unreachable = function(
        vec![
            instruction(0, 0, 3, 0),
            instruction(16, 0, 0, 0),
            instruction(2, 0, 0, 0),
        ],
        1,
    );
    assert!(verify_binding_for(&unreachable, Property::ChartData).is_err());
    let functions = vec![
        function(vec![instruction(33, 0, 1, 0), instruction(16, 0, 0, 0)], 1),
        function(vec![instruction(33, 0, 2, 0), instruction(16, 0, 0, 0)], 1),
        function(
            vec![
                instruction(0, 0, 3, 0),
                instruction(2, 0, 0, 0),
                instruction(16, 0, 0, 0),
            ],
            1,
        ),
    ];
    let bindings = [Binding {
        widget: 1,
        function: 0,
        property: Property::ChartData,
    }];
    assert!(verify_binding_calls(&functions, &bindings).is_err());
}

#[test]
fn machine_numeric_widget_events_deliver_declared_integer_kind() {
    let mut slider = Runtime::new(
        Package::from_bytes(&super::tests_v18::bytes(&super::tests_v18::slider_package())).unwrap(),
        DEFAULT_BUDGET,
    ).unwrap();
    // The independent fixture encoders predate UVM40. Model the current
    // compiler's int state and callback contract on the mounted controls.
    let machine_int = |runtime: &mut Runtime| {
        for function in &mut runtime.package.functions { function.machine_numbers = true; }
        runtime.states[0] = Value::Primitive(6, primitives::Bits(0));
    };
    machine_int(&mut slider);
    assert!(slider.change(2, 42.5).is_err());
    slider.change(2, 42.0).unwrap();
    assert!(!slider.faulted, "{:?}", slider.snapshot_json());
    assert!(matches!(slider.states[0], Value::Primitive(6, bits) if bits.0 == 42));
    assert_eq!(slider.native.display_brightness, Some(42.0));

    let mut tabs = package(14, Value::Number(0.0));
    tabs.widgets.extend([widget(15, Some(1)), widget(15, Some(1))]);
    tabs.events.extend([None, None]);
    let mut dropdown = mount(&package(9, Value::Number(0.0)), &[(1, OPTIONS)]);
    let mut tabs = mount(&tabs, &[
        (1, "{}"),
        (2, r#"{"title":"First"}"#),
        (3, r#"{"title":"Second"}"#),
    ]);
    for app in [&mut tabs, &mut dropdown] {
        machine_int(app);
        assert!(app.input(1, "0.5").is_err());
        app.input(1, "1").unwrap();
        assert!(!app.faulted, "{:?}", app.snapshot_json());
        assert!(matches!(app.states[0], Value::Primitive(6, bits) if bits.0 == 1));
    }
}
