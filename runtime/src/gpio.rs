// SilicTS runtime GPIO configuration. Project license not yet selected.
use super::{hardware::Gpio, NativeState, Result};

/// Live direction and electrical configuration of a declared GPIO resource.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
pub enum GpioMode {
    Input = 0,
    InputPullUp = 1,
    InputPullDown = 2,
    Output = 3,
    OutputOpenDrain = 4,
}

impl GpioMode {
    pub fn as_u8(self) -> u8 {
        self as u8
    }

    pub fn is_output(self) -> bool {
        matches!(self, Self::Output | Self::OutputOpenDrain)
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Input => "input",
            Self::InputPullUp => "input-pullup",
            Self::InputPullDown => "input-pulldown",
            Self::Output => "output",
            Self::OutputOpenDrain => "output-open-drain",
        }
    }

    pub fn pull(self) -> &'static str {
        match self {
            Self::InputPullUp => "up",
            Self::InputPullDown => "down",
            _ => "none",
        }
    }

    pub(super) fn parse(value: &str) -> Result<Self> {
        match value {
            "input" => Ok(Self::Input),
            "input-pullup" => Ok(Self::InputPullUp),
            "input-pulldown" => Ok(Self::InputPullDown),
            "output" => Ok(Self::Output),
            "output-open-drain" => Ok(Self::OutputOpenDrain),
            _ => Err("invalid GPIO mode".into()),
        }
    }

    pub(super) fn declared(gpio: &Gpio) -> Self {
        if gpio.direction == 1 {
            return Self::Output;
        }
        match gpio.pull {
            1 => Self::InputPullUp,
            2 => Self::InputPullDown,
            _ => Self::Input,
        }
    }
}

impl NativeState {
    pub(super) fn gpio_mode(&self, resource: usize) -> Result<GpioMode> {
        self.gpio_modes
            .get(resource)
            .copied()
            .ok_or("GPIO resource is unavailable".into())
    }

    pub(super) fn gpio_set_mode(&mut self, resource: usize, mode: GpioMode) -> Result<()> {
        if self.gpio_mode(resource)? == mode {
            return Ok(());
        }
        let pin = *self
            .gpio_pins
            .get(resource)
            .ok_or("GPIO pin is unavailable")?;
        let latch = *self
            .gpio_latches
            .get(resource)
            .ok_or("GPIO output latch is unavailable")?;
        // Changing electrical configuration ends the old interrupt subscription.
        // Drivers purge observations before reconfiguring the physical pin.
        if self.peripherals.interrupt_enabled(resource) {
            if let Some(platform) = &self.platform {
                platform.borrow_mut().gpio_remove_interrupt(pin)?;
            }
        }
        self.peripherals.remove_interrupt(resource);
        let level = if let Some(platform) = &self.platform {
            platform.borrow_mut().gpio_set_mode(pin, mode, latch)?
        } else {
            match mode {
                GpioMode::Output | GpioMode::OutputOpenDrain => latch,
                GpioMode::InputPullUp => true,
                GpioMode::InputPullDown => false,
                // Floating simulated input retains its last observed level.
                GpioMode::Input => self.gpio_values[resource],
            }
        };
        self.gpio_modes[resource] = mode;
        self.gpio_values[resource] = level;
        self.peripherals.gpio_mode_changed(resource, level);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        native,
        peripherals::{GpioEvent, GpioInterrupt, State},
        platform::PlatformHardware,
        Value,
    };
    use std::{cell::RefCell, rc::Rc};

    fn state() -> NativeState {
        let mut hardware = crate::tests_v3::serial_package().hardware.unwrap();
        hardware.gpios = vec![Gpio {
            pin: 6,
            direction: 0,
            pull: 1,
            initial: true,
        }];
        hardware.interrupts = vec![GpioInterrupt {
            gpio: 0,
            function: 0,
            edge: 3,
            debounce_ms: 0,
        }];
        let mut state = NativeState::default();
        state.gpio_pins = vec![6];
        state.gpio_values = vec![true];
        state.gpio_modes = vec![GpioMode::InputPullUp];
        state.gpio_latches = vec![false];
        state.gpio_handles = native::gpio_handles(&hardware);
        state.peripherals = State::configure(&hardware);
        state
    }

