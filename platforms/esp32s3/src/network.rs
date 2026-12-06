// SilicTS ESP networking owner-thread bridge. Project license not yet selected.
use crate::native_transport::{decode_handle, Argument, Arguments};
use std::collections::{BTreeMap, VecDeque};
use std::ffi::CString;
use uvm_runtime::native_async::{
    CompletionSender, OperationId, Outcome, OwnedValue, Request, SendErrorKind, StartError,
};

extern "C" {
    fn uvm_network_submit(
        token: u64,
        operation: *const u8,
        arguments: *const Argument,
        count: u32,
    ) -> i32;
    fn uvm_network_cancel(token: u64);
    fn uvm_network_acknowledge(token: u64);
    fn uvm_network_next(
        token: *mut u64,
        kind: *mut i32,
        number: *mut f64,
        bytes: *mut u8,
        capacity: u32,
        length: *mut u32,
    ) -> i32;
    fn uvm_network_shutdown() -> i32;
}

#[derive(Default)]
pub struct Network {
    next: u64,
    pending: BTreeMap<u64, (OperationId, CompletionSender)>,
    retry: VecDeque<(u64, CompletionSender, Outcome)>,
}
impl Network {
    pub fn start(
        &mut self,
        request: Request,
        completion: CompletionSender,
    ) -> Result<(), StartError> {
        if !(request.version == 1
            || request.version == 2
                && matches!(
                    request.operation,
                    "silicts.wifi.start"
                        | "silicts.wifi.wait"
                        | "silicts.net.info"
                        | "silicts.tcp.info"
                        | "silicts.udp.info"
                        | "silicts.tls.info"
                        | "silicts.http.info"
                ))
            || self.pending.len() >= 32
        {
            return Err(StartError::Rejected(
                "ESP networking request capacity reached".into(),
            ));
        }
        let arguments = Arguments::new(&request.arguments, 16384, 16384)?;
        let name = if request.version == 2 {
            format!("{}.typed", request.operation)
        } else {
            request.operation.to_owned()
        };
        let operation = CString::new(name)
            .map_err(|_| StartError::Trap("Invalid native operation name".into()))?;
        self.next = self
            .next
            .checked_add(1)
            .ok_or_else(|| StartError::Trap("Network operation identity exhausted".into()))?;
        let token = self.next;
        let status = unsafe {
            uvm_network_submit(
                token,
                operation.as_ptr().cast(),
                arguments.as_ptr(),
                arguments.len(),
            )
        };
        if status != 0 {
            return Err(StartError::Rejected(
                "ESP networking queue is full or unavailable".into(),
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
            unsafe { uvm_network_cancel(token) };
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
                    unsafe { uvm_network_cancel(token) };
                }
                SendErrorKind::TooLarge => {
                    self.pending.remove(&token);
                    unsafe { uvm_network_cancel(token) };
                    return Err("ESP networking completion exceeded the bridge limit".into());
                }
            }
        } else {
            self.pending.remove(&token);
            unsafe { uvm_network_acknowledge(token) };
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
        for _ in 0..16 {
            let (mut token, mut kind, mut number, mut length) = (0, 0, 0.0, 0);
            // UDP adds an eight-byte peer/truncation envelope to a bounded datagram.
            let mut bytes = [0u8; 4104];
            let status = unsafe {
                uvm_network_next(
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
                return Err("ESP networking completion transport invariant failed".into());
            }
            let Some((_, sender)) = self.pending.get(&token).cloned() else {
                unsafe { uvm_network_cancel(token) };
                continue;
            };
            let bytes = &bytes[..length as usize];
            let text = || {
                String::from_utf8(bytes.to_vec())
                    .map_err(|_| "ESP networking returned invalid UTF-8".to_string())
            };
            let outcome = match kind {
                0 => Outcome::Resolved(OwnedValue::Null),
                1 => Outcome::Resolved(OwnedValue::Number(number)),
                2 => Outcome::Resolved(OwnedValue::String(text()?)),
                3 => Outcome::Resolved(OwnedValue::Buffer(bytes.to_vec())),
                4 => {
                    let handle = decode_handle(bytes)?;
                    if !(1..=8).contains(&handle.kind) {
                        return Err("Invalid network handle kind".into());
                    }
                    Outcome::Resolved(OwnedValue::Handle(handle))
                }
                6 => Outcome::Resolved(OwnedValue::Data(
                    uvm_runtime::native_async::OwnedData::decode_native(bytes)?,
                )),
                5 => Outcome::Rejected(if bytes.is_empty() {
                    "ESP network allocation failed".into()
                } else {
                    text()?
                }),
                _ => return Err("Invalid ESP networking result tag".into()),
            };
            self.deliver(token, sender, outcome)?;
        }
        Ok(())
    }

    pub fn shutdown(&mut self) {
        for token in self.pending.keys() {
            unsafe { uvm_network_cancel(*token) };
        }
        self.pending.clear();
        self.retry.clear();
        if unsafe { uvm_network_shutdown() } != 0 {
            println!("console.error: Network cleanup timed out; reboot required before restarting networking");
        }
    }
}
