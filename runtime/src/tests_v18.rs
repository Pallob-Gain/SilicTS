// SilicTS Slider events and display brightness. Project license not yet selected.
use super::tests::{encode, fixture, function, instruction};
use super::*;

pub(super) fn slider_package() -> Package {
    let mut package = fixture();
    package
        .constants
        .extend([Value::Bool(true), Value::String("visible".into())]);
    package.states.push(State {
        name: "visible".into(),
        initial: Value::Bool(true),
    });
    package.functions = vec![
        function(vec![instruction(1, 0, 0, 0), instruction(16, 0, 0, 0)], 1),
        function(
            vec![
                instruction(2, 0, 0, 0),
                instruction(35, 1, 0, 1 << 16),
                instruction(16, 0, 0, 0),
            ],
            2,
        ),
        function(vec![instruction(0, 0, 3, 0), instruction(16, 0, 0, 0)], 1),
        function(vec![instruction(1, 0, 1, 0), instruction(16, 0, 0, 0)], 1),
        function(
            vec![
                instruction(1, 0, 1, 0),
                instruction(12, 0, 0, 0),
                instruction(2, 0, 1, 0),
                instruction(16, 0, 0, 0),
            ],
            1,
        ),
    ];
    let widget = |kind, parent| Widget {
        kind,
        parent,
        text: Default::default(),
        style: "{}".into(),
        style_revision: 0,
        visible: None,
        progress: None,
        enabled: true,
        control: None,
    };
    package.widgets = vec![
        widget(0, None),
        widget(0, Some(0)),
        widget(5, Some(1)),
        widget(2, Some(0)),
    ];
    package.widgets[2].progress = Some(Progress {
        variant: 0,
        value: 0.0,
    });
    package.bindings = vec![
        Binding {
            widget: 2,
            function: 0,
            property: Property::Value,
        },
        Binding {
            widget: 1,
            function: 3,
            property: Property::Visible,
        },
    ];
    package.events = vec![None, None, Some(1), Some(4)];
    package.startup = Some(2);
    package.callables = Some(vec![None, Some(1), None, None, None]);
    package.native_imports = vec![native::Import::DisplayBrightness];
    let mut hardware = super::tests_v3::serial_package().hardware.unwrap();
    hardware.uarts.clear();
    hardware.display = Some(hardware::Display {
        driver: "virtual".into(),
        width: 320,
        height: 240,
        connection: hardware::Connection::Virtual,
        orientation: None,
    });
    package.hardware = Some(hardware);
    package
}

// Independent UVM18 encoder: the production compiler is not used by these tests.
pub(super) fn bytes(package: &Package) -> Vec<u8> {
    let mut bytes = encode(package); // UVM9 prefix
    bytes.extend_from_slice(&(package.functions.len() as u16).to_le_bytes());
    for function in &package.functions {
        bytes.extend_from_slice(&[function.captures as u8, u8::from(function.is_async)]);
    }
    bytes.extend_from_slice(&[0; 4]); // UVM12 peripheral/interrupt counts
    bytes.extend_from_slice(&(package.functions.len() as u16).to_le_bytes());
    for function in &package.functions {
        bytes.extend_from_slice(&[
            u8::from(function.receives_this),
            function.rest_index.unwrap_or(255) as u8,
        ]);
    }
    bytes.extend_from_slice(&[0; 2]); // UVM15 raw resources
    bytes.push(0); // UVM16 touch absent
    if package.hardware.as_ref().unwrap().display.is_some() {
        bytes.extend_from_slice(&[1, 0, 0, 0, 0, 0, 0]); // UVM17 orientation
    } else {
        bytes.push(0);
    }
    bytes[..4].copy_from_slice(b"UVMI");
    bytes[4..8].copy_from_slice(&[18, 0, 18, 0]);
    repair(&mut bytes);
    bytes
}

fn repair(bytes: &mut [u8]) {
    let length = (bytes.len() - 16) as u32;
    bytes[8..12].copy_from_slice(&length.to_le_bytes());
    let checksum = crc32(&bytes[16..]);
    bytes[12..16].copy_from_slice(&checksum.to_le_bytes());
}

