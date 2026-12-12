// uVM Rust desktop simulator. Project license not yet selected.
// The VM executes bytecode; this native host renders snapshots and moves bytes.
use crate::{
    options::{self, Options},
    renderer::{InputEvent, Point, Renderer},
    serial::{self, SerialBridge, SerialConfig, MAX_TX_BYTES},
    session::Session,
    settings::{self, Preview},
    viewport::Zoom,
};
use gtk::{glib, prelude::*};
use serde_json::{json, Value};
use uvm_runtime::host_view::SimulatedInput;
use uvm_runtime::protocol::{Snapshot, WidgetRecord};
use std::{
    cell::{Cell, RefCell},
    collections::{BTreeMap, VecDeque},
    path::PathBuf,
    rc::Rc,
    sync::mpsc,
    thread::JoinHandle,
    time::{Duration, Instant},
};

#[path = "peripherals.rs"]
mod peripherals;

struct SerialRow {
    config: SerialConfig,
    pins: (u8, u8),
    // Editable UI text is a draft. Only this committed selection is used to
    // reserve ports, open transports, and restore them on application reset.
    committed_endpoint: String,
    endpoint: String,
    status: String,
    pending: Vec<u8>,
    bridge: Option<SerialBridge>,
    closed: bool,
}

impl SerialRow {
    fn close(&mut self) {
        if let Some(mut bridge) = self.bridge.take() {
            bridge.close();
        }
    }
    fn connect(&mut self) {
        self.close();
        self.closed = false;
        self.endpoint.clone_from(&self.committed_endpoint);
        match SerialBridge::open(self.config.clone(), &self.committed_endpoint) {
            Ok(bridge) => {
                self.status = bridge.snapshot().status;
                self.bridge = Some(bridge);
            }
            Err(error) => self.status = error,
        }
    }
    fn send(&mut self, data: &[u8]) {
        if self.closed {
            return;
        }
        if self.pending.len() + data.len() > MAX_TX_BYTES {
            self.close();
            self.pending.clear();
            self.closed = true;
            self.status = "UART pending output exceeded 65536 bytes; reset after setup".into();
            return;
        }
        self.pending.extend_from_slice(data);
        self.flush();
    }
    fn flush(&mut self) {
        let Some(bridge) = &self.bridge else {
            return;
        };
        let status = bridge.snapshot();
        if let Some(error) = status.error {
            self.status = error;
            self.close();
            return;
        }
        if status.ready && !self.pending.is_empty() {
            if let Err(error) = bridge.enqueue(&self.pending) {
                self.status = error;
                self.close();
            } else {
                self.pending.clear();
            }
        }
    }
}

fn commit_serial_selection(rows: &mut BTreeMap<u8, SerialRow>, port: u8) -> Result<(), String> {
    let row = rows.get(&port).ok_or("Unknown UART")?;
    let (_, candidate) = options::parse_serial(&format!("UART{port}={}", row.endpoint.trim()))?;
    let mut selections: BTreeMap<_, _> = rows
        .iter()
        .map(|(&id, row)| (id, row.committed_endpoint.clone()))
        .collect();
    selections.insert(port, candidate.clone());
    options::validate_serial(&selections)?;
    let row = rows.get_mut(&port).unwrap();
    row.committed_endpoint.clone_from(&candidate);
    row.endpoint = candidate;
    Ok(())
}

pub struct Simulator {
    options: Options,
    session: Session,
    renderer: Renderer,
    preview: Option<Preview>,
    settings_path: PathBuf,
    width: String,
    height: String,
    message: String,
    host_error: Option<String>,
    serial: BTreeMap<u8, SerialRow>,
    pairs: Vec<serial::VirtualComPair>,
    serial_cursor: u8,
    frames: usize,
    started: Instant,
    smoke_initial: Snapshot,
    smoke_phase: usize,
    smoke_action: String,
    focused_button: Option<usize>,
    pending_pointer: Option<InputEvent>,
    pending_native: VecDeque<InputEvent>,
    initialized: bool,
    discovery: Option<(
        mpsc::Receiver<Result<Vec<serial::VirtualComPair>, String>>,
        JoinHandle<()>,
    )>,
}

impl Simulator {
    fn new(
        options: Options,
        natives: &'static [uvm_runtime::native::Binding],
    ) -> Result<Self, String> {
        let mut session = Session::load_worker(
            &options.package,
            options.budget,
            options.audio.clone(),
            natives,
            options.unchecked_types,
        )?;
        let application = session.application.clone();
        let settings_path = settings::path_for(&options.package);
        let saved = match if options.smoke {
            Ok(None)
        } else {
            settings::load(&settings_path, &application)
        } {
            Ok(value) => value,
            Err(error) => {
                session.append_log("error", &error);
                None
            }
        };
        let preview = settings::resolve(
            &application,
            saved.as_ref(),
            options.hardware.as_deref(),
            options.display,
        )?;
        let mut renderer = Renderer::with_cache_budget(
            session.asset_descriptors(),
            options.asset_cache_mib as usize * 1024 * 1024,
        )?;
        session.install_fonts(&mut renderer)?;
        renderer.sync(&session.snapshot, session.scene)?;
        let descriptors = application["uarts"].as_array().cloned().unwrap_or_default();
        let mut rows = BTreeMap::new();
        for descriptor in &descriptors {
            let port = descriptor["port"].as_u64().ok_or("Invalid UART port")? as u8;
            let config = SerialConfig {
                port,
                baud_rate: descriptor["baudRate"]
                    .as_u64()
                    .ok_or("Missing UART baud rate")? as u32,
                data_bits: descriptor["dataBits"]
                    .as_u64()
                    .ok_or("Missing UART data bits")? as u8,
                parity: descriptor["parity"]
                    .as_str()
                    .ok_or("Missing UART parity")?
                    .into(),
                stop_bits: descriptor["stopBits"]
                    .as_u64()
                    .ok_or("Missing UART stop bits")? as u8,
            };
            rows.insert(
                port,
                SerialRow {
                    config,
                    pins: (
                        descriptor["pins"]["tx"]
                            .as_u64()
                            .ok_or("Missing UART TX pin")? as u8,
                        descriptor["pins"]["rx"]
                            .as_u64()
                            .ok_or("Missing UART RX pin")? as u8,
                    ),
                    committed_endpoint: options
                        .serial
                        .get(&port)
                        .cloned()
                        .unwrap_or_else(|| "auto".into()),
                    endpoint: options
                        .serial
                        .get(&port)
                        .cloned()
                        .unwrap_or_else(|| "auto".into()),
                    status: "Not connected".into(),
                    pending: Vec::new(),
                    bridge: None,
                    closed: false,
                },
            );
        }
        if options.serial.keys().any(|port| !rows.contains_key(port)) {
            return Err("Serial mapping refers to an undeclared UART".into());
        }
        options::validate_serial(&options.serial)?;
        let smoke_initial = session.snapshot.clone();
        let width = preview
            .as_ref()
            .map_or_else(String::new, |p| p.width.to_string());
        let height = preview
            .as_ref()
            .map_or_else(String::new, |p| p.height.to_string());
        let mut app = Self {
            options,
            session,
            renderer,
            preview,
            settings_path,
            width,
            height,
            message: String::new(),
            host_error: None,
            serial: rows,
            pairs: Vec::new(),
            serial_cursor: 0,
            frames: 0,
            started: Instant::now(),
            smoke_initial,
            smoke_phase: 0,
            smoke_action: String::new(),
            focused_button: None,
            pending_pointer: None,
            pending_native: VecDeque::new(),
            initialized: false,
            discovery: None,
        };
        if app.healthy() {
            for row in app.serial.values_mut() {
                row.connect();
            }
        }
        app.distribute_tx();
        Ok(app)
    }

    fn healthy(&self) -> bool {
        self.initialized
            && !self.session.is_faulted()
            && !self.session.is_disposed()
            && self.host_error.is_none()
    }

    fn stop_serial(&mut self) {
        for row in self.serial.values_mut() {
            row.close();
            row.pending.clear();
        }
    }

    fn distribute_tx(&mut self) {
        if !self.healthy() {
            self.stop_serial();
            self.session.take_serial_tx();
            return;
        }
        for (port, data) in self.session.take_serial_tx() {
            if let Some(row) = self.serial.get_mut(&port) {
                row.send(&data);
            }
        }
    }

    fn command(&mut self, command: &str) -> Result<(), String> {
        let reset = command == "reset";
        if matches!(command, "reset" | "dispose" | "stop") {
            self.pending_pointer = None;
            self.pending_native.clear();
            self.renderer.cancel_pointer();
        }
        if reset {
            self.stop_serial();
            self.renderer.clear();
            self.host_error = None;
        }
        self.session.command(command)?;
        Ok(())
    }

    fn poll_session(&mut self) {
        // Completion is serialized on the GTK thread. No application callback
        // can reenter a borrowed VM or touch GTK from the execution worker.
        for _ in 0..4 {
            let command = match self.session.poll() {
                Ok(Some(command)) => command,
                Ok(None) => break,
                Err(error) => {
                    self.message = error.clone();
                    self.session.append_log("error", &error);
                    self.host_error = Some(error);
                    self.stop_serial();
                    break;
                }
            };
            if !self.initialized || command == "startup" {
                self.initialized = true;
                self.smoke_initial = self.session.snapshot.clone();
            }
            if let Err(error) = self.completed(&command) {
                self.message = error.clone();
                self.session.append_log("error", &error);
            }
        }
    }

    fn completed(&mut self, command: &str) -> Result<(), String> {
        let healthy = self.healthy();
        let updated = self
            .renderer
            .sync(&self.session.snapshot, self.session.scene)
            .and_then(|()| {
            if let Some(preview) = &self.preview {
                self.renderer.apply_staged_canvas(preview.width, preview.height, healthy)?;
                self.session.acknowledge_canvases(&self.renderer)?;
            }
            Ok(())
        });
        if let Err(error) = updated {
            self.host_error = Some(error.clone());
            self.renderer.clear_textures();
            self.stop_serial();
            return Err(error);
        }
        if matches!(command, "startup" | "reset") && self.healthy() {
            for row in self.serial.values_mut() {
                row.connect();
            }
        }
        self.distribute_tx();
        Ok(())
    }

