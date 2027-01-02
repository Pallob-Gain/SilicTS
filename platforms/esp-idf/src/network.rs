// SilicTS ESP networking owner-thread bridge. Project license not yet selected.
use crate::native_transport::{decode_handle, Argument, Arguments};
use std::collections::{BTreeMap, VecDeque};
use uvm_runtime::native_async::{
    CompletionSender, OperationId, Outcome, OwnedValue, Request, SendErrorKind, StartError,
};

extern "C" {
    fn uvm_network_submit(
        token: u64,
        operation: u32,
        arguments: *const Argument,
        count: u32,
    ) -> i32;
    fn uvm_network_cancel(token: u64);
    fn uvm_network_acknowledge(token: u64);
    fn uvm_network_next(
        token: *mut u64,
        kind: *mut i32,
        number: *mut f64,
        bytes: *mut *const u8,
        length: *mut u32,
    ) -> i32;
    fn uvm_network_shutdown() -> i32;
}

/// Binding names in uvm_network_ops.h order: index + 1 is the operation code,
/// so workers switch on a number instead of comparing names.
pub(crate) const OPERATIONS: &[&str] = &[
    "silicts.wifi.start",
    "silicts.wifi.startAccessPoint",
    "silicts.wifi.stop",
    "silicts.wifi.wait",
    "silicts.net.info",
    "silicts.net.lookup",
    "silicts.tcp.listen",
    "silicts.tcp.accept",
    "silicts.tcp.connect",
    "silicts.tcp.read",
    "silicts.tcp.write",
    "silicts.tcp.close",
    "silicts.tcp.info",
    "silicts.http.listen",
    "silicts.http.next",
    "silicts.http.info",
    "silicts.http.body",
    "silicts.http.respondStart",
    "silicts.http.write",
    "silicts.http.finish",
    "silicts.http.close",
    "silicts.udp.bind",
    "silicts.udp.receive",
    "silicts.udp.send",
    "silicts.udp.info",
    "silicts.udp.close",
    "silicts.tls.setTime",
    "silicts.tls.listen",
    "silicts.tls.connect",
    "silicts.tls.accept",
    "silicts.tls.read",
    "silicts.tls.write",
    "silicts.tls.info",
    "silicts.tls.close",
    "silicts.tls.httpListen",
    "silicts.ws.upgrade",
    "silicts.ws.read",
    "silicts.ws.write",
    "silicts.ws.close",
    "silicts.tls.connectDefault",
];

#[derive(Default)]
pub struct Network {
    next: u64,
    pending: BTreeMap<u64, (OperationId, CompletionSender)>,
    retry: VecDeque<(u64, CompletionSender, Outcome)>,
    /// The last poll stopped at its batch limit.
    more: bool,
}
impl Network {
    pub fn start(
        &mut self,
        request: Request,
        completion: CompletionSender,
    ) -> Result<(), StartError> {
        // The package loader already matched the binding and its version.
        let operation = OPERATIONS
            .iter()
            .position(|name| *name == request.operation)
            .ok_or_else(|| StartError::Trap("Unknown ESP network operation".into()))?
            as u32
            + 1;
        if self.pending.len() >= 32 {
            return Err(StartError::Rejected(
                "ESP networking request capacity reached".into(),
            ));
        }
        let arguments = Arguments::new(&request.arguments, 16384, 16384)?;
        self.next = self
            .next
            .checked_add(1)
            .ok_or_else(|| StartError::Trap("Network operation identity exhausted".into()))?;
        let token = self.next;
        let status = unsafe {
            uvm_network_submit(
                token,
                operation,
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
                uvm_network_next(&mut token, &mut kind, &mut number, &mut pointer, &mut length)
            };
            if status == 0 {
                self.more = false;
                break;
            }
            // UDP adds an eight-byte peer/truncation envelope to a bounded datagram;
            // metadata is bounded by the native data writer.
            if status != 1 || length > 16384 || (length != 0 && pointer.is_null()) {
                return Err("ESP networking completion transport invariant failed".into());
            }
            let Some((_, sender)) = self.pending.get(&token).cloned() else {
                unsafe { uvm_network_cancel(token) };
                continue;
            };
            // Borrowed until this token is acknowledged or cancelled below; each
            // result is copied once into its owned value.
            let bytes: &[u8] = if length == 0 {
                &[]
            } else {
                unsafe { std::slice::from_raw_parts(pointer, length as usize) }
            };
            let text = || {
                std::str::from_utf8(bytes)
                    .map(str::to_owned)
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
        self.more = false;
        if unsafe { uvm_network_shutdown() } != 0 {
            println!("console.error: Network cleanup timed out; reboot required before restarting networking");
        }
    }
}
