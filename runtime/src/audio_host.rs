// SilicTS deterministic simulated audio. Project license not selected.
//! The simulator captures silence and discards playback. It does not access host
//! audio hardware or model realtime latency. Every operation completes through
//! the ordinary owned async queue, including bounded backpressure and cancellation.
use super::{Config, AUDIO_HANDLE, MAX_CHUNK, SAMPLE_RATES};
use crate::native_async::{
    CompletionSender, NativeHandle, OperationId, Outcome, OwnedValue, Request, SendErrorKind,
    StartError,
};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};

const MAX_OPERATIONS: usize = 8;
static NEXT_GENERATION: AtomicU64 = AtomicU64::new(1);
struct Device {
    handle: NativeHandle,
    opened_by: OperationId,
    volume: u8,
}
struct Pending {
    request: Request,
    completion: CompletionSender,
    outcome: Option<Outcome>,
}
#[derive(Default)]
pub struct Service {
    config: Option<Config>,
    device: Option<Device>,
    pending: VecDeque<Pending>,
}
fn error(code: &str, detail: &str) -> String {
    format!("{code}: {detail}")
}
fn integer(value: Option<&OwnedValue>, maximum: u32) -> Result<u32, String> {
    match value {
        Some(OwnedValue::Number(value))
            if value.is_finite()
                && *value >= 0.0
                && *value <= maximum as f64
                && value.fract() == 0.0 =>
        {
            Ok(*value as u32)
        }
        _ => Err(error("EINVAL", "Invalid audio integer")),
    }
}
impl Service {
    pub fn configure(&mut self, config: Option<&Config>) {
        self.shutdown();
        self.config = config.cloned();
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
                        _ => 32,
                    })
                    .sum::<usize>()
                    + match &p.outcome {
                        Some(Outcome::Resolved(OwnedValue::Buffer(b))) => b.len(),
                        Some(Outcome::Rejected(e) | Outcome::Trap(e)) => e.len(),
                        _ => 32,
                    }
            })
            .sum()
    }
    pub fn start(
        &mut self,
        request: Request,
        completion: CompletionSender,
    ) -> Result<(), StartError> {
        if request.version != 1
            || !super::BINDINGS.iter().any(|b| {
                b.name == request.operation && b.parameters.len() == request.arguments.len()
            })
        {
            return Err(StartError::Rejected(error(
                "EINVAL",
                "Invalid audio operation",
            )));
        }
        if self.config.is_none() {
            return Err(StartError::Rejected(error(
                "ENODEV",
                "No audio device is compiled into this application",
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
            .any(|a| matches!(a, OwnedValue::Buffer(b) if b.len() > MAX_CHUNK))
        {
            return Err(StartError::Rejected(error(
                "EINVAL",
                "Audio transfer exceeds 4096 bytes",
            )));
        }
        if request.operation == "silicts.audio.close" {
            if let Some(handle @ OwnedValue::Handle(_)) = request.arguments.first() {
                for pending in &mut self.pending {
                    if pending.outcome.is_none()
                        && matches!(
                            pending.request.operation,
                            "silicts.audio.read" | "silicts.audio.write"
                        )
                        && pending.request.arguments.first() == Some(handle)
                    {
                        // Submission cancels unfinished transfers for this exact
                        // capability. An executed result held by backpressure
                        // has already won the race and must remain unchanged.
                        pending.outcome = Some(Outcome::Rejected(error(
                            "ECANCELED",
                            "Audio device is closing",
                        )));
                    }
                }
            }
        }
        self.pending.push_back(Pending {
            request,
            completion,
            outcome: None,
        });
        Ok(())
    }
    pub fn poll(&mut self) {
        for _ in 0..MAX_OPERATIONS {
            let Some(mut pending) = self.pending.pop_front() else {
                break;
            };
            let outcome =
                pending
                    .outcome
                    .take()
                    .unwrap_or_else(|| match self.execute(&pending.request) {
                        Ok(value) => Outcome::Resolved(value),
                        Err(error) => Outcome::Rejected(error),
                    });
            if let Err(error) = pending.completion.complete(outcome) {
                if error.kind == SendErrorKind::Full {
                    pending.outcome = Some(error.outcome);
                    self.pending.push_front(pending);
                    break;
                }
                // An unpublished open must never retain the exclusive device.
                if self
                    .device
                    .as_ref()
                    .is_some_and(|device| device.opened_by == pending.request.id)
                {
                    self.device = None;
                }
            }
        }
    }
    pub fn cancel(&mut self, id: OperationId) {
        self.pending.retain(|pending| pending.request.id != id);
        if self
            .device
            .as_ref()
            .is_some_and(|device| device.opened_by == id)
        {
            self.device = None;
        }
    }
    pub fn shutdown(&mut self) {
        self.pending.clear();
        self.device = None;
        self.config = None;
    }
    fn execute(&mut self, request: &Request) -> Result<OwnedValue, String> {
        let config = self
            .config
            .as_ref()
            .ok_or_else(|| error("ENODEV", "Audio device is not configured"))?;
        let args = &request.arguments;
        if request.operation == "silicts.audio.open" {
            let rate = integer(args.first(), 48000)?;
            let channels = integer(args.get(1), 1)?;
            let volume = integer(args.get(2), 100)?;
            if !SAMPLE_RATES.contains(&rate) || channels != 1 {
                return Err(error("EINVAL", "Audio supports mono signed 16-bit PCM at 8000, 16000, 32000, 44100 or 48000 Hz"));
            }
            if self.device.is_some() {
                return Err(error("EBUSY", "Audio device is already open"));
            }
            let generation = NEXT_GENERATION
                .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |v| v.checked_add(1))
                .map_err(|_| error("EOVERFLOW", "Audio handle identity exhausted"))?;
            let handle = NativeHandle {
                kind: AUDIO_HANDLE,
                id: 1,
                generation,
            };
            self.device = Some(Device {
                handle,
                opened_by: request.id,
                volume: volume as u8,
            });
            return Ok(OwnedValue::Handle(handle));
        }
        let device = self
            .device
            .as_mut()
            .ok_or_else(|| error("EBADF", "Audio handle is closed"))?;
        if args.first() != Some(&OwnedValue::Handle(device.handle)) {
            return Err(error("EBADF", "Stale or foreign audio handle"));
        }
        match request.operation {
            "silicts.audio.read" => {
                let count = integer(args.get(1), MAX_CHUNK as u32)? as usize;
                integer(args.get(2), 60000)?;
                if config.mic_channels == 0 {
                    return Err(error("ENOTSUP", "Audio device has no microphone"));
                }
                if count == 0 || count % 2 != 0 {
                    return Err(error("EINVAL", "Audio reads need 2..4096 even bytes"));
                }
                Ok(OwnedValue::Buffer(vec![0; count]))
            }
            "silicts.audio.write" => {
                integer(args.get(2), 60000)?;
                if config.speaker_channels == 0 {
                    return Err(error("ENOTSUP", "Audio device has no speaker"));
                }
                let Some(OwnedValue::Buffer(bytes)) = args.get(1) else {
                    return Err(error("EINVAL", "Audio write requires PCM bytes"));
                };
                if bytes.len() > MAX_CHUNK || bytes.len() % 2 != 0 {
                    return Err(error("EINVAL", "Audio writes need 0..4096 even bytes"));
                }
                Ok(OwnedValue::Number(bytes.len() as f64))
            }
            "silicts.audio.volume" => {
                let volume = integer(args.get(1), 100)? as u8;
                if config.speaker_channels == 0 {
                    return Err(error("ENOTSUP", "Audio device has no speaker"));
                }
                device.volume = volume;
                Ok(OwnedValue::Null)
            }
            "silicts.audio.close" => {
                self.device = None;
                Ok(OwnedValue::Null)
            }
            _ => Err(error("ENOSYS", "Unknown audio operation")),
        }
    }
}
