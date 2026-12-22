// uVM prototype. Project license has not yet been selected.
// These fixtures use the unit-test binary writer, independently of the TS compiler.
use super::hardware::{Bus, Connection, Display, DisplayOrientation, Gpio, Hardware};
use super::tests::{encode, fixture, function, instruction};
use super::tests_package::{board_policy, repair};
use super::*;

fn desktop(display: bool) -> Hardware {
    Hardware {
        drives: Vec::new(),
        audio: None,
        board_policy: None,
        touch: None,
        touch_explicit: false,
        peripherals: Vec::new(),
        interrupts: Vec::new(),
        target: "desktop".into(),
        chip: "desktop".into(),
        revision: "1".into(),
        buses: Vec::new(),
        gpios: vec![
            Gpio {
                pin: 2,
                direction: 1,
                initial: false,
                pull: 0,
            },
            Gpio {
                pin: 3,
                direction: 0,
                initial: true,
                pull: 1,
            },
        ],
        uarts: Vec::new(),
        display: display.then(|| Display {
            orientation: None,
            driver: "virtual".into(),
            width: 320,
            height: 240,
            connection: Connection::Virtual,
        }),
    }
}

fn headless() -> Package {
    let mut package = fixture();
    package.states.clear();
    package.widgets.clear();
    package.bindings.clear();
    package.events.clear();
    package.constants = vec![
        Value::Null,
        Value::String("test".into()),
        Value::String("boot".into()),
        Value::Bool(true),
    ];
    package.functions = vec![function(
        vec![
            instruction(0, 0, 3, 0),
            instruction(19, 0, 0, 0),
            instruction(0, 0, 2, 0),
            instruction(18, 0, 0, 0),
            instruction(20, 0, 1, 0),
            instruction(18, 0, 0, 0),
            instruction(0, 0, 0, 0),
            instruction(16, 0, 0, 0),
        ],
        1,
    )];
    package.startup = Some(0);
    package.hardware = Some(desktop(false));
    package
}

fn display_package() -> Package {
    let mut package = fixture();
    package.functions.push(function(
        vec![instruction(0, 0, 3, 0), instruction(16, 0, 0, 0)],
        1,
    ));
    package.startup = Some(2);
    package.hardware = Some(desktop(true));
    package
}

fn reference_display() -> Package {
    let mut package = display_package();
    let hardware = package.hardware.as_mut().unwrap();
    hardware.target = "uvm-esp32s3-reference".into();
    hardware.chip = "esp32s3".into();
    hardware.gpios.clear();
    hardware.buses.push(Bus {
        kind: 0,
        port: 2,
        pin_a: 12,
        pin_b: 11,
        pin_c: None,
        frequency: 0,
    });
    hardware.display = Some(Display {
        orientation: Some(DisplayOrientation {
            rotation: 90,
            mirror_x: false,
            mirror_y: false,
            color_order: 0,
            invert_color: false,
        }),
        driver: "st7789".into(),
        width: 320,
        height: 240,
        connection: Connection::Spi {
            bus: 0,
            cs: Some(10),
            dc: 9,
            reset: Some(8),
            frequency: 20_000_000,
            mode: 0,
        },
    });
    package
}

// Injects simulated GPIO input.
#[cfg(feature = "simulation")]
#[test]
fn startup_runs_without_widgets_and_gpio_resources_reset_and_dispose() {
    let mut runtime =
        Runtime::new(Package::from_bytes(&encode(&headless())).unwrap(), 100).unwrap();
    assert!(runtime.widgets.is_empty());
    assert_eq!(runtime.native.logs, ["boot", "true"]);
    assert_eq!(runtime.native.gpio_values, [true, true]);
    assert_eq!(runtime.metrics.instructions, 8);
    let initial = runtime.snapshot_json().unwrap();
    assert!(initial.contains("\"display\":null"));
    assert!(
        initial.contains("\"gpio\":[{\"id\":0,\"pin\":2,\"direction\":\"output\",\"value\":true,\"mode\":\"output\",\"pull\":\"none\"}")
    );
    assert!(runtime.command("gpio 3 0").unwrap().contains("\"logs\":[]"));
    assert_eq!(runtime.native.gpio_values, [true, false]);
    assert_eq!(runtime.metrics.instructions, 0);
    for command in [
        "gpio 2 1",
        "gpio 99 0",
        "gpio 3 true",
        "gpio -3 0",
        "gpio 3 0 extra",
    ] {
        assert!(runtime
            .command(command)
            .unwrap()
            .contains("\"type\":\"error\""));
    }
    runtime.command("snapshot");
    assert!(runtime.native.logs.is_empty());
    runtime.command("reset");
    assert_eq!(runtime.native.logs, ["boot", "true"]);
    assert_eq!(runtime.native.gpio_values, [true, true]);
    let disposed = runtime.command("dispose").unwrap();
    assert!(disposed.contains("\"gpio\":[]"));
    assert!(disposed.contains("\"target\":\"desktop\""));
    assert!(runtime.command("gpio 3 1").unwrap().contains("disposed"));
}

