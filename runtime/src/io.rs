// SilicTS reusable bus capabilities and bounded synchronous transfers.
// Project license not yet selected. Application values never carry raw pointers.
use super::{hardware::Hardware, NativeState, Result, Runtime, Value, MAX_SERIAL_TX_BYTES};
use std::collections::VecDeque;
use std::rc::Rc;

pub const MAX_TRANSFER_BYTES: usize = 4096;
const MAX_REPLIES: usize = 64;
const MAX_REPLY_BYTES: usize = 65536;

#[derive(Debug)]
pub(super) struct Handle {
    kind: u8,
    resource: usize,
    port: u8,
}
impl Handle {
    pub fn display(&self) -> String {
        format!(
            "<{}{}>",
            ["SPI", "I2C", "UART"][self.kind as usize],
            self.port
        )
    }
}

struct Reply {
    kind: u8,
    port: u8,
    address: u8,
    bytes: Option<Vec<u8>>,
}

#[derive(Default)]
pub(super) struct State {
    handles: Vec<Rc<Handle>>,
    replies: VecDeque<Reply>,
    reply_bytes: usize,
}
impl State {
    pub fn configure(hardware: &Hardware) -> Self {
        let mut handles: Vec<_> = hardware
            .buses
            .iter()
            .enumerate()
            .map(|(resource, bus)| {
                Rc::new(Handle {
                    kind: bus.kind,
                    resource,
                    port: bus.port,
                })
            })
            .collect();
        handles.extend(hardware.uarts.iter().enumerate().map(|(resource, uart)| {
            Rc::new(Handle {
                kind: 2,
                resource,
                port: uart.port,
            })
        }));
        Self {
            handles,
            ..Default::default()
        }
    }
    pub fn storage_bytes(&self) -> usize {
        self.reply_bytes
    }
    fn handle(&self, kind: u8, resource: usize) -> Result<Rc<Handle>> {
        self.handles
            .iter()
            .find(|h| h.kind == kind && h.resource == resource)
            .cloned()
            .ok_or_else(|| "bus/serial resource is unavailable".into())
    }
    fn validate(&self, value: &Value, kind: u8) -> Result<Rc<Handle>> {
        let Value::Io(handle) = value else {
            return Err("operation requires an opaque bus/serial capability".into());
        };
        if handle.kind != kind
            || !self
                .handles
                .iter()
                .any(|current| Rc::ptr_eq(current, handle))
        {
            return Err(
                "bus/serial handle is stale, has the wrong kind, or belongs to another application"
                    .into(),
            );
        }
        Ok(handle.clone())
    }
    fn queue(&mut self, kind: u8, port: u8, address: u8, bytes: Option<Vec<u8>>) -> Result<()> {
        if !self
            .handles
            .iter()
            .any(|h| h.kind == kind && h.port == port)
        {
            return Err("simulated bus is not declared by this application".into());
        }
        let length = bytes.as_ref().map_or(0, Vec::len);
        if length > MAX_TRANSFER_BYTES
            || self.replies.len() >= MAX_REPLIES
            || self.reply_bytes + length > MAX_REPLY_BYTES
        {
            return Err("simulated bus response queue exceeds its bounds".into());
        }
        self.reply_bytes += length;
        self.replies.push_back(Reply {
            kind,
            port,
            address,
            bytes,
        });
        Ok(())
    }
    fn response(
        &mut self,
        handle: &Handle,
        address: u8,
        expected: usize,
    ) -> Result<Option<Vec<u8>>> {
        let Some(index) = self.replies.iter().position(|reply| {
            reply.kind == handle.kind && reply.port == handle.port && reply.address == address
        }) else {
            return Ok(None);
        };
        let reply = self.replies.remove(index).unwrap();
        self.reply_bytes -= reply.bytes.as_ref().map_or(0, Vec::len);
        if reply
            .bytes
            .as_ref()
            .is_some_and(|bytes| bytes.len() != expected)
        {
            return Err("simulated response length does not match the requested transfer".into());
        }
        Ok(reply.bytes)
    }
}