fn mount() -> Runtime {
    Runtime::new(
        Package::from_bytes(&bytes(&slider_package())).unwrap(),
        DEFAULT_BUDGET,
    )
    .unwrap()
}

#[test]
fn slider_dispatches_numeric_value_and_updates_controlled_binding_and_brightness() {
    let mut runtime = mount();
    assert!(runtime
        .snapshot_json()
        .unwrap()
        .contains("\"displayBrightness\":100"));
    for value in [0.0, 42.5, 100.0] {
        let snapshot = runtime.command(&format!("change 2 {value}")).unwrap();
        assert!(!runtime.is_faulted(), "{snapshot}");
        assert_eq!(runtime.states[0], Value::Number(value));
        assert_eq!(runtime.widgets[2].progress.as_ref().unwrap().value, value);
        assert_eq!(runtime.native.display_brightness, Some(value));
        assert!(snapshot.contains("\"kind\":\"Slider\""));
        assert!(snapshot.contains("\"variant\":\"bar\",\"clickable\":true"));
    }
    runtime.command("dispose");
    assert!(runtime
        .snapshot_json()
        .unwrap()
        .contains("\"displayBrightness\":null"));
    assert!(runtime.command("change 2 50").unwrap().contains("disposed"));
    runtime.command("reset");
    assert_eq!(runtime.native.display_brightness, Some(100.0));
    assert_eq!(runtime.states[0], Value::Number(0.0));
}

#[test]
fn slider_rejects_invalid_commands_hidden_controls_and_read_only_controls() {
    let mut runtime = mount();
    for command in [
        "change 2 NaN",
        "change 2 inf",
        "change 2 -1",
        "change 2 101",
        "change 2 text",
        "change 0 50",
        "change 999 50",
        "click 2",
        "change 2 1 extra",
    ] {
        assert!(
            runtime
                .command(command)
                .unwrap()
                .contains("\"type\":\"error\""),
            "{command}"
        );
        assert!(!runtime.is_faulted());
        assert_eq!(runtime.states[0], Value::Number(0.0));
    }
    runtime.command("click 3");
    assert!(runtime.command("change 2 25").unwrap().contains("hidden"));
    runtime.command("click 3");
    runtime.command("change 2 25");
    assert_eq!(runtime.states[0], Value::Number(25.0));
    let mut package = slider_package();
    package.events[2] = None;
    let mut runtime = Runtime::new(
        Package::from_bytes(&bytes(&package)).unwrap(),
        DEFAULT_BUDGET,
    )
    .unwrap();
    assert!(runtime
        .snapshot_json()
        .unwrap()
        .contains("\"clickable\":false"));
    assert!(runtime
        .command("change 2 25")
        .unwrap()
        .contains("no change handler"));
}

#[test]
fn slider_package_requires_descriptor_value_binding_and_exact_callback_shape() {
    for mutate in [
        |p: &mut Package| p.widgets[2].progress = None,
        |p: &mut Package| p.widgets[2].progress.as_mut().unwrap().variant = 1,
        |p: &mut Package| {
            p.bindings.remove(0);
        },
        |p: &mut Package| p.callables.as_mut().unwrap()[1] = None,
        |p: &mut Package| p.callables.as_mut().unwrap()[1] = Some(2),
        |p: &mut Package| p.functions[1].captures = 1,
        |p: &mut Package| p.functions[1].receives_this = true,
        |p: &mut Package| p.functions[1].rest_index = Some(0),
        |p: &mut Package| p.events[3] = Some(1),
        |p: &mut Package| p.widgets[2].text = "Count: ".into(),
    ] {
        let mut package = slider_package();
        mutate(&mut package);
        assert!(Package::from_bytes(&bytes(&package)).is_err());
    }
    let mut old = bytes(&slider_package());
    old[..4].copy_from_slice(b"UVMH");
    old[4..8].copy_from_slice(&[17, 0, 17, 0]);
    assert!(Package::from_bytes(&old)
        .unwrap_err()
        .contains("widget kind"));
    let mut extra = bytes(&slider_package());
    extra.push(0);
    repair(&mut extra);
    assert!(Package::from_bytes(&extra).is_err());
}

