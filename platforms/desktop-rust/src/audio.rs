// SilicTS desktop speaker service. Owned requests only; callbacks never enter VM.
use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use uvm_runtime::audio::{AUDIO_HANDLE, Config, MAX_CHUNK, SAMPLE_RATES};
use uvm_runtime::native_async::{
    CompletionSender, NativeHandle, OperationId, Outcome, OwnedValue, Request, SendErrorKind,
    StartError,
};
const MAX_OPERATIONS: usize = 8;
static NEXT_GENERATION: AtomicU64 = AtomicU64::new(1);
fn error(code: &str, detail: &str) -> String {
    format!("{code}: {detail}")
}
fn integer(value: Option<&OwnedValue>, maximum: u32) -> Result<u32, String> {
    match value {
        Some(OwnedValue::Number(n))
            if n.is_finite() && *n >= 0.0 && *n <= maximum as f64 && n.fract() == 0.0 =>
        {
            Ok(*n as u32)
        }
        _ => Err(error("EINVAL", "Invalid audio integer")),
    }
}
use std::time::{Duration, Instant};
#[path = "audio_output.rs"]
mod output;
use output::{Codec, Output};
#[derive(Clone, Debug)]
pub struct Settings {
    pub enabled: bool,
    pub input: Option<String>,
    pub output: Option<String>,
}
impl Default for Settings {
    fn default() -> Self {
        Self {
            enabled: true,
            input: None,
            output: None,
        }
    }
}
impl Settings {
    pub fn silent() -> Self {
        Self {
            enabled: false,
            ..Self::default()
        }
    }
}
pub fn list_devices() -> Result<String, String> {
    output::list_devices()
}