#[derive(Clone, Copy, Debug)]
pub(super) enum Operation {
    SpiHandle,
    I2cHandle,
    UartHandle,
    SpiTransfer,
    I2cWrite,
    I2cRead,
    I2cWriteRead,
    UartRead,
    UartWrite,
}
impl Operation {
    pub const fn name(self) -> &'static str {
        match self {
            Self::SpiHandle => "uvm.spi.handle",
            Self::I2cHandle => "uvm.i2c.handle",
            Self::UartHandle => "uvm.uart.handle",
            Self::SpiTransfer => "uvm.spi.transfer",
            Self::I2cWrite => "uvm.i2c.write",
            Self::I2cRead => "uvm.i2c.read",
            Self::I2cWriteRead => "uvm.i2c.writeRead",
            Self::UartRead => "uvm.uart.read",
            Self::UartWrite => "uvm.uart.write",
        }
    }
    pub fn arity(self) -> usize {
        match self {
            Self::SpiHandle | Self::I2cHandle | Self::UartHandle | Self::UartRead => 1,
            Self::UartWrite => 2,
            Self::I2cWrite | Self::I2cRead => 3,
            Self::SpiTransfer | Self::I2cWriteRead => 4,
        }
    }
    pub const fn lookup(name: &str, version: usize) -> Option<Self> {
        if version != 1 {
            return None;
        }
        let operations = [
            Self::SpiHandle,
            Self::I2cHandle,
            Self::UartHandle,
            Self::SpiTransfer,
            Self::I2cWrite,
            Self::I2cRead,
            Self::I2cWriteRead,
            Self::UartRead,
            Self::UartWrite,
        ];
        let mut i = 0;
        while i < operations.len() {
            let op = operations[i];
            if crate::native::same_name(op.name(), name) { return Some(op); }
            i += 1;
        }
        None
    }
}

fn integer(value: &Value, low: usize, high: usize, description: &str) -> Result<usize> {
    let value = value.number()?;
    if value.is_finite() && value.fract() == 0.0 && value >= low as f64 && value <= high as f64 {
        Ok(value as usize)
    } else {
        Err(format!(
            "{description} must be an integer from {low} to {high}"
        ))
    }
}

fn transfer_bytes(value: &Value) -> Result<super::buffers::Bytes<'_>> {
    let bytes = super::buffers::bytes(value)?;
    if bytes.as_ref().is_empty() || bytes.as_ref().len() > MAX_TRANSFER_BYTES {
        return Err("bus transfer requires 1..4096 bytes".into());
    }
    Ok(bytes)
}

fn received(bytes: Option<Vec<u8>>, expected: usize) -> Result<Value> {
    match bytes {
        Some(bytes) if bytes.len() == expected && bytes.len() <= MAX_TRANSFER_BYTES => {
            Ok(Value::Buffer(Rc::from(bytes)))
        }
        Some(_) => Err("platform bus response length violates the transfer contract".into()),
        None => Ok(Value::Null),
    }
}

