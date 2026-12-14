// SilicTS audio simulator lifecycle regressions. Project license not selected.
use super::*;
use crate::audio::{self, Service};
fn token(value: &OwnedValue) -> OwnedValue {
    match value {
        OwnedValue::Handle(handle) => OwnedValue::Handle(*handle),
        _ => panic!("expected audio handle"),
    }
}
fn number(value: u32) -> OwnedValue {
    OwnedValue::Number(value as f64)
}
fn submit(
    service: &mut Service,
    state: &mut State,
    operation: &'static str,
    arguments: Vec<OwnedValue>,
) -> Result<OperationId, StartError> {
    state.next_operation += 1;
    let id = OperationId {
        mount: state.mount,
        sequence: state.next_operation,
    };
    state.queue.lock().unwrap().active.insert(id, false);
    let completion = CompletionSender {
        id,
        queue: state.queue.clone(),
    };
    let result = service.start(
        Request {
            id,
            operation,
            version: 1,
            arguments,
        },
        completion,
    );
    if result.is_err() {
        state.queue.lock().unwrap().remove(id);
    }
    result.map(|_| id)
}
fn outcome(
    service: &mut Service,
    state: &mut State,
    operation: &'static str,
    arguments: Vec<OwnedValue>,
) -> Outcome {
    let id = submit(service, state, operation, arguments).unwrap();
    assert!(
        !state
            .queue
            .lock()
            .unwrap()
            .completions
            .iter()
            .any(|(key, _)| *key == id),
        "completion was not deferred"
    );
    service.poll();
    take_completed(state, id)
}
fn take_completed(state: &mut State, id: OperationId) -> Outcome {
    let mut queue = state.queue.lock().unwrap();
    let index = queue
        .completions
        .iter()
        .position(|(key, _)| *key == id)
        .expect("missing simulated audio completion");
    let (_, result) = queue.completions.remove(index).unwrap();
    queue.remove_bytes(result.bytes());
    queue.active.remove(&id);
    queue.publish_ready();
    result
}
fn open(service: &mut Service, state: &mut State) -> OwnedValue {
    match outcome(
        service,
        state,
        "silicts.audio.open",
        vec![number(16000), number(1), number(50)],
    ) {
        Outcome::Resolved(value @ OwnedValue::Handle(_)) => value,
        value => panic!("failed to open simulated audio: {value:?}"),
    }
}
#[test]
fn audio_simulator_owns_a_single_generation_checked_device_and_bounded_pcm() {
    let mut state = State::default();
    let mut service = Service::default();
    assert!(
        matches!(submit(&mut service, &mut state, "silicts.audio.open", vec![number(16000), number(1), number(50)]), Err(StartError::Rejected(message)) if message.starts_with("ENODEV:"))
    );
    service.configure(Some(&audio::test_config()));
    let handle = open(&mut service, &mut state);
    assert!(
        matches!(outcome(&mut service, &mut state, "silicts.audio.open", vec![number(16000),number(1),number(50)]), Outcome::Rejected(message) if message.starts_with("EBUSY:"))
    );
    assert_eq!(
        outcome(
            &mut service,
            &mut state,
            "silicts.audio.read",
            vec![token(&handle), number(4096), number(0)]
        ),
        Outcome::Resolved(OwnedValue::Buffer(vec![0; 4096]))
    );
    assert_eq!(
        outcome(
            &mut service,
            &mut state,
            "silicts.audio.write",
            vec![
                token(&handle),
                OwnedValue::Buffer(vec![42; 4096]),
                number(60000)
            ]
        ),
        Outcome::Resolved(number(4096))
    );
    for count in [0, 1, 4097] {
        assert!(matches!(
            outcome(
                &mut service,
                &mut state,
                "silicts.audio.read",
                vec![token(&handle), number(count), number(1000)]
            ),
            Outcome::Rejected(_)
        ));
    }
    assert!(matches!(
        outcome(
            &mut service,
            &mut state,
            "silicts.audio.volume",
            vec![token(&handle), number(101)]
        ),
        Outcome::Rejected(_)
    ));
    assert!(matches!(
        outcome(
            &mut service,
            &mut state,
            "silicts.audio.write",
            vec![token(&handle), OwnedValue::Buffer(vec![1]), number(1000)]
        ),
        Outcome::Rejected(_)
    ));
    assert_eq!(
        outcome(
            &mut service,
            &mut state,
            "silicts.audio.close",
            vec![token(&handle)]
        ),
        Outcome::Resolved(OwnedValue::Null)
    );
    let next = open(&mut service, &mut state);
    assert_ne!(handle, next);
    assert!(
        matches!(outcome(&mut service, &mut state, "silicts.audio.close", vec![handle]), Outcome::Rejected(message) if message.starts_with("EBADF:"))
    );
    assert_eq!(
        outcome(
            &mut service,
            &mut state,
            "silicts.audio.volume",
            vec![next, number(75)]
        ),
        Outcome::Resolved(OwnedValue::Null)
    );
}
#[test]
fn audio_simulator_cancellation_backpressure_and_reset_do_not_leak_device_handles() {
    let mut state = State::default();
    let mut service = Service::default();
    service.configure(Some(&audio::test_config()));
    state
        .queue
        .lock()
        .unwrap()
        .bytes
        .store(MAX_QUEUED_BYTES as u32, Ordering::Release);
    let id = submit(
        &mut service,
        &mut state,
        "silicts.audio.open",
        vec![number(16000), number(1), number(50)],
    )
    .unwrap();
    service.poll();
    assert!(state.queue.lock().unwrap().completions.is_empty());
    service.cancel(id);
    state.queue.lock().unwrap().remove(id);
    state.queue.lock().unwrap().bytes.store(0, Ordering::Release);
    let handle = open(&mut service, &mut state);
    for _ in 0..8 {
        submit(
            &mut service,
            &mut state,
            "silicts.audio.read",
            vec![token(&handle), number(4096), number(1)],
        )
        .unwrap();
    }
    assert!(
        matches!(submit(&mut service, &mut state, "silicts.audio.read", vec![token(&handle),number(2),number(1)]), Err(StartError::Rejected(message)) if message.starts_with("EBUSY:"))
    );
    service.shutdown();
    state.queue.lock().unwrap().close();
    service.poll();
    assert_eq!(service.storage_bytes(), 0);
    service.configure(Some(&audio::test_config()));
    state = State::default();
    let replacement = open(&mut service, &mut state);
    assert_ne!(replacement, handle);
    assert!(
        matches!(outcome(&mut service, &mut state, "silicts.audio.read", vec![handle,number(2),number(1)]), Outcome::Rejected(message) if message.starts_with("EBADF:"))
    );
    // Cancellation after successful enqueue, before the owner consumes it, also
    // releases a capability that user code never received.
    outcome(
        &mut service,
        &mut state,
        "silicts.audio.close",
        vec![replacement],
    );
    let id = submit(
        &mut service,
        &mut state,
        "silicts.audio.open",
        vec![number(8000), number(1), number(0)],
    )
    .unwrap();
    service.poll();
    service.cancel(id);
    state.queue.lock().unwrap().remove(id);
    open(&mut service, &mut state);
}
#[test]
fn audio_trusted_bindings_cannot_be_shadowed_or_used_without_frozen_config() {
    static SPOOF: [Binding; 1] = [Binding {
        name: "silicts.audio.open",
        version: 2,
        parameters: &[],
        result: Type::Number,
    }];
    let mut fixture = crate::tests_v3::serial_package();
    fixture.callables = Some(vec![None; fixture.functions.len()]);
    let bytes = crate::tests::encode(&fixture);
    assert!(
        crate::Package::from_bytes_with_registries(&bytes, &[], &SPOOF)
            .unwrap_err()
            .contains("descriptor")
    );
    // Resolve the operation by identity, not registry order. Every public open
    // path must reject missing frozen hardware through its Promise, including
    // the independently selected compressed codecs.
    for (name, values) in [
        (
            "silicts.audio.open",
            vec![Value::Number(16000.0), Value::Number(1.0), Value::Number(50.0)],
        ),
        ("silicts.audio.mp3.open", vec![Value::Number(50.0)]),
        ("silicts.audio.aac.open", vec![Value::Number(50.0)]),
    ] {
        let mut native = NativeState::default();
        let binding = audio::BINDINGS
            .iter()
            .find(|binding| binding.name == name)
            .unwrap();
        let result = start(binding, &values.iter().collect::<Vec<_>>(), &mut native).unwrap();
        assert!(matches!(result, Value::Promise(_)), "{name}");
        assert!(!native.native_async.pending(), "{name}");
    }
}

