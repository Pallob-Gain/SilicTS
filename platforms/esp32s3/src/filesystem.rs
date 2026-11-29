// SilicTS owned filesystem requests and owner-thread completion delivery.
// Project license not selected. The C worker never receives managed VM values.
use std::collections::{BTreeMap, VecDeque};
use std::ffi::CString;
use uvm_runtime::native_async::{
    CompletionSender, NativeHandle, OperationId, Outcome, OwnedValue, Request, SendErrorKind,
    StartError,
};
extern "C" {
    fn uvm_filesystem_submit(
        token: u64,
        operation: *const u8,
        arguments: *const u8,
        bytes: *const u8,
        length: u32,
    ) -> i32;
    fn uvm_filesystem_cancel(token: u64);
    fn uvm_filesystem_acknowledge(token: u64);
    fn uvm_filesystem_next(
        token: *mut u64,
        kind: *mut i32,
        number: *mut f64,
        bytes: *mut u8,
        capacity: u32,
        length: *mut u32,
    ) -> i32;
    fn uvm_filesystem_shutdown() -> i32;
    fn uvm_filesystem_ready() -> i32;
}
#[derive(Default)]
pub struct Filesystem {
    next: u64,
    pending: BTreeMap<u64, (OperationId, CompletionSender)>,
    retry: VecDeque<(u64, CompletionSender, Outcome)>,
}
impl Filesystem {
    pub fn ready(&self) -> bool {
        unsafe { uvm_filesystem_ready() == 1 }
    }
    pub fn start(
        &mut self,
        request: Request,
        completion: CompletionSender,
    ) -> Result<(), StartError> {
        if request.version != 1 || self.pending.len() >= 16 {
            return Err(StartError::Rejected(
                "EBUSY: filesystem request capacity reached".into(),
            ));
        }
        let mut arguments = Vec::new();
        let mut buffer = Vec::new();
        for value in request.arguments {
            arguments.push(match value {
                OwnedValue::Null => serde_json::Value::Null,
                OwnedValue::Number(value) => serde_json::json!(value),
                OwnedValue::Boolean(value) => serde_json::json!(value),
                OwnedValue::String(value) => {
                    if value.len() > 256 {
                        return Err(StartError::Rejected("EINVAL: filesystem text exceeds 256 bytes".into()));
                    }
                    if value.contains('\0') { return Err(StartError::Rejected("EINVAL: filesystem text cannot contain NUL".into())); }
                    serde_json::json!(value)
                }
                OwnedValue::Buffer(value) => {
                    if value.len() > 4096 { return Err(StartError::Rejected("EINVAL: filesystem chunks are limited to 4096 bytes".into())); }
                    buffer = value; serde_json::Value::Null
                }
                OwnedValue::Handle(value) => serde_json::json!({"kind":value.kind,"id":value.id,"generation":value.generation}),
            });
        }
        let arguments = CString::new(serde_json::to_string(&arguments).unwrap())
            .map_err(|_| StartError::Rejected("EINVAL: filesystem argument".into()))?;
        let operation = CString::new(request.operation)
            .map_err(|_| StartError::Trap("Invalid native operation name".into()))?;
        self.next = self
            .next
            .checked_add(1)
            .ok_or_else(|| StartError::Trap("Filesystem operation identity exhausted".into()))?;
        let token = self.next;
        if unsafe {
            uvm_filesystem_submit(
                token,
                operation.as_ptr().cast(),
                arguments.as_ptr().cast(),
                buffer.as_ptr(),
                buffer.len() as u32,
            )
        } != 0
        {
            return Err(StartError::Rejected(
                "EBUSY: filesystem worker unavailable or queue full".into(),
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
            unsafe { uvm_filesystem_cancel(token) };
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
                    unsafe { uvm_filesystem_cancel(token) };
                }
                SendErrorKind::TooLarge => {
                    self.pending.remove(&token);
                    unsafe { uvm_filesystem_cancel(token) };
                    return Err("Filesystem completion exceeds bridge limit".into());
                }
            }
        } else {
            self.pending.remove(&token);
            unsafe { uvm_filesystem_acknowledge(token) };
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
        let mut bytes = vec![0u8; 16384];
        for _ in 0..16 {
            let (mut token, mut kind, mut number, mut length) = (0, 0, 0.0, 0);
            let status = unsafe {
                uvm_filesystem_next(
                    &mut token,
                    &mut kind,
                    &mut number,
                    bytes.as_mut_ptr(),
                    bytes.len() as u32,
                    &mut length,
                )
            };
            if status == 0 {
                break;
            }
            if status != 1 || length as usize > bytes.len() {
                return Err("Filesystem completion transport invariant failed".into());
            }
            let Some((_, sender)) = self.pending.get(&token).cloned() else {
                unsafe { uvm_filesystem_cancel(token) };
                continue;
            };
            let data = &bytes[..length as usize];
            let text = || {
                String::from_utf8(data.to_vec())
                    .map_err(|_| "Filesystem returned invalid UTF-8".to_string())
            };
            let outcome = match kind {
                0 => Outcome::Resolved(OwnedValue::Null),
                1 => Outcome::Resolved(OwnedValue::Number(number)),
                2 => Outcome::Resolved(OwnedValue::String(text()?)),
                3 => Outcome::Resolved(OwnedValue::Buffer(data.to_vec())),
                4 => {
                    let v: serde_json::Value = serde_json::from_slice(data)
                        .map_err(|_| "Invalid filesystem handle result")?;
                    if v["kind"].as_u64() != Some(17) {
                        return Err("Invalid filesystem handle kind".into());
                    }
                    Outcome::Resolved(OwnedValue::Handle(NativeHandle {
                        kind: 17,
                        id: v["id"]
                            .as_u64()
                            .ok_or("Invalid filesystem handle identity")?,
                        generation: v["generation"]
                            .as_u64()
                            .ok_or("Invalid filesystem generation")?,
                    }))
                }
                5 => Outcome::Rejected(if data.is_empty() {
                    "ENOMEM: filesystem completion allocation failed".into()
                } else {
                    text()?
                }),
                _ => return Err("Invalid filesystem result tag".into()),
            };
            self.deliver(token, sender, outcome)?;
        }
        Ok(())
    }
    pub fn shutdown(&mut self) {
        for token in self.pending.keys() {
            unsafe { uvm_filesystem_cancel(*token) };
        }
        self.pending.clear();
        self.retry.clear();
        if unsafe { uvm_filesystem_shutdown() } != 0 {
            println!("console.error: Filesystem cleanup still pending; storage will remain unavailable until it completes");
        }
    }
}