pub(super) fn invoke(
    operation: Operation,
    args: &[&Value],
    native: &mut NativeState,
) -> Result<Value> {
    if args.len() != operation.arity() {
        return Err("invalid bus native argument count".into());
    }
    match operation {
        Operation::SpiHandle | Operation::I2cHandle | Operation::UartHandle => {
            let kind = match operation {
                Operation::SpiHandle => 0,
                Operation::I2cHandle => 1,
                _ => 2,
            };
            let resource = integer(args[0], 0, 65535, "resource index")?;
            return native.io.handle(kind, resource).map(Value::Io);
        }
        _ => {}
    }
    let kind = match operation {
        Operation::SpiTransfer => 0,
        Operation::UartRead | Operation::UartWrite => 2,
        _ => 1,
    };
    let handle = native.io.validate(args[0], kind)?;
    match operation {
        Operation::SpiTransfer => {
            let bytes = transfer_bytes(args[1])?;
            let frequency = integer(args[2], 100_000, 40_000_000, "SPI frequency")?;
            let mode = integer(args[3], 0, 3, "SPI mode")?;
            let result = if let Some(platform) = &native.platform {
                platform.borrow_mut().spi_transfer(
                    handle.port,
                    bytes.as_ref(),
                    frequency as u32,
                    mode as u8,
                )?
            } else {
                native.io.response(&handle, 0, bytes.as_ref().len())?
            };
            received(result, bytes.as_ref().len())
        }
        Operation::I2cWrite | Operation::I2cRead | Operation::I2cWriteRead => {
            let address = integer(args[1], 0x08, 0x77, "I2C address")? as u8;
            let bytes = if matches!(operation, Operation::I2cRead) {
                None
            } else {
                Some(transfer_bytes(args[2])?)
            };
            let read_length = match operation {
                Operation::I2cRead => integer(args[2], 1, MAX_TRANSFER_BYTES, "I2C read length")?,
                Operation::I2cWriteRead => {
                    integer(args[3], 1, MAX_TRANSFER_BYTES, "I2C read length")?
                }
                _ => 0,
            };
            let write = bytes.as_ref().map_or(&[][..], |bytes| bytes.as_ref());
            let result = if let Some(platform) = &native.platform {
                platform
                    .borrow_mut()
                    .i2c_transfer(handle.port, address, write, read_length)?
            } else {
                native.io.response(&handle, address, read_length)?
            };
            if matches!(operation, Operation::I2cWrite) {
                if result.as_ref().is_some_and(|bytes| !bytes.is_empty()) {
                    return Err("platform I2C write returned unexpected bytes".into());
                }
                Ok(Value::Bool(result.is_some()))
            } else {
                received(result, read_length)
            }
        }
        Operation::UartRead => Ok(native
            .serial
            .get_mut(handle.resource)
            .ok_or("UART resource unavailable")?
            .rx
            .pop_front()
            .map_or(Value::Null, Value::from)),
        Operation::UartWrite => {
            let byte;
            let borrowed;
            let bytes = match args[1] {
                Value::String(value) => value.as_bytes(),
                Value::Number(_) | Value::Primitive(..) => {
                    byte = [integer(args[1], 0, 255, "UART byte")? as u8];
                    &byte
                }
                value => {
                    borrowed = super::buffers::bytes(value)?;
                    borrowed.as_ref()
                }
            };
            if bytes.len() > MAX_SERIAL_TX_BYTES.saturating_sub(native.serial_tx_bytes) {
                return Err("command serial TX limit exceeded (65536 bytes)".into());
            }
            native
                .serial
                .get_mut(handle.resource)
                .ok_or("UART resource unavailable")?
                .tx
                .extend_from_slice(bytes);
            native.serial_tx_bytes += bytes.len();
            Ok(Value::Null)
        }
        _ => unreachable!("materializers handled above"),
    }
}

