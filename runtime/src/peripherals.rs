// uVM bounded peripheral resources and deferred GPIO events. No project license selected.
use super::{hardware::Hardware, NativeState, Reader, Result, Runtime, Value};
use std::collections::{BTreeSet, VecDeque};
use std::fmt::Write;
use std::rc::Rc;

pub const MAX_GPIO_EVENTS: usize = 64;
#[derive(Clone, Debug)]
pub struct Peripheral {
    pub kind: u8,
    pub pin: usize,
    pub channel: u8,
    pub frequency: usize,
    pub resolution: u8,
    pub initial_duty: f64,
    pub filter_ns: usize,
    pub attenuation: u8,
}
#[derive(Clone, Debug)]
pub struct GpioInterrupt {
    pub gpio: usize,
    pub function: usize,
    pub edge: u8,
    pub debounce_ms: usize,
}
#[derive(Clone, Copy, Debug)]
pub struct GpioEvent {
    pub pin: u16,
    pub level: bool,
    pub timestamp_us: u64,
}

pub(super) fn read(reader: &mut Reader<'_>, hardware: &mut Hardware) -> Result<()> {
    for _ in 0..reader.count(32, "peripheral resources")? {
        hardware.peripherals.push(Peripheral {
            kind: reader.u8()?,
            pin: reader.u16()?,
            channel: reader.u8()?,
            frequency: reader.u32()?,
            resolution: reader.u8()?,
            initial_duty: f64::from_le_bytes(reader.bytes(8)?.try_into().unwrap()),
            filter_ns: reader.u32()?,
            attenuation: reader.u8()?,
        });
    }
    for _ in 0..reader.count(64, "GPIO interrupt callbacks")? {
        hardware.interrupts.push(GpioInterrupt {
            gpio: reader.u16()?,
            function: reader.u16()?,
            edge: reader.u8()?,
            debounce_ms: reader.u16()?,
        });
    }
    Ok(())
}
pub(super) fn validate(hardware: &Hardware, functions: usize) -> Result<()> {
    let mut resources = BTreeSet::new();
    for p in &hardware.peripherals {
        if !p.initial_duty.is_finite() || !(0.0..=1.0).contains(&p.initial_duty) {
            return Err("invalid peripheral duty".into());
        }
        let valid = match p.kind {
            0 => {
                (1..=10).contains(&p.pin)
                    && p.channel as usize == p.pin - 1
                    && p.frequency == 0
                    && p.resolution == 12
                    && p.attenuation <= 3
                    && p.filter_ns == 0
                    && p.initial_duty == 0.0
            }
            1 => {
                p.channel < 4
                    && (1..=14).contains(&p.resolution)
                    && (1..=40_000).contains(&p.frequency)
                    && (p.frequency as u64) * (1u64 << p.resolution) <= 80_000_000
                    && (p.frequency as u64) * (1u64 << p.resolution) * 1023 >= 80_000_000
                    && p.filter_ns == 0
                    && p.attenuation == 0
            }
            2 => {
                p.channel < 4
                    && p.resolution == 1
                    && p.frequency == 0
                    && p.filter_ns <= 10_000
                    && p.attenuation == 0
                    && p.initial_duty == 0.0
            }
            3 => {
                p.channel < 2
                    && (50..=20_000).contains(&p.frequency)
                    && 1_000_000 % p.frequency == 0
                    && p.resolution == 0
                    && p.filter_ns == 0
                    && p.attenuation == 0
            }
            4 => {
                p.channel < 4
                    && p.frequency == 1_000_000
                    && p.resolution == 0
                    && p.filter_ns == 0
                    && p.attenuation == 0
                    && p.initial_duty == 0.0
            }
            _ => false,
        };
        if !valid {
            return Err(format!(
                "invalid peripheral resource configuration for kind {}",
                p.kind
            ));
        }
        if p.kind != 0 && !resources.insert((p.kind, p.channel)) {
            return Err("duplicate peripheral controller/channel".into());
        }
    }
    let mut inputs = BTreeSet::new();
    for interrupt in &hardware.interrupts {
        if hardware
            .gpios
            .get(interrupt.gpio)
            .is_none_or(|gpio| gpio.direction != 0)
            || interrupt.function >= functions
            || !(1..=3).contains(&interrupt.edge)
            || interrupt.debounce_ms > 60_000
            || !inputs.insert(interrupt.gpio)
        {
            return Err("invalid or duplicate GPIO interrupt callback".into());
        }
    }
    Ok(())
}
pub(super) fn kind_name(kind: u8) -> &'static str {
    ["adc", "ledc", "pcnt", "mcpwm", "rmt"][kind as usize]
}
pub(super) fn configuration_json(hardware: &Hardware, output: &mut String) {
    if !hardware.peripherals.is_empty() {
        output.push_str(",\"peripherals\":[");
        for (id, p) in hardware.peripherals.iter().enumerate() {
            if id > 0 {
                output.push(',');
            }
            let _ = write!(output, "{{\"id\":{id},\"kind\":\"{}\",\"pin\":{},\"channel\":{},\"frequency\":{},\"resolution\":{},\"initialDuty\":{},\"filterNs\":{},\"attenuation\":{}}}",kind_name(p.kind),p.pin,p.channel,p.frequency,p.resolution,p.initial_duty,p.filter_ns,p.attenuation);
        }
        output.push(']');
    }
    if !hardware.interrupts.is_empty() {
        output.push_str(",\"interrupts\":[");
        for (id, irq) in hardware.interrupts.iter().enumerate() {
            if id > 0 {
                output.push(',');
            }
            let _ = write!(
                output,
                "{{\"pin\":{},\"edge\":\"{}\",\"debounceMs\":{},\"function\":{}}}",
                hardware.gpios[irq.gpio].pin,
                ["", "rising", "falling", "both"][irq.edge as usize],
                irq.debounce_ms,
                irq.function
            );
        }
        output.push(']');
    }
}