    #[test]
    fn mode_changes_preserve_output_latch_and_handle_identity() {
        let mut state = state();
        let handle = Value::Gpio(state.gpio_handles[0].clone());
        let assets = crate::assets::Assets::default();
        assert!(state
            .gpio_write(0, true)
            .unwrap_err()
            .contains("output handle"));
        state.gpio_set_mode(0, GpioMode::Output).unwrap();
        // An initial pull-up never becomes the output latch.
        assert!(!state.gpio_values[0]);
        native::invoke(
            native::Import::GpioWrite,
            &[&handle, &Value::Bool(true)],
            &mut state,
            &assets,
        )
        .unwrap();
        state.gpio_set_mode(0, GpioMode::InputPullDown).unwrap();
        assert!(!state.gpio_values[0]);
        assert!(state.gpio_write(0, false).is_err());
        state.gpio_set_mode(0, GpioMode::OutputOpenDrain).unwrap();
        assert!(state.gpio_values[0]);
        let mode =
            native::invoke(native::Import::GpioGetMode, &[&handle], &mut state, &assets).unwrap();
        assert!(matches!(mode, Value::String(value) if value == "output-open-drain"));
        assert!(state.gpio_latches[0]);
    }

    #[test]
    fn changed_mode_discards_interrupts_but_same_mode_preserves_them() {
        let mut state = state();
        state
            .peripherals
            .enqueue(
                0,
                true,
                GpioEvent {
                    pin: 6,
                    level: false,
                    timestamp_us: 1,
                },
            )
            .unwrap();
        state.gpio_set_mode(0, GpioMode::InputPullUp).unwrap();
        assert!(state.peripherals.pending());
        assert!(state.peripherals.interrupt_enabled(0));
        state.gpio_set_mode(0, GpioMode::InputPullDown).unwrap();
        assert!(!state.peripherals.pending());
        assert!(!state.peripherals.interrupt_enabled(0));
        state.gpio_set_mode(0, GpioMode::InputPullUp).unwrap();
        state
            .peripherals
            .enqueue(
                0,
                true,
                GpioEvent {
                    pin: 6,
                    level: false,
                    timestamp_us: 2,
                },
            )
            .unwrap();
        assert!(!state.peripherals.pending());
    }

    #[test]
    fn invalid_mode_and_foreign_handles_cannot_change_configuration() {
        let mut state = state();
        let handle = Value::Gpio(state.gpio_handles[0].clone());
        let assets = crate::assets::Assets::default();
        for mode in [Value::String("invalid".into()), Value::Bool(true)] {
            assert!(native::invoke(
                native::Import::GpioSetMode,
                &[&handle, &mode],
                &mut state,
                &assets
            )
            .is_err());
        }
        assert!(state.peripherals.interrupt_enabled(0));
        assert_eq!(state.gpio_modes[0], GpioMode::InputPullUp);
        let foreign = Value::Gpio(super::tests::state().gpio_handles[0].clone());
        assert!(native::invoke(
            native::Import::GpioSetMode,
            &[&foreign, &Value::String("output".into())],
            &mut state,
            &assets
        )
        .unwrap_err()
        .contains("stale"));
    }

    struct Device(Rc<RefCell<Vec<String>>>);
    impl PlatformHardware for Device {
        fn configure(&mut self, _: &crate::platform::HardwareDescription) -> Result<()> {
            Ok(())
        }
        fn gpio_read(&mut self, _: u16) -> Result<bool> {
            Ok(false)
        }
        fn gpio_write(&mut self, pin: u16, value: bool) -> Result<()> {
            self.0.borrow_mut().push(format!("write:{pin}:{value}"));
            Ok(())
        }
        fn serial_write(&mut self, _: u8, _: &[u8]) -> Result<()> {
            Ok(())
        }
        fn gpio_set_mode(&mut self, pin: u16, mode: GpioMode, latch: bool) -> Result<bool> {
            self.0
                .borrow_mut()
                .push(format!("mode:{pin}:{}:{latch}", mode.as_u8()));
            Ok(if mode.is_output() { latch } else { true })
        }
        fn gpio_remove_interrupt(&mut self, pin: u16) -> Result<()> {
            self.0.borrow_mut().push(format!("remove:{pin}"));
            Ok(())
        }
        fn shutdown(&mut self) {}
    }

    #[test]
    fn physical_mode_changes_remove_interrupt_before_reconfiguration_and_use_observed_level() {
        let calls = Rc::new(RefCell::new(Vec::new()));
        let mut state = state();
        state.platform = Some(Rc::new(RefCell::new(Box::new(Device(calls.clone())))));
        state.gpio_set_mode(0, GpioMode::InputPullUp).unwrap();
        assert!(calls.borrow().is_empty());
        state.gpio_set_mode(0, GpioMode::Output).unwrap();
        state.gpio_write(0, true).unwrap();
        state.gpio_set_mode(0, GpioMode::InputPullDown).unwrap();
        assert!(
            state.gpio_values[0],
            "external hardware overrides configured pull"
        );
        assert_eq!(
            *calls.borrow(),
            [
                "remove:6",
                "mode:6:3:false",
                "write:6:true",
                "mode:6:2:true"
            ]
        );
    }
}