    fn submit(&mut self, command: &str) {
        if let Err(error) = self.command(command) {
            self.session.append_log("error", &error);
            self.message = error;
        }
    }

    /// Deliver a renderer event typed, as firmware delivers hardware input.
    fn submit_input(&mut self, event: InputEvent) {
        if let Err(error) = self.session.input(event) {
            self.session.append_log("error", &error);
            self.message = error;
        }
    }

    /// Apply a typed bench control (GPIO level, ADC, counters, loopbacks).
    pub(crate) fn submit_simulated(&mut self, input: SimulatedInput) {
        if let Err(error) = self.session.simulate(input) {
            self.session.append_log("error", &error);
            self.message = error;
        }
    }

    /// Whether a snapshot section differs from the smoke test's initial one.
    /// Style revisions are global counters, so widgets compare without them.
    fn smoke_changed(&self, key: &str) -> bool {
        let (now, initial) = (&self.session.snapshot, &self.smoke_initial);
        let widget = |widget: &WidgetRecord| WidgetRecord {
            style_revision: 0,
            ..widget.clone()
        };
        match key {
            "states" => now.states != initial.states,
            "widgets" => !now.widgets.iter().map(widget).eq(initial.widgets.iter().map(widget)),
            "gpio" => now.gpio != initial.gpio,
            "peripherals" => now.peripherals != initial.peripherals,
            "wires" => now.wires != initial.wires,
            "logs" => now.logs != initial.logs,
            "displayBrightness" => now.display_brightness != initial.display_brightness,
            _ => true,
        }
    }

    fn pointer_event(&mut self, event: Option<InputEvent>) {
        if self.renderer.uses_native_input() {
            if let Some(event) = event {
                self.enqueue_native(event);
            }
            while let Some(event) = self.renderer.poll_native_event() {
                self.enqueue_native(event);
            }
            self.flush_pointer();
            return;
        }
        let Some(event) = event else {
            return;
        };
        if !self.healthy() {
            return;
        }
        if let InputEvent::Change { .. } = event {
            // One pending value bounds rapid pointer motion while the VM runs.
            self.pending_pointer = Some(event);
            self.flush_pointer();
        } else if !self.session.is_busy() {
            if let InputEvent::Click(id) = &event {
                self.focused_button = Some(*id);
            }
            self.submit_input(event);
        }
    }

    fn enqueue_native(&mut self, event: InputEvent) {
        if !self.healthy() {
            return;
        }
        // Owned values only; coalesce the latest observation of one control.
        if let (Some(InputEvent::Native { widget: old, .. }), InputEvent::Native { widget, .. }) =
            (self.pending_native.back(), &event)
        {
            if old == widget {
                self.pending_native.pop_back();
            }
        }
        if let (Some(InputEvent::Change { widget: old, .. }), InputEvent::Change { widget, .. }) =
            (self.pending_native.back(), &event)
        {
            if old == widget {
                self.pending_native.pop_back();
            }
        }
        if self.pending_native.len() < 32 {
            self.pending_native.push_back(event);
        }
    }

    fn flush_pointer(&mut self) {
        // Drain each UI tick, including observations queued while the worker
        // is busy. The bounded queue preserves button click ordering.
        while let Some(event) = self.renderer.poll_native_event() {
            self.enqueue_native(event);
        }
        if !self.healthy() {
            self.pending_pointer = None;
            self.pending_native.clear();
            self.renderer.cancel_pointer();
        } else if !self.session.is_busy() {
            if let Some(event) = self.pending_native.pop_front() {
                self.submit_input(event);
                return;
            }
            if let Some(event) = self.pending_pointer.take() {
                if let InputEvent::Change { widget, .. } = &event {
                    if !self.renderer.visible_sliders().contains(widget) {
                        return;
                    }
                }
                self.submit_input(event);
            }
        }
    }

    fn tick_serial(&mut self) {
        if !self.healthy() {
            self.stop_serial();
            return;
        }
        for row in self.serial.values_mut() {
            row.flush();
        }
        if self.session.is_busy() {
            return;
        }
        // One bounded chunk per UI frame, rotating across UARTs.
        for offset in 0..3 {
            let port = (self.serial_cursor + offset) % 3;
            if let Some(bridge) = self.serial.get(&port).and_then(|row| row.bridge.as_ref()) {
                let bytes = bridge.take_input();
                if !bytes.is_empty() {
                    self.serial_cursor = (port + 1) % 3;
                    if let Err(error) = self.session.serial(port as usize, bytes) {
                        self.session.append_log("error", &error);
                        self.message = error;
                    }
                    break;
                }
            }
        }
    }

    fn update_preview(&mut self, width: u32, height: u32) {
        if let Some(preview) = &mut self.preview {
            preview.width = width;
            preview.height = height;
            preview.source = "session preview".into();
            self.width = width.to_string();
            self.height = height.to_string();
        }
    }

    fn start_discovery(&mut self) {
        if self.discovery.is_some() {
            return;
        }
        self.message = "Checking installed virtual COM pairs...".into();
        let (send, receive) = mpsc::channel();
        let worker = std::thread::spawn(move || {
            let _ = send.send(serial::discover_pairs());
        });
        self.discovery = Some((receive, worker));
    }

    fn poll_discovery(&mut self) {
        let outcome = self
            .discovery
            .as_ref()
            .and_then(|(receiver, _)| match receiver.try_recv() {
                Ok(result) => Some(result),
                Err(mpsc::TryRecvError::Disconnected) => {
                    Some(Err("COM pair discovery stopped".into()))
                }
                Err(mpsc::TryRecvError::Empty) => None,
            });
        if let Some(result) = outcome {
            if let Some((_, worker)) = self.discovery.take() {
                let _ = worker.join();
            }
            match result {
                Ok(pairs) => {
                    self.message = format!("{} verified virtual COM pairs found", pairs.len());
                    self.pairs = pairs;
                }
                Err(error) => self.message = error,
            }
        }
    }

    fn paint(&mut self, context: &gtk::cairo::Context, size: [f64; 2]) {
        let Some(preview) = self.preview.clone() else {
            return;
        };
        if self.host_error.is_some() {
            return;
        }
        let healthy = self.healthy();
        if let Err(error) = self
            .renderer
            .paint(
                context,
                size,
                preview.width,
                preview.height,
                healthy,
                self.session.snapshot.display_brightness.unwrap_or(100.0),
                |id| self.session.load_asset(id),
            )
            .and_then(|()| self.session.acknowledge_canvases(&self.renderer))
        {
            self.host_error = Some(error.clone());
            self.message = error.clone();
            self.session.append_log("error", &error);
            self.renderer.clear_textures();
            self.stop_serial();
        }
    }

    fn shutdown(&mut self) {
        self.stop_serial();
        self.renderer.clear();
        self.session.close();
        if let Some((_, worker)) = self.discovery.take() {
            let _ = worker.join();
        }
    }

