// SilicTS owned audio requests and owner-thread completion delivery.
// Project license not selected. The C worker never receives managed VM values.
use crate::native_transport::{decode_handle, Argument, Arguments};
use std::collections::{BTreeMap, VecDeque};
use uvm_runtime::native_async::{
    CompletionSender, OperationId, Outcome, OwnedValue, Request, SendErrorKind, StartError,
};
extern "C" {
    fn uvm_audio_submit(
        token: u64,
        operation: u32,
        arguments: *const Argument,
        count: u32,
    ) -> i32;
    fn uvm_audio_cancel(token: u64);
    fn uvm_audio_acknowledge(token: u64);
    fn uvm_audio_completion_size() -> u32;
    fn uvm_audio_next(
        token: *mut u64,
        kind: *mut i32,
        number: *mut f64,
        bytes: *mut u8,
        capacity: u32,
        length: *mut u32,
    ) -> i32;
    fn uvm_audio_shutdown() -> i32;
    fn uvm_audio_ready() -> i32;
}
/// Binding names in the C worker's order: index + 1 is the operation code.
pub(crate) const AUDIO_OPERATIONS: &[&str] = &[
    "silicts.audio.open",
    "silicts.audio.read",
    "silicts.audio.write",
    "silicts.audio.volume",
    "silicts.audio.close",
    "silicts.audio.drain",
    "silicts.audio.gain",
    "silicts.audio.mp3.open",
    "silicts.audio.aac.open",
    "silicts.audio.encoded.write",
    "silicts.audio.encoded.finish",
    "silicts.audio.encoded.info",
    "silicts.audio.encoded.pause",
    "silicts.audio.stream.open",
];
#[derive(Default)]
pub struct Audio {
    next: u64,
    scratch: Vec<u8>,
    pending: BTreeMap<u64, (OperationId, CompletionSender)>,
    retry: VecDeque<(u64, CompletionSender, Outcome)>,
    /// The last poll stopped at its batch limit.
    more: bool,
}
impl Audio {
    pub fn ready(&self) -> bool {
        unsafe { uvm_audio_ready() == 1 }
    }
    pub fn start(
        &mut self,
        request: Request,
        completion: CompletionSender,
    ) -> Result<(), StartError> {
        // The package loader already matched the binding and its version.
        let operation = AUDIO_OPERATIONS
            .iter()
            .position(|name| *name == request.operation)
            .ok_or_else(|| StartError::Trap("Unknown audio operation".into()))?
            as u32
            + 1;
        if self.pending.len() >= 8 {
            return Err(StartError::Rejected(
                "EBUSY: audio request capacity reached".into(),
            ));
        }
        let arguments = Arguments::new(&request.arguments, 0, 0).map_err(|error| match error {
            StartError::Rejected(message) => StartError::Rejected(format!("EINVAL: {message}")),
            error => error,
        })?;
        self.next = self
            .next
            .checked_add(1)
            .ok_or_else(|| StartError::Trap("Audio operation identity exhausted".into()))?;
        let token = self.next;
        if unsafe {
            uvm_audio_submit(
                token,
                operation,
                arguments.as_ptr(),
                arguments.len(),
            )
        } != 0
        {
            return Err(StartError::Rejected(
                "EBUSY: audio worker unavailable or queue full".into(),
            ));
        }
        self.pending.insert(token, (request.id, completion));
        Ok(())
    }
    pub fn cancel(&mut self, id: OperationId) {
        if let Some(token) = self
            .pending
            .iter()
            .find_map(|(token, (operation, _))| (*operation == id).then_some(*token))
        {
            unsafe { uvm_audio_cancel(token) };
            self.pending.remove(&token);
            self.retry.retain(|(pending, _, _)| *pending != token);
        }
    }
    fn deliver(
        &mut self,
        token: u64,
        sender: CompletionSender,
        outcome: Outcome,
    ) -> Result<(), String> {
        if let Err(error) = sender.complete(outcome) {
            match error.kind {
                SendErrorKind::Full => self.retry.push_back((token, sender, error.outcome)),
                SendErrorKind::Closed | SendErrorKind::Stale | SendErrorKind::Duplicate => {
                    self.pending.remove(&token);
                    unsafe { uvm_audio_cancel(token) };
                }
                SendErrorKind::TooLarge => {
                    self.pending.remove(&token);
                    unsafe { uvm_audio_cancel(token) };
                    return Err("Audio completion exceeds bridge limit".into());
                }
            }
        } else {
            self.pending.remove(&token);
            unsafe { uvm_audio_acknowledge(token) };
        }
        Ok(())
    }
    /// True while completions may remain after one bounded owner turn, or
    /// wait for room in the runtime's queue: the owner polls again at once.
    pub fn backlog(&self) -> bool {
        self.more || !self.retry.is_empty()
    }
    pub fn poll(&mut self) -> Result<(), String> {
        if self.pending.is_empty() {
            self.more = false;
            return Ok(());
        }
        for _ in 0..self.retry.len() {
            let (token, sender, outcome) = self.retry.pop_front().unwrap();
            self.deliver(token, sender, outcome)?;
        }
        self.more = true;
        for _ in 0..8 {
            let required = unsafe { uvm_audio_completion_size() };
            if required == 0 {
                self.more = false;
                break;
            }
            if required > 4097 {
                return Err("Audio completion exceeds its bounded capacity".into());
            }
            let required = required as usize - 1;
            if self.scratch.len() < required {
                self.scratch.resize(required, 0);
            }
            let (mut token, mut kind, mut number, mut length) = (0, 0, 0.0, 0);
            let status = unsafe {
                uvm_audio_next(
                    &mut token,
                    &mut kind,
                    &mut number,
                    self.scratch.as_mut_ptr(),
                    self.scratch.len() as u32,
                    &mut length,
                )
            };
            if status == 0 {
                break;
            }
            if status != 1 || length as usize > self.scratch.len() {
                return Err("Audio completion transport invariant failed".into());
            }
            let Some((_, sender)) = self.pending.get(&token).cloned() else {
                unsafe { uvm_audio_cancel(token) };
                continue;
            };
            let data = &self.scratch[..length as usize];
            let text = || {
                String::from_utf8(data.to_vec())
                    .map_err(|_| "Audio returned invalid UTF-8".to_string())
            };
            let outcome = match kind {
                0 => Outcome::Resolved(OwnedValue::Null),
                1 => Outcome::Resolved(OwnedValue::Number(number)),
                2 => Outcome::Resolved(OwnedValue::String(text()?)),
                3 => Outcome::Resolved(OwnedValue::Buffer(data.to_vec())),
                4 => {
                    let handle = decode_handle(data)?;
                    if handle.kind != 18 {
                        return Err("Invalid audio handle kind".into());
                    }
                    Outcome::Resolved(OwnedValue::Handle(handle))
                }
                #[cfg(feature = "native-data")]
                6 => Outcome::Resolved(OwnedValue::Data(decode_status(data)?.metadata())),
                5 => Outcome::Rejected(if data.is_empty() {
                    "ENOMEM: audio completion allocation failed".into()
                } else {
                    text()?
                }),
                _ => return Err("Invalid audio result tag".into()),
            };
            self.deliver(token, sender, outcome)?;
        }
        Ok(())
    }
    pub fn shutdown(&mut self) -> bool {
        for token in self.pending.keys() {
            unsafe { uvm_audio_cancel(*token) };
        }
        self.pending.clear();
        self.retry.clear();
        self.more = false;
        self.scratch = Vec::new();
        let complete = unsafe { uvm_audio_shutdown() } == 0;
        if !complete {
            println!("console.error: Audio cleanup still pending; audio hardware will remain unavailable until it completes");
        }
        complete
    }
}

