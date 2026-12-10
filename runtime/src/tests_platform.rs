// uVM physical backend lifecycle and transaction tests. No license selected.
use super::platform::{Gpio, HardwareDescription, PlatformHardware, Uart};
use super::tests::{fixture, function, instruction};
use super::*;
use std::cell::RefCell;

#[derive(Default)]
struct Observations {
    calls: Vec<String>,
    configure_error: bool,
    tx_error: bool,
}
struct Device(Rc<RefCell<Observations>>);
impl PlatformHardware for Device {
    fn configure(&mut self, hardware: &HardwareDescription) -> Result<()> {
        self.0
            .borrow_mut()
            .calls
            .push(format!("configure:{}", hardware.gpios.len()));
        if self.0.borrow().configure_error {
            Err("configure failed".into())
        } else {
            Ok(())
        }
    }
    fn gpio_read(&mut self, pin: u16) -> Result<bool> {
        self.0.borrow_mut().calls.push(format!("read:{pin}"));
        Ok(true)
    }
    fn gpio_write(&mut self, pin: u16, value: bool) -> Result<()> {
        self.0
            .borrow_mut()
            .calls
            .push(format!("write:{pin}:{value}"));
        Ok(())
    }
    fn serial_write(&mut self, port: u8, bytes: &[u8]) -> Result<()> {
        self.0
            .borrow_mut()
            .calls
            .push(format!("tx:{port}:{bytes:?}"));
        if self.0.borrow().tx_error {
            Err("transport failed".into())
        } else {
            Ok(())
        }
    }
    fn shutdown(&mut self) {
        self.0.borrow_mut().calls.push("shutdown".into());
    }
}

fn application(throws: bool) -> Package {
    let mut package = fixture();
    package.constants = vec![
        Value::Null,
        Value::String("test".into()),
        Value::Bool(true),
        Value::String("ok".into()),
    ];
    package.states.clear();
    package.widgets.clear();
    package.bindings.clear();
    package.events.clear();
    let mut code = vec![
        instruction(0, 0, 2, 0),
        instruction(19, 0, 0, 0),
        instruction(20, 0, 1, 0),
        instruction(18, 0, 0, 0),
        instruction(0, 0, 3, 0),
        instruction(22, 0, 0, 0),
    ];
    code.push(instruction(if throws { 27 } else { 16 }, 0, 0, 0));
    package.functions = vec![function(code, 1)];
    package.startup = Some(0);
    package.hardware = Some(HardwareDescription {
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
        buses: vec![],
        display: None,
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
                initial: false,
                pull: 0,
            },
        ],
        uarts: vec![Uart {
            port: 1,
            tx: 17,
            rx: 18,
            baud_rate: 115200,
            data_bits: 8,
            parity: 0,
            stop_bits: 1,
            on_readable: None,
        }],
    });
    package
}

// Injects simulated GPIO input.
#[cfg(feature = "simulation")]
#[test]
fn hardware_reads_are_physical_and_serial_commits_once_after_success() {
    let state = Rc::new(RefCell::new(Observations::default()));
    let mut runtime = Runtime::new_platform(
        application(false),
        100,
        None,
        Box::new(Device(state.clone())),
    )
    .unwrap();
    assert_eq!(runtime.native.logs, ["true"]);
    assert_eq!(
        state.borrow().calls,
        ["configure:2", "write:2:true", "read:3", "tx:1:[111, 107]"]
    );
    runtime.command("snapshot");
    assert_eq!(state.borrow().calls.len(), 4);
    let rejected = runtime.command("gpio 3 0").unwrap();
    assert!(rejected.contains("physical GPIO inputs must be driven"));
    assert!(runtime.native.gpio_values[1]);
    runtime.command("dispose");
    assert_eq!(state.borrow().calls.last().unwrap(), "shutdown");
    runtime.command("reset");
    assert_eq!(
        state
            .borrow()
            .calls
            .iter()
            .filter(|x| x.starts_with("tx:"))
            .count(),
        2
    );
    drop(runtime);
    assert_eq!(
        state
            .borrow()
            .calls
            .iter()
            .filter(|x| x.as_str() == "shutdown")
            .count(),
        2
    );
}

#[test]
fn failure_discards_staged_uart_and_shutdown_runs_on_partial_configuration() {
    let state = Rc::new(RefCell::new(Observations::default()));
    let mut runtime = Runtime::new_platform(
        application(true),
        100,
        None,
        Box::new(Device(state.clone())),
    )
    .unwrap();
    assert!(runtime.is_faulted());
    assert!(!state.borrow().calls.iter().any(|x| x.starts_with("tx:")));
    assert_eq!(state.borrow().calls.last().unwrap(), "shutdown");
    state.borrow_mut().configure_error = true;
    runtime.command("reset");
    assert_eq!(
        &state.borrow().calls[state.borrow().calls.len() - 2..],
        ["configure:2", "shutdown"]
    );
    assert_eq!(runtime.failure.as_ref().unwrap().function, "<platform>");
    assert!(runtime.native.gpio_values.is_empty());
}

#[test]
fn physical_transport_errors_fault_and_release_application_resources() {
    let state = Rc::new(RefCell::new(Observations {
        tx_error: true,
        ..Default::default()
    }));
    let runtime = Runtime::new_platform(
        application(false),
        100,
        None,
        Box::new(Device(state.clone())),
    )
    .unwrap();
    assert!(runtime.is_faulted());
    assert_eq!(
        runtime.failure.as_ref().unwrap().message,
        "transport failed"
    );
    assert_eq!(state.borrow().calls.last().unwrap(), "shutdown");
    assert!(runtime.native.serial.is_empty());
}
