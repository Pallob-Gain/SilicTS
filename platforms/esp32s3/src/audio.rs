// SilicTS owned audio requests and owner-thread completion delivery.
// Project license not selected. The C worker never receives managed VM values.
use crate::native_transport::{decode_handle, Argument, Arguments};
use std::collections::{BTreeMap, VecDeque};
use std::ffi::CString;
use uvm_runtime::native_async::{
    CompletionSender, OperationId, Outcome, OwnedValue, Request, SendErrorKind, StartError,
};
extern "C" {
    fn uvm_audio_submit(
        token: u64,
        operation: *const u8,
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
#[derive(Default)]
pub struct Audio {
    next: u64,
    scratch: Vec<u8>,
    pending: BTreeMap<u64, (OperationId, CompletionSender)>,
    retry: VecDeque<(u64, CompletionSender, Outcome)>,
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
        if request.version != 1 || self.pending.len() >= 8 {
            return Err(StartError::Rejected(
                "EBUSY: audio request capacity reached".into(),
            ));
        }
        let arguments = Arguments::new(&request.arguments, 0, 0).map_err(|error| match error {
            StartError::Rejected(message) => StartError::Rejected(format!("EINVAL: {message}")),
            error => error,
        })?;
        let operation = CString::new(request.operation)
            .map_err(|_| StartError::Trap("Invalid native operation name".into()))?;
        self.next = self
            .next
            .checked_add(1)
            .ok_or_else(|| StartError::Trap("Audio operation identity exhausted".into()))?;
        let token = self.next;
        if unsafe {
            uvm_audio_submit(
                token,
                operation.as_ptr().cast(),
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
    pub fn poll(&mut self) -> Result<(), String> {
        if self.pending.is_empty() {
            return Ok(());
        }
        for _ in 0..self.retry.len() {
            let (token, sender, outcome) = self.retry.pop_front().unwrap();
            self.deliver(token, sender, outcome)?;
        }
        for _ in 0..8 {
            let required = unsafe { uvm_audio_completion_size() };
            if required == 0 {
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
        self.scratch = Vec::new();
        let complete = unsafe { uvm_audio_shutdown() } == 0;
        if !complete {
            println!("console.error: Audio cleanup still pending; audio hardware will remain unavailable until it completes");
        }
        complete
    }
}