    fn smoke_step(&mut self) -> Result<Option<Value>, String> {
        if self.session.is_busy() || !self.initialized {
            return Ok(None);
        }
        if !self.healthy() {
            if let Some(error) = &self.host_error {
                return Err(error.clone());
            }
            return Err(format!(
                "Smoke application is not healthy: {}",
                self.session.failure_text()
            ));
        }
        if self.smoke_phase == 0 {
            let declarations = self.session.application["peripherals"].as_array();
            if ["encoder", "encoder-generator"].iter().all(|kind| {
                declarations.is_some_and(|items| items.iter().any(|p| p["kind"] == *kind))
            }) && self.session.snapshot.gpio.iter().any(|gpio| gpio.is_input())
            {
                self.smoke_action = "encoders".into();
                self.smoke_phase = 1;
                return Ok(None);
            }
            if ["adc", "pcnt", "rmt"].iter().all(|kind| {
                declarations.is_some_and(|items| items.iter().any(|p| p["kind"] == *kind))
            }) && self.session.snapshot.gpio.iter().any(|gpio| gpio.is_input())
            {
                self.smoke_action = "peripherals".into();
                self.smoke_phase = 1;
                return Ok(None);
            }
            if !self.serial.is_empty() {
                let mut ready = true;
                for row in self.serial.values() {
                    let bridge = row
                        .bridge
                        .as_ref()
                        .ok_or_else(|| format!("UART endpoint setup required: {}", row.status))?;
                    let status = bridge.snapshot();
                    if let Some(error) = status.error {
                        return Err(error);
                    }
                    ready &= status.ready;
                }
                if !ready {
                    return Ok(None);
                }
            }
            if !self.renderer.visible_sliders().is_empty() {
                self.smoke_action = "slider".into();
            } else if !self.renderer.visible_buttons().is_empty() {
                self.smoke_action = "button".into();
            } else if let Some((&port, _)) = self.serial.first_key_value() {
                self.session.serial(port as usize, vec![0x75, 0x56, 0x4d, 0x00, 0xff])?;
                self.smoke_action = "serial".into();
            } else if self.session.snapshot.gpio.iter().any(|gpio| gpio.is_input()) {
                self.smoke_action = "gpio".into();
            } else {
                self.smoke_action = "mount".into();
            }
            self.smoke_phase = 1;
            return Ok(None);
        }
        if self.smoke_action == "encoders" {
            let count = self
                .session
                .snapshot
                .peripherals
                .iter()
                .find(|p| p.kind == 5)
                .ok_or("Missing encoder input")?
                .count;
            match self.smoke_phase {
                1 if count != 4 => return Err("GTK signed encoder input was not applied".into()),
                2 if self.session.snapshot.wires.len() != 2 =>
                {
                    return Err("GTK paired encoder loopback was not connected".into());
                }
                3 if count != 24 => {
                    return Err("Forward/reverse RMT bursts did not reach the encoder".into());
                }
                4 => {
                    for key in ["states", "widgets", "gpio", "peripherals", "wires"] {
                        if self.smoke_changed(key) {
                            return Err(format!("GTK reset did not restore {key}"));
                        }
                    }
                    return Ok(Some(
                        json!({"ok":true,"host":"rust-gtk4","renderer":"lvgl-9.2.2","action":"encoders","resetVerified":true,"gtkSignalsVerified":true,"encoderControlsVerified":true,"logicalDisplay":null}),
                    ));
                }
                _ => {}
            }
            self.smoke_phase += 1;
            return Ok(None);
        }
        if self.smoke_action == "peripherals" {
            let values = self.session.snapshot.peripherals.clone();
            let find = |kind: &str| {
                values
                    .iter()
                    .find(|p| uvm_runtime::protocol::PERIPHERAL_KINDS[p.kind as usize] == kind)
                    .ok_or_else(|| format!("Missing {kind} snapshot"))
            };
            match self.smoke_phase {
                1 if find("adc")?.raw != 2048 => {
                    return Err("GTK ADC input was not applied".into());
                }
                2 if find("pcnt")?.count != 5 => {
                    return Err("GTK pulse injection was not applied".into());
                }
                3 if self.session.snapshot.wires.is_empty() =>
                {
                    return Err("GTK RMT loopback was not connected".into());
                }
                4 => {
                    if find("rmt")?.transmissions == 0 {
                        return Ok(None);
                    }
                    if find("pcnt")?.count <= 0 {
                        return Err("RMT loopback did not reach the pulse counter".into());
                    }
                }
                5 => {
                    for key in ["states", "widgets", "gpio", "peripherals", "wires"] {
                        if self.smoke_changed(key) {
                            return Err(format!("GTK reset did not restore {key}"));
                        }
                    }
                    return Ok(Some(
                        json!({"ok":true,"host":"rust-gtk4","renderer":"lvgl-9.2.2","action":"peripherals","resetVerified":true,"gtkSignalsVerified":true,"peripheralControlsVerified":true,"logicalDisplay":null}),
                    ));
                }
                _ => {}
            }
            self.smoke_phase += 1;
            return Ok(None);
        }
        if self.smoke_action == "slider" {
            let id = *self
                .renderer
                .visible_sliders()
                .first()
                .ok_or("Smoke slider disappeared")?;
            if self.smoke_phase <= 4 {
                let expected = [0, 100, 50, 0][self.smoke_phase - 1];
                let value = self.session.snapshot.widgets.get(id).and_then(|w| w.progress).map(|p| p.1);
                if value != Some(f64::from(expected)) {
                    return Err(format!(
                        "GTK slider phase {} did not apply value {expected}",
                        self.smoke_phase
                    ));
                }
                self.smoke_phase += 1;
                return Ok(None);
            }
            for key in ["states", "widgets", "gpio", "displayBrightness"] {
                if self.smoke_changed(key) {
                    return Err(format!("GTK slider reset did not restore {key}"));
                }
            }
            return Ok(Some(
                json!({"ok":true,"host":"rust-gtk4","renderer":"lvgl-9.2.2",
                "action":"slider","resetVerified":true,"gtkSignalsVerified":true,"dragAcrossFramesVerified":true,
                "logicalDisplay":self.preview.as_ref().map(|p|[p.width,p.height])}),
            ));
        }
        if self.smoke_phase == 1 {
            if self.smoke_action == "serial" {
                let port = *self.serial.first_key_value().unwrap().0;
                let echoed = self.session.snapshot.serial.iter().any(|serial| {
                    serial.port == port && serial.tx == [0x75, 0x56, 0x4d, 0x00, 0xff]
                });
                if !echoed {
                    return Err("Smoke serial callback did not echo binary bytes".into());
                }
            }
            if self.smoke_action == "button"
                && !self.smoke_changed("widgets")
                && !self.smoke_changed("states")
                && !self.smoke_changed("logs")
            {
                return Err("GTK button signal did not change VM state, widgets, or logs".into());
            }
            if self.smoke_action == "gpio"
                && !self.smoke_changed("gpio")
            {
                return Err("GTK GPIO button signal was not acknowledged".into());
            }
            self.smoke_phase = 2;
            return Ok(None);
        }
        for key in ["states", "widgets", "gpio"] {
            if self.smoke_changed(key) {
                return Err(format!("GTK reset button did not restore initial {key}"));
            }
        }
        let mut kinds = Vec::new();
        for row in self.serial.values() {
            let bridge = row
                .bridge
                .as_ref()
                .ok_or_else(|| format!("Reset could not reopen UART: {}", row.status))?;
            let status = bridge.snapshot();
            if let Some(error) = status.error {
                return Err(error);
            }
            if !status.ready {
                return Ok(None);
            }
            kinds.push(bridge.kind().to_owned());
        }
        Ok(Some(
            json!({"ok":true,"host":"rust-gtk4","renderer":"lvgl-9.2.2","action":self.smoke_action,"resetVerified":true,"gtkSignalsVerified":true,"callbackEchoVerified":self.smoke_action=="serial","transport":kinds.first(),"textures":self.renderer.texture_count(),"assetResidentBytes":self.renderer.resident_bytes(),"assetCacheBytes":self.renderer.cache_budget(),"assetMetadataCount":self.renderer.asset_count(),"logicalDisplay":self.preview.as_ref().map(|p|[p.width,p.height])}),
        ))
    }
}

impl Drop for Simulator {
    fn drop(&mut self) {
        self.stop_serial();
        if let Some((_, worker)) = self.discovery.take() {
            let _ = worker.join();
        }
    }
}

// GTK objects live only in this main-thread shell. The controller above owns no
// GTK widgets, so signal closures cannot form widget/controller reference cycles.
type Model = Rc<RefCell<Simulator>>;

struct PinWidget {
    pin: u64,
    input: Cell<bool>,
    button: gtk::Button,
    state: gtk::Label,
    mode: gtk::Label,
    hint: gtk::Label,
}
struct SerialWidget {
    port: u8,
    entry: gtk::Entry,
    pairs: gtk::ComboBoxText,
    connect: gtk::Button,
    close: gtk::Button,
    status: gtk::Label,
}
struct Widgets {
    area: gtk::DrawingArea,
    draws: Rc<Cell<usize>>,
    drag: gtk::GestureDrag,
    reset: gtk::Button,
    stop: gtk::Button,
    rotate: gtk::Button,
    status: gtk::Label,
    message: gtk::Label,
    preview_info: gtk::Label,
    width: gtk::Entry,
    height: gtk::Entry,
    hardware: gtk::ComboBoxText,
    preset: gtk::ComboBoxText,
    zoom: gtk::ComboBoxText,
    runtime: gtk::Label,
    pins: Vec<PinWidget>,
    peripherals: peripherals::Panel,
    serial: Vec<SerialWidget>,
    discover: gtk::Button,
    console: gtk::TextView,
    error_tag: gtk::TextTag,
    console_cache: RefCell<Vec<crate::session::LogEntry>>,
    pair_cache: RefCell<Vec<String>>,
}

fn label(text: &str) -> gtk::Label {
    gtk::Label::builder().label(text).xalign(0.0).build()
}
fn note(text: &str) -> gtk::Label {
    let label = label(text);
    label.set_wrap(true);
    label.add_css_class("muted");
    label
}
fn padded_box() -> gtk::Box {
    let content = gtk::Box::new(gtk::Orientation::Vertical, 10);
    content.set_margin_top(12);
    content.set_margin_bottom(12);
    content.set_margin_start(12);
    content.set_margin_end(12);
    content
}
fn scroll(child: &impl IsA<gtk::Widget>) -> gtk::ScrolledWindow {
    gtk::ScrolledWindow::builder()
        .hscrollbar_policy(gtk::PolicyType::Never)
        .vscrollbar_policy(gtk::PolicyType::Automatic)
        .vexpand(true)
        .child(child)
        .build()
}

// The floating-point property is available on GTK >= 4.12. Query it dynamically
// to retain GTK 4.8 compatibility; older backends expose integer scale factors.
fn device_scale(widget: &impl IsA<gtk::Widget>) -> f64 {
    widget
        .native()
        .and_then(|native| native.surface())
        .map_or_else(
            || f64::from(widget.scale_factor()),
            |surface| {
                if surface.find_property("scale").is_some() {
                    surface.property::<f64>("scale")
                } else {
                    f64::from(surface.scale_factor())
                }
            },
        )
}
fn button_action(button: &gtk::Button, model: &Model, action: impl Fn(&mut Simulator) + 'static) {
    let model = model.clone();
    button.connect_clicked(move |_| action(&mut model.borrow_mut()));
}

fn wiring_summary(application: &Value) -> String {
    if !application.is_object() {
        return "Legacy package: no compiled hardware declarations.".into();
    }
    let mut text = format!(
        "Target: {}\nChip: {} - revision {}\n\nCompiled wiring\nSPI/I2C transactions are not simulated.\n",
        application["target"].as_str().unwrap_or("unknown"),
        application["chip"].as_str().unwrap_or("unknown"),
        application["revision"].as_str().unwrap_or("unknown")
    );
    for section in ["buses", "display", "touch", "peripherals", "interrupts"] {
        text.push_str(&format!(
            "\n{}\n{}\n",
            section,
            serde_json::to_string_pretty(&application[section]).unwrap_or_default()
        ));
    }
    text
}