#[test]
fn slider_value_bindings_and_brightness_imports_remain_strict_and_effectful() {
    for value in [Value::Bool(true), Value::Number(-1.0), Value::Number(101.0)] {
        let mut package = slider_package();
        package.constants.push(value);
        package.functions[0].code[0] = instruction(0, 0, package.constants.len() - 1, 0);
        let mut runtime = Runtime::new(
            Package::from_bytes(&bytes(&package)).unwrap(),
            DEFAULT_BUDGET,
        )
        .unwrap();
        assert!(runtime.is_faulted());
        assert!(runtime.command("change 2 5").unwrap().contains("faulted"));
    }
    let mut package = slider_package();
    package.functions[0].code = vec![
        instruction(0, 0, 3, 0),
        instruction(35, 0, 0, 1 << 16),
        instruction(16, 0, 0, 0),
    ];
    assert!(Package::from_bytes(&bytes(&package))
        .unwrap_err()
        .contains("binding"));
    let mut native = NativeState::default();
    assert!(native::invoke(
        native::Import::DisplayBrightness,
        &[&Value::Number(50.0)],
        &mut native,
        &Assets::default()
    )
    .unwrap_err()
    .contains("configured display"));
    native.display_brightness = Some(100.0);
    for value in [
        Value::Bool(true),
        Value::Number(f64::NAN),
        Value::Number(f64::INFINITY),
        Value::Number(-0.1),
        Value::Number(100.1),
    ] {
        assert!(native::invoke(
            native::Import::DisplayBrightness,
            &[&value],
            &mut native,
            &Assets::default()
        )
        .is_err());
        assert_eq!(native.display_brightness, Some(100.0));
    }
}

#[test]
fn brightness_platform_failures_panic_and_release_then_reset_reconfigures() {
    #[derive(Default)]
    struct Observed {
        values: Vec<f64>,
        stops: usize,
        mounts: usize,
    }
    struct Host(Rc<std::cell::RefCell<Observed>>);
    impl platform::PlatformHardware for Host {
        fn configure(&mut self, _: &platform::HardwareDescription) -> Result<()> {
            self.0.borrow_mut().mounts += 1;
            Ok(())
        }
        fn gpio_read(&mut self, _: u16) -> Result<bool> {
            Ok(false)
        }
        fn gpio_write(&mut self, _: u16, _: bool) -> Result<()> {
            Ok(())
        }
        fn serial_write(&mut self, _: u8, _: &[u8]) -> Result<()> {
            Ok(())
        }
        fn display_brightness(&mut self, value: f64) -> Result<()> {
            if value == 13.0 {
                return Err("backlight unavailable".into());
            }
            self.0.borrow_mut().values.push(value);
            Ok(())
        }
        fn shutdown(&mut self) {
            self.0.borrow_mut().stops += 1;
        }
    }
    let observed = Rc::new(std::cell::RefCell::new(Observed::default()));
    let mut runtime = Runtime::new_platform(
        Package::from_bytes(&bytes(&slider_package())).unwrap(),
        DEFAULT_BUDGET,
        None,
        Box::new(Host(observed.clone())),
    )
    .unwrap();
    runtime.command("change 2 42");
    assert_eq!(observed.borrow().values, [42.0]);
    runtime.command("change 2 13");
    assert!(runtime.is_faulted());
    assert_eq!(observed.borrow().stops, 1);
    assert_eq!(runtime.native.display_brightness, None);
    runtime.command("reset");
    assert!(!runtime.is_faulted());
    assert_eq!(observed.borrow().mounts, 2);
    assert_eq!(runtime.native.display_brightness, Some(100.0));
    runtime.command("dispose");
    assert_eq!(observed.borrow().stops, 2);
}

