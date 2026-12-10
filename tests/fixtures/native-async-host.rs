// SilicTS deterministic native provider for real LLVM/interpreter comparisons.
// No project license selected. No sockets, physical devices, or worker-per-call.
use std::cell::RefCell;
use std::io::Write;
use std::collections::VecDeque;
use std::rc::Rc;
use uvm_runtime::{
    aot::CompiledProgram,
    native_async::{
        CompletionSender, OperationId, Outcome, OwnedValue, Request, SendErrorKind, StartError,
    },
    platform::{HardwareDescription, PlatformHardware},
    Package, Runtime,
};

#[derive(Default)]
struct Provider {
    pending: VecDeque<(Request, CompletionSender)>,
    cancelled: Vec<OperationId>,
}
struct Hardware(Rc<RefCell<Provider>>);
impl PlatformHardware for Hardware {
    fn configure(&mut self, _: &HardwareDescription) -> Result<(), String> {
        Ok(())
    }
    fn gpio_read(&mut self, _: u16) -> Result<bool, String> {
        Ok(false)
    }
    fn gpio_write(&mut self, _: u16, _: bool) -> Result<(), String> {
        Ok(())
    }
    fn serial_write(&mut self, _: u8, _: &[u8]) -> Result<(), String> {
        Ok(())
    }
    fn native_async_start(
        &mut self,
        request: Request,
        completion: CompletionSender,
    ) -> Result<(), StartError> {
        self.0.borrow_mut().pending.push_back((request, completion));
        Ok(())
    }
    fn native_async_cancel(&mut self, id: OperationId) {
        let mut provider = self.0.borrow_mut();
        assert!(!provider.cancelled.contains(&id));
        provider.cancelled.push(id);
        provider.pending.retain(|(request, _)| request.id != id);
    }
    fn shutdown(&mut self) {
        assert!(self.0.borrow().pending.is_empty());
    }
}

pub fn embedded_main(factory: fn() -> Result<(Package, CompiledProgram), String>) {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let (package, compiled) = factory().unwrap();
    let provider = Rc::new(RefCell::new(Provider::default()));
    let compiled = (!args.iter().any(|arg| arg == "--interpret")).then_some(compiled);
    let mut runtime = Runtime::new_platform(
        package,
        10000,
        compiled,
        Box::new(Hardware(provider.clone())),
    )
    .unwrap();
    assert!(runtime.has_pending_events());
    emit(&runtime);
    if args.iter().any(|arg| arg == "--reset") {
        let old = provider.borrow().pending[0].1.clone();
        runtime.command_frame("reset").unwrap();
        assert_eq!(
            old.complete(Outcome::Rejected("stale".into()))
                .unwrap_err()
                .kind,
            SendErrorKind::Closed
        );
        emit(&runtime);
    }
    let mut turns = 0;
    while runtime.has_pending_events() {
        turns += 1;
        assert!(turns < 100, "native completion failed to make progress");
        let work = provider.borrow_mut().pending.pop_front();
        if let Some((request, completion)) = work {
            assert_eq!(request.version, 1);
            if request.operation == "test.async.read" && args.iter().any(|arg| arg == "--cancel") {
                assert!(runtime.cancel_native_operation(request.id));
                assert!(!runtime.cancel_native_operation(request.id));
                assert_eq!(
                    completion
                        .complete(Outcome::Rejected("late".into()))
                        .unwrap_err()
                        .kind,
                    SendErrorKind::Stale
                );
            } else {
                let outcome = match request.operation {
                    "test.async.read" if args.iter().any(|arg| arg == "--fault") => {
                        Outcome::Resolved(OwnedValue::Boolean(false))
                    }
                    "test.async.read" => {
                        let OwnedValue::Number(value) = request.arguments[0] else {
                            panic!("number input")
                        };
                        Outcome::Resolved(OwnedValue::Number(value * 2.0))
                    }
                    "test.async.exchange" => {
                        let mut args = request.arguments;
                        let OwnedValue::Buffer(bytes) = args.remove(0) else {
                            panic!("buffer input")
                        };
                        assert_eq!(bytes, b"ABC");
                        Outcome::Resolved(OwnedValue::Buffer(bytes))
                    }
                    "test.async.fail" => Outcome::Rejected("expected device failure".into()),
                    name => panic!("unregistered operation {name}"),
                };
                completion.complete(outcome).unwrap();
            }
        }
        if runtime.poll_events() {
            emit(&runtime);
        }
    }
    assert_eq!(
        runtime.is_faulted(),
        args.iter().any(|arg| arg == "--fault")
    );
    runtime.command_frame("dispose").unwrap();
    assert!(provider.borrow().pending.is_empty());
}

/// Write one binary snapshot frame (docs/spec/host-protocol-v1.md).
fn emit(runtime: &Runtime) {
    let mut output = std::io::stdout().lock();
    output.write_all(&runtime.snapshot_frame()).unwrap();
    output.flush().unwrap();
}