#[test]
fn startup_shares_budget_with_initial_bindings() {
    assert!(
        Runtime::new(Package::from_bytes(&encode(&display_package())).unwrap(), 5)
            .unwrap()
            .failure
            .unwrap()
            .message
            .contains("budget exhausted")
    );
    let runtime =
        Runtime::new(Package::from_bytes(&encode(&display_package())).unwrap(), 6).unwrap();
    assert_eq!(runtime.metrics.instructions, 6);
    assert_eq!(runtime.widgets[1].text, "Count: 0");
}

#[test]
fn startup_can_update_state_before_first_binding_evaluation() {
    let mut package = display_package();
    package.startup = Some(1); // Existing increment handler.
    let runtime = Runtime::new(Package::from_bytes(&encode(&package)).unwrap(), 100).unwrap();
    assert_eq!(runtime.widgets[1].text, "Count: 1");
    assert_eq!(runtime.metrics.bindings_evaluated, 1);
}

#[test]
fn startup_reference_and_display_presence_are_required() {
    let mut package = headless();
    package.startup = Some(65535);
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("startup"));
    package = headless();
    package.hardware.as_mut().unwrap().display = desktop(true).display;
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("exactly"));
    package = display_package();
    package.hardware.as_mut().unwrap().display = None;
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("exactly"));
}

#[test]
fn native_opcodes_validate_operands_and_are_forbidden_in_bindings() {
    for bad in [
        instruction(19, 0, 1, 0),
        instruction(20, 0, 99, 0),
        instruction(18, 0, 1, 0),
        instruction(19, 0, 0, 1),
    ] {
        let mut package = headless();
        package.functions[0].code[1] = bad;
        assert!(Package::from_bytes(&encode(&package)).is_err());
    }
    let mut package = headless();
    package.functions[0].code[0] = instruction(18, 0, 0, 0);
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("uninitialized"));
    let mut package = display_package();
    package.functions[0]
        .code
        .insert(1, instruction(18, 0, 0, 0));
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("binding"));
}

#[test]
fn native_write_type_checked_and_log_limits_bound_startup() {
    let mut package = headless();
    package.constants[3] = Value::Number(1.0);
    assert!(
        Runtime::new(Package::from_bytes(&encode(&package)).unwrap(), 100)
            .unwrap()
            .failure
            .unwrap()
            .message
            .contains("boolean")
    );
    let mut package = headless();
    package.functions[0] = function(
        vec![
            instruction(0, 0, 2, 0),
            instruction(65, 0, 0, 0),
            instruction(18, 0, 0, 0),
            instruction(14, 0, 0, 1),
        ],
        1,
    );
    assert!(
        Runtime::new(Package::from_bytes(&encode(&package)).unwrap(), 1000)
            .unwrap()
            .failure
            .unwrap()
            .message
            .contains("log limit")
    );
    package.constants[2] = Value::String("x".repeat(32769).into());
    assert!(
        Runtime::new(Package::from_bytes(&encode(&package)).unwrap(), 100)
            .unwrap()
            .failure
            .unwrap()
            .message
            .contains("log limit")
    );
}

// Injects simulated GPIO input.
#[cfg(feature = "simulation")]
#[test]
fn gpio_read_after_input_injection_executes_in_an_event() {
    let mut package = display_package();
    package.functions[1] = function(
        vec![
            instruction(20, 0, 1, 0),
            instruction(19, 0, 0, 0),
            instruction(18, 0, 0, 0),
            instruction(16, 0, 0, 0),
        ],
        1,
    );
    let mut runtime = Runtime::new(Package::from_bytes(&encode(&package)).unwrap(), 100).unwrap();
    runtime.command("click 2");
    assert_eq!(runtime.native.gpio_values, [true, true]);
    assert_eq!(runtime.native.logs, ["true"]);
    runtime.command("gpio 3 0");
    runtime.command("click 2");
    assert_eq!(runtime.native.gpio_values, [false, false]);
    assert_eq!(runtime.native.logs, ["false"]);
}

#[test]
fn reference_spi_and_i2c_metadata_roundtrip() {
    let package = Package::from_bytes(&encode(&reference_display())).unwrap();
    let json = package.description_json();
    assert!(json.contains("\"target\":\"uvm-esp32s3-reference\""));
    assert!(json.contains("\"pins\":{\"sck\":12,\"mosi\":11,\"miso\":null}"));
    assert!(json.contains("\"connection\":{\"kind\":\"spi\",\"bus\":0,\"cs\":10,\"dc\":9,\"reset\":8,\"frequencyHz\":20000000,\"mode\":0}"));
    let mut package = reference_display();
    let hardware = package.hardware.as_mut().unwrap();
    hardware.buses[0] = Bus {
        kind: 1,
        port: 0,
        pin_a: 4,
        pin_b: 5,
        pin_c: None,
        frequency: 400000,
    };
    hardware.display = Some(Display {
        orientation: None,
        driver: "ssd1306".into(),
        width: 128,
        height: 64,
        connection: Connection::I2c {
            bus: 0,
            address: 60,
            reset: None,
        },
    });
    let json = Package::from_bytes(&encode(&package))
        .unwrap()
        .description_json();
    assert!(json.contains("\"pins\":{\"sda\":4,\"scl\":5}"));
    assert!(
        json.contains("\"connection\":{\"kind\":\"i2c\",\"bus\":0,\"address\":60,\"reset\":null}")
    );
}

