// uVM shared interpreter/AOT command-line host. Project license not yet selected.
// Filesystem and process I/O belong to the host, not the execution core.
use std::collections::VecDeque;
use std::ffi::OsString;
use std::fs::File;
use std::io::{self, BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
#[path = "asset_files.rs"]
mod asset_files;
use uvm_runtime::{
    protocol, ExecutionControl, Package, Runtime, DEFAULT_BUDGET, MAX_PACKAGE_BYTES,
};

/// Loads a host native registry (`uvm-host-natives-v1`, see
/// docs/native-libraries-guide.md): its descriptors and whether its shared
/// library is loaded. A metadata-only registry has no library and supports only
/// `--inspect`. Hosts supply the loader so generated AOT executables, which
/// link their native libraries statically, never contain it.
#[allow(dead_code)]
pub type NativeRegistryLoader =
    fn(&Path) -> Result<(&'static [uvm_runtime::native::Binding], bool), String>;

// Native text input may carry 8 KiB of JSON plus the command and widget ID.
const MAX_COMMAND_BYTES: usize = 8256;
const MAX_PENDING_COMMANDS: usize = 16;

// Ordinary protocol commands remain ordered, including prebuffered reset/quit.
// Explicit host-only `interrupt reset|dispose|quit` can stop startup or a callback
// from the input thread. The reader never borrows VM state or runs application code.
enum InputRequest {
    Command(Result<String, String>, Option<ExecutionControl>),
    Finished(Result<(), String>),
    Timeout,
}

struct InputState {
    pending: VecDeque<Result<String, String>>,
    urgent: Option<&'static str>,
    control: ExecutionControl,
    finished: Option<Result<(), String>>,
    overflow: bool,
    closed: bool,
}

impl InputState {
    fn push(&mut self, line: Result<String, String>) {
        let urgent = match line.as_ref().map(|line| line.trim()) {
            Ok("interrupt reset") => Some("reset"),
            Ok("interrupt dispose") => Some("dispose"),
            Ok("interrupt quit") => Some("quit"),
            _ => None,
        };
        if let Some(command) = urgent {
            self.control.cancel();
            self.urgent = Some(command);
            self.pending.clear();
            self.overflow = false;
            return;
        }
        if self.pending.len() == MAX_PENDING_COMMANDS {
            self.overflow = true;
            return;
        }
        let line = match line {
            Ok(line) if line.split_whitespace().next() == Some("interrupt") => {
                Err("interrupt expects reset, dispose or quit".into())
            }
            line => line,
        };
        self.pending.push_back(line);
    }

    fn take(&mut self) -> Option<InputRequest> {
        let (line, urgent) = if let Some(command) = self.urgent.take() {
            (Ok(command.to_owned()), true)
        } else if let Some(line) = self.pending.pop_front() {
            (line, false)
        } else if self.overflow {
            self.overflow = false;
            return Some(InputRequest::Command(
                Err(
                    "console command queue exceeded 16 entries; excess commands were discarded"
                        .into(),
                ),
                None,
            ));
        } else {
            return self.finished.take().map(InputRequest::Finished);
        };
        let replace = line
            .as_ref()
            .is_ok_and(|line| line.trim() == "reset" || (urgent && line.trim() == "dispose"));
        let control = if replace {
            // Publish the new generation while holding the same lock used by
            // interrupt requests. A later interrupt can cancel this generation
            // even before Runtime::reset starts; no reset clears that signal.
            self.control = ExecutionControl::default();
            Some(self.control.clone())
        } else {
            None
        };
        Some(InputRequest::Command(line, control))
    }
}

struct ConsoleInput {
    shared: Arc<(Mutex<InputState>, Condvar)>,
}

impl ConsoleInput {
    fn start() -> Result<Self, String> {
        let shared = Arc::new((
            Mutex::new(InputState {
                pending: VecDeque::new(),
                urgent: None,
                control: ExecutionControl::default(),
                finished: None,
                overflow: false,
                closed: false,
            }),
            Condvar::new(),
        ));
        let reader = shared.clone();
        std::thread::Builder::new()
            .name("uvm-console".into())
            .spawn(move || {
                let stdin = io::stdin();
                let mut input = stdin.lock();
                loop {
                    let line = command_line(&mut input);
                    let mut state = reader.0.lock().unwrap_or_else(|error| error.into_inner());
                    if state.closed {
                        break;
                    }
                    let finished = match line {
                        Ok(Some(line)) => {
                            state.push(line.map_err(str::to_owned));
                            false
                        }
                        Ok(None) => {
                            state.finished = Some(Ok(()));
                            true
                        }
                        Err(error) => {
                            state.finished = Some(Err(error.to_string()));
                            true
                        }
                    };
                    reader.1.notify_one();
                    if finished {
                        break;
                    }
                }
            })
            .map_err(|error| format!("cannot start console reader: {error}"))?;
        Ok(Self { shared })
    }

    fn control(&self) -> ExecutionControl {
        self.shared
            .0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .control
            .clone()
    }

    fn next(&self) -> InputRequest {
        let (lock, wake) = &*self.shared;
        let mut state = lock.lock().unwrap_or_else(|error| error.into_inner());
        if let Some(request) = state.take() {
            return request;
        }
        state = wake
            .wait_timeout(state, Duration::from_millis(10))
            .unwrap_or_else(|error| error.into_inner())
            .0;
        state.take().unwrap_or(InputRequest::Timeout)
    }
}

impl Drop for ConsoleInput {
    fn drop(&mut self) {
        // stdin may still be blocked in a read. This process-scoped reader owns
        // only its mailbox; process exit releases it, never an application VM.
        self.shared
            .0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .closed = true;
        self.shared.1.notify_one();
    }
}

// Consume overlong lines without retaining them or interpreting their suffix.
fn command_line(reader: &mut impl BufRead) -> io::Result<Option<Result<String, &'static str>>> {
    let mut bytes = Vec::new();
    let mut too_long = false;
    loop {
        let buffer = reader.fill_buf()?;
        if buffer.is_empty() {
            if bytes.is_empty() && !too_long {
                return Ok(None);
            }
            break;
        }
        let newline = buffer.iter().position(|byte| *byte == b'\n');
        let consumed = newline.map_or(buffer.len(), |index| index + 1);
        if !too_long {
            if bytes.len() + consumed > MAX_COMMAND_BYTES {
                too_long = true;
                bytes.clear();
            } else {
                bytes.extend_from_slice(&buffer[..consumed]);
            }
        }
        reader.consume(consumed);
        if newline.is_some() {
            break;
        }
    }
    if too_long {
        return Ok(Some(Err("command line exceeds 8256 bytes")));
    }
    Ok(Some(
        String::from_utf8(bytes).map_err(|_| "command must be UTF-8"),
    ))
}

struct Options {
    budget: u64,
    unchecked_types: bool,
    typed_debug: bool,
    inspect: bool,
    iterations: Option<usize>,
    warmup: usize,
    command: String,
    native_registry: Option<PathBuf>,
}

fn options(mut arguments: impl Iterator<Item = OsString>) -> Result<Options, String> {
    let mut budget = DEFAULT_BUDGET;
    let mut unchecked_types = false;
    let mut typed_debug = false;
    let mut inspect = false;
    let mut iterations = None;
    let mut warmup = 10;
    let mut command = "reset".to_string();
    let mut native_registry = None;
    let mut seen = std::collections::HashSet::new();
    while let Some(option) = arguments.next() {
        let option = option.to_str().ok_or("option must be UTF-8")?;
        if !seen.insert(option.to_owned()) {
            return Err("unexpected or duplicate command-line option".into());
        }
        if option == "--typed-debug" {
            typed_debug = true;
        } else if option == "--inspect" {
            inspect = true;
        } else if option == "--unchecked-types" {
            unchecked_types = true;
        } else if option == "--native-registry" {
            native_registry = Some(
                arguments
                    .next()
                    .filter(|value| !value.is_empty())
                    .map(PathBuf::from)
                    .ok_or("--native-registry requires a registry file path")?,
            );
        } else if option == "--budget" {
            budget = arguments
                .next()
                .and_then(|value| value.to_str().and_then(|value| value.parse().ok()))
                .filter(|value| *value > 0)
                .ok_or("budget must be a positive integer")?;
        } else if option == "--benchmark" || option == "--warmup" {
            let number: usize = arguments
                .next()
                .and_then(|value| value.to_str().and_then(|value| value.parse().ok()))
                .ok_or("benchmark iterations and warmup must be integers")?;
            if option == "--benchmark" && (1..=1_000_000).contains(&number) {
                iterations = Some(number);
            } else if option == "--warmup" && number <= 10_000 {
                warmup = number;
            } else {
                return Err(
                    "benchmark iterations must be 1..1000000; warmup must be 0..10000".into(),
                );
            }
        } else if option == "--command" {
            command = arguments
                .next()
                .and_then(|value| value.into_string().ok())
                .ok_or("missing benchmark command")?;
            let click = command.strip_prefix("click ").is_some_and(|id| {
                !id.is_empty()
                    && id.bytes().all(|byte| byte.is_ascii_digit())
                    && id.parse::<usize>().is_ok_and(|id| id < 4096)
            });
            if command != "reset" && !click {
                return Err("benchmark command must be reset or click WIDGET_ID".into());
            }
        } else {
            return Err("unexpected or duplicate command-line option".into());
        }
    }
    if inspect && iterations.is_some() {
        return Err("--inspect cannot be combined with --benchmark".into());
    }
    if iterations.is_none() && (seen.contains("--warmup") || seen.contains("--command")) {
        return Err("--warmup and --command require --benchmark".into());
    }
    if inspect && unchecked_types {
        return Err("--unchecked-types requires interpreter execution".into());
    }
    if typed_debug && (inspect || iterations.is_some()) {
        return Err("--typed-debug cannot be combined with --inspect or --benchmark".into());
    }
    Ok(Options {
        typed_debug,
        budget,
        unchecked_types,
        inspect,
        iterations,
        warmup,
        command,
        native_registry,
    })
}

fn run_file(load_natives: Option<NativeRegistryLoader>) -> Result<bool, String> {
    let mut arguments = std::env::args_os().skip(1);
    let package_path = arguments.next().ok_or(
        "usage: uvm-runtime PACKAGE [--budget N] [--unchecked-types] [--typed-debug] [--inspect] [--benchmark N] [--native-registry PATH]",
    )?;
    let options = options(arguments)?;
    // Native libraries load before the package so its imports resolve against
    // their descriptors. Without the option the registry stays empty.
    let registry = match &options.native_registry {
        None => &[][..],
        Some(path) => {
            let load = load_natives.ok_or("--native-registry is not supported by this host")?;
            let (bindings, loaded) = load(path)?;
            if !loaded && !options.inspect {
                return Err(format!(
                    "native registry {} has no library; it can only be used with --inspect",
                    path.display()
                ));
            }
            bindings
        }
    };
    let metadata = std::fs::metadata(&package_path).map_err(|error| error.to_string())?;
    if !metadata.is_file() || metadata.len() > MAX_PACKAGE_BYTES as u64 {
        return Err("package must be a regular file no larger than 8 MiB".into());
    }
    let file =
        File::open(&package_path).map_err(|error| format!("cannot open package: {error}"))?;
    let metadata = file.metadata().map_err(|error| error.to_string())?;
    if !metadata.is_file() || metadata.len() > MAX_PACKAGE_BYTES as u64 {
        return Err("package must be a regular file no larger than 8 MiB".into());
    }
    let mut package = Package::from_reader_with_registry(BufReader::new(file), registry)?;
    if options.unchecked_types {
        package.disable_register_checks_for_profiling();
    }
    package.set_filesystem_source(Path::new(&package_path))?;
    package.set_asset_source(Box::new(asset_files::AssetFiles::new(Path::new(
        &package_path,
    ))?));
    if options.inspect {
        let stdout = io::stdout();
        let mut output = stdout.lock();
        writeln!(output, "{}", package.description_json()).map_err(|error| error.to_string())?;
        output.flush().map_err(|error| error.to_string())?;
        return Ok(false);
    }
    let input = if options.iterations.is_none() {
        Some(ConsoleInput::start()?)
    } else {
        None
    };
    let control = input
        .as_ref()
        .map(ConsoleInput::control)
        .unwrap_or_default();
    execute(
        Runtime::new_controlled(package, options.budget, control)?,
        &options,
        "interpreter",
        input,
    )
}

fn execute(
    mut runtime: Runtime,
    options: &Options,
    backend: &str,
    input: Option<ConsoleInput>,
) -> Result<bool, String> {
    if let Some(iterations) = options.iterations {
        if runtime.is_faulted() {
            let failure = runtime
                .host_failure()
                .map(|failure| format!("{}: {}", failure.name, failure.message))
                .unwrap_or_default();
            return Err(format!("benchmark startup faulted: {failure}"));
        }
        for _ in 0..options.warmup {
            runtime.benchmark_command(&options.command)?;
        }
        let start = Instant::now();
        let mut instructions = 0u64;
        for _ in 0..iterations {
            runtime.benchmark_command(&options.command)?;
            instructions = instructions
                .checked_add(runtime.instruction_count())
                .ok_or("benchmark instruction count overflow")?;
            std::hint::black_box(&runtime);
        }
        let elapsed = start.elapsed().as_nanos();
        // Loading, warmup, snapshot encoding and output are outside the timed region.
        let mut payload = Vec::new();
        let mut writer = protocol::Writer(&mut payload);
        writer.name(backend);
        writer.u64(iterations as u64);
        writer.u64(options.warmup as u64);
        writer.u64(elapsed as u64);
        writer.u64(instructions);
        runtime.snapshot_payload(&mut payload);
        let mut frame = Vec::with_capacity(payload.len() + 11);
        protocol::frame(protocol::BENCHMARK, &payload, &mut frame);
        let stdout = io::stdout();
        let mut output = stdout.lock();
        output.write_all(&frame).map_err(|error| error.to_string())?;
        output.flush().map_err(|error| error.to_string())?;
        return Ok(false);
    }
    let input = input.ok_or("console reader is unavailable")?;
    let stdout = io::stdout();
    let mut output = stdout.lock();
    output
        .write_all(&runtime.snapshot_frame())
        .map_err(|error| error.to_string())?;
    output.flush().map_err(|error| error.to_string())?;
    let mut input_finished = false;
    loop {
        // Run one bounded event-loop turn between protocol commands. Even a
        // continuous input stream must not starve timers or Promise jobs.
        if runtime.poll_events() {
            output
                .write_all(&runtime.snapshot_frame())
                .map_err(|error| error.to_string())?;
            output.flush().map_err(|error| error.to_string())?;
        }
        if input_finished {
            if !runtime.has_pending_events() || runtime.is_faulted() {
                break;
            }
            // Each turn runs one timer. The next one may be due already.
            if runtime.idle_timeout() != Some(Duration::ZERO) {
                std::thread::sleep(Duration::from_millis(1));
            }
            continue;
        }
        let (line, control) = match input.next() {
            InputRequest::Command(line, control) => (line, control),
            InputRequest::Finished(result) => {
                result?;
                // EOF stops command input, but scheduled application work has
                // the same lifetime as it does in a normal JavaScript host.
                input_finished = true;
                continue;
            }
            InputRequest::Timeout => {
                continue;
            }
        };
        let check = (options.typed_debug && line.as_ref().is_ok_and(|command|
            matches!(command.trim(), "reset" | "dispose")))
            .then(|| runtime.host_disposal_probe());
        if let Some(control) = control {
            runtime.set_execution_control(control);
        }
        let reply = match line {
            Ok(command) => match runtime.command_frame(&command) {
                Some(reply) => reply,
                None => break,
            },
            Err(error) => protocol::error_frame(&error),
        };
        if let Some(check) = check { check()?; }
        output.write_all(&reply).map_err(|error| error.to_string())?;
        output.flush().map_err(|error| error.to_string())?;
    }
    let faulted = runtime.is_faulted();
    if options.typed_debug {
        let check = runtime.host_disposal_probe();
        drop(runtime);
        check()?;
    }
    Ok(faulted)
}

fn finish(result: Result<bool, String>) {
    match result {
        Ok(false) => {}
        Ok(true) => std::process::exit(1),
        Err(error) => {
            eprintln!("uvm-runtime: {error}");
            std::process::exit(1);
        }
    }
}

#[allow(dead_code)] // Compiled into interpreter and generated AOT hosts.
pub fn file_main() {
    finish(run_file(None));
}

/// File mode with `--native-registry` support; the host supplies the loader.
#[allow(dead_code)]
pub fn file_main_with(load_natives: NativeRegistryLoader) {
    finish(run_file(Some(load_natives)));
}

#[allow(dead_code)]
pub fn embedded_main(
    factory: fn() -> Result<(Package, uvm_runtime::aot::CompiledProgram), String>,
) {
    finish((|| {
        let options = options(std::env::args_os().skip(1))?;
        if options.unchecked_types {
            return Err("--unchecked-types requires interpreter execution".into());
        }
        if options.native_registry.is_some() {
            return Err(
                "--native-registry is not supported by linked AOT executables; their native libraries are linked statically"
                    .into(),
            );
        }
        let (mut package, compiled) = factory()?;
        let executable = std::env::current_exe().map_err(|error| error.to_string())?;
        package.set_filesystem_source(&executable)?;
        package.set_asset_source(Box::new(asset_files::AssetFiles::new(&executable)?));
        if options.inspect {
            println!("{}", package.description_json());
            return Ok(false);
        }
        let input = if options.iterations.is_none() {
            Some(ConsoleInput::start()?)
        } else {
            None
        };
        let control = input
            .as_ref()
            .map(ConsoleInput::control)
            .unwrap_or_default();
        execute(
            Runtime::new_aot_controlled(package, options.budget, compiled, control)?,
            &options,
            "llvm-aot",
            input,
        )
    })());
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mailbox() -> InputState {
        InputState {
            pending: VecDeque::new(),
            urgent: None,
            control: ExecutionControl::default(),
            finished: None,
            overflow: false,
            closed: false,
        }
    }

    #[test]
    fn urgent_commands_cancel_the_published_generation_without_losing_later_interrupts() {
        let mut input = mailbox();
        let first = input.control.clone();
        input.push(Ok("reset\n".into()));
        assert!(
            !first.is_cancelled(),
            "ordinary buffered reset must not cancel startup"
        );
        let Some(InputRequest::Command(Ok(command), Some(next))) = input.take() else {
            panic!("reset must publish a new generation");
        };
        assert_eq!(command.trim(), "reset");
        input.push(Ok("interrupt dispose\n".into()));
        assert!(
            next.is_cancelled(),
            "interrupt before reset starts must not be lost"
        );
        let Some(InputRequest::Command(Ok(command), Some(last))) = input.take() else {
            panic!("urgent disposal must publish a fresh generation");
        };
        assert_eq!(command, "dispose");
        first.cancel();
        next.cancel();
        assert!(
            !last.is_cancelled(),
            "old cancellation cannot affect the next run"
        );
    }

    #[test]
    fn urgent_recovery_overtakes_a_full_bounded_command_queue() {
        let mut input = mailbox();
        for _ in 0..100 {
            input.push(Ok("snapshot\n".into()));
        }
        assert_eq!(input.pending.len(), MAX_PENDING_COMMANDS);
        assert!(input.overflow);
        input.push(Ok("interrupt reset\n".into()));
        assert!(input.control.is_cancelled());
        assert!(input.pending.is_empty());
        assert!(!input.overflow);
        assert!(matches!(
            input.take(),
            Some(InputRequest::Command(Ok(_), Some(_)))
        ));
    }

    #[test]
    fn benchmark_options_are_bounded_and_unambiguous() {
        let parse = |args: &[&str]| options(args.iter().map(OsString::from));
        assert!(parse(&["--unchecked-types"]).unwrap().unchecked_types);
        assert!(parse(&["--unchecked-types", "--unchecked-types"]).is_err());
        assert!(parse(&["--inspect", "--unchecked-types"]).is_err());
        assert!(parse(&["--benchmark", "0"]).is_err());
        assert!(parse(&["--benchmark", "1000001"]).is_err());
        assert!(parse(&["--command", "reset"]).is_err());
        assert!(parse(&["--benchmark", "1", "--command", "quit"]).is_err());
        assert!(parse(&["--inspect", "--benchmark", "1"]).is_err());
        assert!(parse(&["--budget", "1", "--budget", "2"]).is_err());
        assert!(parse(&["--benchmark", "2", "--command", "click 3", "--warmup", "0"]).is_ok());
    }

    #[test]
    fn native_registry_option_takes_one_path() {
        let parse = |args: &[&str]| options(args.iter().map(OsString::from));
        assert!(parse(&[]).unwrap().native_registry.is_none());
        assert_eq!(
            parse(&["--native-registry", "natives.tsv", "--inspect"])
                .unwrap()
                .native_registry
                .as_deref(),
            Some(Path::new("natives.tsv"))
        );
        assert!(parse(&["--native-registry"]).is_err());
        assert!(parse(&["--native-registry", ""]).is_err());
        assert!(parse(&["--native-registry", "a.tsv", "--native-registry", "b.tsv"]).is_err());
    }

    #[test]
    fn bounded_command_reader_drains_invalid_lines() {
        let mut input = vec![b'x'; MAX_COMMAND_BYTES + 10];
        input.extend_from_slice(b"\nsnapshot\n");
        let mut cursor = io::Cursor::new(input);
        assert!(command_line(&mut cursor).unwrap().unwrap().is_err());
        assert_eq!(
            command_line(&mut cursor).unwrap().unwrap().unwrap(),
            "snapshot\n"
        );
        assert!(command_line(&mut cursor).unwrap().is_none());
    }

    #[test]
    fn command_reader_rejects_invalid_utf8_and_accepts_eof_line() {
        let mut cursor = io::Cursor::new(b"\xff\nsnapshot");
        assert!(command_line(&mut cursor).unwrap().unwrap().is_err());
        assert_eq!(
            command_line(&mut cursor).unwrap().unwrap().unwrap(),
            "snapshot"
        );
        assert!(command_line(&mut cursor).unwrap().is_none());
    }

    #[test]
    fn maximum_serial_chunk_fits_existing_command_bound() {
        let command = format!(
            "serial 2 {}\n",
            "ff".repeat(uvm_runtime::MAX_SERIAL_CHUNK_BYTES)
        );
        assert!(command.len() <= MAX_COMMAND_BYTES);
        let mut cursor = io::Cursor::new(command.as_bytes());
        assert_eq!(
            command_line(&mut cursor).unwrap().unwrap().unwrap(),
            command
        );
        assert!(command_line(&mut cursor).unwrap().is_none());
    }
}