impl Runtime {
    /// Supply exactly one response for a simulated declared bus. No physical
    /// platform accepts injection. `None` models NACK/timeout, not a VM trap.
    pub fn queue_i2c_response(
        &mut self,
        port: u8,
        address: u8,
        bytes: Option<Vec<u8>>,
    ) -> Result<()> {
        self.queue_bus_response(1, port, address, bytes)
    }
    pub fn queue_spi_response(&mut self, port: u8, bytes: Option<Vec<u8>>) -> Result<()> {
        self.queue_bus_response(0, port, 0, bytes)
    }
    fn queue_bus_response(
        &mut self,
        kind: u8,
        port: u8,
        address: u8,
        bytes: Option<Vec<u8>>,
    ) -> Result<()> {
        if self.platform.is_some() {
            return Err("physical bus responses cannot be injected".into());
        }
        if self.faulted || self.disposed {
            return Err("application unavailable; reset required".into());
        }
        if kind == 1 && !(0x08..=0x77).contains(&address) {
            return Err("invalid simulated I2C address".into());
        }
        let length = bytes.as_ref().map_or(0, Vec::len);
        if self.live_strings + self.native.retained_storage_bytes() + length
            > super::MAX_STRING_STORAGE_BYTES
        {
            return Err("simulated response exceeds managed storage limit".into());
        }
        self.native.io.queue(kind, port, address, bytes)
    }
    pub(super) fn bus_input(
        &mut self,
        kind: u8,
        port: usize,
        address: usize,
        hex: &str,
    ) -> Result<()> {
        if port > 255 || address > 255 {
            return Err("invalid simulated bus address".into());
        }
        let bytes = if hex == "-" {
            None
        } else if hex == "ok" {
            Some(Vec::new())
        } else {
            if hex.len() > MAX_TRANSFER_BYTES * 2 || hex.len() % 2 != 0 || !hex.is_ascii() {
                return Err("bus response must contain at most 4096 hexadecimal bytes".into());
            }
            Some(
                (0..hex.len())
                    .step_by(2)
                    .map(|i| {
                        u8::from_str_radix(&hex[i..i + 2], 16)
                            .map_err(|_| "invalid bus response hex".into())
                    })
                    .collect::<Result<Vec<_>>>()?,
            )
        };
        self.queue_bus_response(kind, port as u8, address as u8, bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn hardware() -> Hardware {
        Hardware {
            drives: Vec::new(),
            audio: None,
            board_policy: None,
            touch: None,
            touch_explicit: false,
            target: "desktop".into(),
            chip: "desktop".into(),
            revision: "1".into(),
            buses: vec![super::super::hardware::Bus {
                kind: 1,
                port: 0,
                pin_a: 4,
                pin_b: 5,
                pin_c: None,
                frequency: 400000,
            }],
            gpios: vec![],
            display: None,
            uarts: vec![],
            peripherals: vec![],
            interrupts: vec![],
        }
    }
    #[test]
    fn handles_are_identity_checked_and_simulation_never_invents_a_device() {
        let mut native = NativeState::default();
        native.io = State::configure(&hardware());
        let handle = invoke(Operation::I2cHandle, &[&Value::Number(0.0)], &mut native).unwrap();
        let address = Value::Number(72.0);
        let length = Value::Number(2.0);
        assert_eq!(
            invoke(
                Operation::I2cRead,
                &[&handle, &address, &length],
                &mut native
            )
            .unwrap(),
            Value::Null
        );
        native.io.queue(1, 0, 72, Some(vec![0x19, 0])).unwrap();
        let Value::Buffer(bytes) = invoke(
            Operation::I2cRead,
            &[&handle, &address, &length],
            &mut native,
        )
        .unwrap() else {
            panic!()
        };
        assert_eq!(&*bytes, &[0x19, 0]);
        assert_eq!(native.io.storage_bytes(), 0);
        native.io = State::configure(&hardware());
        assert!(invoke(
            Operation::I2cRead,
            &[&handle, &address, &length],
            &mut native
        )
        .unwrap_err()
        .contains("stale"));
        assert!(invoke(
            Operation::I2cRead,
            &[&Value::Number(0.0), &address, &length],
            &mut native
        )
        .is_err());
    }
    #[test]
    fn queues_and_transfer_sizes_are_bounded() {
        let mut native = NativeState::default();
        native.io = State::configure(&hardware());
        assert!(native.io.queue(1, 0, 72, Some(vec![0; 4097])).is_err());
        for _ in 0..16 {
            native.io.queue(1, 0, 72, Some(vec![0; 4096])).unwrap();
        }
        assert!(native.io.queue(1, 0, 72, Some(vec![1])).is_err());
        let handle = invoke(Operation::I2cHandle, &[&Value::Number(0.0)], &mut native).unwrap();
        assert!(invoke(
            Operation::I2cRead,
            &[&handle, &Value::Number(72.0), &Value::Number(4097.0)],
            &mut native
        )
        .is_err());
    }

    #[test]
    fn physical_transfer_contract_preserves_write_read_phases_and_failure_categories() {
        use super::super::platform::{HardwareDescription, PlatformHardware};
        use std::cell::RefCell;
        #[derive(Default)]
        struct Observed {
            calls: Vec<(u8, u8, Vec<u8>, usize)>,
            status: u8,
            shutdowns: usize,
        }
        struct Host(Rc<RefCell<Observed>>);
        impl PlatformHardware for Host {
            fn configure(&mut self, _: &HardwareDescription) -> Result<()> {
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
            fn i2c_transfer(
                &mut self,
                port: u8,
                address: u8,
                write: &[u8],
                length: usize,
            ) -> Result<Option<Vec<u8>>> {
                let mut state = self.0.borrow_mut();
                state.calls.push((port, address, write.to_vec(), length));
                match state.status {
                    0 => Ok(Some(vec![0x19; length])),
                    1 => Ok(None),
                    _ => Err("controller unavailable".into()),
                }
            }
            fn spi_transfer(
                &mut self,
                port: u8,
                bytes: &[u8],
                frequency: u32,
                mode: u8,
            ) -> Result<Option<Vec<u8>>> {
                assert_eq!((port, frequency, mode), (2, 1_000_000, 3));
                Ok(Some(bytes.iter().rev().copied().collect()))
            }
            fn shutdown(&mut self) {
                self.0.borrow_mut().shutdowns += 1;
            }
        }
        let observed = Rc::new(RefCell::new(Observed::default()));
        let mut native = NativeState::default();
        let mut hardware = hardware();
        hardware.buses.push(super::super::hardware::Bus {
            kind: 0,
            port: 2,
            pin_a: 12,
            pin_b: 11,
            pin_c: Some(13),
            frequency: 0,
        });
        native.io = State::configure(&hardware);
        native.platform = Some(Rc::new(RefCell::new(Box::new(Host(observed.clone())))));
        let i2c = invoke(Operation::I2cHandle, &[&Value::Number(0.0)], &mut native).unwrap();
        let spi = invoke(Operation::SpiHandle, &[&Value::Number(1.0)], &mut native).unwrap();
        let data = Value::Buffer(Rc::from([0x12, 0x34]));
        let address = Value::Number(72.0);
        let length = Value::Number(2.0);
        let Value::Buffer(reply) = invoke(
            Operation::I2cWriteRead,
            &[&i2c, &address, &data, &length],
            &mut native,
        )
        .unwrap() else {
            panic!()
        };
        assert_eq!(&*reply, &[0x19, 0x19]);
        assert_eq!(observed.borrow().calls, vec![(0, 72, vec![0x12, 0x34], 2)]);
        assert_eq!(
            invoke(Operation::I2cWrite, &[&i2c, &address, &data], &mut native).unwrap(),
            Value::Bool(true)
        );
        observed.borrow_mut().status = 1;
        assert_eq!(
            invoke(Operation::I2cRead, &[&i2c, &address, &length], &mut native).unwrap(),
            Value::Null
        );
        assert_eq!(
            invoke(Operation::I2cWrite, &[&i2c, &address, &data], &mut native).unwrap(),
            Value::Bool(false)
        );
        observed.borrow_mut().status = 2;
        assert_eq!(
            invoke(Operation::I2cRead, &[&i2c, &address, &length], &mut native).unwrap_err(),
            "controller unavailable"
        );
        let Value::Buffer(reply) = invoke(
            Operation::SpiTransfer,
            &[
                &spi,
                &data,
                &Value::Number(1_000_000.0),
                &Value::Number(3.0),
            ],
            &mut native,
        )
        .unwrap() else {
            panic!()
        };
        assert_eq!(&*reply, &[0x34, 0x12]);
        drop(native);
        assert_eq!(observed.borrow().shutdowns, 1);
    }
}