#[derive(Debug)]
pub(super) struct Handle {
    resource: usize,
    kind: u8,
    pin: usize,
}
impl Handle {
    pub fn display(&self) -> String {
        format!("<{} GPIO {}>", kind_name(self.kind), self.pin)
    }
}
#[derive(Default)]
struct Status {
    raw: u16,
    duty: f64,
    count: i32,
    transmissions: u64,
    symbols: usize,
    duration_us: f64,
}
#[derive(Default)]
pub(super) struct State {
    resources: Vec<Peripheral>,
    handles: Vec<Rc<Handle>>,
    status: Vec<Status>,
    interrupts: Vec<GpioInterrupt>,
    interrupt_enabled: Vec<bool>,
    last_event: Vec<Option<u64>>,
    queue: VecDeque<(usize, usize, bool)>,
    pub event_level: Option<bool>,
    wires: Vec<(usize, usize)>,
    levels: Vec<Option<bool>>,
    defer_next: bool,
}
impl State {
    pub fn configure(hardware: &Hardware) -> Self {
        Self {
            resources: hardware.peripherals.clone(),
            handles: hardware
                .peripherals
                .iter()
                .enumerate()
                .map(|(resource, p)| {
                    Rc::new(Handle {
                        resource,
                        kind: p.kind,
                        pin: p.pin,
                    })
                })
                .collect(),
            status: hardware
                .peripherals
                .iter()
                .map(|p| Status {
                    duty: p.initial_duty,
                    ..Default::default()
                })
                .collect(),
            interrupts: hardware.interrupts.clone(),
            interrupt_enabled: vec![true; hardware.interrupts.len()],
            last_event: vec![None; hardware.interrupts.len()],
            levels: hardware
                .gpios
                .iter()
                .map(|gpio| Some(gpio.initial))
                .collect(),
            ..Default::default()
        }
    }
    pub fn physical_events(&mut self) {
        for irq in &self.interrupts {
            self.levels[irq.gpio] = None;
        }
    }
    pub fn interrupt_enabled(&self, gpio: usize) -> bool {
        self.interrupts
            .iter()
            .enumerate()
            .any(|(id, irq)| irq.gpio == gpio && self.interrupt_enabled[id])
    }
    pub fn remove_interrupt(&mut self, gpio: usize) {
        if let Some(id) = self.interrupts.iter().position(|irq| irq.gpio == gpio) {
            self.interrupt_enabled[id] = false;
            self.last_event[id] = None;
            self.queue
                .retain(|(queued_gpio, _, _)| *queued_gpio != gpio);
        }
    }
    pub fn enqueue(&mut self, gpio: usize, _old: bool, event: GpioEvent) -> Result<()> {
        let previous = self
            .levels
            .get_mut(gpio)
            .ok_or("invalid GPIO event resource")?;
        let old = previous.unwrap_or(!event.level);
        *previous = Some(event.level);
        if old == event.level {
            return Ok(());
        }
        if let Some((id, irq)) = self
            .interrupts
            .iter()
            .enumerate()
            .find(|(id, irq)| irq.gpio == gpio && self.interrupt_enabled[*id])
        {
            if irq.edge != 3 && irq.edge != if event.level { 1 } else { 2 } {
                return Ok(());
            }
            if self.last_event[id].is_some_and(|last| {
                event.timestamp_us.saturating_sub(last) < irq.debounce_ms as u64 * 1000
            }) {
                return Ok(());
            }
            if self.queue.len() >= MAX_GPIO_EVENTS {
                return Err("GPIO event queue exceeds 64 entries".into());
            }
            self.last_event[id] = Some(event.timestamp_us);
            self.queue.push_back((gpio, irq.function, event.level));
        }
        Ok(())
    }
    fn index(&self, value: &Value, kinds: &[u8]) -> Result<usize> {
        let Value::Peripheral(handle) = value else {
            return Err("native peripheral operation requires an opaque handle".into());
        };
        if !kinds.contains(&handle.kind)
            || self
                .handles
                .get(handle.resource)
                .is_none_or(|current| !Rc::ptr_eq(handle, current))
        {
            return Err("peripheral handle has wrong kind or is stale".into());
        }
        Ok(handle.resource)
    }
    pub fn pending(&self) -> bool {
        !self.queue.is_empty()
    }
    pub fn json(&self, output: &mut String) {
        output.push_str(",\"peripherals\":[");
        for (id, (p, s)) in self.resources.iter().zip(&self.status).enumerate() {
            if id > 0 {
                output.push(',');
            }
            let _ = write!(
                output,
                "{{\"id\":{id},\"kind\":\"{}\",\"pin\":{}",
                kind_name(p.kind),
                p.pin
            );
            match p.kind {
                0 => {
                    let _ = write!(output, ",\"raw\":{}", s.raw);
                }
                1 | 3 => {
                    let _ = write!(output, ",\"duty\":{}", s.duty);
                }
                2 => {
                    let _ = write!(output, ",\"count\":{}", s.count);
                }
                4 => {
                    let _ = write!(
                        output,
                        ",\"transmissions\":{},\"symbolCount\":{},\"durationUs\":{}",
                        s.transmissions, s.symbols, s.duration_us
                    );
                }
                _ => {}
            }
            output.push('}');
        }
        output.push_str("],\"wires\":[");
        for (id, (output_pin, input_pin)) in self.wires.iter().enumerate() {
            if id > 0 {
                output.push(',');
            }
            let _ = write!(output, "{{\"output\":{output_pin},\"input\":{input_pin}}}");
        }
        output.push(']');
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Operation {
    Handle,
    AdcRead,
    PwmSet,
    PwmRead,
    PcntRead,
    PcntClear,
    RmtTransmit,
    EventLevel,
}
impl Operation {
    pub fn name(self) -> &'static str {
        match self {
            Self::Handle => "uvm.peripheral.handle",
            Self::AdcRead => "uvm.adc.read",
            Self::PwmSet => "uvm.pwm.setDuty",
            Self::PwmRead => "uvm.pwm.readDuty",
            Self::PcntRead => "uvm.pcnt.read",
            Self::PcntClear => "uvm.pcnt.clear",
            Self::RmtTransmit => "uvm.rmt.transmit",
            Self::EventLevel => "uvm.gpio.eventLevel",
        }
    }
    pub fn arity(self) -> usize {
        match self {
            Self::EventLevel => 0,
            Self::PwmSet | Self::RmtTransmit => 2,
            _ => 1,
        }
    }
    pub fn lookup(name: &str, version: usize) -> Option<Self> {
        if version != 1 {
            return None;
        }
        [
            Self::Handle,
            Self::AdcRead,
            Self::PwmSet,
            Self::PwmRead,
            Self::PcntRead,
            Self::PcntClear,
            Self::RmtTransmit,
            Self::EventLevel,
        ]
        .into_iter()
        .find(|op| op.name() == name)
    }
}
pub(super) fn invoke(op: Operation, args: &[&Value], native: &mut NativeState) -> Result<Value> {
    if op == Operation::EventLevel {
        return native
            .peripherals
            .event_level
            .map(Value::Bool)
            .ok_or("GPIO event level is unavailable outside its callback".into());
    }
    if op == Operation::Handle {
        let n = args[0].number()?;
        if !n.is_finite() || n < 0.0 || n.fract() != 0.0 {
            return Err("invalid peripheral resource index".into());
        }
        return native
            .peripherals
            .handles
            .get(n as usize)
            .cloned()
            .map(Value::Peripheral)
            .ok_or("peripheral resource is unavailable".into());
    }
    let kinds: &[u8] = match op {
        Operation::AdcRead => &[0],
        Operation::PwmSet | Operation::PwmRead => &[1, 3],
        Operation::PcntRead | Operation::PcntClear => &[2],
        Operation::RmtTransmit => &[4],
        _ => unreachable!(),
    };
    let id = native.peripherals.index(args[0], kinds)?;
    match op {
        Operation::AdcRead => {
            if let Some(platform) = &native.platform {
                let raw = platform.borrow_mut().adc_read(id as u16)?;
                if raw > 4095 {
                    return Err("platform ADC sample exceeds 12 bits".into());
                }
                native.peripherals.status[id].raw = raw;
            }
            Ok(Value::Number(native.peripherals.status[id].raw.into()))
        }
        Operation::PwmSet => {
            let duty = args[1].number()?;
            if !duty.is_finite() || !(0.0..=1.0).contains(&duty) {
                return Err("PWM duty must be finite in 0..1".into());
            }
            if let Some(platform) = &native.platform {
                platform.borrow_mut().pwm_duty(id as u16, duty)?;
            }
            native.peripherals.status[id].duty = duty;
            Ok(Value::Null)
        }
        Operation::PwmRead => Ok(Value::Number(native.peripherals.status[id].duty)),
        Operation::PcntRead => {
            if let Some(platform) = &native.platform {
                native.peripherals.status[id].count = platform.borrow_mut().pcnt_read(id as u16)?;
            }
            Ok(Value::Number(native.peripherals.status[id].count.into()))
        }
        Operation::PcntClear => {
            if let Some(platform) = &native.platform {
                platform.borrow_mut().pcnt_clear(id as u16)?;
            }
            native.peripherals.status[id].count = 0;
            Ok(Value::Null)
        }
        Operation::RmtTransmit => {
            let data = super::buffers::bytes(args[1])?;
            let bytes = data.as_ref();
            let frequency = native.peripherals.resources[id].frequency;
            let (ticks, transitions) = validate_rmt(bytes)?;
            if ticks > frequency as u64 {
                return Err("RMT transmission exceeds one second".into());
            }
            if let Some(platform) = &native.platform {
                platform.borrow_mut().rmt_transmit(id as u16, bytes)?;
            } else {
                let pin = native.peripherals.resources[id].pin;
                for (_, input) in native
                    .peripherals
                    .wires
                    .iter()
                    .filter(|(output, _)| *output == pin)
                {
                    let target = native
                        .peripherals
                        .resources
                        .iter()
                        .position(|p| p.kind == 2 && p.pin == *input)
                        .unwrap();
                    let edge = native.peripherals.resources[target].resolution;
                    let mut stable = false;
                    let mut count = 0;
                    for (level, duration) in &transitions {
                        if (*duration as u64 * 1_000_000_000 / frequency as u64)
                            < native.peripherals.resources[target].filter_ns as u64
                        {
                            continue;
                        }
                        if *level != stable {
                            if edge == 3 || edge == if *level { 1 } else { 2 } {
                                count += 1;
                            }
                            stable = *level;
                        }
                    }
                    native.peripherals.status[target].count = native.peripherals.status[target]
                        .count
                        .checked_add(count as i32)
                        .filter(|count| *count < 32767)
                        .ok_or("PCNT count reached 32767; clear before overflow")?;
                }
            }
            let status = &mut native.peripherals.status[id];
            status.transmissions = status
                .transmissions
                .checked_add(1)
                .ok_or("RMT transmission counter overflow")?;
            status.symbols = bytes.len() / 4;
            status.duration_us = ticks as f64 * 1_000_000.0 / frequency as f64;
            Ok(Value::Null)
        }
        _ => unreachable!(),
    }
}
fn validate_rmt(bytes: &[u8]) -> Result<(u64, Vec<(bool, u32)>)> {
    if bytes.is_empty() || bytes.len() % 4 != 0 || bytes.len() > 1024 {
        return Err("RMT transmit requires 1..256 packed 32-bit symbols".into());
    }
    let mut ticks = 0u64;
    let mut transitions: Vec<(bool, u32)> = Vec::new();
    for symbol in bytes.chunks_exact(4) {
        let word = u32::from_le_bytes(symbol.try_into().unwrap());
        for half in [word & 0xffff, word >> 16] {
            let duration = half & 0x7fff;
            let level = half & 0x8000 != 0;
            if duration == 0 {
                return Err("RMT symbol durations must be 1..32767 ticks".into());
            }
            ticks += u64::from(duration);
            if let Some((last_level, last_duration)) = transitions
                .last_mut()
                .filter(|(last_level, _)| *last_level == level)
            {
                *last_duration += duration;
                let _ = last_level;
            } else {
                transitions.push((level, duration));
            }
        }
    }
    Ok((ticks, transitions))
}

impl Runtime {
    pub(super) fn poll_gpio(&mut self) -> bool {
        let physical = if let Some(platform) = &self.native.platform {
            platform.borrow_mut().poll_gpio_events()
        } else {
            Ok(Vec::new())
        };
        let events = match physical {
            Ok(events) if events.len() <= MAX_GPIO_EVENTS => events,
            Ok(_) => {
                self.platform_failure("GPIO event queue exceeds 64 entries".into(), "gpio");
                return true;
            }
            Err(error) => {
                self.platform_failure(error, "gpio");
                return true;
            }
        };
        for event in events {
            if let Some(gpio) = self
                .native
                .gpio_pins
                .iter()
                .position(|pin| *pin == event.pin)
            {
                let old = self.native.gpio_values[gpio];
                self.native.gpio_values[gpio] = event.level;
                if let Err(error) = self.native.peripherals.enqueue(gpio, old, event) {
                    self.platform_failure(error, "gpio");
                    return true;
                }
            }
        }
        if self.native.peripherals.pending() {
            if self.native.asynchronous.ready() && self.native.peripherals.defer_next {
                self.native.peripherals.defer_next = false;
                return false;
            }
            self.native.peripherals.defer_next = true;
            self.clear_command();
            self.deliver_gpio();
            true
        } else {
            self.native.peripherals.defer_next = false;
            false
        }
    }
    pub(super) fn deliver_gpio(&mut self) {
        // One callback per host turn prevents a noisy input starving timers/UI.
        if let Some((_, function, level)) = self.native.peripherals.queue.pop_front() {
            self.native.peripherals.event_level = Some(level);
            self.event(function, "gpio");
            self.native.peripherals.event_level = None;
        }
    }
    pub(super) fn peripheral_command(
        &mut self,
        verb: &str,
        pin: usize,
        value: Option<usize>,
    ) -> Result<()> {
        if self.platform.is_some() {
            return Err("physical peripherals must be driven by connected hardware".into());
        }
        if self.disposed || self.faulted {
            return Err("application is inactive; reset required".into());
        }
        let state = &mut self.native.peripherals;
        match (verb, value) {
            ("adc", Some(raw)) if raw <= 4095 => {
                let id = state
                    .resources
                    .iter()
                    .position(|p| p.kind == 0 && p.pin == pin)
                    .ok_or("pin is not a declared ADC input")?;
                state.status[id].raw = raw as u16;
            }
            ("pcnt", Some(count)) if (1..=10000).contains(&count) => {
                let id = state
                    .resources
                    .iter()
                    .position(|p| p.kind == 2 && p.pin == pin)
                    .ok_or("pin is not a declared PCNT input")?;
                match state.status[id]
                    .count
                    .checked_add(count as i32)
                    .filter(|count| *count < 32767)
                {
                    Some(value) => state.status[id].count = value,
                    None => {
                        self.platform_failure("PCNT count overflow".into(), "pcnt");
                    }
                }
            }
            ("wire", Some(input)) => {
                if !state.resources.iter().any(|p| p.kind == 4 && p.pin == pin)
                    || !state
                        .resources
                        .iter()
                        .any(|p| p.kind == 2 && p.pin == input)
                {
                    return Err(
                        "simulation wires require declared RMT output and PCNT input".into(),
                    );
                }
                state.wires.retain(|(output, _)| *output != pin);
                state.wires.push((pin, input));
            }
            ("unwire", None) => state.wires.retain(|(output, _)| *output != pin),
            _ => return Err("invalid peripheral command value".into()),
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hardware::Gpio;
    use crate::tests::{fixture, function, instruction};

    fn hardware() -> Hardware {
        Hardware {
            drives: Vec::new(),
            touch: None,
            touch_explicit: false,
            target: "desktop".into(),
            chip: "desktop".into(),
            revision: "1".into(),
            buses: Vec::new(),
            uarts: Vec::new(),
            display: None,
            gpios: vec![Gpio {
                pin: 6,
                direction: 0,
                initial: true,
                pull: 1,
            }],
            interrupts: vec![GpioInterrupt {
                gpio: 0,
                function: 1,
                edge: 3,
                debounce_ms: 0,
            }],
            peripherals: vec![
                Peripheral {
                    kind: 0,
                    pin: 1,
                    channel: 0,
                    frequency: 0,
                    resolution: 12,
                    initial_duty: 0.0,
                    filter_ns: 0,
                    attenuation: 3,
                },
                Peripheral {
                    kind: 1,
                    pin: 4,
                    channel: 0,
                    frequency: 1000,
                    resolution: 10,
                    initial_duty: 0.0,
                    filter_ns: 0,
                    attenuation: 0,
                },
                Peripheral {
                    kind: 2,
                    pin: 15,
                    channel: 0,
                    frequency: 0,
                    resolution: 1,
                    initial_duty: 0.0,
                    filter_ns: 1000,
                    attenuation: 0,
                },
                Peripheral {
                    kind: 3,
                    pin: 8,
                    channel: 0,
                    frequency: 20000,
                    resolution: 0,
                    initial_duty: 0.0,
                    filter_ns: 0,
                    attenuation: 0,
                },
                Peripheral {
                    kind: 4,
                    pin: 16,
                    channel: 0,
                    frequency: 1000000,
                    resolution: 0,
                    initial_duty: 0.0,
                    filter_ns: 0,
                    attenuation: 0,
                },
            ],
        }
    }
    fn application() -> crate::Package {
        let mut package = fixture();
        package.constants = vec![Value::Null];
        package.states.clear();
        package.widgets.clear();
        package.bindings.clear();
        package.events.clear();
        package.functions = vec![
            function(vec![instruction(0, 0, 0, 0), instruction(16, 0, 0, 0)], 1),
            function(
                vec![
                    instruction(35, 0, 0, 0),
                    instruction(18, 0, 0, 0),
                    instruction(0, 1, 0, 0),
                    instruction(16, 1, 0, 0),
                ],
                2,
            ),
        ];
        package.startup = Some(0);
        package.hardware = Some(hardware());
        package.native_imports = vec![crate::native::Import::Peripheral(Operation::EventLevel)];
        package
    }
    fn handle(native: &mut NativeState, index: usize) -> Value {
        invoke(Operation::Handle, &[&Value::Number(index as f64)], native).unwrap()
    }
    fn event(level: bool, time: u64) -> GpioEvent {
        GpioEvent {
            pin: 6,
            level,
            timestamp_us: time,
        }
    }
    fn symbols(segments: &[(bool, u16, bool, u16)]) -> Value {
        let bytes = segments
            .iter()
            .flat_map(|(a, da, b, db)| {
                ((u32::from(*da))
                    | (u32::from(*a) << 15)
                    | (u32::from(*db) << 16)
                    | (u32::from(*b) << 31))
                    .to_le_bytes()
            })
            .collect::<Vec<_>>();
        Value::Buffer(bytes.into())
    }
    #[test]
    fn descriptor_validation_rejects_conflicts_and_unsupported_channels() {
        let good = hardware();
        good.validate(0, 2).unwrap();
        let mut bad = good.clone();
        bad.peripherals[0].pin = 4;
        assert!(bad.validate(0, 2).is_err());
        let mut bad = good.clone();
        bad.peripherals[1].channel = 4;
        assert!(bad.validate(0, 2).is_err());
        let mut bad = good.clone();
        bad.peripherals[1].frequency = 1;
        assert!(bad.validate(0, 2).is_err());
        let mut bad = good.clone();
        bad.peripherals[3].initial_duty = f64::NAN;
        assert!(bad.validate(0, 2).is_err());
        let mut bad = good.clone();
        bad.interrupts[0].gpio = 1;
        assert!(bad.validate(0, 2).is_err());
        let mut bad = good.clone();
        bad.interrupts.push(bad.interrupts[0].clone());
        assert!(bad.validate(0, 2).is_err());
    }
    #[test]
    fn gpio_edges_filter_debounce_and_bound_pending_work() {
        let mut hardware = hardware();
        hardware.interrupts[0].edge = 1;
        hardware.interrupts[0].debounce_ms = 10;
        let mut state = State::configure(&hardware);
        state.enqueue(0, true, event(false, 0)).unwrap();
        state.enqueue(0, false, event(true, 100)).unwrap();
        state.enqueue(0, true, event(false, 200)).unwrap();
        state.enqueue(0, false, event(true, 300)).unwrap();
        state.enqueue(0, true, event(false, 20000)).unwrap();
        state.enqueue(0, false, event(true, 21000)).unwrap();
        assert_eq!(state.queue.len(), 2);
        hardware.interrupts[0].edge = 3;
        hardware.interrupts[0].debounce_ms = 0;
        let mut state = State::configure(&hardware);
        for n in 0..64 {
            state.enqueue(0, true, event(n % 2 != 0, n)).unwrap();
        }
        assert_eq!(state.queue.len(), 64);
        assert!(state.enqueue(0, true, event(false, 65)).is_err());
    }
    #[test]
    fn interrupt_removal_discards_only_that_pins_pending_callbacks() {
        let mut hardware = hardware();
        hardware.gpios.push(Gpio {
            pin: 7,
            direction: 0,
            initial: true,
            pull: 1,
        });
        hardware.interrupts.push(GpioInterrupt {
            gpio: 1,
            function: 2,
            edge: 3,
            debounce_ms: 0,
        });
        let mut state = State::configure(&hardware);
        state.enqueue(0, true, event(false, 1)).unwrap();
        state
            .enqueue(
                1,
                true,
                GpioEvent {
                    pin: 7,
                    level: false,
                    timestamp_us: 2,
                },
            )
            .unwrap();
        state.enqueue(0, false, event(true, 3)).unwrap();
        state.remove_interrupt(0);
        state.remove_interrupt(0);
        state.remove_interrupt(99);
        assert!(!state.interrupt_enabled(0));
        assert!(state.interrupt_enabled(1));
        assert_eq!(
            state.queue.iter().copied().collect::<Vec<_>>(),
            [(1, 2, false)]
        );
        assert_eq!(state.last_event[0], None);
        // Even stale observations or a noisy disconnected input cannot fill
        // the callback queue once its subscription has been removed.
        for time in 4..200 {
            state.enqueue(0, true, event(time % 2 == 0, time)).unwrap();
        }
        assert_eq!(state.queue.len(), 1);
        let reset = State::configure(&hardware);
        assert!(reset.interrupt_enabled(0) && reset.interrupt_enabled(1));
    }

    fn remove_irq(runtime: &mut Runtime, input: &Value) -> Result<Value> {
        crate::native::invoke(
            crate::native::Import::GpioRemoveInterrupt,
            &[input],
            &mut runtime.native,
            &runtime.package.assets,
        )
    }

    #[test]
    fn interrupt_native_removal_is_idempotent_and_reset_restores_subscription() {
        let mut runtime = Runtime::new(application(), 1000).unwrap();
        let input = Value::Gpio(runtime.native.gpio_handles[0].clone());
        assert!(runtime
            .command("gpio 6 0")
            .unwrap()
            .contains("\"logs\":[\"false\"]"));
        remove_irq(&mut runtime, &input).unwrap();
        remove_irq(&mut runtime, &input).unwrap();
        assert!(runtime.command("gpio 6 1").unwrap().contains("\"logs\":[]"));
        assert!(runtime.command("gpio 6 0").unwrap().contains("\"logs\":[]"));
        runtime.command("reset").unwrap();
        assert!(remove_irq(&mut runtime, &input)
            .unwrap_err()
            .contains("stale"));
        assert!(runtime
            .command("gpio 6 0")
            .unwrap()
            .contains("\"logs\":[\"false\"]"));
        assert!(remove_irq(&mut runtime, &Value::Number(6.0))
            .unwrap_err()
            .contains("opaque"));

        let mut output_package = application();
        let hardware = output_package.hardware.as_mut().unwrap();
        hardware.interrupts.clear();
        hardware.gpios[0].direction = 1;
        hardware.gpios[0].pull = 0;
        let mut output_runtime = Runtime::new(output_package, 1000).unwrap();
        let output = Value::Gpio(output_runtime.native.gpio_handles[0].clone());
        assert!(remove_irq(&mut output_runtime, &output)
            .unwrap_err()
            .contains("input handle"));
    }

    #[test]
    fn interrupt_removal_calls_physical_backend_once_and_keeps_other_pins_active() {
        use std::cell::RefCell;
        #[derive(Default)]
        struct Observations {
            removed: Vec<u16>,
            fail: bool,
        }
        struct Device(Rc<RefCell<Observations>>);
        impl crate::platform::PlatformHardware for Device {
            fn configure(&mut self, _: &Hardware) -> Result<()> {
                Ok(())
            }
            fn gpio_read(&mut self, _: u16) -> Result<bool> {
                Ok(true)
            }
            fn gpio_write(&mut self, _: u16, _: bool) -> Result<()> {
                Ok(())
            }
            fn serial_write(&mut self, _: u8, _: &[u8]) -> Result<()> {
                Ok(())
            }
            fn gpio_remove_interrupt(&mut self, pin: u16) -> Result<()> {
                let mut observed = self.0.borrow_mut();
                if observed.fail {
                    return Err("cannot remove interrupt".into());
                }
                observed.removed.push(pin);
                Ok(())
            }
            fn shutdown(&mut self) {}
        }
        let observed = Rc::new(RefCell::new(Observations::default()));
        let mut runtime = Runtime::new_platform(
            application(),
            1000,
            None,
            Box::new(Device(observed.clone())),
        )
        .unwrap();
        let input = Value::Gpio(runtime.native.gpio_handles[0].clone());
        observed.borrow_mut().fail = true;
        assert!(remove_irq(&mut runtime, &input).is_err());
        assert!(runtime.native.peripherals.interrupt_enabled(0));
        observed.borrow_mut().fail = false;
        remove_irq(&mut runtime, &input).unwrap();
        remove_irq(&mut runtime, &input).unwrap();
        assert_eq!(observed.borrow().removed, [6]);
        runtime.command("reset").unwrap();
        let input = Value::Gpio(runtime.native.gpio_handles[0].clone());
        remove_irq(&mut runtime, &input).unwrap();
        assert_eq!(observed.borrow().removed, [6, 6]);
    }
    #[test]
    fn physical_event_history_does_not_lose_first_or_repeated_selected_edges() {
        let mut hardware = hardware();
        hardware.interrupts[0].edge = 1;
        let mut state = State::configure(&hardware);
        state.physical_events();
        // Actual input was held low at mount although configured with pull-up.
        state.enqueue(0, true, event(true, 100)).unwrap();
        state.enqueue(0, true, event(false, 200)).unwrap();
        state.enqueue(0, true, event(true, 300)).unwrap();
        assert_eq!(
            state.queue.iter().copied().collect::<Vec<_>>(),
            vec![(0, 1, true), (0, 1, true)]
        );
    }
    #[test]
    fn opaque_handles_reject_wrong_kind_and_old_mount_and_duty_bounds() {
        let mut native = NativeState::default();
        native.peripherals = State::configure(&hardware());
        let adc = handle(&mut native, 0);
        let pwm = handle(&mut native, 1);
        assert!(invoke(Operation::PwmSet, &[&adc, &Value::Number(0.5)], &mut native).is_err());
        for value in [-1.0, 1.01, f64::NAN, f64::INFINITY] {
            assert!(invoke(
                Operation::PwmSet,
                &[&pwm, &Value::Number(value)],
                &mut native
            )
            .is_err());
        }
        invoke(
            Operation::PwmSet,
            &[&pwm, &Value::Number(0.25)],
            &mut native,
        )
        .unwrap();
        assert_eq!(
            invoke(Operation::PwmRead, &[&pwm], &mut native).unwrap(),
            Value::Number(0.25)
        );
        native.peripherals = State::configure(&hardware());
        assert!(invoke(Operation::PwmRead, &[&pwm], &mut native).is_err());
        assert!(invoke(Operation::EventLevel, &[], &mut native).is_err());
    }
    #[test]
    fn rmt_loopback_counts_filtered_edges_and_copies_no_unbounded_data() {
        let mut native = NativeState::default();
        native.peripherals = State::configure(&hardware());
        native.peripherals.wires.push((16, 15));
        let rmt = handle(&mut native, 4);
        let counter = handle(&mut native, 2);
        let pulses = symbols(&[(true, 500, false, 500); 8]);
        invoke(Operation::RmtTransmit, &[&rmt, &pulses], &mut native).unwrap();
        assert_eq!(
            invoke(Operation::PcntRead, &[&counter], &mut native).unwrap(),
            Value::Number(8.0)
        );
        assert_eq!(native.peripherals.status[4].duration_us, 8000.0);
        invoke(Operation::PcntClear, &[&counter], &mut native).unwrap();
        native.peripherals.resources[2].filter_ns = 5000;
        // Adjacent high portions merge into one 6us pulse; 1us low glitch is rejected.
        let pulses = symbols(&[
            (true, 3, true, 3),
            (false, 1, true, 10),
            (false, 10, false, 10),
        ]);
        invoke(Operation::RmtTransmit, &[&rmt, &pulses], &mut native).unwrap();
        assert_eq!(native.peripherals.status[2].count, 1);
        assert!(invoke(
            Operation::RmtTransmit,
            &[&rmt, &Value::Buffer(vec![0; 1028].into())],
            &mut native
        )
        .is_err());
        assert!(invoke(
            Operation::RmtTransmit,
            &[&rmt, &symbols(&[(true, 0, false, 1)])],
            &mut native
        )
        .is_err());
        assert!(invoke(
            Operation::RmtTransmit,
            &[&rmt, &symbols(&[(true, 32767, false, 32767); 16])],
            &mut native
        )
        .is_err());
    }
    #[test]
    fn simulated_commands_deliver_callbacks_and_reset_all_resources() {
        let mut runtime = Runtime::new(application(), 1000).unwrap();
        runtime.command("adc 1 2048");
        runtime.command("pcnt 15 5");
        runtime.command("wire 16 15");
        let changed = runtime.command("gpio 6 0").unwrap();
        assert!(changed.contains("\"logs\":[\"false\"]"));
        assert_eq!(runtime.native.peripherals.status[0].raw, 2048);
        assert_eq!(runtime.native.peripherals.status[2].count, 5);
        assert!(runtime.command("gpio 6 0").unwrap().contains("\"logs\":[]"));
        runtime.command("reset");
        assert_eq!(runtime.native.peripherals.status[0].raw, 0);
        assert_eq!(runtime.native.peripherals.status[2].count, 0);
        assert!(runtime.native.peripherals.wires.is_empty());
        assert!(runtime.native.peripherals.event_level.is_none());
        for _ in 0..3 {
            runtime.command("pcnt 15 10000");
        }
        runtime.command("pcnt 15 2767");
        assert!(runtime.is_faulted());
        assert!(runtime.native.peripherals.resources.is_empty());
        runtime.command("reset");
        assert!(!runtime.is_faulted());
    }
    #[test]
    fn aot_identity_includes_new_resource_and_interrupt_configuration() {
        let package = application();
        let original = package.aot_ir().fingerprint;
        let mut changed = application();
        changed.hardware.as_mut().unwrap().peripherals[1].frequency = 2000;
        assert_ne!(original, changed.aot_ir().fingerprint);
        let mut changed = application();
        changed.hardware.as_mut().unwrap().interrupts[0].edge = 1;
        assert_ne!(original, changed.aot_ir().fingerprint);
    }
}