#[test]
fn audio_close_cancels_only_unfinished_transfers_for_the_same_capability() {
    let mut state = State::default();
    let mut service = Service::default();
    service.configure(Some(&audio::test_config()));
    let handle = open(&mut service, &mut state);
    let OwnedValue::Handle(mut stale) = handle else {
        panic!("expected handle")
    };
    stale.generation += 1;
    let read = submit(
        &mut service,
        &mut state,
        "silicts.audio.read",
        vec![token(&handle), number(2), number(1000)],
    )
    .unwrap();
    let wrong_close = submit(
        &mut service,
        &mut state,
        "silicts.audio.close",
        vec![OwnedValue::Handle(stale)],
    )
    .unwrap();
    service.poll();
    assert_eq!(
        take_completed(&mut state, read),
        Outcome::Resolved(OwnedValue::Buffer(vec![0; 2]))
    );
    assert!(
        matches!(take_completed(&mut state, wrong_close), Outcome::Rejected(message) if message.starts_with("EBADF:"))
    );

    let read = submit(
        &mut service,
        &mut state,
        "silicts.audio.read",
        vec![token(&handle), number(4096), number(1000)],
    )
    .unwrap();
    let write = submit(
        &mut service,
        &mut state,
        "silicts.audio.write",
        vec![
            token(&handle),
            OwnedValue::Buffer(vec![42; 4096]),
            number(1000),
        ],
    )
    .unwrap();
    let drain = submit(
        &mut service,
        &mut state,
        "silicts.audio.drain",
        vec![token(&handle), number(1000)],
    )
    .unwrap();
    let close = submit(
        &mut service,
        &mut state,
        "silicts.audio.close",
        vec![token(&handle)],
    )
    .unwrap();
    service.poll();
    for id in [read, write, drain] {
        assert!(
            matches!(take_completed(&mut state, id), Outcome::Rejected(message) if message.starts_with("ECANCELED:"))
        );
    }
    assert_eq!(
        take_completed(&mut state, close),
        Outcome::Resolved(OwnedValue::Null)
    );
    assert_eq!(service.storage_bytes(), 0);
    assert_ne!(open(&mut service, &mut state), handle);
}

