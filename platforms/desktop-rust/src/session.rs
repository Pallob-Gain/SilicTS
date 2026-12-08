// uVM in-process desktop session. Project license not yet selected.
use serde_json::{Value, json};
use std::collections::{BTreeMap, VecDeque};
use std::fs::File;
use std::io::BufReader;
use std::path::Path;
use uvm_runtime::{MAX_PACKAGE_BYTES, MAX_SERIAL_TX_BYTES, Package, Runtime};

#[path = "../../common/asset_files.rs"]
mod asset_files;
#[path = "worker.rs"]
mod worker;

pub const MAX_LOG_LINES: usize = 256;
pub const MAX_LOG_CHARS: usize = 65536;

fn console_line_break(character: char) -> bool {
    matches!(
        character,
        '\n' | '\r'
            | '\u{b}'
            | '\u{c}'
            | '\u{1c}'
            | '\u{1d}'
            | '\u{1e}'
            | '\u{85}'
            | '\u{2028}'
            | '\u{2029}'
    )
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LogEntry {
    pub level: String,
    pub text: String,
}

pub struct Session {
    runtime: Option<Runtime>,
    worker: Option<worker::Worker>,
    asset_package: Option<Package>,
    snapshot_generation: u64,
    canvas_acknowledged: BTreeMap<usize, (u64, u64)>,
    pub snapshot: Value,
    pub description: Value,
    pub assets: Value,
    pub logs: VecDeque<LogEntry>,
    pending_tx: Vec<(u8, Vec<u8>)>,
    log_chars: usize,
    /// Start of the last animation frame of an in-process runtime.
    frame_started: std::time::Instant,
}

impl Session {
    pub fn load(path: &Path, budget: u64) -> Result<Self, String> {
        let package = load_package(path)?;
        let description: Value =
            serde_json::from_str(&package.description_json()).map_err(|error| error.to_string())?;
        let assets = json!({"type":"asset-index", "assets": description["assets"]});
        let runtime = Runtime::new(package, budget)?;
        let snapshot =
            serde_json::from_str(&runtime.snapshot_json()?).map_err(|error| error.to_string())?;
        let mut session = Self {
            runtime: Some(runtime),
            worker: None,
            asset_package: None,
            snapshot_generation: 0,
            canvas_acknowledged: BTreeMap::new(),
            frame_started: std::time::Instant::now(),
            snapshot: Value::Null,
            description,
            assets,
            logs: VecDeque::new(),
            pending_tx: Vec::new(),
            log_chars: 0,
        };
        session.accept(snapshot)?;
        Ok(session)
    }

    /// Open immutable metadata on the UI thread; application code starts only
    /// on its worker. Even an infinite startup cannot block opening the window.
    pub fn load_async(path: &Path, budget: u64) -> Result<Self, String> {
        Self::load_async_with_audio(path, budget, crate::audio::Settings::silent())
    }
    pub fn load_async_with_audio(
        path: &Path,
        budget: u64,
        audio: crate::audio::Settings,
    ) -> Result<Self, String> {
        let package = load_package(path)?;
        let metadata = package.description_json();
        let description: Value =
            serde_json::from_str(&metadata).map_err(|error| error.to_string())?;
        let assets = json!({"type":"asset-index", "assets": description["assets"]});
        let snapshot = json!({"type":"snapshot", "application":description["application"],
            "assets":description["assets"], "states":[], "widgets":[], "updates":[],
            "gpio":[], "serial":[], "serialTx":[], "logs":[], "logLevels":[],
            "faulted":false, "disposed":false, "failure":null, "metrics":{}});
        let worker = worker::Worker::start_with_audio(path.to_owned(), budget, metadata, audio)?;
        Ok(Self {
            runtime: None,
            worker: Some(worker),
            asset_package: Some(package),
            snapshot_generation: 0,
            canvas_acknowledged: BTreeMap::new(),
            frame_started: std::time::Instant::now(),
            snapshot,
            description,
            assets,
            logs: VecDeque::new(),
            pending_tx: Vec::new(),
            log_chars: 0,
        })
    }

    pub fn is_busy(&self) -> bool {
        self.worker.as_ref().is_some_and(worker::Worker::busy)
    }

    /// Accept at most one completed command; never wait for application code.
    pub fn poll(&mut self) -> Result<Option<String>, String> {
        if let Some(runtime) = &mut self.runtime {
            // Animation frames at most 60 times a second, as in the worker.
            let frame = runtime.has_animation_frames()
                && self.frame_started.elapsed() >= std::time::Duration::from_micros(16_667);
            if frame {
                self.frame_started = std::time::Instant::now();
            }
            if runtime.poll_events() || (frame && runtime.animation_frame()) {
                let snapshot = runtime.snapshot_json()?;
                self.accept_reply(
                    serde_json::from_str(&snapshot).map_err(|error| error.to_string())?,
                )?;
                return Ok(Some("events".into()));
            }
            return Ok(None);
        }
        let Some(worker) = &mut self.worker else {
            return Ok(None);
        };
        let Some(reply) = worker.poll()? else {
            return Ok(None);
        };
        let value: Value =
            serde_json::from_str(&reply.result?).map_err(|error| error.to_string())?;
        self.accept_reply(value)?;
        self.snapshot_generation = reply.generation;
        Ok(Some(reply.command))
    }

    /// Consume only batches successfully applied by LVGL. Sync merely stages
    /// JSON metadata; call this after a successful native update or paint.
    pub fn acknowledge_canvases(&mut self, renderer: &uvm_lvgl::Renderer) -> Result<(), String> {
        let mut applied = Vec::new();
        if let Some(widgets) = self.snapshot["widgets"].as_array() {
            for widget in widgets {
                if widget["kind"] != "Canvas" || widget["config"]["mode"] != "2d" {
                    continue;
                }
                let Some(id) = widget["id"]
                    .as_u64()
                    .and_then(|id| usize::try_from(id).ok())
                else {
                    continue;
                };
                let through = renderer.canvas_sequence(id);
                if through == 0
                    || self
                        .canvas_acknowledged
                        .get(&id)
                        .is_some_and(|&(generation, previous)| {
                            generation == self.snapshot_generation && previous >= through
                        })
                {
                    continue;
                }
                applied.push((id, through));
            }
        }
        if applied.is_empty() {
            return Ok(());
        }
        if let Some(runtime) = &mut self.runtime {
            for &(id, through) in &applied {
                runtime.acknowledge_canvas(id, through)?;
            }
        } else if let Some(worker) = &mut self.worker {
            worker.acknowledge_canvas(self.snapshot_generation, &applied)?;
        }
        for (id, through) in applied {
            self.canvas_acknowledged
                .insert(id, (self.snapshot_generation, through));
        }
        Ok(())
    }

    pub fn close(&mut self) {
        if let Some(worker) = &mut self.worker {
            worker.close();
        }
        if let Some(runtime) = &mut self.runtime {
            runtime.command("dispose");
        }
    }

    pub fn command(&mut self, command: &str) -> Result<(), String> {
        if command.len() > 8256 || command.contains(['\r', '\n']) {
            return Err("Invalid or oversized runtime command".into());
        }
        let command = command.trim();
        if matches!(command, "reset" | "dispose") {
            self.canvas_acknowledged.clear();
        }
        if command == "quit" {
            return Err("Close the session instead of issuing quit".into());
        }
        if command == "assets" {
            return Ok(());
        }
        if let Some(worker) = &mut self.worker {
            worker.command(command)?;
            if command == "reset" {
                self.clear_logs();
                self.pending_tx.clear();
            }
            return Ok(());
        }
        let reply = self
            .runtime
            .as_mut()
            .ok_or("Runtime session ended")?
            .command(command)
            .ok_or("Runtime session ended")?;
        let reply: Value = serde_json::from_str(&reply).map_err(|error| error.to_string())?;
        if command == "reset" {
            self.clear_logs();
            self.pending_tx.clear();
        }
        self.accept_reply(reply)
    }

    fn accept_reply(&mut self, reply: Value) -> Result<(), String> {
        if reply["type"] == "error" {
            return Err(reply["message"]
                .as_str()
                .unwrap_or("Runtime rejected command")
                .into());
        }
        self.accept(reply)
    }

    pub fn is_faulted(&self) -> bool {
        self.snapshot["faulted"] == true
    }
    pub fn is_disposed(&self) -> bool {
        self.snapshot["disposed"] == true
    }
    pub fn take_serial_tx(&mut self) -> Vec<(u8, Vec<u8>)> {
        std::mem::take(&mut self.pending_tx)
    }
    /// Read one verified image on demand without executing a command or replaying
    /// logs/serial output. The caller owns and releases this short-lived buffer.
    pub fn load_asset(&self, id: usize) -> Result<Vec<u8>, String> {
        if let Some(package) = &self.asset_package {
            package.read_asset(id)
        } else {
            self.runtime
                .as_ref()
                .ok_or("Runtime session ended")?
                .read_asset(id)
        }
    }
    /// Bind verified immutable fonts on the GUI owner thread before scene sync.
    pub fn install_fonts(&self, renderer: &mut uvm_lvgl::Renderer) -> Result<(), String> {
        let (families, default, count) = if let Some(package) = &self.asset_package {
            (
                package.font_families(),
                package.default_font_family(),
                package.font_descriptors().len(),
            )
        } else {
            let runtime = self.runtime.as_ref().ok_or("Runtime session ended")?;
            (
                runtime.font_families(),
                runtime.default_font_family(),
                runtime.font_descriptors().len(),
            )
        };
        let Some(default) = default else {
            return Ok(());
        };
        let families = families
            .iter()
            .map(|f| uvm_lvgl::FontFamily {
                normal: f.normal,
                bold: f.bold,
            })
            .collect();
        let mut fonts: Vec<Box<dyn AsRef<[u8]>>> = Vec::with_capacity(count);
        for id in 0..count {
            let font = if let Some(package) = &self.asset_package {
                package.load_font(id)?
            } else {
                self.runtime.as_ref().unwrap().load_font(id)?
            };
            fonts.push(Box::new(font));
        }
        // Runtime validation establishes TinyTTF's supported bounded table profile.
        // ValidatedFont owns immutable address-stable storage throughout native use.
        unsafe { renderer.install_fonts(fonts, families, default) }
    }
    pub fn clear_logs(&mut self) {
        self.logs.clear();
        self.log_chars = 0;
    }

    pub fn append_log(&mut self, level: &str, text: &str) {
        // Match console line boundaries, including standalone CR and Unicode
        // separators, without inventing a blank line after a trailing newline.
        let normalized = text.replace("\r\n", "\n");
        let lines: Vec<_> = normalized.split_terminator(console_line_break).collect();
        for line in if lines.is_empty() { vec![""] } else { lines } {
            let text: String = line
                .chars()
                .rev()
                .take(MAX_LOG_CHARS - 1)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect();
            let size = text.chars().count() + 1;
            while self.logs.len() >= MAX_LOG_LINES || self.log_chars + size > MAX_LOG_CHARS {
                if let Some(removed) = self.logs.pop_front() {
                    self.log_chars -= removed.text.chars().count() + 1;
                } else {
                    break;
                }
            }
            self.log_chars += size;
            self.logs.push_back(LogEntry {
                level: if level == "error" { "error" } else { "log" }.into(),
                text,
            });
        }
    }

    fn append_failure(&mut self, failure: &Value) {
        let description = if failure["kind"] == "runtime" {
            "Runtime error"
        } else if failure["name"] == "Error" {
            "Uncaught Error"
        } else {
            "Uncaught throw"
        };
        let prefix = format!("PANIC: {description}: ");
        let function: String = failure["function"]
            .as_str()
            .unwrap_or("unknown")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(200)
            .collect();
        let context: String = format!(
            "\n  in {} ({})",
            function,
            failure["phase"].as_str().unwrap_or("unknown")
        )
        .chars()
        .take(256)
        .collect();
        let available = MAX_LOG_CHARS - prefix.chars().count() - context.chars().count() - 2;
        let message: String = failure["message"]
            .as_str()
            .unwrap_or("Application failed")
            .chars()
            .take(available)
            .collect();
        let message = message
            .replace("\r\n", "\n")
            .split_terminator(console_line_break)
            .take(MAX_LOG_LINES - 2)
            .collect::<Vec<_>>()
            .join("\n");
        // Reserve both the panic marker and location before applying the console
        // bounds, so a long or multiline thrown value cannot hide the failure.
        self.append_log("error", &format!("{prefix}{message}{context}"));
    }

    fn accept(&mut self, snapshot: Value) -> Result<(), String> {
        if snapshot["type"] != "snapshot" {
            return Err("Runtime did not return a snapshot".into());
        }
        let outputs = decode_tx(&snapshot)?;
        let total: usize = self
            .pending_tx
            .iter()
            .chain(&outputs)
            .map(|(_, bytes)| bytes.len())
            .sum();
        if total > MAX_SERIAL_TX_BYTES {
            self.pending_tx.clear();
            return Err(
                "Pending serial output exceeds 65536 bytes; drain output between commands".into(),
            );
        }
        if snapshot["disposed"] == true || snapshot["faulted"] == true {
            self.pending_tx.clear();
        } else {
            self.pending_tx.extend(outputs);
        }
        let logs = snapshot["logs"]
            .as_array()
            .ok_or("Snapshot is missing logs")?;
        let levels = snapshot["logLevels"]
            .as_array()
            .ok_or("Snapshot is missing log levels")?;
        if logs.len() != levels.len() || logs.len() > MAX_LOG_LINES {
            return Err("Invalid runtime log metadata".into());
        }
        for (entry, level) in logs.iter().zip(levels) {
            self.append_log(
                level.as_str().ok_or("Invalid log level")?,
                entry.as_str().ok_or("Invalid log entry")?,
            );
        }
        let failure = &snapshot["failure"];
        if snapshot["faulted"] == true && failure != &self.snapshot["failure"] {
            self.append_failure(failure);
        }
        self.snapshot = snapshot;
        Ok(())
    }
}

fn load_package(path: &Path) -> Result<Package, String> {
    // Reject devices/FIFOs before opening; reads retain pixels in the file and
    // use the normal bounded, checksummed one-image path only when requested.
    let metadata =
        std::fs::metadata(path).map_err(|error| format!("Cannot inspect package: {error}"))?;
    if !metadata.is_file() || metadata.len() > MAX_PACKAGE_BYTES as u64 {
        return Err("Package must be a regular file no larger than 8 MiB".into());
    }
    let file = File::open(path).map_err(|error| format!("Cannot open package: {error}"))?;
    let metadata = file.metadata().map_err(|error| error.to_string())?;
    if !metadata.is_file() || metadata.len() > MAX_PACKAGE_BYTES as u64 {
        return Err("Package must be a regular file no larger than 8 MiB".into());
    }
    let mut package = Package::from_reader(BufReader::new(file))?;
    package.set_filesystem_source(path)?;
    package.set_asset_source(Box::new(asset_files::AssetFiles::new(path)?));
    Ok(package)
}

fn decode_tx(snapshot: &Value) -> Result<Vec<(u8, Vec<u8>)>, String> {
    let records = snapshot["serialTx"]
        .as_array()
        .ok_or("Missing serial output")?;
    let mut outputs = Vec::new();
    let mut total = 0;
    if records.len() > 3 {
        return Err("Too many serial outputs".into());
    }
    for record in records {
        let port = record["port"]
            .as_u64()
            .filter(|value| *value <= 2)
            .ok_or("Invalid serial port")? as u8;
        let text = record["data"].as_str().ok_or("Invalid serial bytes")?;
        if text.len() % 2 != 0
            || text.len() > MAX_SERIAL_TX_BYTES * 2
            || !text.bytes().all(|value| value.is_ascii_hexdigit())
        {
            return Err("Invalid serial output encoding".into());
        }
        let bytes = text
            .as_bytes()
            .chunks_exact(2)
            .map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap())
            .collect::<Vec<_>>();
        total += bytes.len();
        if total > MAX_SERIAL_TX_BYTES {
            return Err("Serial output exceeds 65536 bytes".into());
        }
        outputs.push((port, bytes));
    }
    Ok(outputs)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::{Duration, Instant};

    struct WorkerFixture(std::path::PathBuf);
    impl WorkerFixture {
        fn new(infinite: bool) -> Self {
            // A complete UVM2 startup fixture, encoded without a compiler or
            // installed Node dependency. Infinite code has only JUMP 0.
            let mut payload = Vec::new();
            let word = |out: &mut Vec<u8>, value: u16| out.extend(value.to_le_bytes());
            let string = |out: &mut Vec<u8>, value: &str| {
                out.extend((value.len() as u32).to_le_bytes());
                out.extend(value.as_bytes());
            };
            word(&mut payload, 2);
            payload.push(0);
            payload.push(3);
            string(&mut payload, "startup");
            word(&mut payload, 0); // states
            word(&mut payload, 1); // functions
            word(&mut payload, 1); // name
            word(&mut payload, 1); // registers
            payload.extend((if infinite { 1u32 } else { 2u32 }).to_le_bytes());
            if infinite {
                payload.extend([14, 0, 0, 0, 0, 0, 0, 0]);
            } else {
                payload.extend([0, 0, 0, 0, 0, 0, 0, 0]);
                payload.extend([16, 0, 0, 0, 0, 0, 0, 0]);
            }
            for _ in 0..4 {
                word(&mut payload, 0);
            } // widgets, bindings, events, startup
            string(&mut payload, "desktop");
            string(&mut payload, "desktop");
            string(&mut payload, "1");
            word(&mut payload, 0); // buses
            word(&mut payload, 0); // GPIO
            payload.push(0); // no display
            let mut crc = u32::MAX;
            for byte in &payload {
                crc ^= u32::from(*byte);
                for _ in 0..8 {
                    crc = (crc >> 1) ^ (0xedb8_8320 & 0u32.wrapping_sub(crc & 1));
                }
            }
            let mut binary = b"UVM2".to_vec();
            word(&mut binary, 2);
            word(&mut binary, 2);
            binary.extend((payload.len() as u32).to_le_bytes());
            binary.extend((!crc).to_le_bytes());
            binary.extend(payload);
            Package::from_bytes(&binary).unwrap();
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            let path = std::env::temp_dir().join(format!(
                "uvm-worker-{}-{}.uvm",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            std::fs::write(&path, binary).unwrap();
            Self(path)
        }
    }
    impl Drop for WorkerFixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }
    fn wait_for_worker(session: &mut Session) {
        let deadline = Instant::now() + Duration::from_secs(3);
        while session.is_busy() {
            session.poll().unwrap();
            assert!(
                Instant::now() < deadline,
                "Worker did not respond to cancellation"
            );
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    #[test]
    fn execution_worker_opens_and_stops_infinite_startup_without_blocking_ui() {
        let fixture = WorkerFixture::new(true);
        let mut session = Session::load_async(&fixture.0, 0).unwrap();
        assert!(session.is_busy());
        assert_eq!(session.description["application"]["chip"], "desktop");
        session.command("dispose").unwrap();
        wait_for_worker(&mut session);
        assert!(session.is_disposed());
        // Reset uses a fresh token; stopping it immediately must not resurrect
        // an earlier reset/startup reply or clear the newer cancellation.
        for _ in 0..16 {
            session.command("reset").unwrap();
        }
        session.command("dispose").unwrap();
        wait_for_worker(&mut session);
        assert!(session.is_disposed());
        session.command("reset").unwrap();
        session.close();
    }

    #[test]
    fn execution_worker_reset_reuses_package_and_clears_only_its_old_control() {
        let fixture = WorkerFixture::new(false);
        let mut session = Session::load_async(&fixture.0, 0).unwrap();
        wait_for_worker(&mut session);
        assert!(!session.is_faulted());
        assert!(!session.is_disposed());
        let initial = session.snapshot.clone();
        session.command("dispose").unwrap();
        wait_for_worker(&mut session);
        assert!(session.is_disposed());
        // Reset must not reload a modified/replaced input file.
        std::fs::write(&fixture.0, b"no longer a package").unwrap();
        session.command("reset").unwrap();
        wait_for_worker(&mut session);
        assert_eq!(session.snapshot, initial);
        session.close();
    }

    fn session() -> Session {
        // Minimal verified UVM3: console.log("boot"); UART1.write("hello").
        // The fixture is independent of Node, installed packages, and host files.
        let bytes = [
            85, 86, 77, 51, 3, 0, 3, 0, 162, 0, 0, 0, 109, 144, 144, 187, 6, 0, 3, 0, 0, 0, 0, 3,
            2, 0, 0, 0, 123, 125, 3, 7, 0, 0, 0, 115, 116, 97, 114, 116, 117, 112, 3, 4, 0, 0, 0,
            98, 111, 111, 116, 3, 5, 0, 0, 0, 104, 101, 108, 108, 111, 0, 0, 0, 1, 0, 2, 0, 2, 0,
            6, 0, 0, 0, 0, 0, 3, 0, 0, 0, 0, 0, 18, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4, 0, 0, 0, 0, 0,
            22, 0, 0, 0, 0, 0, 0, 0, 0, 1, 5, 0, 0, 0, 0, 0, 16, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            0, 0, 0, 0, 7, 0, 0, 0, 100, 101, 115, 107, 116, 111, 112, 7, 0, 0, 0, 100, 101, 115,
            107, 116, 111, 112, 1, 0, 0, 0, 49, 0, 0, 0, 0, 0, 1, 0, 1, 17, 0, 18, 0, 0, 194, 1, 0,
            8, 0, 1, 255, 255,
        ];
        let package = Package::from_bytes(&bytes).unwrap();
        let description = serde_json::from_str(&package.description_json()).unwrap();
        let assets = json!({"type":"asset-index", "assets":[]});
        let runtime = Runtime::new(package, uvm_runtime::DEFAULT_BUDGET).unwrap();
        let snapshot = serde_json::from_str(&runtime.snapshot_json().unwrap()).unwrap();
        let mut session = Session {
            runtime: Some(runtime),
            worker: None,
            asset_package: None,
            snapshot_generation: 0,
            canvas_acknowledged: BTreeMap::new(),
            frame_started: std::time::Instant::now(),
            snapshot: Value::Null,
            description,
            assets,
            logs: VecDeque::new(),
            pending_tx: Vec::new(),
            log_chars: 0,
        };
        session.accept(snapshot).unwrap();
        session
    }

    #[test]
    fn console_preserves_blank_lines_unicode_and_severity_with_strict_bounds() {
        let mut session = session();
        session.clear_logs();
        session.append_log("error", "first\r\n\rsecond\u{2028}🙂\n");
        assert_eq!(
            session
                .logs
                .iter()
                .map(|line| line.text.as_str())
                .collect::<Vec<_>>(),
            ["first", "", "second", "🙂"]
        );
        assert!(session.logs.iter().all(|line| line.level == "error"));
        session.append_log("log", "");
        assert_eq!(session.logs.back().unwrap().text, "");

        for number in 0..300 {
            session.append_log("log", &number.to_string());
        }
        assert_eq!(session.logs.len(), MAX_LOG_LINES);
        assert_eq!(session.logs.front().unwrap().text, "44");
        session.append_log("error", &"🙂".repeat(MAX_LOG_CHARS + 10));
        assert_eq!(session.logs.len(), 1);
        assert_eq!(session.logs[0].text.chars().count(), MAX_LOG_CHARS - 1);
        assert_eq!(session.log_chars, MAX_LOG_CHARS);
        assert!(
            session.logs[0]
                .text
                .chars()
                .all(|character| character == '🙂')
        );
        session.append_log("log", "after");
        assert_eq!(session.logs.len(), 1);
        assert_eq!(session.log_chars, 6);
    }

    #[test]
    fn command_logs_and_serial_output_are_consumed_once_and_reset_is_fresh() {
        let mut session = session();
        let assets = session.assets.clone();
        assert_eq!(session.logs[0].text, "boot");
        assert_eq!(session.take_serial_tx(), [(1, b"hello".to_vec())]);
        assert!(session.take_serial_tx().is_empty());
        session.command("assets").unwrap();
        session.command("snapshot").unwrap();
        assert_eq!(session.logs.len(), 1);
        assert!(session.take_serial_tx().is_empty());
        assert_eq!(session.assets, assets);

        let snapshot = session.snapshot.clone();
        for invalid in ["quit", "snapshot\nreset", "gpio 0 1", "serial 9 ff"] {
            assert!(session.command(invalid).is_err());
            assert_eq!(session.snapshot, snapshot);
        }
        session.clear_logs();
        session.command("snapshot").unwrap();
        assert!(session.logs.is_empty());
        session.command("reset").unwrap();
        assert_eq!(session.logs.len(), 1);
        assert_eq!(session.logs[0].text, "boot");
        assert_eq!(session.take_serial_tx(), [(1, b"hello".to_vec())]);
        session.command("reset").unwrap();
        session.command("dispose").unwrap();
        assert!(session.take_serial_tx().is_empty());
        assert!(session.is_disposed());
        session.command("reset").unwrap();
        assert!(!session.is_disposed());
        assert_eq!(session.take_serial_tx(), [(1, b"hello".to_vec())]);
    }

    #[test]
    fn panic_preserves_marker_and_location_with_full_console_and_long_thrown_values() {
        let mut session = session();
        for (kind, name, description, message) in [
            (
                "exception",
                "Error",
                "Uncaught Error",
                "🙂".repeat(MAX_LOG_CHARS),
            ),
            (
                "exception",
                "ThrownValue",
                "Uncaught throw",
                "line\n".repeat(300),
            ),
            (
                "runtime",
                "RuntimeError",
                "Runtime error",
                "Instruction budget exceeded".into(),
            ),
        ] {
            session.clear_logs();
            for _ in 0..MAX_LOG_LINES {
                session.append_log("log", "old log");
            }
            let mut snapshot = session.snapshot.clone();
            snapshot["logs"] = serde_json::json!([]);
            snapshot["logLevels"] = serde_json::json!([]);
            snapshot["serialTx"] = serde_json::json!([]);
            snapshot["faulted"] = true.into();
            snapshot["disposed"] = true.into();
            snapshot["failure"] = serde_json::json!({
                "kind":kind,"name":name,"message":message,
                "function":"click handler","phase":"click","pc":1
            });
            session.accept(snapshot.clone()).unwrap();
            let panic = session
                .logs
                .iter()
                .find(|entry| entry.text.starts_with("PANIC:"))
                .unwrap();
            assert!(panic.text.starts_with(&format!("PANIC: {description}: ")));
            assert_eq!(panic.level, "error");
            assert_eq!(
                session.logs.back().unwrap().text,
                "  in click handler (click)"
            );
            assert!(session.logs.len() <= MAX_LOG_LINES);
            assert!(session.log_chars <= MAX_LOG_CHARS);
            assert!(session.take_serial_tx().is_empty());
            let logs = session.logs.clone();
            session.accept(snapshot).unwrap();
            assert_eq!(
                session.logs, logs,
                "Repeated snapshots must not repeat panic diagnostics"
            );
        }
    }
}
