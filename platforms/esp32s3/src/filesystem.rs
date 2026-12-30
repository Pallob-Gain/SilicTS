// SilicTS owned filesystem requests and owner-thread completion delivery.
// Project license not selected. The C worker never receives managed VM values.
use crate::native_transport::{decode_handle, Argument, Arguments};
use std::collections::{BTreeMap, VecDeque};
use uvm_runtime::native_async::{
    CompletionSender, OperationId, Outcome, OwnedValue, Request, SendErrorKind, StartError,
};
extern "C" {
    fn uvm_filesystem_submit(
        token: u64,
        operation: u32,
        arguments: *const Argument,
        count: u32,
    ) -> i32;
    fn uvm_filesystem_cancel(token: u64);
    fn uvm_filesystem_acknowledge(token: u64);
    fn uvm_filesystem_next(
        token: *mut u64,
        kind: *mut i32,
        number: *mut f64,
        bytes: *mut *const u8,
        length: *mut u32,
    ) -> i32;
    fn uvm_filesystem_shutdown() -> i32;
    fn uvm_filesystem_ready() -> i32;
}
/// Binding names in the C worker's order: index + 1 is the operation code.
pub(crate) const FILESYSTEM_OPERATIONS: &[&str] = &[
    "silicts.fs.mount",
    "silicts.fs.unmount",
    "silicts.fs.format",
    "silicts.fs.open",
    "silicts.fs.read",
    "silicts.fs.write",
    "silicts.fs.sync",
    "silicts.fs.close",
    "silicts.fs.stat",
    "silicts.fs.readdir",
    "silicts.fs.mkdir",
    "silicts.fs.unlink",
    "silicts.fs.rmdir",
    "silicts.fs.rename",
    "silicts.fs.opendir",
    "silicts.fs.dirread",
    "silicts.fs.closedir",
];
#[derive(Default)]
pub struct Filesystem {
    next: u64,
    pending: BTreeMap<u64, (OperationId, CompletionSender)>,
    retry: VecDeque<(u64, CompletionSender, Outcome)>,
    /// The last poll stopped at its batch limit.
    more: bool,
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
        // The package loader already matched the binding and its version.
        let operation = FILESYSTEM_OPERATIONS
            .iter()
            .position(|name| *name == request.operation)
            .ok_or_else(|| StartError::Trap("Unknown filesystem operation".into()))?
            as u32
            + 1;
        if self.pending.len() >= 16 {
            return Err(StartError::Rejected(
                "EBUSY: filesystem request capacity reached".into(),
            ));
        }
        let arguments =
            Arguments::new(&request.arguments, 256, 8192).map_err(|error| match error {
                StartError::Rejected(message) => StartError::Rejected(format!("EINVAL: {message}")),
                error => error,
            })?;
        self.next = self
            .next
            .checked_add(1)
            .ok_or_else(|| StartError::Trap("Filesystem operation identity exhausted".into()))?;
        let token = self.next;
        if unsafe {
            uvm_filesystem_submit(
                token,
                operation,
                arguments.as_ptr(),
                arguments.len(),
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
        for _ in 0..16 {
            let (mut token, mut kind, mut number, mut length) = (0, 0, 0.0, 0);
            let mut pointer: *const u8 = std::ptr::null();
            let status = unsafe {
                uvm_filesystem_next(&mut token, &mut kind, &mut number, &mut pointer, &mut length)
            };
            if status == 0 {
                self.more = false;
                break;
            }
            if status != 1 || length > 16384 || (length != 0 && pointer.is_null()) {
                return Err("Filesystem completion transport invariant failed".into());
            }
            let Some((_, sender)) = self.pending.get(&token).cloned() else {
                unsafe { uvm_filesystem_cancel(token) };
                continue;
            };
            // Borrowed until this token is acknowledged or cancelled below; each
            // result is copied once into its owned value.
            let data: &[u8] = if length == 0 {
                &[]
            } else {
                unsafe { std::slice::from_raw_parts(pointer, length as usize) }
            };
            let text = || {
                std::str::from_utf8(data)
                    .map(str::to_owned)
                    .map_err(|_| "Filesystem returned invalid UTF-8".to_string())
            };
            let outcome = match kind {
                0 => Outcome::Resolved(OwnedValue::Null),
                1 => Outcome::Resolved(OwnedValue::Number(number)),
                2 => Outcome::Resolved(OwnedValue::String(text()?)),
                3 => Outcome::Resolved(OwnedValue::Buffer(data.to_vec())),
                4 => {
                    let handle = decode_handle(data)?;
                    if handle.kind != 17 {
                        return Err("Invalid filesystem handle kind".into());
                    }
                    Outcome::Resolved(OwnedValue::Handle(handle))
                }
                6 => Outcome::Resolved(OwnedValue::Data(
                    uvm_runtime::native_async::OwnedData::decode_native(data)?,
                )),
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
        self.more = false;
        if unsafe { uvm_filesystem_shutdown() } != 0 {
            println!("console.error: Filesystem cleanup still pending; storage will remain unavailable until it completes");
        }
    }
}