#[test]
fn audio_close_preserves_executed_results_held_by_completion_backpressure() {
    let mut state = State::default();
    let mut service = Service::default();
    service.configure(Some(&audio::test_config()));
    let handle = open(&mut service, &mut state);
    state
        .queue
        .lock()
        .unwrap()
        .bytes
        .store(MAX_QUEUED_BYTES as u32, Ordering::Release);
    let read = submit(
        &mut service,
        &mut state,
        "silicts.audio.read",
        vec![token(&handle), number(4096), number(1000)],
    )
    .unwrap();
    service.poll();
    assert!(state.queue.lock().unwrap().completions.is_empty());
    let close = submit(
        &mut service,
        &mut state,
        "silicts.audio.close",
        vec![handle],
    )
    .unwrap();
    state.queue.lock().unwrap().bytes.store(0, Ordering::Release);
    service.poll();
    assert_eq!(
        take_completed(&mut state, read),
        Outcome::Resolved(OwnedValue::Buffer(vec![0; 4096]))
    );
    assert_eq!(
        take_completed(&mut state, close),
        Outcome::Resolved(OwnedValue::Null)
    );
    assert_eq!(service.storage_bytes(), 0);
}

#[test]
fn audio_simulator_rejects_operations_for_missing_endpoints() {
    let mut state = State::default();
    let mut service = Service::default();
    let mut config = audio::test_config();
    config.speaker_channels = 0;
    config.data_out = None;
    config.amplifier_pin = None;
    service.configure(Some(&config));
    let microphone = open(&mut service, &mut state);
    assert_eq!(
        outcome(
            &mut service,
            &mut state,
            "silicts.audio.read",
            vec![token(&microphone), number(2), number(1)]
        ),
        Outcome::Resolved(OwnedValue::Buffer(vec![0; 2]))
    );
    for (operation, arguments) in [
        ("silicts.audio.volume", vec![token(&microphone), number(25)]),
        ("silicts.audio.gain", vec![token(&microphone), number(6)]),
        (
            "silicts.audio.drain",
            vec![token(&microphone), number(1000)],
        ),
        (
            "silicts.audio.write",
            vec![
                token(&microphone),
                OwnedValue::Buffer(vec![0; 2]),
                number(1),
            ],
        ),
    ] {
        assert!(
            matches!(outcome(&mut service, &mut state, operation, arguments),
            Outcome::Rejected(message) if message.starts_with("ENOTSUP:"))
        );
    }
    assert!(
        matches!(outcome(&mut service, &mut state, "silicts.audio.volume",
        vec![token(&microphone), number(101)]),
        Outcome::Rejected(message) if message.starts_with("EINVAL:"))
    );
    assert_eq!(
        outcome(
            &mut service,
            &mut state,
            "silicts.audio.close",
            vec![microphone]
        ),
        Outcome::Resolved(OwnedValue::Null)
    );

    let mut config = audio::test_config();
    config.mic_channels = 0;
    config.data_in = None;
    service.configure(Some(&config));
    let speaker = open(&mut service, &mut state);
    assert!(
        matches!(outcome(&mut service, &mut state, "silicts.audio.read",
        vec![token(&speaker), number(2), number(1)]),
        Outcome::Rejected(message) if message.starts_with("ENOTSUP:"))
    );
    assert_eq!(
        outcome(
            &mut service,
            &mut state,
            "silicts.audio.volume",
            vec![token(&speaker), number(25)]
        ),
        Outcome::Resolved(OwnedValue::Null)
    );
    assert_eq!(
        outcome(
            &mut service,
            &mut state,
            "silicts.audio.gain",
            vec![token(&speaker), number(24)]
        ),
        Outcome::Resolved(OwnedValue::Null)
    );
    for gain in [25.0, 1.5, -1.0] {
        assert!(
            matches!(outcome(&mut service, &mut state, "silicts.audio.gain",
            vec![token(&speaker), OwnedValue::Number(gain)]),
            Outcome::Rejected(message) if message.starts_with("EINVAL:"))
        );
    }
    assert_eq!(
        outcome(
            &mut service,
            &mut state,
            "silicts.audio.write",
            vec![token(&speaker), OwnedValue::Buffer(vec![0; 2]), number(1)]
        ),
        Outcome::Resolved(number(2))
    );
    assert_eq!(
        outcome(
            &mut service,
            &mut state,
            "silicts.audio.close",
            vec![speaker]
        ),
        Outcome::Resolved(OwnedValue::Null)
    );
}

