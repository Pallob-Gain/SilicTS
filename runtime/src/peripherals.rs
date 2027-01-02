// uVM bounded peripheral resources and deferred GPIO events. No project license selected.
use super::{hardware::Hardware, NativeState, Reader, Result, Runtime, Value};
use std::collections::{BTreeSet, VecDeque};
use std::fmt::Write;
use std::rc::Rc;

pub const MAX_GPIO_EVENTS: usize = 64;
// Leave two hardware-counter windows before i32 overflow for the driver's
// accumulator/watchpoint stop path. Counts are x4 edges, not whole cycles.
pub const ENCODER_COUNT_LIMIT: i32 = 2_147_418_112;
#[derive(Clone, Debug)]
pub struct Peripheral {
    pub kind: u8,
    pub pin: usize,
    pub pin_b: Option<usize>,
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

// Out of line so verify-firmware can tell a linked reader from a fixed_sections stub.
#[cfg_attr(target_os = "espidf", inline(never))]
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
            pin_b: Some(reader.u16()?).filter(|pin| *pin != 65535),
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
    let mut generators = 0;
    for p in &hardware.peripherals {
        if !p.initial_duty.is_finite() || !(0.0..=1.0).contains(&p.initial_duty) {
            return Err("invalid peripheral duty".into());
        }
        let valid = match p.kind {
            0 => {
                // The package cannot choose its own ADC channel assignment.
                adc1_channel(&hardware.chip, p.pin) == Some(p.channel)
                    && p.frequency == 0
                    && p.resolution == 12
                    && valid_adc_attenuation(&hardware.chip, p.attenuation)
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
            5 => {
                p.channel < 4
                    && p.frequency == 0
                    && p.resolution == 4
                    && p.filter_ns <= 10_000
                    && p.attenuation == 0
                    && p.initial_duty == 0.0
            }
            6 => {
                p.channel < 3
                    && (10..=25_000).contains(&p.frequency)
                    && 250_000 % p.frequency == 0
                    && p.resolution == 0
                    && p.filter_ns == 0
                    && p.attenuation == 0
                    && p.initial_duty == 0.0
            }
            _ => false,
        };
        if !valid || (p.kind >= 5) != p.pin_b.is_some() || p.pin_b == Some(p.pin) {
            return Err(format!(
                "invalid peripheral resource configuration for kind {}",
                p.kind
            ));
        }
        let controller = match p.kind {
            5 => 2,
            6 => 4,
            other => other,
        };
        if p.kind != 0 && !resources.insert((controller, p.channel)) {
            return Err("duplicate peripheral controller/channel".into());
        }
        if p.kind == 6 {
            generators += 1;
            if generators > 1 || !resources.insert((controller, p.channel + 1)) {
                return Err(
                    "encoder generator requires an exclusive RMT pair and sync manager".into(),
                );
            }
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
    [
        "adc",
        "ledc",
        "pcnt",
        "mcpwm",
        "rmt",
        "encoder",
        "encoder-generator",
    ][kind as usize]
}
pub(super) fn configuration_json(hardware: &Hardware, output: &mut String) {
    if !hardware.peripherals.is_empty() {
        output.push_str(",\"peripherals\":[");
        for (id, p) in hardware.peripherals.iter().enumerate() {
            if id > 0 {
                output.push(',');
            }
            let _ = write!(output, "{{\"id\":{id},\"kind\":\"{}\",\"pin\":{},\"channel\":{},\"frequency\":{},\"resolution\":{},\"initialDuty\":{},\"filterNs\":{},\"attenuation\":{}",kind_name(p.kind),p.pin,p.channel,p.frequency,p.resolution,p.initial_duty,p.filter_ns,p.attenuation);
            if let Some(pin) = p.pin_b {
                let _ = write!(output, ",\"pinB\":{pin}");
            }
            output.push('}');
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
    running: bool,
    direction: i32,
    last_us: u64,
    /// Quadrature phase of a simulated generator or encoder input.
    #[cfg(feature = "simulation")]
    phase: u8,
    overflow: bool,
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
    #[cfg(feature = "simulation")]
    wires: Vec<(usize, usize)>,
    levels: Vec<Option<bool>>,
    defer_next: bool,
    #[cfg(feature = "simulation")]
    encoder_notification_us: u64,
}
impl State {
    // A complete positive cycle is 00 -> 10 -> 11 -> 01 -> 00.
    // Aggregate edges instead of scheduling one host callback per pulse.
    #[cfg(feature = "simulation")]
    fn encoder_edges(&mut self, id: usize, edges: i64) {
        let status = &mut self.status[id];
        status.phase = (i64::from(status.phase) + edges.rem_euclid(4)).rem_euclid(4) as u8;
        if status.overflow {
            return;
        }
        let count = i64::from(status.count).saturating_add(edges);
        let limit = i64::from(ENCODER_COUNT_LIMIT);
        status.count = count.clamp(-limit, limit) as i32;
        status.overflow = count <= -limit || count >= limit;
    }
    #[cfg(feature = "simulation")]
    fn generator_edges(&mut self, id: usize, edges: i64) {
        let output = &self.resources[id];
        let a = output.pin;
        let b = output.pin_b.unwrap();
        self.status[id].phase =
            (i64::from(self.status[id].phase) + edges.rem_euclid(4)).rem_euclid(4) as u8;
        for target in 0..self.resources.len() {
            let input = &self.resources[target];
            if input.kind != 5 {
                continue;
            }
            let ia = input.pin;
            let ib = input.pin_b.unwrap();
            let sign = if self.wires.contains(&(a, ia)) && self.wires.contains(&(b, ib)) {
                1
            } else if self.wires.contains(&(a, ib)) && self.wires.contains(&(b, ia)) {
                -1
            } else {
                0
            };
            if sign != 0 {
                self.encoder_edges(target, edges * sign);
            }
        }
    }
    #[cfg(feature = "simulation")]
    fn advance_generators(&mut self, now_us: u64) -> bool {
        let mut changed = false;
        for id in 0..self.resources.len() {
            if self.resources[id].kind != 6 || !self.status[id].running {
                continue;
            }
            let quarter_us = 250_000 / self.resources[id].frequency as u64;
            let edges = now_us.saturating_sub(self.status[id].last_us) / quarter_us;
            if edges == 0 {
                continue;
            }
            self.status[id].last_us += edges * quarter_us;
            self.generator_edges(
                id,
                (edges.min(i64::MAX as u64) as i64) * i64::from(self.status[id].direction),
            );
            changed = true;
        }
        changed
    }
    #[cfg(not(feature = "simulation"))]
    fn generator_idle(&mut self, id: usize) {
        self.status[id].running = false;
    }
    #[cfg(feature = "simulation")]
    fn generator_idle(&mut self, id: usize) {
        // The physical stop disables A then B, each returning low. This can
        // add edges or undo a partial edge; it never promises a whole cycle.
        let edges = match self.status[id].phase {
            1 => -1,
            2 => 2,
            3 => 1,
            _ => 0,
        };
        self.generator_edges(id, edges);
        self.status[id].running = false;
    }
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
    pub fn gpio_mode_changed(&mut self, gpio: usize, level: bool) {
        if let Some(previous) = self.levels.get_mut(gpio) {
            *previous = Some(level);
        }
        self.queue
            .retain(|(queued_gpio, _, _)| *queued_gpio != gpio);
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
    pub fn running_generator(&self) -> bool {
        self.status.iter().any(|status| status.running)
    }
    /// Typed snapshot section: live status of each declared peripheral, with
    /// only the fields its kind reports, and the simulated loopback wires.
    pub fn snapshot(&self) -> (Vec<crate::protocol::Peripheral>, Vec<(u16, u16)>) {
        let peripherals = self
            .resources
            .iter()
            .zip(&self.status)
            .map(|(p, s)| {
                let mut status = crate::protocol::Peripheral {
                    kind: p.kind,
                    pin: p.pin as u16,
                    pin_b: p.pin_b.map(|pin| pin as u16),
                    ..Default::default()
                };
                match p.kind {
                    0 => status.raw = s.raw,
                    1 | 3 => status.duty = s.duty,
                    2 | 5 => {
                        status.count = s.count;
                        status.overflow = p.kind == 5 && s.overflow;
                    }
                    4 => {
                        status.transmissions = s.transmissions;
                        status.symbol_count = s.symbols as u32;
                        status.duration_us = s.duration_us;
                    }
                    6 => {
                        status.running = s.running;
                        status.direction = s.direction;
                        status.frequency = p.frequency as u32;
                        status.transmissions = s.transmissions;
                        status.duration_us = s.duration_us;
                    }
                    _ => {}
                }
                status
            })
            .collect();
        #[cfg(feature = "simulation")]
        let wires = self
            .wires
            .iter()
            .map(|&(output, input)| (output as u16, input as u16))
            .collect();
        #[cfg(not(feature = "simulation"))]
        let wires = Vec::new();
        (peripherals, wires)
    }
    #[cfg(test)]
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
            if let Some(pin) = p.pin_b {
                let _ = write!(output, ",\"pinB\":{pin}");
            }
            match p.kind {
                0 => {
                    let _ = write!(output, ",\"raw\":{}", s.raw);
                }
                1 | 3 => {
                    let _ = write!(output, ",\"duty\":{}", s.duty);
                }
                2 | 5 => {
                    let _ = write!(output, ",\"count\":{}", s.count);
                    if p.kind == 5 {
                        let _ = write!(output, ",\"overflow\":{}", s.overflow);
                    }
                }
                4 => {
                    let _ = write!(
                        output,
                        ",\"transmissions\":{},\"symbolCount\":{},\"durationUs\":{}",
                        s.transmissions, s.symbols, s.duration_us
                    );
                }
                6 => {
                    let _ = write!(output, ",\"running\":{},\"direction\":{},\"frequency\":{},\"transmissions\":{},\"durationUs\":{}",
                        s.running, s.direction, p.frequency, s.transmissions, s.duration_us);
                }
                _ => {}
            }
            output.push('}');
        }
        output.push_str("],\"wires\":[");
        // Loopback wires exist only in simulator builds.
        #[cfg(feature = "simulation")]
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
    EncoderGenerate,
    EncoderStart,
    EncoderStop,
}
impl Operation {
    pub const fn name(self) -> &'static str {
        match self {
            Self::Handle => "uvm.peripheral.handle",
            Self::AdcRead => "uvm.adc.read",
            Self::PwmSet => "uvm.pwm.setDuty",
            Self::PwmRead => "uvm.pwm.readDuty",
            Self::PcntRead => "uvm.pcnt.read",
            Self::PcntClear => "uvm.pcnt.clear",
            Self::RmtTransmit => "uvm.rmt.transmit",
            Self::EventLevel => "uvm.gpio.eventLevel",
            Self::EncoderGenerate => "uvm.encoder.generate",
            Self::EncoderStart => "uvm.encoder.start",
            Self::EncoderStop => "uvm.encoder.stop",
        }
    }
    pub fn arity(self) -> usize {
        match self {
            Self::EventLevel => 0,
            Self::EncoderGenerate => 3,
            Self::PwmSet | Self::RmtTransmit | Self::EncoderStart => 2,
            _ => 1,
        }
    }
    pub const fn lookup(name: &str, version: usize) -> Option<Self> {
        if version != 1 {
            return None;
        }
        let operations = [
            Self::Handle,
            Self::AdcRead,
            Self::PwmSet,
            Self::PwmRead,
            Self::PcntRead,
            Self::PcntClear,
            Self::RmtTransmit,
            Self::EventLevel,
            Self::EncoderGenerate,
            Self::EncoderStart,
            Self::EncoderStop,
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
        Operation::PcntRead | Operation::PcntClear => &[2, 5],
        Operation::RmtTransmit => &[4],
        Operation::EncoderGenerate | Operation::EncoderStart | Operation::EncoderStop => &[6],
        _ => unreachable!(),
    };
    let id = native.peripherals.index(args[0], kinds)?;
    #[cfg(feature = "simulation")]
    let now = if native.platform.is_none() {
        let now = native.monotonic_us()? as u64;
        native.peripherals.advance_generators(now);
        now
    } else {
        0
    };
    #[cfg(not(feature = "simulation"))]
    let now = 0;
    match op {
        Operation::AdcRead => {
            if let Some(platform) = &native.platform {
                let raw = platform.borrow_mut().adc_read(id as u16)?;
                if raw > 4095 {
                    return Err("platform ADC sample exceeds 12 bits".into());
                }
                native.peripherals.status[id].raw = raw;
            }
            Ok(Value::from(native.peripherals.status[id].raw))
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
        Operation::PwmRead => Ok(Value::from(native.peripherals.status[id].duty as f32)),
        Operation::PcntRead => {
            if let Some(platform) = &native.platform {
                let count = platform.borrow_mut().pcnt_read(id as u16)?;
                let valid = if native.peripherals.resources[id].kind == 5 {
                    count > -ENCODER_COUNT_LIMIT && count < ENCODER_COUNT_LIMIT
                } else {
                    (0..32767).contains(&count)
                };
                if !valid {
                    return Err("platform pulse counter exceeded its supported range".into());
                }
                native.peripherals.status[id].count = count;
            }
            if native.peripherals.status[id].overflow {
                return Err("encoder reached the signed PCNT limit; clear before reuse".into());
            }
            Ok(Value::from(native.peripherals.status[id].count))
        }
        Operation::PcntClear => {
            if let Some(platform) = &native.platform {
                platform.borrow_mut().pcnt_clear(id as u16)?;
            }
            native.peripherals.status[id].count = 0;
            native.peripherals.status[id].overflow = false;
            Ok(Value::Null)
        }
        Operation::EncoderStart | Operation::EncoderGenerate => {
            if native.peripherals.status[id].running {
                return Err("encoder generator is running; stop it first".into());
            }
            let direction = args[if op == Operation::EncoderGenerate {
                2
            } else {
                1
            }]
            .number()?;
            if direction != 1.0 && direction != -1.0 {
                return Err("encoder direction must be 1 or -1".into());
            }
            let frequency = native.peripherals.resources[id].frequency;
            if op == Operation::EncoderGenerate {
                let cycles = args[1].number()?;
                if !cycles.is_finite()
                    || cycles.fract() != 0.0
                    || !(1.0..=1023.0).contains(&cycles)
                    || cycles > frequency as f64
                {
                    return Err(
                        "encoder burst requires 1..1023 whole cycles and at most one second".into(),
                    );
                }
                if let Some(platform) = &native.platform {
                    platform.borrow_mut().encoder_generate(
                        id as u16,
                        cycles as u32,
                        direction as i32,
                    )?;
                } else {
                    #[cfg(feature = "simulation")]
                    native
                        .peripherals
                        .generator_edges(id, cycles as i64 * 4 * direction as i64);
                }
                let status = &mut native.peripherals.status[id];
                status.transmissions = status.transmissions.saturating_add(1);
                status.duration_us = cycles * 1_000_000.0 / frequency as f64;
            } else {
                if let Some(platform) = &native.platform {
                    platform
                        .borrow_mut()
                        .encoder_start(id as u16, direction as i32)?;
                }
                native.peripherals.status[id].running = true;
                native.peripherals.status[id].last_us = now;
            }
            native.peripherals.status[id].direction = direction as i32;
            Ok(Value::Null)
        }
        Operation::EncoderStop => {
            if let Some(platform) = &native.platform {
                platform.borrow_mut().encoder_stop(id as u16)?;
            }
            native.peripherals.generator_idle(id);
            Ok(Value::Null)
        }
        Operation::RmtTransmit => {
            let data = super::buffers::bytes(args[1])?;
            let bytes = data.as_ref();
            let frequency = native.peripherals.resources[id].frequency;
            #[cfg_attr(not(feature = "simulation"), allow(unused_variables))]
            let (ticks, transitions) = validate_rmt(bytes)?;
            if ticks > frequency as u64 {
                return Err("RMT transmission exceeds one second".into());
            }
            if let Some(platform) = &native.platform {
                platform.borrow_mut().rmt_transmit(id as u16, bytes)?;
            } else {
                #[cfg(feature = "simulation")]
                rmt_loopback(native, id, frequency, &transitions)?;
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

/// Count a simulated RMT transmission on the PCNT inputs wired to its pin.
#[cfg(feature = "simulation")]
fn rmt_loopback(
    native: &mut NativeState,
    id: usize,
    frequency: usize,
    transitions: &[(bool, u32)],
) -> Result<()> {
    let pin = native.peripherals.resources[id].pin;
    let peripherals = &mut native.peripherals;
    for (_, input) in peripherals.wires.iter().filter(|(output, _)| *output == pin) {
        let target = peripherals
            .resources
            .iter()
            .position(|p| p.kind == 2 && p.pin == *input)
            .unwrap();
        let edge = peripherals.resources[target].resolution;
        let mut stable = false;
        let mut count = 0;
        for (level, duration) in transitions {
            if (*duration as u64 * 1_000_000_000 / frequency as u64)
                < peripherals.resources[target].filter_ns as u64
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
        peripherals.status[target].count = peripherals.status[target]
            .count
            .checked_add(count as i32)
            .filter(|count| *count < 32767)
            .ok_or("PCNT count reached 32767; clear before overflow")?;
    }
    Ok(())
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
    /// Physical encoders count in hardware; only the simulator advances them.
    #[cfg(not(feature = "simulation"))]
    pub(super) fn poll_encoders(&mut self) -> bool {
        false
    }
    #[cfg(not(feature = "simulation"))]
    pub(super) fn simulated_generators(&self) -> bool {
        false
    }
    /// A simulated encoder generator advances with time, not with an event.
    #[cfg(feature = "simulation")]
    pub(super) fn simulated_generators(&self) -> bool {
        self.native.platform.is_none() && self.native.peripherals.running_generator()
    }
    #[cfg(feature = "simulation")]
    pub(super) fn poll_encoders(&mut self) -> bool {
        if self.disposed || self.faulted || self.native.platform.is_some() {
            return false;
        }
        match self.native.monotonic_us() {
            Ok(now) => {
                let now = now as u64;
                let state = &mut self.native.peripherals;
                let changed = state.advance_generators(now);
                // Counts are updated on every owner turn; inspector snapshots
                // are bounded to 50 Hz instead of one output per pulse.
                if changed && now.saturating_sub(state.encoder_notification_us) >= 20_000 {
                    state.encoder_notification_us = now;
                    true
                } else {
                    false
                }
            }
            Err(_) => false,
        }
    }
    #[cfg(feature = "simulation")]
    pub(super) fn encoder_input(&mut self, pin: usize, edges: i32) -> Result<()> {
        if self.platform.is_some() {
            return Err("physical encoders must be driven by connected hardware".into());
        }
        if self.disposed || self.faulted {
            return Err("application is inactive; reset required".into());
        }
        if edges == 0 || !(-10000..=10000).contains(&edges) {
            return Err("encoder injection requires -10000..-1 or 1..10000 signed x4 edges".into());
        }
        self.poll_encoders();
        let state = &mut self.native.peripherals;
        let id = state
            .resources
            .iter()
            .position(|p| p.kind == 5 && p.pin == pin)
            .ok_or("pin is not a declared encoder A input")?;
        state.encoder_edges(id, i64::from(edges));
        Ok(())
    }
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
                if self.native.gpio_modes[gpio].is_output() {
                    continue;
                }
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
    #[cfg(feature = "simulation")]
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
        self.poll_encoders();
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
                let pulse = state.resources.iter().any(|p| p.kind == 4 && p.pin == pin)
                    && state
                        .resources
                        .iter()
                        .any(|p| p.kind == 2 && p.pin == input);
                let quadrature = state
                    .resources
                    .iter()
                    .any(|p| p.kind == 6 && (p.pin == pin || p.pin_b == Some(pin)))
                    && state
                        .resources
                        .iter()
                        .any(|p| p.kind == 5 && (p.pin == input || p.pin_b == Some(input)));
                if !pulse && !quadrature {
                    return Err(
                        "simulation wires require matching RMT/PCNT or encoder output/input pins"
                            .into(),
                    );
                }
                state
                    .wires
                    .retain(|(output, destination)| *output != pin && *destination != input);
                state.wires.push((pin, input));
            }
            ("encoder-wire", Some(input)) => {
                let b = state
                    .resources
                    .iter()
                    .find(|p| p.kind == 6 && p.pin == pin)
                    .and_then(|p| p.pin_b)
                    .ok_or("pin is not an encoder generator A output")?;
                let ib = state
                    .resources
                    .iter()
                    .find(|p| p.kind == 5 && p.pin == input)
                    .and_then(|p| p.pin_b)
                    .ok_or("pin is not an encoder A input")?;
                state.wires.retain(|(output, destination)| {
                    *output != pin && *output != b && *destination != input && *destination != ib
                });
                state.wires.extend([(pin, input), (b, ib)]);
            }
            ("encoder-unwire", None) => {
                let b = state
                    .resources
                    .iter()
                    .find(|p| p.kind == 6 && p.pin == pin)
                    .and_then(|p| p.pin_b)
                    .ok_or("pin is not an encoder generator A output")?;
                state
                    .wires
                    .retain(|(output, _)| *output != pin && *output != b);
            }
            ("unwire", None) => state.wires.retain(|(output, _)| *output != pin),
            _ => return Err("invalid peripheral command value".into()),
        }
        Ok(())
    }
}

#[inline]
fn valid_adc_attenuation(chip: &str, attenuation: u8) -> bool {
    // Teensy has no ESP-style attenuation control. Only accept the package
    // marker for the SDK default, never a request to alter its input range.
    if cfg!(not(target_os = "espidf")) && chip == "imxrt1062" {
        return attenuation == 3;
    }
    attenuation <= 3
}

// Verify fixed ADC1 routes against ESP-IDF soc/adc_channel.h and PJRC analog.c.
// The additional targets use fixed AOT images, so those tables stay on the host.
pub(super) fn adc1_channel(chip: &str, pin: usize) -> Option<u8> {
    #[cfg(not(target_os = "espidf"))]
    match chip {
        "esp32" => {
            let channels = [36, 37, 38, 39, 32, 33, 34, 35];
            return channels.iter().position(|p| *p == pin).map(|n| n as u8);
        }
        // PJRC cores/teensy4/analog.c, ARDUINO_TEENSY41. Physical GPIOs
        // only: 0..13 are aliases in analogRead, and 26/27/38/39 use ADC2.
        "imxrt1062" => {
            return match pin {
                14..=25 => Some([7, 8, 12, 11, 6, 5, 15, 0, 13, 14, 1, 2][pin - 14]),
                40 => Some(9),
                41 => Some(10),
                _ => None,
            }
        }
        "esp32c2" | "esp32c3" if pin <= 4 => return Some(pin as u8),
        "esp32c5" if (1..=6).contains(&pin) => return Some((pin - 1) as u8),
        "esp32h2" if (1..=5).contains(&pin) => return Some((pin - 1) as u8),
        "esp32c6" if pin <= 6 => return Some(pin as u8),
        "esp32p4" if (16..=23).contains(&pin) => return Some((pin - 16) as u8),
        "esp32s2" | "esp32s3" | "desktop" => {}
        _ => return None,
    }
    #[cfg(target_os = "espidf")]
    let _ = chip;
    (1..=10).contains(&pin).then(|| (pin - 1) as u8)
}

// These tests drive peripherals through the simulator's injected inputs.
#[cfg(all(test, feature = "simulation"))]
mod tests {
    use super::*;
    use crate::hardware::Gpio;
    use crate::tests::{fixture, function, instruction};

    fn hardware() -> Hardware {
        Hardware {
            drives: Vec::new(),
            audio: None,
            board_policy: None,
            touch: None,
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
                    pin_b: None,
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
                    pin_b: None,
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
                    pin_b: None,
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
                    pin_b: None,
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
                    pin_b: None,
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

    #[test]
    fn teensy_adc1_requires_physical_pins_matching_channels_and_default_attenuation() {
        let mut hw = hardware();
        hw.chip = "imxrt1062".into();
        hw.peripherals.truncate(1);
        hw.interrupts.clear();
        hw.gpios.clear();
        let channels = [7, 8, 12, 11, 6, 5, 15, 0, 13, 14, 1, 2, 9, 10];
        for (pin, channel) in (14..=25).chain([40, 41]).zip(channels) {
            hw.peripherals[0].pin = pin;
            hw.peripherals[0].channel = channel;
            validate(&hw, 0).unwrap();
            hw.peripherals[0].channel ^= 1;
            assert!(validate(&hw, 0).is_err());
        }
        for pin in (0..14).chain(26..40).chain([42, usize::MAX]) {
            assert_eq!(adc1_channel(&hw.chip, pin), None);
        }
        hw.peripherals[0].channel = 10;
        for attenuation in [0, 1, 2, 4, 255] {
            hw.peripherals[0].attenuation = attenuation;
            assert!(validate(&hw, 0).is_err());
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
    fn encoder_hardware() -> Hardware {
        let mut hw = hardware();
        hw.peripherals[2].kind = 5;
        hw.peripherals[2].pin_b = Some(17);
        hw.peripherals[2].resolution = 4;
        hw.peripherals[4].kind = 6;
        hw.peripherals[4].pin_b = Some(18);
        hw.peripherals[4].frequency = 1000;
        hw
    }
    #[test]
    fn encoder_descriptor_claims_both_pins_and_shared_controllers() {
        let policy = crate::tests_package::board_policy(&hardware());
        let good = encoder_hardware();
        policy.validate(&good, 0, 2).unwrap();
        let mut bad = good.clone();
        bad.peripherals[2].pin_b = Some(4);
        assert!(policy.validate(&bad, 0, 2).is_err());
        let mut bad = good.clone();
        bad.peripherals[2].pin_b = None;
        assert!(policy.validate(&bad, 0, 2).is_err());
        let mut bad = good.clone();
        bad.peripherals.push(Peripheral {
            pin: 20,
            channel: 1,
            ..hardware().peripherals[4].clone()
        });
        assert!(
            policy.validate(&bad, 0, 2).is_err(),
            "second RMT pair slot is reserved"
        );
        let mut bad = good.clone();
        bad.peripherals.push(Peripheral {
            pin: 20,
            ..hardware().peripherals[2].clone()
        });
        assert!(
            policy.validate(&bad, 0, 2).is_err(),
            "ordinary PCNT shares the encoder unit pool"
        );
        let mut bad = good;
        bad.peripherals[4].frequency = 1234;
        assert!(policy.validate(&bad, 0, 2).is_err());
    }
    #[test]
    fn encoder_loopback_counts_signed_x4_edges_and_swapped_phases() {
        let mut state = State::configure(&encoder_hardware());
        state.wires = vec![(16, 15), (18, 17)];
        state.generator_edges(4, 40);
        assert_eq!(state.status[2].count, 40);
        state.generator_edges(4, -12);
        assert_eq!(state.status[2].count, 28);
        state.wires = vec![(16, 17), (18, 15)];
        state.generator_edges(4, 8);
        assert_eq!(state.status[2].count, 20);
        state.wires.pop();
        state.generator_edges(4, 8);
        assert_eq!(
            state.status[2].count, 20,
            "paired loopback requires both phases"
        );
    }
    #[test]
    fn continuous_encoder_uses_elapsed_time_and_preserves_fractional_quarters() {
        let mut state = State::configure(&encoder_hardware());
        state.wires = vec![(16, 15), (18, 17)];
        state.status[4].running = true;
        state.status[4].direction = 1;
        assert!(state.advance_generators(375));
        assert_eq!(state.status[2].count, 1);
        assert!(state.advance_generators(500));
        assert_eq!(state.status[2].count, 2);
        assert!(!state.advance_generators(501));
        state.status[4].running = false;
        assert!(!state.advance_generators(2000));
        assert_eq!(state.status[2].count, 2);
    }
    #[test]
    fn encoder_stop_returns_both_phases_low_before_restart() {
        for phase in 0..4 {
            let mut state = State::configure(&encoder_hardware());
            state.wires = vec![(16, 15), (18, 17)];
            state.generator_edges(4, phase);
            state.status[4].running = true;
            state.generator_idle(4);
            assert_eq!(state.status[4].phase, 0);
            assert!(!state.status[4].running);
            assert_eq!(state.status[2].count, if phase < 2 { 0 } else { 4 });
            let previous = state.status[2].count;
            state.generator_idle(4);
            assert_eq!(state.status[2].count, previous, "stop is idempotent");
            state.generator_edges(4, -4);
            assert_eq!(
                state.status[2].count,
                previous - 4,
                "reversed restart begins at 00"
            );
        }
    }
    #[test]
    fn encoder_accumulator_has_symmetric_bounds_without_wrapping() {
        let mut state = State::configure(&encoder_hardware());
        state.encoder_edges(2, 100_000);
        state.encoder_edges(2, -200_000);
        assert_eq!(state.status[2].count, -100_000);
        state.encoder_edges(2, -i64::from(ENCODER_COUNT_LIMIT));
        assert_eq!(state.status[2].count, -ENCODER_COUNT_LIMIT);
        assert!(state.status[2].overflow);
        state.encoder_edges(2, 1000);
        assert_eq!(
            state.status[2].count, -ENCODER_COUNT_LIMIT,
            "stopped at overflow until clear"
        );
    }
    #[test]
    fn encoder_native_boundaries_clear_and_reset_invalidate_handles() {
        let mut package = application();
        package.hardware = Some(encoder_hardware());
        let mut runtime = Runtime::new(package, 1000).unwrap();
        assert!(!runtime
            .command("encoder-wire 16 15")
            .unwrap()
            .contains("\"error\""));
        let generator = handle(&mut runtime.native, 4);
        let counter = handle(&mut runtime.native, 2);
        invoke(
            Operation::EncoderGenerate,
            &[&generator, &Value::Number(10.0), &Value::Number(-1.0)],
            &mut runtime.native,
        )
        .unwrap();
        assert_eq!(
            invoke(Operation::PcntRead, &[&counter], &mut runtime.native).unwrap(),
            Value::Number(-40.0)
        );
        invoke(Operation::PcntClear, &[&counter], &mut runtime.native).unwrap();
        for cycles in [0.0, -1.0, 1.5, 1001.0, 1024.0, f64::INFINITY, f64::NAN] {
            assert!(invoke(
                Operation::EncoderGenerate,
                &[&generator, &Value::Number(cycles), &Value::Number(1.0)],
                &mut runtime.native
            )
            .is_err());
        }
        for direction in [0.0, 2.0, f64::NAN] {
            assert!(invoke(
                Operation::EncoderStart,
                &[&generator, &Value::Number(direction)],
                &mut runtime.native
            )
            .is_err());
        }
        invoke(
            Operation::EncoderStart,
            &[&generator, &Value::Number(1.0)],
            &mut runtime.native,
        )
        .unwrap();
        assert!(runtime.has_pending_events());
        assert!(invoke(
            Operation::EncoderStart,
            &[&generator, &Value::Number(-1.0)],
            &mut runtime.native
        )
        .is_err());
        assert!(invoke(
            Operation::EncoderGenerate,
            &[&generator, &Value::Number(1.0), &Value::Number(1.0)],
            &mut runtime.native
        )
        .is_err());
        invoke(Operation::EncoderStop, &[&generator], &mut runtime.native).unwrap();
        invoke(Operation::EncoderStop, &[&generator], &mut runtime.native).unwrap();
        assert!(!runtime.has_pending_events());
        runtime
            .native
            .peripherals
            .encoder_edges(2, i64::from(ENCODER_COUNT_LIMIT));
        assert!(invoke(Operation::PcntRead, &[&counter], &mut runtime.native).is_err());
        invoke(Operation::PcntClear, &[&counter], &mut runtime.native).unwrap();
        assert_eq!(
            invoke(Operation::PcntRead, &[&counter], &mut runtime.native).unwrap(),
            Value::Number(0.0)
        );
        runtime.command("reset");
        assert!(runtime.native.peripherals.wires.is_empty());
        assert!(invoke(
            Operation::EncoderStart,
            &[&generator, &Value::Number(1.0)],
            &mut runtime.native
        )
        .is_err());
        runtime.command("dispose");
        assert!(runtime.native.peripherals.resources.is_empty());
    }
    #[test]
    fn encoder_native_dispatch_keeps_driver_state_on_failed_start() {
        use std::cell::RefCell;
        struct Device(Rc<RefCell<Vec<String>>>);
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
            fn encoder_generate(&mut self, id: u16, cycles: u32, direction: i32) -> Result<()> {
                self.0
                    .borrow_mut()
                    .push(format!("generate:{id}:{cycles}:{direction}"));
                Ok(())
            }
            fn encoder_start(&mut self, id: u16, direction: i32) -> Result<()> {
                self.0.borrow_mut().push(format!("start:{id}:{direction}"));
                if direction < 0 {
                    Err("driver start failed".into())
                } else {
                    Ok(())
                }
            }
            fn encoder_stop(&mut self, id: u16) -> Result<()> {
                self.0.borrow_mut().push(format!("stop:{id}"));
                Ok(())
            }
            fn pcnt_read(&mut self, id: u16) -> Result<i32> {
                self.0.borrow_mut().push(format!("read:{id}"));
                Ok(-50_000)
            }
            fn pcnt_clear(&mut self, id: u16) -> Result<()> {
                self.0.borrow_mut().push(format!("clear:{id}"));
                Ok(())
            }
            fn shutdown(&mut self) {
                self.0.borrow_mut().push("shutdown".into());
            }
        }
        let observed = Rc::new(RefCell::new(Vec::new()));
        let mut package = application();
        package.hardware = Some(encoder_hardware());
        let mut runtime =
            Runtime::new_platform(package, 1000, None, Box::new(Device(observed.clone()))).unwrap();
        let generator = handle(&mut runtime.native, 4);
        let counter = handle(&mut runtime.native, 2);
        invoke(
            Operation::EncoderGenerate,
            &[&generator, &Value::Number(5.0), &Value::Number(-1.0)],
            &mut runtime.native,
        )
        .unwrap();
        assert!(invoke(
            Operation::EncoderStart,
            &[&generator, &Value::Number(-1.0)],
            &mut runtime.native
        )
        .is_err());
        assert!(!runtime.native.peripherals.status[4].running);
        invoke(
            Operation::EncoderStart,
            &[&generator, &Value::Number(1.0)],
            &mut runtime.native,
        )
        .unwrap();
        invoke(Operation::EncoderStop, &[&generator], &mut runtime.native).unwrap();
        assert_eq!(
            invoke(Operation::PcntRead, &[&counter], &mut runtime.native).unwrap(),
            Value::Number(-50_000.0)
        );
        invoke(Operation::PcntClear, &[&counter], &mut runtime.native).unwrap();
        assert!(runtime
            .command("encoder 15 4")
            .unwrap()
            .contains("physical encoders"));
        assert_eq!(
            &observed.borrow()[..],
            [
                "generate:4:5:-1",
                "start:4:-1",
                "start:4:1",
                "stop:4",
                "read:2",
                "clear:2"
            ]
        );
        runtime.command("reset");
        assert!(observed.borrow().iter().any(|s| s == "shutdown"));
    }
    #[test]
    fn descriptor_validation_rejects_conflicts_and_unsupported_channels() {
        let policy = crate::tests_package::board_policy(&hardware());
        let good = hardware();
        policy.validate(&good, 0, 2).unwrap();
        let mut bad = good.clone();
        bad.peripherals[0].pin = 4;
        assert!(policy.validate(&bad, 0, 2).is_err());
        let mut bad = good.clone();
        bad.peripherals[1].channel = 4;
        assert!(policy.validate(&bad, 0, 2).is_err());
        let mut bad = good.clone();
        bad.peripherals[1].frequency = 1;
        assert!(policy.validate(&bad, 0, 2).is_err());
        let mut bad = good.clone();
        bad.peripherals[3].initial_duty = f64::NAN;
        assert!(policy.validate(&bad, 0, 2).is_err());
        let mut bad = good.clone();
        bad.interrupts[0].gpio = 1;
        assert!(policy.validate(&bad, 0, 2).is_err());
        let mut bad = good.clone();
        bad.interrupts.push(bad.interrupts[0].clone());
        assert!(policy.validate(&bad, 0, 2).is_err());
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
    fn machine_peripheral_results_use_declared_register_kinds() {
        let mut native = NativeState::default();
        native.peripherals = State::configure(&hardware());
        let adc = handle(&mut native, 0);
        let pwm = handle(&mut native, 1);
        let pcnt = handle(&mut native, 2);
        native.peripherals.status[0].raw = 4095;
        native.peripherals.status[1].duty = 0.25;
        native.peripherals.status[2].count = -40;
        for (op, handle, kind, expected) in [
            (Operation::AdcRead, adc, 3, 4095),
            (Operation::PwmRead, pwm, 9, u64::from(0.25f32.to_bits())),
            (Operation::PcntRead, pcnt, 6, u64::from((-40i32) as u32)),
        ] {
            let result = invoke(op, &[&handle], &mut native).unwrap();
            assert!(matches!(result, Value::Primitive(k, bits) if k == kind && bits.0 == expected));
        }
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
        let mut encoder = application();
        encoder.hardware = Some(encoder_hardware());
        let before = encoder.aot_ir().fingerprint;
        encoder.hardware.as_mut().unwrap().peripherals[2].pin_b = Some(19);
        assert_ne!(before, encoder.aot_ir().fingerprint);
        let mut changed = application();
        changed.hardware.as_mut().unwrap().interrupts[0].edge = 1;
        assert_ne!(original, changed.aot_ir().fingerprint);
    }
}