fn install_style() {
    if let Some(settings) = gtk::Settings::default() {
        settings.set_gtk_application_prefer_dark_theme(true);
    }
    let provider = gtk::CssProvider::new();
    provider.load_from_data(r#"
        window.uvm-host { background: #111820; color: #e4eef5; }
        .uvm-host .logo { font-weight: 800; font-size: 27px; }
        .uvm-host .accent { color: #64d6b1; font-size: 12px; font-weight: 700; }
        .uvm-host .muted { color: #95aabc; font-size: 12px; }
        .uvm-host .error { color: #ff9292; }
        .uvm-host .message { color: #f3c774; }
        .uvm-host .monospace { font-family: monospace; font-size: 12px; }
        .uvm-host button { border-radius: 5px; }
        .uvm-host button.pin-high { background: #64d6b1; color: #10231e; font-size: 21px; font-weight: 700; }
        .uvm-host button.pin-low { background: #3d5061; color: #e4eef5; font-size: 21px; font-weight: 700; }
        .uvm-host button.pin-off { background: #303840; color: #9aa4ad; font-size: 21px; }
        .uvm-host textview text { background: #0c1219; color: #d3e2ec; }
        .uvm-host drawingarea { background: #0b1017; }
        .uvm-host notebook { background: #17212c; }
    "#);
    if let Some(display) = gtk::gdk::Display::default() {
        gtk::style_context_add_provider_for_display(
            &display,
            &provider,
            gtk::STYLE_PROVIDER_PRIORITY_APPLICATION,
        );
    }
}

fn build_widgets(window: &gtk::ApplicationWindow, model: &Model) -> Rc<Widgets> {
    let (
        application,
        has_display,
        initial_width,
        initial_height,
        initial_hardware,
        filename,
        smoke,
        serial_configs,
    ) = {
        let state = model.borrow();
        (
            state.session.application.clone(),
            state.preview.is_some(),
            state.width.clone(),
            state.height.clone(),
            state.preview.as_ref().map(|p| p.hardware.clone()),
            state
                .options
                .package
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned(),
            state.options.smoke,
            state
                .serial
                .iter()
                .map(|(&port, row)| (port, row.config.clone(), row.pins, row.endpoint.clone()))
                .collect::<Vec<_>>(),
        )
    };
    let root = padded_box();
    root.set_spacing(8);
    window.add_css_class("uvm-host");
    window.set_child(Some(&root));
    let title = gtk::Box::new(gtk::Orientation::Horizontal, 16);
    let logo = label("SilicTS");
    logo.add_css_class("logo");
    title.append(&logo);
    let tagline = label("GTK4 DESKTOP SIMULATOR");
    tagline.add_css_class("accent");
    tagline.set_hexpand(true);
    title.append(&tagline);
    let reset = gtk::Button::with_label("Reset application");
    button_action(&reset, model, |state| state.submit("reset"));
    title.append(&reset);
    let stop = gtk::Button::with_label("Stop application");
    button_action(&stop, model, |state| state.submit("dispose"));
    title.append(&stop);
    root.append(&title);
    root.append(&note(&filename));
    let status = label("");
    status.set_wrap(true);
    root.append(&status);
    let preview_row = gtk::Box::new(gtk::Orientation::Horizontal, 8);
    preview_row.set_visible(has_display);
    preview_row.append(&label("Hardware"));
    let hardware = gtk::ComboBoxText::new();
    hardware.append(Some("desktop"), "Desktop");
    hardware.append(Some("esp32s3"), "ESP32-S3 preview");
    hardware.set_active_id(initial_hardware.as_deref());
    hardware.set_sensitive(!application.is_object());
    preview_row.append(&hardware);
    let hardware_model = model.clone();
    hardware.connect_changed(move |combo| {
        if let Some(preview) = &mut hardware_model.borrow_mut().preview {
            if let Some(id) = combo.active_id() {
                preview.hardware = id.to_string();
            }
        }
    });
    preview_row.append(&label("Display"));
    let preset = gtk::ComboBoxText::new();
    preset.append(Some("custom"), "Custom size");
    for (width, height) in [
        (240, 240),
        (320, 240),
        (480, 320),
        (480, 480),
        (800, 480),
        (1024, 600),
    ] {
        preset.append(
            Some(&format!("{width}x{height}")),
            &format!("{width} x {height}"),
        );
    }
    preset.set_active_id(Some("custom"));
    preview_row.append(&preset);
    let preset_model = model.clone();
    preset.connect_changed(move |combo| {
        if let Some(id) = combo.active_id() {
            if let Ok((w, h)) = options::parse_display(&id) {
                preset_model.borrow_mut().update_preview(w, h);
            }
        }
    });
    let width = gtk::Entry::builder()
        .text(&initial_width)
        .width_chars(4)
        .max_width_chars(4)
        .max_length(4)
        .build();
    let height = gtk::Entry::builder()
        .text(&initial_height)
        .width_chars(4)
        .max_width_chars(4)
        .max_length(4)
        .build();
    let wm = model.clone();
    width.connect_changed(move |entry| wm.borrow_mut().width = entry.text().into());
    let hm = model.clone();
    height.connect_changed(move |entry| hm.borrow_mut().height = entry.text().into());
    preview_row.append(&width);
    preview_row.append(&label("x"));
    preview_row.append(&height);
    let apply = gtk::Button::with_label("Apply");
    button_action(&apply, model, |state| {
        match options::parse_display(&format!("{}x{}", state.width, state.height)) {
            Ok((w, h)) => {
                state.update_preview(w, h);
                state.message.clear();
            }
            Err(error) => state.message = error,
        }
    });
    preview_row.append(&apply);
    let rotate = gtk::Button::with_label("Rotate");
    button_action(&rotate, model, |state| {
        if let Some(p) = state.preview.clone() {
            state.update_preview(p.height, p.width);
        }
    });
    preview_row.append(&rotate);
    root.append(&preview_row);
    let saved_row = gtk::Box::new(gtk::Orientation::Horizontal, 8);
    saved_row.set_visible(has_display);
    let save = gtk::Button::with_label("Save preview");
    save.set_sensitive(!smoke);
    button_action(&save, model, |state| {
        if let Some(preview) = &state.preview {
            state.message = settings::save(
                &state.settings_path,
                preview,
                &state.session.application,
            )
            .map_or_else(|e| e, |_| "Preview saved".into());
        }
    });
    saved_row.append(&save);
    let package = gtk::Button::with_label("Package preview");
    button_action(&package, model, |state| {
        match settings::resolve(&state.session.application, None, None, None) {
            Ok(preview) => {
                state.preview = preview;
                if let Some(p) = &state.preview {
                    state.width = p.width.to_string();
                    state.height = p.height.to_string();
                }
            }
            Err(e) => state.message = e,
        }
    });
    saved_row.append(&package);
    saved_row.append(&label("Zoom"));
    let zoom = gtk::ComboBoxText::new();
    for (id, title) in [
        ("1", "1× · native pixels"),
        ("2", "2×"),
        ("4", "4×"),
        ("fit", "Fit"),
    ] {
        zoom.append(Some(id), title);
    }
    zoom.set_active_id(Some("1"));
    zoom.set_tooltip_text(Some("1× maps each display pixel to one monitor pixel using GTK's reported scale. Zoom changes presentation only. Larger displays can be scrolled."));
    let zoom_model = model.clone();
    zoom.connect_changed(move |combo| {
        if let Some(id) = combo.active_id() {
            let mut state = zoom_model.borrow_mut();
            state.renderer.cancel_pointer();
            state.pending_pointer = None;
            state.pending_native.clear();
            state.renderer.zoom = Zoom::from_id(&id);
        }
    });
    saved_row.append(&zoom);
    let preview_info = note("");
    preview_info.set_hexpand(true);
    saved_row.append(&preview_info);
    root.append(&saved_row);
    if !has_display {
        root.append(&note(
            "Display-free application - GPIO, serial and console remain interactive",
        ));
    }
    let message = label("");
    message.add_css_class("message");
    message.set_wrap(true);
    root.append(&message);

    let area = gtk::DrawingArea::builder()
        .hexpand(true)
        .vexpand(true)
        .focusable(true)
        .build();
    area.set_tooltip_text(Some(
        "Press an application button or drag a slider. Use Tab, Enter, or Space for buttons.",
    ));
    let paint_model = model.clone();
    let draws = Rc::new(Cell::new(0usize));
    let draw_counter = draws.clone();
    area.set_draw_func(move |area, context, width, height| {
        let mut state = paint_model.borrow_mut();
        state.renderer.set_device_scale(device_scale(area));
        state.paint(context, [width as f64, height as f64]);
        draw_counter.set(draw_counter.get().saturating_add(1));
        if area.has_focus() {
            if let Some(rect) = state
                .focused_button
                .and_then(|id| state.renderer.hit_rect(id))
            {
                let _ = context.save();
                context.set_source_rgb(0.5, 0.95, 0.85);
                context.set_line_width(2.0);
                context.set_dash(&[4.0, 3.0], 0.0);
                context.rectangle(
                    rect.min.x + 2.0,
                    rect.min.y + 2.0,
                    (rect.width() - 4.0).max(0.0),
                    (rect.height() - 4.0).max(0.0),
                );
                let _ = context.stroke();
                let _ = context.restore();
            }
        }
    });
    let drag = gtk::GestureDrag::new();
    drag.set_button(1);
    let origin = Rc::new(Cell::new(Point::ZERO));
    let begin_model = model.clone();
    let begin_area = area.downgrade();
    let begin_origin = origin.clone();
    drag.connect_drag_begin(move |_, x, y| {
        begin_origin.set(Point::new(x, y));
        if let Some(area) = begin_area.upgrade() {
            area.grab_focus();
        }
        let mut state = begin_model.borrow_mut();
        if state.healthy() {
            let event = state.renderer.pointer_down(x, y);
            state.pointer_event(event);
        }
    });
    let move_model = model.clone();
    let move_origin = origin.clone();
    drag.connect_drag_update(move |_, dx, dy| {
        let start = move_origin.get();
        let mut state = move_model.borrow_mut();
        if state.healthy() {
            let event = state.renderer.pointer_move(start.x + dx, start.y + dy);
            state.pointer_event(event);
        }
    });
    let end_model = model.clone();
    drag.connect_drag_end(move |_, dx, dy| {
        let start = origin.get();
        let mut state = end_model.borrow_mut();
        let event = state.renderer.pointer_up(start.x + dx, start.y + dy);
        state.pointer_event(event);
    });
    let cancel_model = model.clone();
    drag.connect_cancel(move |_, _| {
        let mut state = cancel_model.borrow_mut();
        state.renderer.cancel_pointer();
        state.pending_pointer = None;
        state.pending_native.clear();
    });
    area.add_controller(drag.clone());
    let keys = gtk::EventControllerKey::new();
    let key_model = model.clone();
    let key_area = area.downgrade();
    keys.connect_key_pressed(move |_, key, _, modifiers| {
        let mut state = key_model.borrow_mut();
        if !state.healthy() {
            return glib::Propagation::Proceed;
        }
        let buttons = state.renderer.visible_buttons();
        if key == gtk::gdk::Key::Tab || key == gtk::gdk::Key::ISO_Left_Tab {
            let reverse = key == gtk::gdk::Key::ISO_Left_Tab
                || modifiers.contains(gtk::gdk::ModifierType::SHIFT_MASK);
            let current = state
                .focused_button
                .and_then(|id| buttons.iter().position(|button| *button == id));
            let next = match (current, reverse) {
                (Some(0), true) => None,
                (Some(index), true) => Some(index - 1),
                (Some(index), false) if index + 1 < buttons.len() => Some(index + 1),
                (Some(_), false) => None,
                (None, true) => buttons.len().checked_sub(1),
                (None, false) => {
                    if buttons.is_empty() {
                        None
                    } else {
                        Some(0)
                    }
                }
            };
            state.focused_button = next.and_then(|index| buttons.get(index).copied());
            if let Some(area) = key_area.upgrade() {
                area.queue_draw();
            }
            return if state.focused_button.is_some() {
                glib::Propagation::Stop
            } else {
                glib::Propagation::Proceed
            };
        }
        if key == gtk::gdk::Key::Return
            || key == gtk::gdk::Key::KP_Enter
            || key == gtk::gdk::Key::space
        {
            if let Some(id) = state
                .focused_button
                .filter(|id| buttons.contains(id))
                .or_else(|| buttons.first().copied())
            {
                state.focused_button = Some(id);
                state.submit_input(InputEvent::Click(id));
                return glib::Propagation::Stop;
            }
        }
        glib::Propagation::Proceed
    });
    area.add_controller(keys);

    let notebook = gtk::Notebook::new();
    notebook.set_hexpand(!has_display);
    notebook.set_vexpand(true);
    notebook.set_size_request(290, 200);
    let runtime_box = padded_box();
    let runtime = label("");
    runtime.set_wrap(true);
    runtime.set_valign(gtk::Align::Start);
    runtime.add_css_class("monospace");
    runtime_box.append(&runtime);
    notebook.append_page(
        &scroll(&runtime_box),
        Some(&gtk::Label::new(Some("Runtime"))),
    );
    let gpio_box = padded_box();
    let mut pins = Vec::new();
    for declaration in application["gpios"].as_array().into_iter().flatten() {
        let pin = declaration["pin"].as_u64().unwrap_or(0);
        let input = declaration["direction"] == "input";
        let row = gtk::Box::new(gtk::Orientation::Horizontal, 12);
        let button = gtk::Button::with_label("?");
        button.set_size_request(48, 48);
        button.set_valign(gtk::Align::Center);
        button_action(&button, model, move |state| {
            if !state.healthy() {
                return;
            }
            let Some(gpio) = state.session.gpio(pin).filter(|gpio| gpio.is_input()) else {
                return;
            };
            let high = !gpio.value;
            state.submit_simulated(SimulatedInput::Gpio {
                pin: pin as usize,
                high,
            });
        });
        row.append(&button);
        let details = gtk::Box::new(gtk::Orientation::Vertical, 4);
        let mode = label(&format!(
            "GPIO {pin} - {}",
            if input { "input" } else { "output" }
        ));
        details.append(&mode);
        let level = label("");
        details.append(&level);
        let hint = note(if input {
            "Click the pin to toggle"
        } else {
            "Application controlled"
        });
        details.append(&hint);
        row.append(&details);
        gpio_box.append(&row);
        pins.push(PinWidget {
            pin,
            input: Cell::new(input),
            button,
            state: level,
            mode,
            hint,
        });
    }
    if pins.is_empty() {
        gpio_box.append(&note("No GPIO resources declared."));
    }
    notebook.append_page(&scroll(&gpio_box), Some(&gtk::Label::new(Some("GPIO"))));
    let peripherals = peripherals::Panel::new(&application, model);
    notebook.append_page(
        &scroll(&peripherals.content),
        Some(&gtk::Label::new(Some("Peripherals"))),
    );
    let wiring = padded_box();
    let wiring_text = label(&wiring_summary(&application));
    wiring_text.set_wrap(true);
    wiring_text.add_css_class("monospace");
    wiring.append(&wiring_text);
    notebook.append_page(&scroll(&wiring), Some(&gtk::Label::new(Some("Wiring"))));
    let serial_box = padded_box();
    serial_box.append(&note("Native COM pairs on Windows; automatic PTYs on Linux. Open the monitor device in your serial monitor."));
    let discover = gtk::Button::with_label("Refresh virtual COM pairs");
    discover.set_visible(cfg!(windows));
    button_action(&discover, model, Simulator::start_discovery);
    serial_box.append(&discover);
    let mut serial_widgets = Vec::new();
    for (port, config, pins, endpoint) in serial_configs {
        serial_box.append(&label(&format!(
            "UART{port} - {} baud - {}{}{}",
            config.baud_rate,
            config.data_bits,
            config
                .parity
                .chars()
                .next()
                .unwrap_or('n')
                .to_ascii_uppercase(),
            config.stop_bits
        )));
        serial_box.append(&note(&format!("TX GPIO {} - RX GPIO {}", pins.0, pins.1)));
        let entry = gtk::Entry::builder()
            .text(&endpoint)
            .max_length(32)
            .hexpand(true)
            .build();
        serial_box.append(&entry);
        let pairs = gtk::ComboBoxText::new();
        pairs.set_visible(false);
        let pair_entry = entry.clone();
        pairs.connect_changed(move |combo| {
            if let Some(id) = combo.active_id() {
                pair_entry.set_text(&id);
            }
        });
        serial_box.append(&pairs);
        let actions = gtk::Box::new(gtk::Orientation::Horizontal, 8);
        let connect = gtk::Button::with_label("Connect");
        let close = gtk::Button::with_label("Close");
        let endpoint_entry = entry.clone();
        button_action(&connect, model, move |state| {
            if !state.healthy() {
                return;
            }
            if let Some(row) = state.serial.get_mut(&port) {
                row.endpoint = endpoint_entry.text().into();
            }
            if let Err(error) = commit_serial_selection(&mut state.serial, port) {
                state.message = error;
                return;
            }
            if let Some(row) = state.serial.get_mut(&port) {
                row.connect();
                row.flush();
            }
        });
        button_action(&close, model, move |state| {
            if let Some(row) = state.serial.get_mut(&port) {
                row.close();
                row.pending.clear();
                row.closed = true;
                row.status = "Closed; Connect to reopen".into();
            }
        });
        actions.append(&connect);
        actions.append(&close);
        serial_box.append(&actions);
        let status = label("");
        status.set_wrap(true);
        status.add_css_class("monospace");
        serial_box.append(&status);
        serial_box.append(&gtk::Separator::new(gtk::Orientation::Horizontal));
        serial_widgets.push(SerialWidget {
            port,
            entry,
            pairs,
            connect,
            close,
            status,
        });
    }
    if serial_widgets.is_empty() {
        serial_box.append(&note("No UART resources declared."));
    }
    serial_box.append(&note("Setup guide: docs/serial-guide.md"));
    notebook.append_page(&scroll(&serial_box), Some(&gtk::Label::new(Some("Serial"))));
    if !serial_widgets.is_empty() {
        notebook.set_current_page(Some(3));
    }
    let middle = gtk::Paned::new(gtk::Orientation::Horizontal);
    middle.set_vexpand(true);
    middle.set_position(810);
    middle.set_resize_end_child(false);
    middle.set_shrink_start_child(false);
    middle.set_shrink_end_child(false);
    if has_display {
        let viewport = gtk::ScrolledWindow::builder()
            .hscrollbar_policy(gtk::PolicyType::Automatic)
            .vscrollbar_policy(gtk::PolicyType::Automatic)
            .overlay_scrolling(false)
            .kinetic_scrolling(false)
            .hexpand(true)
            .vexpand(true)
            .child(&area)
            .build();
        viewport.set_size_request(280, 200);
        middle.set_start_child(Some(&viewport));
        middle.set_end_child(Some(&notebook));
    } else {
        middle.set_start_child(Some(&notebook));
    }
    let console_box = gtk::Box::new(gtk::Orientation::Vertical, 6);
    console_box.set_size_request(-1, 90);
    let console_bar = gtk::Box::new(gtk::Orientation::Horizontal, 10);
    console_bar.append(&label("Console"));
    let clear = gtk::Button::with_label("Clear");
    button_action(&clear, model, |state| state.session.clear_logs());
    console_bar.append(&clear);
    console_bar.append(&note("console.log / console.error"));
    console_box.append(&console_bar);
    let console = gtk::TextView::builder()
        .editable(false)
        .cursor_visible(false)
        .monospace(true)
        .wrap_mode(gtk::WrapMode::WordChar)
        .left_margin(8)
        .right_margin(8)
        .top_margin(8)
        .bottom_margin(8)
        .build();
    let error_tag = gtk::TextTag::builder()
        .name("error")
        .foreground("#ff9292")
        .build();
    console.buffer().tag_table().add(&error_tag);
    console_box.append(&scroll(&console));
    let vertical = gtk::Paned::new(gtk::Orientation::Vertical);
    vertical.set_vexpand(true);
    vertical.set_position(430);
    vertical.set_resize_end_child(false);
    vertical.set_shrink_start_child(false);
    vertical.set_shrink_end_child(false);
    vertical.set_start_child(Some(&middle));
    vertical.set_end_child(Some(&console_box));
    root.append(&vertical);
    Rc::new(Widgets {
        area,
        draws,
        drag,
        reset,
        stop,
        rotate,
        status,
        message,
        preview_info,
        width,
        height,
        hardware,
        preset,
        zoom,
        runtime,
        pins,
        peripherals,
        serial: serial_widgets,
        discover,
        console,
        error_tag,
        console_cache: RefCell::new(Vec::new()),
        pair_cache: RefCell::new(Vec::new()),
    })
}

impl Widgets {
    // Explicit diagnostic mode uses the real toolbar signals while the GTK
    // timer keeps running. It exercises blocked startup and idle WDT expiry.
    fn execution_smoke(
        &self,
        model: &Model,
        mode: &str,
        phase: &Cell<usize>,
    ) -> Result<Option<Value>, String> {
        if mode == "gpio-modes" {
            return self.gpio_modes_smoke(model, phase);
        }
        enum Action {
            Wait,
            Stop,
            Reset,
            Done,
        }
        let action = {
            let state = model.borrow();
            if state.started.elapsed() > Duration::from_secs(10) {
                return Err("Execution-control smoke timed out".into());
            }
            if let Some(error) = &state.host_error {
                return Err(error.clone());
            }
            if state.frames < 3 {
                Action::Wait
            } else if mode == "async" {
                if state.session.is_faulted() {
                    return Err(format!(
                        "Async application faulted: {}",
                        state.session.failure_text()
                    ));
                }
                if state.session.is_busy()
                    || !state
                        .session
                        .logs
                        .iter()
                        .any(|entry| entry.text == "Async cleanup complete")
                {
                    Action::Wait
                } else if phase.get() == 0 {
                    Action::Reset
                } else {
                    Action::Done
                }
            } else if mode == "stop" {
                match phase.get() {
                    0 | 2 => {
                        if !state.session.is_busy() {
                            return Err("Stop smoke requires a running infinite application".into());
                        }
                        Action::Stop
                    }
                    1 | 3 if state.session.is_busy() => Action::Wait,
                    1 | 3 => {
                        if !state.session.is_disposed() {
                            return Err("GTK Stop did not dispose the application".into());
                        }
                        if phase.get() == 1 {
                            Action::Reset
                        } else {
                            Action::Done
                        }
                    }
                    _ => return Err("Invalid execution smoke phase".into()),
                }
            } else if state.session.is_busy() || !state.session.is_faulted() {
                Action::Wait
            } else {
                if !state
                    .session
                    .snapshot
                    .failure
                    .as_ref()
                    .is_some_and(|failure| failure.message.contains("watchdog"))
                {
                    return Err(format!(
                        "Expected watchdog timeout: {}",
                        state.session.failure_text()
                    ));
                }
                if phase.get() == 0 {
                    Action::Reset
                } else {
                    Action::Done
                }
            }
        };
        match action {
            Action::Wait => Ok(None),
            Action::Stop => {
                phase.set(phase.get() + 1);
                self.stop.emit_clicked();
                Ok(None)
            }
            Action::Reset => {
                phase.set(phase.get() + 1);
                self.reset.emit_clicked();
                Ok(None)
            }
            Action::Done => Ok(Some(
                json!({"ok":true,"host":"rust-gtk4","executionWorker":true,
                "gtkSignalsVerified":true,"resetVerified":true,"cancellationVerified":mode=="stop",
                "watchdogTimeoutVerified":mode=="watchdog", "asyncTimersVerified":mode=="async"}),
            )),
        }
    }

    fn gpio_modes_smoke(
        &self,
        model: &Model,
        phase: &Cell<usize>,
    ) -> Result<Option<Value>, String> {
        enum Action {
            Wait,
            Advance,
            Click,
            Reset,
            Done,
        }
        let pin = self
            .pins
            .first()
            .ok_or("GPIO mode smoke requires one declared GPIO")?;
        let action = {
            let state = model.borrow();
            if state.started.elapsed() > Duration::from_secs(10) {
                return Err("GPIO mode smoke timed out".into());
            }
            if let Some(error) = &state.host_error {
                return Err(error.clone());
            }
            if state.session.is_faulted() {
                return Err(format!(
                    "GPIO mode smoke faulted: {}",
                    state.session.failure_text()
                ));
            }
            let gpio = state.session.gpio(pin.pin).copied();
            if state.frames < 3 || state.session.is_busy() || gpio.is_none() {
                Action::Wait
            } else {
                let gpio = gpio.unwrap();
                let mode = gpio.mode_name();
                let input = gpio.is_input();
                // The diagnostic runs before refresh, so wait for the next GTK
                // frame when the worker has just reported a mode transition.
                let refreshed = pin.input.get() == input
                    && pin.button.is_sensitive() == input
                    && pin.mode.text().as_str() == format!("GPIO {} - {mode}", pin.pin);
                if !refreshed {
                    Action::Wait
                } else {
                    match phase.get() {
                        0 if mode == "output" => Action::Advance,
                        1 if mode == "input-pullup" => Action::Click,
                        2 if !gpio.value => Action::Advance,
                        3 if mode == "output" => Action::Advance,
                        4 if mode == "input-pulldown" => Action::Reset,
                        5 if mode == "output" && gpio.value => Action::Done,
                        _ => Action::Wait,
                    }
                }
            }
        };
        match action {
            Action::Wait => Ok(None),
            Action::Advance => {
                phase.set(phase.get() + 1);
                Ok(None)
            }
            Action::Click => {
                phase.set(phase.get() + 1);
                pin.button.emit_clicked();
                Ok(None)
            }
            Action::Reset => {
                phase.set(phase.get() + 1);
                self.reset.emit_clicked();
                Ok(None)
            }
            Action::Done => Ok(Some(
                json!({"ok":true,"host":"rust-gtk4","gtkSignalsVerified":true,
                "gpioModeControlsVerified":true,"resetVerified":true}),
            )),
        }
    }

    fn verify_preview_controls(&self, model: &Model) -> Result<(), String> {
        let original = model.borrow().preview.clone();
        let Some(original) = original else {
            return Ok(());
        };
        self.preset.set_active_id(Some("320x240"));
        self.rotate.emit_clicked();
        self.refresh(model);
        let rotated = model.borrow().preview.as_ref().map(|p| (p.width, p.height));
        if rotated != Some((240, 320)) || self.preset.active_id().as_deref() != Some("custom") {
            return Err("GTK rotate did not clear the stale preset selection".into());
        }
        self.preset.set_active_id(Some("320x240"));
        if model.borrow().preview.as_ref().map(|p| (p.width, p.height)) != Some((320, 240)) {
            return Err("GTK preset could not be selected again after rotation".into());
        }
        {
            let mut state = model.borrow_mut();
            state.width = original.width.to_string();
            state.height = original.height.to_string();
            state.preview = Some(original.clone());
        }
        for (id, expected) in [("2", Zoom::Double), ("fit", Zoom::Fit), ("1", Zoom::Native)] {
            self.zoom.set_active_id(Some(id));
            self.refresh(model);
            let state = model.borrow();
            if state.renderer.zoom != expected || state.preview.as_ref() != Some(&original) {
                return Err(
                    "GTK zoom changed display resolution or did not select its presentation mode"
                        .into(),
                );
            }
            let size = state.renderer.canvas_size(original.width, original.height);
            if size != [self.area.width_request(), self.area.height_request()] {
                return Err("GTK zoom did not update the scrollable canvas size".into());
            }
        }
        self.refresh(model);
        Ok(())
    }

    fn dispatch_smoke(&self, model: &Model, before: usize) -> Result<(), String> {
        let (phase, action, point) = {
            let state = model.borrow();
            let point = state
                .renderer
                .visible_buttons()
                .first()
                .and_then(|id| state.renderer.hit_rect(*id))
                .map(|rect| rect.center());
            (state.smoke_phase, state.smoke_action.clone(), point)
        };
        if action == "slider" {
            if phase == before {
                return Ok(());
            }
            let rect = {
                let state = model.borrow();
                state
                    .renderer
                    .visible_sliders()
                    .first()
                    .and_then(|id| state.renderer.hit_rect(*id))
                    .ok_or("Smoke slider has no painted hit rectangle")?
            };
            let start = Point::new(rect.min.x, rect.center().y);
            match phase {
                1 => self
                    .drag
                    .emit_by_name::<()>("drag-begin", &[&start.x, &start.y]),
                2 => self
                    .drag
                    .emit_by_name::<()>("drag-update", &[&(rect.width() * 2.0), &0.0f64]),
                3 => {
                    let midpoint = rect.width() * 0.5 - model.borrow().renderer.scale * 0.5;
                    self.drag
                        .emit_by_name::<()>("drag-update", &[&midpoint, &0.0f64]);
                }
                4 => self
                    .drag
                    .emit_by_name::<()>("drag-end", &[&(-rect.width()), &0.0f64]),
                5 => self.reset.emit_clicked(),
                _ => {}
            }
            return Ok(());
        }
        if action == "encoders" {
            if phase != before {
                if phase <= 2 {
                    self.peripherals.encoder_smoke_action(phase)?;
                } else if phase == 3 {
                    self.pins
                        .iter()
                        .find(|pin| pin.input.get())
                        .ok_or("Missing encoder GPIO trigger")?
                        .button
                        .emit_clicked();
                } else if phase == 4 {
                    self.reset.emit_clicked();
                }
            }
            return Ok(());
        }
        if action == "peripherals" {
            if phase != before {
                if phase <= 3 {
                    self.peripherals.smoke_action(phase)?;
                } else if phase == 4 {
                    self.pins
                        .iter()
                        .find(|pin| pin.input.get())
                        .ok_or("Missing GPIO input control")?
                        .button
                        .emit_clicked();
                } else if phase == 5 {
                    self.reset.emit_clicked();
                }
            }
            return Ok(());
        }
        // Emit native GObject signals outside any controller borrow. This runs
        // precisely the callbacks used by the interactive GTK controls.
        if before == 0 && phase == 1 {
            if action == "button" {
                let point = point.ok_or("Smoke application button has no painted hit rectangle")?;
                self.drag
                    .emit_by_name::<()>("drag-begin", &[&point.x, &point.y]);
                self.drag
                    .emit_by_name::<()>("drag-end", &[&0.0f64, &0.0f64]);
            } else if action == "gpio" {
                self.pins
                    .iter()
                    .find(|pin| pin.input.get())
                    .ok_or("Smoke GPIO button is missing")?
                    .button
                    .emit_clicked();
            }
        } else if before == 1 && phase == 2 {
            self.reset.emit_clicked();
        }
        Ok(())
    }

    fn refresh(&self, model: &Model) {
        let canvas_size = {
            let mut state = model.borrow_mut();
            state.renderer.set_device_scale(device_scale(&self.area));
            state
                .preview
                .as_ref()
                .map(|p| state.renderer.canvas_size(p.width, p.height))
        };
        if let Some([width, height]) = canvas_size {
            if self.area.width_request() != width || self.area.height_request() != height {
                self.area.set_size_request(width, height);
            }
        }
        // Gather values before touching GTK. Setting Entry/ComboBox properties
        // can synchronously emit signals which borrow the controller again.
        let (
            healthy,
            status,
            message,
            width,
            height,
            hardware,
            dimensions,
            preview_info,
            runtime,
            pins,
            serial,
            pairs,
            discovering,
            logs,
        ) = {
            let state = model.borrow();
            let healthy = state.healthy() && !state.session.is_busy();
            let status = if let Some(error) = &state.host_error {
                format!("Renderer error: {error} - reset to retry")
            } else if state.session.is_faulted() {
                "Application panicked - reset to restart".into()
            } else if state.session.is_disposed() {
                "Application disposed - reset to restore resources".into()
            } else if state.session.is_busy() {
                "Application executing - Stop and Reset remain available".into()
            } else {
                "Compiled bytecode running in the Rust VM".into()
            };
            let info = state.preview.as_ref().map_or_else(String::new, |p| {
                format!(
                    "{} × {} px · {:.0}% · {}",
                    p.width,
                    p.height,
                    state.renderer.pixel_scale() * 100.0,
                    p.source
                )
            });
            let mut runtime = format!(
                "Widgets: {}\nImage cache: {} / {} bytes\nResident: {} / {} packaged images\n\nVisible images load on demand. The cache counts image pixels; total process memory is higher.\n",
                state.session.snapshot.widgets.len(),
                state.renderer.resident_bytes(),
                state.renderer.cache_budget(),
                state.renderer.texture_count(),
                state.renderer.asset_count()
            );
            if let Some(preview) = &state.preview {
                runtime.push_str(&format!(
                    "\nDisplay: {} × {} pixels\nRGB565 estimate: {:.1} KiB/frame\n",
                    preview.width,
                    preview.height,
                    f64::from(preview.width) * f64::from(preview.height) * 2.0 / 1024.0
                ));
            }
            let snapshot = &state.session.snapshot;
            runtime.push_str(&format!(
                "\nmetrics\ninstructions: {}\nbindings evaluated: {}\nsubscriptions: {}\n",
                snapshot.instructions, snapshot.bindings_evaluated, snapshot.subscriptions
            ));
            if !snapshot.states.is_empty() {
                runtime.push_str("\nstates\n");
                for (name, value) in &snapshot.states {
                    runtime.push_str(&format!("{name} = {value}\n"));
                }
            }
            if let Some(failure) = &snapshot.failure {
                runtime.push_str(&format!("\nfailure\n{failure}\n"));
            }
            let pins = self
                .pins
                .iter()
                .map(|pin| {
                    let gpio = state.session.gpio(pin.pin);
                    let value = gpio.map(|gpio| gpio.value).filter(|_| healthy);
                    let input = gpio.is_some_and(|gpio| gpio.is_input());
                    let mode = gpio
                        .map_or("unavailable", |gpio| gpio.mode_name())
                        .to_owned();
                    (value, input, mode)
                })
                .collect::<Vec<_>>();
            let serial=self.serial.iter().map(|widget|state.serial.get(&widget.port).map(|row|{let mut text=if let Some(bridge)=&row.bridge {let status=bridge.snapshot();format!("{}\nSimulator device: {}\nMonitor device: {}\n{}\nReceived {} bytes / Sent {} bytes",if bridge.kind()=="tcp"{"TCP (explicit network transport)"}else{"Native serial device"},bridge.simulator_endpoint(),bridge.monitor_endpoint().unwrap_or("Unknown peer; specify COM11:COM12"),status.error.as_deref().unwrap_or(&status.status),status.received,status.sent)}else{row.status.clone()};if !row.pending.is_empty(){text.push_str(&format!("\n{} startup/output bytes waiting",row.pending.len()));}text}).unwrap_or_default()).collect::<Vec<_>>();
            (
                healthy,
                status,
                state.message.clone(),
                state.width.clone(),
                state.height.clone(),
                state.preview.as_ref().map(|p| p.hardware.clone()),
                state.preview.as_ref().map(|p| (p.width, p.height)),
                info,
                runtime,
                pins,
                serial,
                state
                    .pairs
                    .iter()
                    .map(|p| format!("{}:{}", p.simulator, p.monitor))
                    .collect::<Vec<_>>(),
                state.discovery.is_some(),
                state.session.logs.iter().cloned().collect::<Vec<_>>(),
            )
        };
        self.status.set_text(&status);
        if healthy {
            self.status.remove_css_class("error");
        } else {
            self.status.add_css_class("error");
        }
        self.message.set_text(&message);
        self.message.set_visible(!message.is_empty());
        self.preview_info.set_text(&preview_info);
        if self.width.text().as_str() != width {
            self.width.set_text(&width);
        }
        if self.height.text().as_str() != height {
            self.height.set_text(&height);
        }
        if self.hardware.active_id().as_deref() != hardware.as_deref() {
            self.hardware.set_active_id(hardware.as_deref());
        }
        if self
            .preset
            .active_id()
            .and_then(|id| options::parse_display(&id).ok())
            .is_some_and(|selected| Some(selected) != dimensions)
        {
            // "custom" deliberately does nothing in the changed callback.
            // This only updates the menu, preserving draft edits and source.
            self.preset.set_active_id(Some("custom"));
        }
        self.runtime.set_text(&runtime);
        let peripheral_snapshot = model.borrow().session.snapshot.clone();
        self.peripherals.refresh(&peripheral_snapshot, healthy);
        for (widget, (value, input, mode)) in self.pins.iter().zip(pins) {
            widget.input.set(input);
            widget.button.set_sensitive(healthy && input);
            widget
                .mode
                .set_text(&format!("GPIO {} - {mode}", widget.pin));
            widget.hint.set_text(if input {
                "Click the pin to toggle"
            } else {
                "Application controlled"
            });
            for class in ["pin-high", "pin-low", "pin-off"] {
                widget.button.remove_css_class(class);
            }
            let (class, text, description) = match value {
                Some(true) => ("pin-high", "1", "High"),
                Some(false) => ("pin-low", "0", "Low"),
                None => ("pin-off", "?", "Unavailable"),
            };
            widget.button.add_css_class(class);
            widget.button.set_label(text);
            widget.state.set_text(description);
        }
        let pairs_changed = *self.pair_cache.borrow() != pairs;
        for (widget, status) in self.serial.iter().zip(serial) {
            widget.entry.set_sensitive(healthy);
            widget.connect.set_sensitive(healthy);
            widget.close.set_sensitive(healthy);
            widget.status.set_text(&status);
            if pairs_changed {
                widget.pairs.remove_all();
                for pair in &pairs {
                    widget.pairs.append(Some(pair), pair);
                }
                widget.pairs.set_visible(!pairs.is_empty());
            }
            widget.pairs.set_sensitive(healthy);
        }
        if pairs_changed {
            *self.pair_cache.borrow_mut() = pairs;
        }
        self.discover.set_sensitive(!discovering);
        if *self.console_cache.borrow() != logs {
            let buffer = self.console.buffer();
            buffer.set_text("");
            for entry in &logs {
                let mut end = buffer.end_iter();
                let text = format!("{}\n", entry.text);
                if entry.level == "error" {
                    buffer.insert_with_tags(&mut end, &text, &[&self.error_tag]);
                } else {
                    buffer.insert(&mut end, &text);
                }
            }
            let mut end = buffer.end_iter();
            self.console.scroll_to_iter(&mut end, 0.0, false, 0.0, 1.0);
            *self.console_cache.borrow_mut() = logs;
        }
        self.area.queue_draw();
    }
}

// Diagnostic capture of the real, allocated GTK widget tree, including toolbar,
// inspectors and console. Unlike the smoke viewport this uses the window's GSK
// renderer after a normal GTK draw. The explicit path must name a new PNG file.
fn capture_window(
    window: &gtk::ApplicationWindow,
    widgets: &Widgets,
    display: bool,
    path: &std::path::Path,
) -> Result<Option<Value>, String> {
    use std::io::Write;
    if !window.is_mapped()
        || window.width() <= 0
        || window.height() <= 0
        || (display && widgets.draws.get() == 0)
    {
        return Ok(None);
    }
    let Some(renderer) = window.renderer() else {
        return Ok(None);
    };
    let paintable = gtk::WidgetPaintable::new(Some(window));
    let snapshot = gtk::Snapshot::new();
    let width = window.width();
    let height = window.height();
    paintable.snapshot(&snapshot, f64::from(width), f64::from(height));
    let Some(node) = snapshot.to_node() else {
        return Ok(None);
    };
    let viewport = gtk::graphene::Rect::new(0.0, 0.0, width as f32, height as f32);
    let texture = renderer.render_texture(&node, Some(&viewport));
    let bytes = texture.save_to_png_bytes();
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|error| format!("Cannot create GTK screenshot: {error}"))?;
    if let Err(error) = file.write_all(bytes.as_ref()).and_then(|_| file.flush()) {
        drop(file);
        let _ = std::fs::remove_file(path);
        return Err(format!("Cannot write GTK screenshot: {error}"));
    }
    Ok(Some(
        json!({"ok":true,"host":"rust-gtk4","gtkWindowCapture":true,
        "screenshot":path.to_string_lossy(),"width":width,"height":height}),
    ))
}

pub fn run(options: Options) -> Result<(), String> {
    let execution_smoke = std::env::var("UVM_SIMULATOR_SMOKE_EXECUTION").ok();
    if execution_smoke.as_ref().is_some_and(|mode| {
        !options.smoke || !matches!(mode.as_str(), "stop" | "watchdog" | "async" | "gpio-modes")
    }) {
        return Err(
            "UVM_SIMULATOR_SMOKE_EXECUTION requires --smoke-test and stop, watchdog, async or gpio-modes"
                .into(),
        );
    }
    let screenshot = std::env::var_os("UVM_SIMULATOR_SCREENSHOT").map(PathBuf::from);
    if let Some(path) = &screenshot {
        if options.smoke {
            return Err("UVM_SIMULATOR_SCREENSHOT cannot be combined with --smoke-test".into());
        }
        if !path
            .extension()
            .and_then(|value| value.to_str())
            .is_some_and(|value| value.eq_ignore_ascii_case("png"))
        {
            return Err("UVM_SIMULATOR_SCREENSHOT must name a new .png file".into());
        }
    }
    let capture = screenshot.is_some();
    // Host native libraries load once, before GTK and any package; every
    // package load (metadata, owner worker) then shares the same descriptors.
    let natives = match &options.native_registry {
        Some(path) => crate::session::load_native_registry(path)?,
        None => &[],
    };
    gtk::init().map_err(|error| format!("Cannot initialize GTK4: {error}"))?;
    let smoke = options.smoke;
    let model = Rc::new(RefCell::new(Simulator::new(options, natives)?));
    let result: Rc<RefCell<Option<Result<Value, String>>>> = Rc::new(RefCell::new(None));
    let timer: Rc<RefCell<Option<glib::SourceId>>> = Rc::new(RefCell::new(None));
    let closing = Rc::new(Cell::new(false));
    let application = gtk::Application::builder()
        .application_id("org.uvm.Simulator")
        .flags(gtk::gio::ApplicationFlags::NON_UNIQUE)
        .build();
    let activate_model = model.clone();
    let activate_result = result.clone();
    let activate_timer = timer.clone();
    let activate_closing = closing.clone();
    application.connect_activate(move |application| {
        if !application.windows().is_empty() {
            return;
        }
        install_style();
        let window = gtk::ApplicationWindow::builder()
            .application(application)
            .title("SilicTS Simulator")
            .default_width(1180)
            .default_height(820)
            .build();
        window.set_size_request(800, 560);
        let widgets = build_widgets(&window, &activate_model);
        widgets.refresh(&activate_model);
        let close_model = activate_model.clone();
        let close_timer = activate_timer.clone();
        let close_flag = activate_closing.clone();
        let close_application = application.downgrade();
        window.connect_close_request(move |_| {
            if !close_flag.replace(true) {
                if let Some(timer) = close_timer.borrow_mut().take() {
                    timer.remove();
                }
                close_model.borrow_mut().shutdown();
            }
            if let Some(application) = close_application.upgrade() {
                application.quit();
            }
            glib::Propagation::Proceed
        });
        if !smoke {
            window.present();
        }
        let tick_model = activate_model.clone();
        let tick_result = activate_result.clone();
        let tick_timer = activate_timer.clone();
        let tick_closing = activate_closing.clone();
        let tick_window = window.downgrade();
        let tick_application = application.downgrade();
        let screenshot = screenshot.clone();
        let capture_started = Instant::now();
        let execution_smoke = execution_smoke.clone();
        let execution_phase = Cell::new(0);
        let hold = application.hold();
        let source = glib::timeout_add_local(Duration::from_millis(16), move || {
            let _keep_alive = &hold;
            if tick_closing.get() {
                return glib::ControlFlow::Break;
            }
            let mut outcome = None;
            let before_phase = tick_model.borrow().smoke_phase;
            if smoke && tick_model.borrow().frames == 0 {
                if let Err(error) = widgets.verify_preview_controls(&tick_model) {
                    outcome = Some(Err(error));
                }
            }
            {
                let mut state = tick_model.borrow_mut();
                state.frames += 1;
                state.poll_session();
                state.flush_pointer();
                state.poll_discovery();
                state.tick_serial();
                if smoke && execution_smoke.is_none() {
                    // Hidden GTK windows do not emit draw signals. Exercise the
                    // same renderer with a bounded offscreen viewport instead.
                    if let Some(preview) = &state.preview {
                        let size = state.renderer.canvas_size(preview.width, preview.height);
                        // Hidden windows cannot scroll. Fit oversized panels in
                        // this diagnostic canvas so every test control is reachable.
                        // Normal GUI launches still start at native 1× pixels.
                        if size[0] > 800 || size[1] > 480 {
                            state.renderer.zoom = Zoom::Fit;
                        }
                        match gtk::cairo::ImageSurface::create(gtk::cairo::Format::ARgb32, 800, 480)
                            .and_then(|surface| gtk::cairo::Context::new(&surface))
                        {
                            Ok(context) => state.paint(&context, [800.0, 480.0]),
                            Err(error) => outcome = Some(Err(error.to_string())),
                        }
                    }
                    if outcome.is_none() && state.frames >= 2 {
                        match state.smoke_step() {
                            Ok(Some(value)) => outcome = Some(Ok(value)),
                            Ok(None) if state.started.elapsed() < Duration::from_secs(15) => {}
                            Ok(None) => {
                                outcome = Some(Err("GTK4 simulator smoke timed out".into()))
                            }
                            Err(error) => outcome = Some(Err(error)),
                        }
                    }
                }
            }
            if smoke && execution_smoke.is_none() && outcome.is_none() {
                if let Err(error) = widgets.dispatch_smoke(&tick_model, before_phase) {
                    outcome = Some(Err(error));
                }
            }
            if let Some(mode) = &execution_smoke {
                if outcome.is_none() {
                    match widgets.execution_smoke(&tick_model, mode, &execution_phase) {
                        Ok(Some(value)) => outcome = Some(Ok(value)),
                        Ok(None) => {},
                        Err(error) => outcome = Some(Err(error)),
                    }
                }
            }
            if let Some(path) = &screenshot {
                let (frames, display) = {
                    let state = tick_model.borrow();
                    (state.frames, state.preview.is_some())
                };
                if frames >= 2 && tick_model.borrow().initialized && !tick_model.borrow().session.is_busy() {
                    outcome = match tick_window.upgrade() {
                        Some(window) => match capture_window(&window, &widgets, display, path) {
                            Ok(Some(value)) => Some(Ok(value)),
                            Ok(None) => None,
                            Err(error) => Some(Err(error)),
                        },
                        None => Some(Err("GTK screenshot window closed before capture".into())),
                    };
                }
                if outcome.is_none() && capture_started.elapsed() >= Duration::from_secs(5) {
                    let readiness = tick_window.upgrade().map_or_else(|| "window closed".into(), |window|
                        format!("mapped={}, size={}x{}, canvasDraws={}, renderer={}",
                            window.is_mapped(), window.width(), window.height(), widgets.draws.get(), window.renderer().is_some()));
                    outcome = Some(Err(format!("GTK screenshot timed out before a rendered window was available ({readiness})")));
                }
            }
            // Capture the completed GTK frame before refreshing properties and
            // queuing another draw, which invalidates the widget render nodes.
            if outcome.is_none() {
                widgets.refresh(&tick_model);
            }
            if let Some(outcome) = outcome {
                *tick_result.borrow_mut() = Some(outcome);
                tick_timer.borrow_mut().take();
                if let Some(window) = tick_window.upgrade() {
                    window.close();
                } else {
                    tick_model.borrow_mut().shutdown();
                    tick_closing.set(true);
                }
                if let Some(application) = tick_application.upgrade() {
                    application.quit();
                }
                return glib::ControlFlow::Break;
            }
            glib::ControlFlow::Continue
        });
        *activate_timer.borrow_mut() = Some(source);
    });
    let exit = application.run_with_args(&["uvm-simulator"]);
    if let Some(timer) = timer.borrow_mut().take() {
        timer.remove();
    }
    if !closing.replace(true) {
        model.borrow_mut().shutdown();
    }
    if smoke || capture {
        let value = result
            .borrow_mut()
            .take()
            .ok_or("GTK4 diagnostic window closed before completion")??;
        println!("{value}");
    }
    if exit != glib::ExitCode::SUCCESS {
        return Err(format!("GTK4 application exited with {exit:?}"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(port: u8, committed: &str) -> SerialRow {
        SerialRow {
            config: SerialConfig {
                port,
                baud_rate: 115200,
                data_bits: 8,
                parity: "none".into(),
                stop_bits: 1,
            },
            pins: (17, 18),
            committed_endpoint: committed.into(),
            endpoint: committed.into(),
            status: "test".into(),
            pending: vec![0, 255],
            bridge: None,
            closed: false,
        }
    }

    #[test]
    fn editable_draft_cannot_release_a_committed_com_pair_reservation() {
        let mut rows = BTreeMap::from([(0, row(0, "COM11:COM12")), (1, row(1, "COM31:COM32"))]);
        rows.get_mut(&0).unwrap().endpoint = "COM21:COM22".into();
        rows.get_mut(&1).unwrap().endpoint = "COM12:COM13".into();
        assert!(commit_serial_selection(&mut rows, 1)
            .unwrap_err()
            .contains("monitor side"));
        assert_eq!(rows[&0].committed_endpoint, "COM11:COM12");
        assert_eq!(rows[&1].committed_endpoint, "COM31:COM32");
        assert_eq!(
            rows[&1].pending,
            [0, 255],
            "Rejected selection must not discard startup output"
        );

        // Only explicitly committing the first UART's new selection releases
        // its old pair for a second UART; reset uses these committed values.
        commit_serial_selection(&mut rows, 0).unwrap();
        commit_serial_selection(&mut rows, 1).unwrap();
        assert_eq!(rows[&0].committed_endpoint, "COM21:COM22");
        assert_eq!(rows[&1].committed_endpoint, "COM12:COM13");
        rows.get_mut(&0).unwrap().endpoint = "COM12:COM13".into();
        let committed = rows
            .iter()
            .map(|(&port, row)| (port, row.committed_endpoint.clone()))
            .collect();
        options::validate_serial(&committed).unwrap();
    }

    #[test]
    fn selection_ignores_uncommitted_invalid_drafts_and_normalizes_only_the_candidate() {
        let mut rows = BTreeMap::from([(0, row(0, "COM11:COM12")), (1, row(1, "auto"))]);
        rows.get_mut(&0).unwrap().endpoint = "unfinished edit".into();
        rows.get_mut(&1).unwrap().endpoint = " com21:com22 ".into();
        commit_serial_selection(&mut rows, 1).unwrap();
        assert_eq!(rows[&0].committed_endpoint, "COM11:COM12");
        assert_eq!(rows[&0].endpoint, "unfinished edit");
        assert_eq!(rows[&1].committed_endpoint, "COM21:COM22");
        assert_eq!(rows[&1].endpoint, "COM21:COM22");
    }
}