#[test]
fn audio_drain_is_deferred_bounded_and_preserves_completed_results() {
    let mut state = State::default();
    let mut service = Service::default();
    service.configure(Some(&audio::test_config()));
    let handle = open(&mut service, &mut state);
    assert_eq!(
        outcome(
            &mut service,
            &mut state,
            "silicts.audio.drain",
            vec![token(&handle), number(1000)]
        ),
        Outcome::Resolved(OwnedValue::Null)
    );
    for timeout in [0, 60001] {
        assert!(
            matches!(outcome(&mut service, &mut state, "silicts.audio.drain",
            vec![token(&handle), number(timeout)]), Outcome::Rejected(message) if message.starts_with("EINVAL:"))
        );
    }
    state
        .queue
        .lock()
        .unwrap()
        .completions
        .resize_with(MAX_QUEUED_COMPLETIONS, || {
            (
                OperationId {
                    mount: 0,
                    sequence: 0,
                },
                Outcome::Resolved(OwnedValue::Null),
            )
        });
    let drain = submit(
        &mut service,
        &mut state,
        "silicts.audio.drain",
        vec![token(&handle), number(1000)],
    )
    .unwrap();
    service.poll();
    assert_eq!(
        state.queue.lock().unwrap().completions.len(),
        MAX_QUEUED_COMPLETIONS
    );
    let close = submit(
        &mut service,
        &mut state,
        "silicts.audio.close",
        vec![token(&handle)],
    )
    .unwrap();
    state.queue.lock().unwrap().completions.clear();
    service.poll();
    assert_eq!(
        take_completed(&mut state, drain),
        Outcome::Resolved(OwnedValue::Null)
    );
    assert_eq!(
        take_completed(&mut state, close),
        Outcome::Resolved(OwnedValue::Null)
    );
    assert!(
        matches!(outcome(&mut service, &mut state, "silicts.audio.drain",
        vec![handle,number(1000)]), Outcome::Rejected(message) if message.starts_with("EBADF:"))
    );
}