// uvm_audio_status is an owned fixed scalar snapshot; no pointer is transported.
#[cfg(feature = "native-data")]
fn decode_status(bytes: &[u8]) -> Result<uvm_runtime::audio::DecoderInfo, String> {
    if bytes.len() != 180 {
        return Err("Invalid typed audio status length".into());
    }
    let word =
        |index: usize| u32::from_ne_bytes(bytes[index * 4..index * 4 + 4].try_into().unwrap());
    if word(0) != 1
        || word(1) > 4
        || word(3) > 2
        || word(4) > 65536
        || (word(2) != 0 && !(8000..=48000).contains(&word(2)))
    {
        return Err("Invalid typed audio status header".into());
    }
    let mut levels = [0u32; 8];
    for (index, value) in levels.iter_mut().enumerate() {
        *value = word(7 + index);
        if *value > 100 {
            return Err("Invalid audio amplitude level".into());
        }
    }
    let error = &bytes[84..];
    let length = error
        .iter()
        .position(|b| *b == 0)
        .ok_or("Invalid audio status error terminator")?;
    let error = std::str::from_utf8(&error[..length])
        .map_err(|_| "Invalid audio status UTF-8")?
        .to_owned();
    let counter = |index: usize| u64::from(word(index)) | (u64::from(word(index + 1)) << 32);
    Ok(uvm_runtime::audio::DecoderInfo {
        state: ["buffering", "playing", "paused", "ended", "error"][word(1) as usize],
        sample_rate: word(2),
        channels: word(3),
        buffered_bytes: word(4),
        underruns: word(5),
        stack_free: word(6),
        levels,
        encoded_bytes: counter(15),
        decoded_frames: counter(17),
        played_frames: counter(19),
        error,
    })
}