#[test]
fn asynchronous_slider_callbacks_receive_the_event_value() {
    let mut package = slider_package();
    package.functions[1].is_async = true;
    let mut runtime = Runtime::new(
        Package::from_bytes(&bytes(&package)).unwrap(),
        DEFAULT_BUDGET,
    )
    .unwrap();
    runtime.command("change 2 67.5");
    assert!(!runtime.is_faulted());
    assert_eq!(runtime.states[0], Value::Number(67.5));
    assert_eq!(runtime.native.display_brightness, Some(67.5));
}

#[test]
fn slider_native_abi_and_indexed_packages_match_interpreter_commands() {
    use super::aot::*;
    macro_rules! checked {
        ($operation:expr) => {
            if $operation != OK {
                return TRAP;
            }
        };
    }
    unsafe extern "C" fn value(ctx: *mut Context) -> i32 {
        checked!(uvm_aot_tick(ctx, 0, 0));
        checked!(uvm_aot_load_state(ctx, 0, 0, 0));
        checked!(uvm_aot_tick(ctx, 0, 1));
        uvm_aot_return(ctx, 0)
    }
    unsafe extern "C" fn change(ctx: *mut Context) -> i32 {
        checked!(uvm_aot_tick(ctx, 1, 0));
        checked!(uvm_aot_store_state(ctx, 0, 0, 0));
        checked!(uvm_aot_tick(ctx, 1, 1));
        checked!(uvm_aot_native_call(ctx, 1, 0, 1 << 16));
        checked!(uvm_aot_tick(ctx, 1, 2));
        uvm_aot_return(ctx, 0)
    }
    unsafe extern "C" fn startup(ctx: *mut Context) -> i32 {
        checked!(uvm_aot_tick(ctx, 2, 0));
        checked!(uvm_aot_const(ctx, 0, 3, 0));
        checked!(uvm_aot_tick(ctx, 2, 1));
        uvm_aot_return(ctx, 0)
    }
    unsafe extern "C" fn visible(ctx: *mut Context) -> i32 {
        checked!(uvm_aot_tick(ctx, 3, 0));
        checked!(uvm_aot_load_state(ctx, 0, 1, 0));
        checked!(uvm_aot_tick(ctx, 3, 1));
        uvm_aot_return(ctx, 0)
    }
    unsafe extern "C" fn toggle(ctx: *mut Context) -> i32 {
        checked!(uvm_aot_tick(ctx, 4, 0));
        checked!(uvm_aot_load_state(ctx, 0, 1, 0));
        checked!(uvm_aot_tick(ctx, 4, 1));
        checked!(uvm_aot_not(ctx, 0, 0, 0));
        checked!(uvm_aot_tick(ctx, 4, 2));
        checked!(uvm_aot_store_state(ctx, 0, 1, 0));
        checked!(uvm_aot_tick(ctx, 4, 3));
        uvm_aot_return(ctx, 0)
    }
    let bytes = bytes(&slider_package());
    for budget in [1, 4, 8, DEFAULT_BUDGET] {
        let package = Package::from_reader(std::io::Cursor::new(bytes.clone())).unwrap();
        // SAFETY: each native fixture implements exactly the verified instructions above.
        let compiled = unsafe {
            CompiledProgram::new(
                package.aot_ir().fingerprint,
                vec![value, change, startup, visible, toggle],
            )
        };
        let mut native = Runtime::new_aot(package, budget, compiled).unwrap();
        let mut interpreted = Runtime::new(Package::from_bytes(&bytes).unwrap(), budget).unwrap();
        assert_eq!(
            native.snapshot_json().unwrap(),
            interpreted.snapshot_json().unwrap()
        );
        for command in [
            "change 2 19.5",
            "click 3",
            "change 2 50",
            "reset",
            "change 2 0",
            "dispose",
            "change 2 75",
            "reset",
        ] {
            assert_eq!(
                native.command(command),
                interpreted.command(command),
                "{command}, budget={budget}"
            );
        }
    }
}