#[test]
fn unavailable_and_multiply_claimed_pins_are_rejected() {
    for pin in [0, 3, 19, 20, 22, 35, 36, 37, 45, 46, 49, 65535] {
        let mut package = reference_display();
        package.hardware.as_mut().unwrap().buses[0].pin_a = pin;
        assert!(
            Package::from_bytes(&encode(&package)).is_err(),
            "GPIO {pin}"
        );
    }
    for pin in [8, 9, 10, 11, 12] {
        let mut package = reference_display();
        package.hardware.as_mut().unwrap().gpios.push(Gpio {
            pin,
            direction: 1,
            initial: false,
            pull: 0,
        });
        assert!(Package::from_bytes(&encode(&package))
            .unwrap_err()
            .contains("multiple"));
    }
    let mut package = headless();
    package.hardware.as_mut().unwrap().gpios[0].pin = 64;
    assert!(Package::from_bytes(&encode(&package)).is_err());
}

#[test]
fn bus_driver_target_and_gpio_modes_are_checked() {
    // The board's policy is fixed before the description is changed.
    let frozen = |mut package: Package| {
        let hardware = package.hardware.as_mut().unwrap();
        hardware.board_policy = Some(Box::new(board_policy(hardware)));
        assert!(Package::from_bytes(&encode(&package)).is_ok());
        package
    };
    let mut invalid = Vec::new();
    let mut package = frozen(reference_display());
    package.hardware.as_mut().unwrap().buses[0].port = 0;
    invalid.push(package);
    let mut package = frozen(reference_display());
    package.hardware.as_mut().unwrap().buses[0].frequency = 100;
    invalid.push(package);
    let mut package = frozen(reference_display());
    package.hardware.as_mut().unwrap().buses.push(Bus {
        kind: 0,
        port: 2,
        pin_a: 6,
        pin_b: 7,
        pin_c: None,
        frequency: 0,
    });
    invalid.push(package);
    let mut package = frozen(reference_display());
    package.hardware.as_mut().unwrap().chip = "desktop".into();
    invalid.push(package);
    let mut package = frozen(reference_display());
    package
        .hardware
        .as_mut()
        .unwrap()
        .display
        .as_mut()
        .unwrap()
        .connection = Connection::Virtual;
    invalid.push(package);
    let mut package = frozen(reference_display());
    package
        .hardware
        .as_mut()
        .unwrap()
        .display
        .as_mut()
        .unwrap()
        .driver = "ssd1306".into();
    invalid.push(package);
    let mut package = frozen(reference_display());
    package
        .hardware
        .as_mut()
        .unwrap()
        .display
        .as_mut()
        .unwrap()
        .width = 321;
    invalid.push(package);
    let mut package = frozen(headless());
    package.hardware.as_mut().unwrap().gpios[0].pull = 1;
    invalid.push(package);
    let mut package = frozen(headless());
    package.hardware.as_mut().unwrap().gpios[1].initial = false;
    invalid.push(package);
    for package in invalid {
        assert!(Package::from_bytes(&encode(&package)).is_err());
    }
}

#[test]
fn board_metadata_truncations_and_mutations_do_not_panic() {
    let bytes = encode(&reference_display());
    for length in 0..bytes.len() {
        assert!(Package::from_bytes(&bytes[..length]).is_err());
    }
    for position in 16..bytes.len() {
        let mut mutated = bytes.clone();
        mutated[position] ^= 255;
        repair(&mut mutated);
        let _ = Package::from_bytes(&mutated);
    }
}

#[test]
fn async_checkpoint_selection_requires_a_continuation_site() {
    let mut package = fixture();
    package.functions[0].is_async = true;
    assert!(!package.description_json().contains("asyncCheckpoints"));
    for opcode in [42, 59] {
        let mut nested = function(vec![instruction(opcode, 0, 0, 0)], 1);
        nested.is_async = true;
        package.functions.push(nested);
        assert!(package.description_json().contains("\"asyncCheckpoints\":true"));
        package.functions.pop();
    }
}

#[test]
fn inspecting_metadata_does_not_execute_a_cyclic_startup() {
    let mut package = headless();
    package.functions[0] = function(vec![instruction(65, 0, 0, 0), instruction(14, 0, 0, 0)], 1);
    let package = Package::from_bytes(&encode(&package)).unwrap();
    assert!(package
        .description_json()
        .starts_with("{\"type\":\"package\",\"application\":"));
    assert!(Runtime::new(package, 10)
        .unwrap()
        .failure
        .unwrap()
        .message
        .contains("budget exhausted"));
    assert!(Package::from_bytes(&encode(&fixture()))
        .unwrap()
        .description_json()
        .contains("\"widgets\":[{\"kind\":\"View\",\"config\":null},{\"kind\":\"Text\",\"config\":null},{\"kind\":\"Button\",\"config\":null}],\"assets\":[],"));
}
