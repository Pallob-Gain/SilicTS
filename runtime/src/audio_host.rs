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
    gain: u8,
    encoded: bool,
    encoded_bytes: usize,
    paused: bool,
    ended: bool,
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
                        Some(Outcome::Resolved(OwnedValue::Data(data))) => data.storage_bytes(),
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
        if !((request.version == 1)
            || (request.version == 2 && request.operation == "silicts.audio.encoded.info"))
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
                            "silicts.audio.read"
                                | "silicts.audio.write"
                                | "silicts.audio.drain"
                                | "silicts.audio.encoded.write"
                                | "silicts.audio.encoded.finish"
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
        let encoded_open = matches!(
            request.operation,
            "silicts.audio.mp3.open" | "silicts.audio.aac.open"
        );
        if request.operation == "silicts.audio.open" || encoded_open {
            let rate = if encoded_open {
                16000
            } else {
                integer(args.first(), 48000)?
            };
            let channels = if encoded_open {
                1
            } else {
                integer(args.get(1), 1)?
            };
            let volume = integer(
                if encoded_open {
                    args.first()
                } else {
                    args.get(2)
                },
                100,
            )?;
            if encoded_open && config.speaker_channels == 0 {
                return Err(error("ENOTSUP", "Audio device has no speaker"));
            }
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
                gain: 0,
                encoded: encoded_open,
                encoded_bytes: 0,
                paused: false,
                ended: false,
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
        if request.operation.starts_with("silicts.audio.encoded.") && !device.encoded {
            return Err(error(
                "EINVAL",
                "Encoded operations require a compressed decoder",
            ));
        }
        match request.operation {
            "silicts.audio.encoded.write" => {
                if integer(args.get(2), 60000)? == 0 {
                    return Err(error("EINVAL", "Decoder timeout must be 1..60000 ms"));
                }
                let Some(OwnedValue::Buffer(bytes)) = args.get(1) else {
                    return Err(error("EINVAL", "Encoded write requires bytes"));
                };
                if bytes.is_empty() || bytes.len() > MAX_CHUNK || device.ended {
                    return Err(error("EINVAL", "Invalid encoded write or already finished"));
                }
                // Explicit sink model: no fabricated decoded samples or timing.
                device.encoded_bytes = device
                    .encoded_bytes
                    .checked_add(bytes.len())
                    .ok_or_else(|| error("EOVERFLOW", "Encoded byte count exhausted"))?;
                Ok(OwnedValue::Number(bytes.len() as f64))
            }
            "silicts.audio.encoded.finish" => {
                if integer(args.get(1), 60000)? == 0 {
                    return Err(error("EINVAL", "Decoder timeout must be 1..60000 ms"));
                }
                device.ended = true;
                Ok(OwnedValue::Null)
            }
            "silicts.audio.encoded.pause" => {
                let Some(OwnedValue::Boolean(paused)) = args.get(1) else {
                    return Err(error("EINVAL", "Pause requires a boolean"));
                };
                device.paused = *paused;
                Ok(OwnedValue::Null)
            }
            "silicts.audio.encoded.info" => {
                let state = if device.ended {
                    "ended"
                } else if device.paused {
                    "paused"
                } else {
                    "buffering"
                };
                let info = super::DecoderInfo {
                    state,
                    sample_rate: 0,
                    channels: 0,
                    encoded_bytes: device.encoded_bytes as u64,
                    decoded_frames: 0,
                    played_frames: 0,
                    buffered_bytes: 0,
                    underruns: 0,
                    stack_free: 0,
                    levels: [0; 8],
                    error: String::new(),
                };
                Ok(if request.version == 2 {
                    OwnedValue::Data(info.metadata())
                } else {
                    OwnedValue::String(info.json())
                })
            }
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
            "silicts.audio.drain" => {
                if integer(args.get(1), 60000)? == 0 {
                    return Err(error("EINVAL", "Audio drain timeout must be 1..60000 ms"));
                }
                if config.speaker_channels == 0 {
                    return Err(error("ENOTSUP", "Audio device has no speaker"));
                }
                // The silence/sink model has no physical playback latency.
                Ok(OwnedValue::Null)
            }
            "silicts.audio.volume" => {
                let volume = integer(args.get(1), 100)? as u8;
                if config.speaker_channels == 0 {
                    return Err(error("ENOTSUP", "Audio device has no speaker"));
                }
                device.volume = volume;
                Ok(OwnedValue::Null)
            }
            "silicts.audio.gain" => {
                let gain = integer(args.get(1), crate::audio::MAX_OUTPUT_GAIN_DB)? as u8;
                if config.speaker_channels == 0 {
                    return Err(error("ENOTSUP", "Audio device has no speaker"));
                }
                // The sink keeps the level only for parity; it plays nothing.
                device.gain = gain;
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
