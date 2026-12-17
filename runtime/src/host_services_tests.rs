// SilicTS desktop service lifecycle tests. No project license selected.
use super::*;
use crate::{Runtime, Value, native, native_async};
use native_async::{Binding, Outcome, OwnedValue};

static DOUBLE: Binding = Binding {
    name: "test.desktop.double",
    version: 1,
    parameters: &[native::Type::Number],
    result: native::Type::Number,
};
#[derive(Default)]
struct State {
    requests: Vec<(Request, CompletionSender)>,
    cancelled: Vec<OperationId>,
    shutdowns: usize,
    fail_poll: bool,
    audio: bool,
}
struct Mock(Rc<RefCell<State>>);
impl Provider for Mock {
    fn handles(&self, operation: &str) -> bool {
        operation == DOUBLE.name || self.0.borrow().audio && operation == "silicts.audio.open"
    }
    fn start(&mut self, request: Request, completion: CompletionSender) -> Result<(), StartError> {
        self.0.borrow_mut().requests.push((request, completion));
        Ok(())
    }
    fn poll(&mut self) -> Result<(), String> {
        if self.0.borrow().fail_poll {
            Err("provider failed".into())
        } else {
            Ok(())
        }
    }
    fn cancel(&mut self, id: OperationId) {
        let mut state = self.0.borrow_mut();
        state.cancelled.push(id);
        state.requests.retain(|(request, _)| request.id != id);
    }
    fn shutdown(&mut self) {
        let mut state = self.0.borrow_mut();
        state.requests.clear();
        state.shutdowns += 1;
    }
    fn storage_bytes(&self) -> usize {
        0
    }
    fn is_simulated(&self) -> bool {
        false
    }
}
fn provider() -> (Rc<RefCell<State>>, Shared) {
    let state = Rc::new(RefCell::new(State::default()));
    let provider = Rc::new(RefCell::new(Mock(state.clone()))) as Shared;
    (state, provider)
}
fn mount(provider: Shared) -> Runtime {
    with_provider(provider, || {
        Runtime::new(crate::tests_v3::serial_package(), 1000).unwrap()
    })
}
fn request(runtime: &mut Runtime) {
    let result =
        native_async::start(&DOUBLE, &[&Value::Number(21.0)], &mut runtime.native).unwrap();
    assert!(matches!(result, Value::Promise(_)));
}
#[test]
fn scoped_provider_is_owner_local_and_restored_even_after_unwind() {
    let (_, first) = provider();
    let (_, second) = provider();
    assert!(current().is_none());
    with_provider(first.clone(), || {
        assert!(Rc::ptr_eq(&current().unwrap(), &first));
        with_provider(second.clone(), || {
            assert!(Rc::ptr_eq(&current().unwrap(), &second))
        });
        assert!(Rc::ptr_eq(&current().unwrap(), &first));
        assert!(std::thread::spawn(|| current().is_none()).join().unwrap());
    });
    assert!(current().is_none());
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        with_provider(first, || panic!("test unwind"))
    }));
    assert!(current().is_none());
}
#[test]
fn closed_native_spans_require_stable_external_storage() {
    let (state, provider) = provider();
    let mut runtime = mount(provider);
    assert!(!runtime.native.external_storage_stable());
    request(&mut runtime);
    let id = state.borrow().requests[0].0.id;
    // Pending operations must independently block a loan, even if the
    // charge is currently zero and the host adapter is no longer visible.
    let provider = runtime.native.host_provider.take();
    assert!(!runtime.native.external_storage_stable());
    runtime.native.host_provider = provider;
    assert!(runtime.cancel_native_operation(id));
    let provider = runtime.native.host_provider.take();
    assert!(runtime.native.external_storage_stable());
    runtime.native.host_provider = provider;
}
#[test]
fn provider_completion_and_cancellation_use_existing_mount_identities() {
    let (state, provider) = provider();
    let mut runtime = mount(provider);
    request(&mut runtime);
    let (id, sender) = {
        let state = state.borrow();
        (state.requests[0].0.id, state.requests[0].1.clone())
    };
    assert!(runtime.cancel_native_operation(id));
    assert_eq!(state.borrow().cancelled, vec![id]);
    assert!(
        sender
            .complete(Outcome::Resolved(OwnedValue::Number(42.0)))
            .is_err()
    );
    // The cancelled Promise intentionally has no handler in this low-level
    // fixture. Reset before testing successful delivery so its unhandled
    // rejection cannot correctly fault the second scenario.
    runtime.command("reset").unwrap();
    request(&mut runtime);
    let sender = state.borrow().requests[0].1.clone();
    sender
        .complete(Outcome::Resolved(OwnedValue::Number(42.0)))
        .unwrap();
    runtime.poll_events();
    assert!(!runtime.is_faulted());
}
#[test]
fn reset_reuses_provider_but_closes_old_completions_and_drop_shuts_down() {
    let (state, provider) = provider();
    let mut runtime = mount(provider);
    request(&mut runtime);
    let sender = state.borrow().requests[0].1.clone();
    runtime.command("reset").unwrap();
    assert_eq!(state.borrow().shutdowns, 1);
    assert!(
        sender
            .complete(Outcome::Resolved(OwnedValue::Number(42.0)))
            .is_err()
    );
    request(&mut runtime);
    assert_eq!(state.borrow().requests.len(), 1);
    drop(runtime);
    assert_eq!(state.borrow().shutdowns, 2);
}
#[test]
fn provider_poll_error_disposes_without_reentrant_refcell_borrow() {
    let (state, provider) = provider();
    let mut runtime = mount(provider);
    state.borrow_mut().fail_poll = true;
    assert!(runtime.poll_events());
    assert!(runtime.is_faulted());
    assert_eq!(state.borrow().shutdowns, 1);
}
#[test]
fn unmatched_audio_keeps_host_fallback_and_only_audio_provider_changes_mode() {
    let (state, provider) = provider();
    let mut runtime = mount(provider);
    let mode = |runtime: &mut Runtime| {
        native::invoke(
            native::Import::AudioIsSimulated,
            &[],
            &mut runtime.native,
            &runtime.package.assets,
        )
        .unwrap()
    };
    assert_eq!(mode(&mut runtime), Value::Bool(true));
    let binding = crate::audio::BINDINGS
        .iter()
        .find(|b| b.name == "silicts.audio.open")
        .unwrap();
    let result = native_async::start(
        binding,
        &[
            &Value::Number(16000.0),
            &Value::Number(1.0),
            &Value::Number(10.0),
        ],
        &mut runtime.native,
    )
    .unwrap();
    assert!(matches!(result, Value::Promise(_)));
    assert!(state.borrow().requests.is_empty());
    // The ordinary fallback has accepted the operation; without configured
    // audio it will reject. Check mode routing before dispatching that fixture's
    // deliberately unhandled rejection and disposing the provider.
    state.borrow_mut().audio = true;
    assert_eq!(mode(&mut runtime), Value::Bool(false));
}