struct Device {
    handle: NativeHandle,
    opened_by: OperationId,
    encoded: bool,
    output: Output,
}
struct Pending {
    request: Request,
    completion: CompletionSender,
    outcome: Option<Outcome>,
    started: Instant,
}
pub(crate) struct Service {
    settings: Settings,
    config: Config,
    device: Option<Device>,
    pending: VecDeque<Pending>,
}
impl Service {
    pub fn new(config: Config, settings: Settings) -> Self {
        Self {
            settings,
            config,
            device: None,
            pending: VecDeque::new(),
        }
    }
    pub fn storage_bytes(&self) -> usize {
        self.pending
            .iter()
            .map(|p| {
                p.request
                    .arguments
                    .iter()
                    .map(|a| match a {
                        OwnedValue::Buffer(b) => b.len(),
                        OwnedValue::String(s) => s.len(),
                        _ => 32,
                    })
                    .sum::<usize>()
                    + match &p.outcome {
                        Some(Outcome::Resolved(OwnedValue::Buffer(b))) => b.len(),
                        Some(Outcome::Resolved(OwnedValue::Data(data))) => data.storage_bytes(),
                        Some(
                            Outcome::Resolved(OwnedValue::String(s))
                            | Outcome::Rejected(s)
                            | Outcome::Trap(s),
                        ) => s.len(),
                        _ => 32,
                    }
            })
            .sum::<usize>()
            + self.device.as_ref().map_or(0, |d| d.output.storage_bytes())
    }
    pub fn start(
        &mut self,
        request: Request,
        completion: CompletionSender,
    ) -> Result<(), StartError> {
        // Each operation has exactly one binding version; encoded.info returns typed data.
        let expected = if request.operation == "silicts.audio.encoded.info" { 2 } else { 1 };
        if request.version != expected
            || !uvm_runtime::audio::BINDINGS.iter().any(|b| {
                b.name == request.operation && b.parameters.len() == request.arguments.len()
            })
        {
            return Err(StartError::Rejected(error(
                "EINVAL",
                "Invalid audio operation",
            )));
        }
        if self.pending.len() >= MAX_OPERATIONS {
            return Err(StartError::Rejected(error(
                "EBUSY",
                "Audio operation queue is full",
            )));
        }
        if request
            .arguments
            .iter()
            .any(|a| matches!(a,OwnedValue::Buffer(b) if b.len()>MAX_CHUNK))
        {
            return Err(StartError::Rejected(error(
                "EINVAL",
                "Audio transfer exceeds 4096 bytes",
            )));
        }
        if request.operation == "silicts.audio.close" {
            for pending in &mut self.pending {
                if pending.outcome.is_none()
                    && pending.request.arguments.first() == request.arguments.first()
                    && matches!(
                        pending.request.operation,
                        "silicts.audio.read"
                            | "silicts.audio.write"
                            | "silicts.audio.drain"
                            | "silicts.audio.encoded.write"
                            | "silicts.audio.encoded.finish"
                    )
                {
                    pending.outcome = Some(Outcome::Rejected(error(
                        "ECANCELED",
                        "Audio device is closing",
                    )));
                }
            }
        }
        self.pending.push_back(Pending {
            request,
            completion,
            outcome: None,
            started: Instant::now(),
        });
        Ok(())
    }
    pub fn poll(&mut self) {
        for _ in 0..self.pending.len() {
            let Some(mut pending) = self.pending.pop_front() else {
                break;
            };
            let outcome = if let Some(outcome) = pending.outcome.take() {
                outcome
            } else {
                match self.execute(&pending.request, pending.started) {
                    Ok(Some(value)) => Outcome::Resolved(value),
                    Ok(None) => {
                        self.pending.push_back(pending);
                        continue;
                    }
                    Err(message) => Outcome::Rejected(message),
                }
            };
            if let Err(failure) = pending.completion.complete(outcome) {
                if failure.kind == SendErrorKind::Full {
                    pending.outcome = Some(failure.outcome);
                    self.pending.push_back(pending);
                } else if self
                    .device
                    .as_ref()
                    .is_some_and(|d| d.opened_by == pending.request.id)
                {
                    self.device = None;
                }
            }
        }
    }
    pub fn cancel(&mut self, id: OperationId) {
        self.pending.retain(|p| p.request.id != id);
        if self.device.as_ref().is_some_and(|d| d.opened_by == id) {
            self.device = None;
        }
    }
    fn execute(
        &mut self,
        request: &Request,
        started: Instant,
    ) -> Result<Option<OwnedValue>, String> {
        let args = &request.arguments;
        let codec = match request.operation {
            "silicts.audio.mp3.open" => Some(Codec::Mp3),
            "silicts.audio.aac.open" => Some(Codec::Aac),
            _ => None,
        };
        let stream = request.operation == "silicts.audio.stream.open";
        if stream || codec.is_some() || request.operation == "silicts.audio.open" {
            let rate = if codec.is_some() {
                16000
            } else {
                integer(args.first(), 48000)?
            };
            let channels = if codec.is_some() {
                1
            } else {
                integer(args.get(1), 1)?
            };
            let volume = integer(
                if codec.is_some() {
                    args.first()
                } else {
                    args.get(2)
                },
                100,
            )?;
            if !SAMPLE_RATES.contains(&rate) || channels != 1 {
                return Err(error(
                    "EINVAL",
                    "Audio supports mono signed 16-bit PCM at 8000, 16000, 32000, 44100 or 48000 Hz",
                ));
            }
            if (stream || codec.is_some()) && self.config.speaker_channels == 0 {
                return Err(error("ENOTSUP", "Selected audio device has no speaker"));
            }
            if self
                .device
                .as_ref()
                .is_some_and(|d| d.opened_by != request.id)
            {
                return Err(error("EBUSY", "Audio device is already open"));
            }
            if self.device.is_none() {
                let generation = NEXT_GENERATION
                    .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_add(1))
                    .map_err(|_| error("EOVERFLOW", "Audio handle identity exhausted"))?;
                self.device = Some(Device {
                    handle: NativeHandle {
                        kind: AUDIO_HANDLE,
                        id: 1,
                        generation,
                    },
                    opened_by: request.id,
                    encoded: codec.is_some(),
                    output: Output::open(
                        rate,
                        volume as u8,
                        codec,
                        output::Selection {
                            input: self.settings.input.clone(),
                            output: self.settings.output.clone(),
                        },
                    )?,
                });
            }
            let device = self.device.as_ref().unwrap();
            match device.output.ready() {
                Err(message) => {
                    self.device = None;
                    return Err(message);
                }
                Ok(true) => return Ok(Some(OwnedValue::Handle(device.handle))),
                Ok(false) if started.elapsed() < Duration::from_secs(5) => return Ok(None),
                _ => {
                    self.device = None;
                    return Err(error(
                        "ETIMEDOUT",
                        "Opening the host audio worker timed out",
                    ));
                }
            }
        }
        let device = self
            .device
            .as_mut()
            .ok_or_else(|| error("EBADF", "Audio handle is closed"))?;
        if args.first() != Some(&OwnedValue::Handle(device.handle)) {
            return Err(error("EBADF", "Stale or foreign audio handle"));
        }
        if device.encoded
            && matches!(
                request.operation,
                "silicts.audio.read"
                    | "silicts.audio.write"
                    | "silicts.audio.drain"
                    | "silicts.audio.gain"
            )
        {
            return Err(error(
                "EINVAL",
                "PCM operations cannot use a compressed decoder",
            ));
        }
        if !device.encoded && request.operation.starts_with("silicts.audio.encoded.") {
            return Err(error("EINVAL", "Encoded operation requires a decoder"));
        }
        let value = match request.operation {
            "silicts.audio.read" => {
                if self.config.mic_channels == 0 {
                    return Err(error("ENOTSUP", "Selected audio device has no microphone"));
                }
                let count = integer(args.get(1), MAX_CHUNK as u32)? as usize;
                let timeout = integer(args.get(2), 60000)?;
                if timeout == 0 || count == 0 || count % 2 != 0 {
                    return Err(error("EINVAL", "Audio reads need 2..4096 even bytes"));
                }
                match device.output.read(count)? {
                    Some(bytes) => OwnedValue::Buffer(bytes),
                    None if started.elapsed() < Duration::from_millis(timeout as u64) => {
                        return Ok(None);
                    }
                    None => match device.output.read_partial(count)? {
                        Some(bytes) => OwnedValue::Buffer(bytes),
                        None => return Err(error("ETIMEDOUT", "Host microphone read timed out")),
                    },
                }
            }
            "silicts.audio.write" | "silicts.audio.encoded.write" => {
                if self.config.speaker_channels == 0 {
                    return Err(error("ENOTSUP", "Selected audio device has no speaker"));
                }
                let timeout = integer(args.get(2), 60000)?;
                let Some(OwnedValue::Buffer(bytes)) = args.get(1) else {
                    return Err(error("EINVAL", "Audio write requires bytes"));
                };
                if bytes.is_empty() || timeout == 0 || !device.encoded && bytes.len() % 2 != 0 {
                    return Err(error("EINVAL", "Invalid audio write length or timeout"));
                }
                match device.output.write(bytes, device.encoded)? {
                    Some(count) => OwnedValue::Number(count as f64),
                    None if started.elapsed() < Duration::from_millis(timeout as u64) => {
                        return Ok(None);
                    }
                    None => return Err(error("ETIMEDOUT", "Host audio queue is full or paused")),
                }
            }
            "silicts.audio.drain" | "silicts.audio.encoded.finish" => {
                if self.config.speaker_channels == 0 {
                    return Err(error("ENOTSUP", "Selected audio device has no speaker"));
                }
                let timeout = integer(args.get(1), 60000)?;
                if timeout == 0 {
                    return Err(error("EINVAL", "Audio drain timeout must be 1..60000 ms"));
                }
                if device.output.drain(device.encoded)? {
                    OwnedValue::Null
                } else if started.elapsed() < Duration::from_millis(timeout as u64) {
                    return Ok(None);
                } else {
                    return Err(error("ETIMEDOUT", "Host audio drain timed out"));
                }
            }
            "silicts.audio.volume" => {
                if self.config.speaker_channels == 0 {
                    return Err(error("ENOTSUP", "Selected audio device has no speaker"));
                }
                device.output.volume(integer(args.get(1), 100)? as u8);
                OwnedValue::Null
            }
            "silicts.audio.gain" => {
                if self.config.speaker_channels == 0 {
                    return Err(error("ENOTSUP", "Selected audio device has no speaker"));
                }
                let gain = integer(args.get(1), uvm_runtime::audio::MAX_OUTPUT_GAIN_DB)?;
                device.output.gain(gain as u8);
                OwnedValue::Null
            }
            "silicts.audio.encoded.pause" => {
                let Some(OwnedValue::Boolean(paused)) = args.get(1) else {
                    return Err(error("EINVAL", "Pause requires a boolean"));
                };
                device.output.pause(*paused);
                OwnedValue::Null
            }
            "silicts.audio.encoded.info" => {
                // Typed metadata only (binding version 2); JSON results were retired.
                OwnedValue::Data(device.output.snapshot().metadata())
            }
            "silicts.audio.close" => {
                self.device = None;
                OwnedValue::Null
            }
            _ => return Err(error("ENOSYS", "Unknown audio operation")),
        };
        Ok(Some(value))
    }
}

impl uvm_runtime::host_services::Provider for Service {
    fn handles(&self, operation: &str) -> bool {
        uvm_runtime::audio::BINDINGS
            .iter()
            .any(|binding| binding.name == operation)
    }
    fn start(&mut self, request: Request, completion: CompletionSender) -> Result<(), StartError> {
        Service::start(self, request, completion)
    }
    fn poll(&mut self) -> Result<(), String> {
        Service::poll(self);
        Ok(())
    }
    fn cancel(&mut self, id: OperationId) {
        Service::cancel(self, id)
    }
    fn shutdown(&mut self) {
        self.pending.clear();
        self.device = None;
    }
    fn storage_bytes(&self) -> usize {
        Service::storage_bytes(self)
    }
    fn is_simulated(&self) -> bool {
        false
    }
}
