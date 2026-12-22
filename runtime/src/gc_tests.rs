// SilicTS cycle collector regression tests. Project license not selected.
use super::*;
use std::rc::Weak;
fn array(native: &mut NativeState) -> Rc<RefCell<values::Array>> {
    // Fixtures grow arrays directly. Rescan as a charged mutation would have,
    // so the registry's storage bound stays an upper bound.
    native.values.storage_bytes();
    let Value::Array(array) = native.values.new_array(Vec::new(), 0).unwrap() else {
        unreachable!()
    };
    array
}
fn cycle(native: &mut NativeState) -> Weak<RefCell<values::Array>> {
    let array = array(native);
    array
        .borrow_mut()
        .items
        .push(Some(Value::Array(array.clone())));
    Rc::downgrade(&array)
}
#[test]
#[cfg(not(target_os = "espidf"))]
fn typed_disposal_probe_detects_an_owner_past_registry_reset() {
    let mut native = NativeState::default();
    let cycle = cycle(&mut native);
    let saved = array(&mut native);
    let layout = crate::record_layout::LayoutRef::new(
        crate::record_layout::Layout::new(vec![("x".into(), 11)]).unwrap(),
    );
    let record = native.values.new_struct(&layout, &Value::Undefined, &[Some(Value::Number(5.0))], 0).unwrap();
    let list = native.values.operation(212, &[&Value::Number(2.0)], 0).unwrap();
    let check = native.values.disposal_probe();
    native.release_managed_values();
    assert!(cycle.upgrade().is_none());
    let error = check().unwrap_err();
    assert!(error.contains("1 registered containers"), "{error}");
    assert!(error.contains("1 scalar records"), "{error}");
    assert!(error.contains("1 numeric lists"), "{error}");
    drop((saved, record, list));
    check().unwrap();
}

fn collect(native: &mut NativeState) -> CollectionStats {
    let stats = native.collect_cycles();
    assert!(!stats.deferred, "{stats:?}");
    stats
}
#[test]
fn gc_scalar_quota_entries_use_no_graph_scratch_and_can_later_close_cycles() {
    let mut native = NativeState::default();
    let mut held = Vec::new();
    for i in 0..128 {
        let n = Value::Number(i as f64);
        let map = native.values.operation(160, &[], 0).unwrap();
        native.values.operation(162, &[&map, &n, &n], 0).unwrap();
        held.push(map);
        held.push(native.values.new_array(vec![Some(n)], 0).unwrap());
        held.push(native.values.new_object(None, 0).unwrap());
    }
    let stats = collect(&mut native);
    assert_eq!((stats.scanned_nodes, stats.scratch_bytes), (0, 0));
    assert_eq!(native.values.container_slots(), 384);

    // Both nodes start as leaves. One keeps the other alive after its
    // external owner disappears. Adding a reverse edge makes a real cycle.
    let map = &held[0];
    let sequence = &held[1];
    native.values.operation(162, &[map, &Value::Null, sequence], 0).unwrap();
    assert_eq!(collect(&mut native).scanned_nodes, 2);
    native.values.operation(6, &[sequence, map], 0).unwrap();
    assert_eq!(collect(&mut native).reclaimed_nodes, 0);
    held.drain(..2);
    let stats = collect(&mut native);
    assert_eq!((stats.scanned_nodes, stats.reclaimed_nodes), (2, 2));
    assert_eq!(native.values.container_slots(), 382);
}

#[test]
fn gc_inline_compact_and_wide_tables_rejoin_after_widening() {
    for (hint, key) in [(8, Value::from(0i32)), (0, Value::from(0i32)), (0, Value::from(0u64))] {
        let mut native = NativeState::default();
        let set = native.values.new_table(true, 0).unwrap();
        let Value::Set(table) = &set else { unreachable!() };
        native.values.table_set_hint(table, &key, &Value::Undefined, 0, hint).unwrap();
        let it = native.values.new_iterator(&set, &Value::Number(0.), 0).unwrap();
        let root = native.values.new_array(vec![Some(set.clone()), Some(set.clone())], 0).unwrap();
        let stats = collect(&mut native);
        assert_eq!((stats.scanned_nodes, stats.scratch_bytes), (0, 0));
        let borrowed = table.borrow();
        assert!(native.collect_cycles().deferred);
        drop(borrowed);
        native.values.operation(168, &[&set, &root], 0).unwrap();
        assert!(!table.borrow().scalar_storage());
        let weak = Rc::downgrade(table);
        drop((root, set));
        // An active cursor keeps its widened source and the cycle alive.
        assert_eq!(collect(&mut native).reclaimed_nodes, 0);
        assert!(weak.upgrade().is_some());
        drop(it);
        assert_eq!(collect(&mut native).reclaimed_nodes, 2);
        assert!(weak.upgrade().is_none());
    }
}

#[test]
fn gc_external_owners_preserve_cycles_until_the_last_owner_is_dropped() {
    let mut native = NativeState::default();
    let value = array(&mut native);
    value.borrow_mut().items.extend([
        Some(Value::Array(value.clone())),
        Some(Value::Array(value.clone())),
    ]);
    let weak = Rc::downgrade(&value);
    let registers = vec![Value::Array(value.clone())];
    drop(value);
    assert_eq!(collect(&mut native).reclaimed_nodes, 0);
    assert_eq!(weak.upgrade().unwrap().borrow().items.len(), 2);
    drop(registers);
    assert_eq!(collect(&mut native).reclaimed_nodes, 1);
    assert!(weak.upgrade().is_none());
    assert_eq!(native.values.storage_bytes(), 0);
}
#[test]
fn gc_traces_prototypes_private_brands_accessors_closures_and_cells() {
    let mut native = NativeState::default();
    let Value::Object(first) = native.values.new_object(None, 0).unwrap() else {
        unreachable!()
    };
    let Value::Object(second) = native.values.new_object(Some(first.clone()), 0).unwrap() else {
        unreachable!()
    };
    let cell = native
        .asynchronous
        .cell(Value::Object(second.clone()))
        .unwrap();
    let closure = native
        .asynchronous
        .callable(async_state::Callable::Function {
            function: 0,
            captures: vec![cell.clone()],
        })
        .unwrap();
    first.borrow_mut().prototype = Some(second.clone());
    first.borrow_mut().constructor = Some(closure.clone());
    first
        .borrow_mut()
        .private
        .push((second.clone(), cell.clone()));
    first.borrow_mut().properties.push(values::Property {
        key: "accessor".into(),
        value: Value::Undefined,
        getter: closure.clone(),
        setter: closure.clone(),
        accessor: true,
        writable: false,
        enumerable: true,
        configurable: true,
    });
    let weak = Rc::downgrade(&first);
    drop(first);
    drop(second);
    drop(cell);
    drop(closure);
    assert_eq!(collect(&mut native).reclaimed_nodes, 4);
    assert!(weak.upgrade().is_none());
}
#[test]
fn gc_traces_maps_sets_iterators_fulfilled_promises_and_aggregate_errors() {
    let mut native = NativeState::default();
    let map = native.values.operation(160, &[], 0).unwrap();
    let set = native.values.operation(167, &[], 0).unwrap();
    let iterator = native
        .values
        .operation(173, &[&map, &Value::Number(0.0)], 0)
        .unwrap();
    native
        .values
        .operation(162, &[&map, &iterator, &set], 0)
        .unwrap();
    native.values.operation(168, &[&set, &map], 0).unwrap();
    let errors = array(&mut native);
    let error = Value::Error(Rc::new(ErrorValue {
        name: "AggregateError",
        message: "test".into(),
        errors: Some(Value::Array(errors.clone())),
    }));
    let promise = native.asynchronous.promise().unwrap();
    async_state::settle(&promise, error.clone(), false);
    errors.borrow_mut().items.extend([
        Some(error.clone()),
        Some(map.clone()),
        Some(Value::Promise(promise.clone())),
    ]);
    native.values.storage_bytes();
    native
        .values
        .operation(
            162,
            &[
                &map,
                &Value::String("errors".into()),
                &Value::Array(errors.clone()),
            ],
            0,
        )
        .unwrap();
    let weak = Rc::downgrade(&errors);
    drop(map);
    drop(set);
    drop(iterator);
    drop(errors);
    drop(error);
    drop(promise);
    assert_eq!(collect(&mut native).reclaimed_nodes, 6);
    assert!(weak.upgrade().is_none());
    assert!(native.asynchronous.promises.is_empty());
}
#[test]
fn gc_keeps_suspended_await_frames_and_timer_callbacks_rooted() {
    let mut native = NativeState::default();
    let value = array(&mut native);
    value
        .borrow_mut()
        .items
        .push(Some(Value::Array(value.clone())));
    let weak = Rc::downgrade(&value);
    let waiting = native.asynchronous.promise().unwrap();
    let completion = native.asynchronous.promise().unwrap();
    let mut slots = vec![None; 96];
    slots[94] = Some(Value::Array(value.clone()));
    native.asynchronous.tasks.push_back(async_state::Task {
        function: 0,
        registers: async_state::SavedRegisters::save(slots, true),
        pc: 0,
        await_pc: 0,
        destination: 0,
        ready_order: 0,
        registered_order: 1,
        waiting: Some(waiting),
        completion,
    });
    let callback = native
        .asynchronous
        .callable(async_state::Callable::Function {
            function: 0,
            captures: vec![Value::Array(value.clone())],
        })
        .unwrap();
    native.asynchronous.timer(callback, 1000.0, false).unwrap();
    drop(value);
    assert_eq!(collect(&mut native).reclaimed_nodes, 0);
    native.asynchronous.tasks.clear();
    collect(&mut native);
    assert!(weak.upgrade().is_some());
    native.asynchronous.timers.clear();
    // The acyclic callback releases immediately through Rc; only its captured
    // self-cycle needs the collector.
    assert_eq!(collect(&mut native).reclaimed_nodes, 1);
    assert!(weak.upgrade().is_none());
}
#[test]
fn gc_reclaim_invalidates_a_stable_scalar_await() {
    let mut native = NativeState::default();
    let unreachable = cycle(&mut native);
    assert!(native.asynchronous.consume_scalar_transition().unwrap());
    assert!(native.asynchronous.repeat_ready());
    assert_eq!(collect(&mut native).reclaimed_nodes, 1);
    assert!(unreachable.upgrade().is_none());
    assert!(!native.asynchronous.repeat_ready());
}

#[test]
fn gc_preserves_promise_reactions_and_unhandled_rejections() {
    let mut native = NativeState::default();
    let value = array(&mut native);
    value
        .borrow_mut()
        .items
        .push(Some(Value::Array(value.clone())));
    let weak = Rc::downgrade(&value);
    let waiting = native.asynchronous.promise().unwrap();
    let completion = native.asynchronous.promise().unwrap();
    let callback = native
        .asynchronous
        .callable(async_state::Callable::Function {
            function: 0,
            captures: vec![Value::Array(value.clone())],
        })
        .unwrap();
    native
        .asynchronous
        .reaction(
            waiting,
            async_state::ReactionAction::Then {
                fulfilled: callback,
                rejected: Value::Undefined,
                completion,
            },
        )
        .unwrap();
    let rejected = native.asynchronous.promise().unwrap();
    async_state::settle(&rejected, Value::Array(value.clone()), true);
    drop(value);
    drop(rejected);
    assert_eq!(collect(&mut native).reclaimed_nodes, 0);
    native.asynchronous.reactions.clear();
    collect(&mut native);
    assert!(weak.upgrade().is_some());
    let reported = native.asynchronous.rejected().unwrap();
    assert!(matches!(reported, Value::Array(_)));
    assert_eq!(collect(&mut native).reclaimed_nodes, 1); // Handled promise; result is still rooted.
    drop(reported);
    assert_eq!(collect(&mut native).reclaimed_nodes, 1);
    assert!(weak.upgrade().is_none());
}
#[test]
fn gc_defers_without_mutation_when_a_tracked_value_is_borrowed() {
    let mut native = NativeState::default();
    let unreachable = cycle(&mut native);
    let value = array(&mut native);
    let borrowed = value.borrow();
    let deferred = native.collect_cycles();
    assert!(deferred.deferred);
    assert_eq!(deferred.reclaimed_nodes, 0);
    assert!(unreachable.upgrade().is_some());
    drop(borrowed);
    drop(value);
    assert_eq!(collect(&mut native).reclaimed_nodes, 1);
    assert!(unreachable.upgrade().is_none());
}
#[test]
fn gc_capture_free_callbacks_and_plain_errors_do_not_use_graph_edge_slots() {
    let mut native = NativeState::default();
    let callback = native.asynchronous.callable(async_state::Callable::Function {
        function: 0, captures: Vec::new(),
    }).unwrap();
    let error = Value::Error(Rc::new(ErrorValue {
        name: "Error", message: String::new(), errors: None,
    }));
    let root = array(&mut native);
    let weak = Rc::downgrade(&root);
    root.borrow_mut().items = (0..MAX_EDGES + 1)
        .map(|i| Some(if i % 2 == 0 { callback.clone() } else { error.clone() }))
        .collect();
    root.borrow_mut().items.push(Some(Value::Array(root.clone())));
    drop(root);
    let stats = collect(&mut native);
    assert_eq!(stats.scanned_nodes, 1);
    assert_eq!(stats.reclaimed_nodes, 1);
    assert!(weak.upgrade().is_none());
    assert_eq!(native.asynchronous.closures.len(), 1);
    let Value::Callable(owner) = callback else { unreachable!() };
    assert_eq!(Rc::strong_count(&owner), 1);
}

#[test]
fn gc_bounds_graph_scratch_and_releases_deep_immutable_chains_iteratively() {
    let mut native = NativeState::default();
    let root = array(&mut native);
    let weak = Rc::downgrade(&root);
    let mut next = Value::Array(root.clone());
    for _ in 0..2048 {
        next = Value::Error(Rc::new(ErrorValue {
            name: "Error",
            message: String::new(),
            errors: Some(next),
        }));
    }
    root.borrow_mut().items.push(Some(next));
    drop(root);
    let stats = collect(&mut native);
    assert_eq!(stats.reclaimed_nodes, 2049);
    assert!(stats.scratch_bytes <= MAX_SCRATCH_BYTES);
    assert!(weak.upgrade().is_none());
    let root = array(&mut native);
    root.borrow_mut().items = (0..MAX_EDGES + 1)
        .map(|_| Some(Value::Array(root.clone())))
        .collect();
    let weak = Rc::downgrade(&root);
    drop(root);
    let stats = native.collect_cycles();
    assert!(stats.deferred);
    assert_eq!(stats.reclaimed_nodes, 0);
    assert!(weak.upgrade().is_some());
    native.values.clear();
}
#[test]
fn gc_reclaims_at_allocation_and_payload_pressure_without_touching_scalar_loops() {
    let mut native = NativeState::default();
    for _ in 0..512 {
        cycle(&mut native);
        native.collect_cycles_if_needed();
    }
    assert!(native.gc.completed >= 8);
    assert!(native.values.arrays.len() < 64);
    let attempts = native.gc.attempts;
    for _ in 0..10000 {
        assert!(!native.collect_cycles_if_needed());
    }
    assert_eq!(native.gc.attempts, attempts);
    for _ in 0..3 {
        let buffer = native
            .buffers
            .operation(0, &[&Value::Number(1024.0 * 1024.0)], 0)
            .unwrap();
        let value = array(&mut native);
        value
            .borrow_mut()
            .items
            .extend([Some(Value::Array(value.clone())), Some(buffer)]);
    }
    assert_eq!(native.buffers.storage_bytes(), 3 * 1024 * 1024);
    assert!(native.collect_cycles_if_needed());
    assert_eq!(native.buffers.storage_bytes(), 0);
}
struct PendingHost;
impl crate::platform::PlatformHardware for PendingHost {
    fn configure(&mut self, _: &crate::platform::HardwareDescription) -> crate::Result<()> {
        Ok(())
    }
    fn gpio_read(&mut self, _: u16) -> crate::Result<bool> {
        Ok(false)
    }
    fn gpio_write(&mut self, _: u16, _: bool) -> crate::Result<()> {
        Ok(())
    }
    fn serial_write(&mut self, _: u8, _: &[u8]) -> crate::Result<()> {
        Ok(())
    }
    fn native_async_start(
        &mut self,
        _: crate::native_async::Request,
        _: crate::native_async::CompletionSender,
    ) -> Result<(), crate::native_async::StartError> {
        Ok(())
    }
    fn shutdown(&mut self) {}
}
#[test]
fn gc_pending_native_operation_keeps_its_promise_alive_until_retired() {
    static BINDING: crate::native_async::Binding = crate::native_async::Binding {
        name: "test.gc.pending",
        version: 1,
        parameters: &[],
        result: crate::native::Type::Void,
    };
    let mut native = NativeState::default();
    native.platform = Some(Rc::new(RefCell::new(Box::new(PendingHost))));
    let Value::Promise(promise) = crate::native_async::start(&BINDING, &[], &mut native).unwrap()
    else {
        unreachable!()
    };
    let weak = Rc::downgrade(&promise);
    drop(promise);
    assert_eq!(collect(&mut native).reclaimed_nodes, 0);
    assert!(weak.upgrade().is_some());
    native.native_async.shutdown(native.platform.as_ref());
    assert_eq!(collect(&mut native).reclaimed_nodes, 1);
    assert!(weak.upgrade().is_none());
}

#[test]
fn gc_does_not_rescan_unchanged_live_heaps_near_the_node_quota() {
    let mut native = NativeState::default();
    let mut roots = Vec::new();
    for _ in 0..1010 {
        roots.push(array(&mut native));
        native.collect_cycles_if_needed();
    }
    let attempts = native.gc.attempts;
    for _ in 0..10000 {
        assert!(!native.collect_cycles_if_needed());
    }
    assert_eq!(native.gc.attempts, attempts);
    assert_eq!(roots.len(), 1010);
    // A new allocation still triggers a pass while the quota is close.
    let pending = cycle(&mut native);
    assert!(native.collect_cycles_if_needed());
    assert!(pending.upgrade().is_none());
    assert_eq!(native.gc.attempts, attempts + 1);
    assert_eq!(roots.len(), 1010);
}

#[test]
fn gc_sustained_callback_object_cycles_keep_payload_and_live_data_stable() {
    let mut native = NativeState::default();
    let live = array(&mut native);
    live.borrow_mut().items.extend([
        Some(Value::Array(live.clone())),
        Some(Value::String("retained across every callback".into())),
    ]);
    let persistent_callback = native
        .asynchronous
        .callable(async_state::Callable::Function {
            function: 0,
            captures: vec![Value::Array(live.clone())],
        })
        .unwrap();
    native
        .asynchronous
        .timer(persistent_callback, 1000.0, true)
        .unwrap();
    let live_weak = Rc::downgrade(&live);
    drop(live);
    collect(&mut native);
    let baseline = native.retained_storage_bytes();
    let mut peak = baseline;
    for round in 0..20000 {
        native.collect_cycles_if_needed();
        let object = native
            .values
            .new_object(None, native.buffers.storage_bytes())
            .unwrap();
        let cell = native.asynchronous.cell(object.clone()).unwrap();
        let callback = native
            .asynchronous
            .callable(async_state::Callable::Function {
                function: 0,
                captures: vec![cell.clone()],
            })
            .unwrap();
        let bytes = native
            .buffers
            .operation(0, &[&Value::Number(256.0)], 0)
            .unwrap();
        let Value::Object(record) = &object else {
            unreachable!()
        };
        record.borrow_mut().properties.extend([
            values::Property::data("callback".into(), callback.clone()),
            values::Property::data("payload".into(), bytes),
        ]);
        // While this callback is pending it owns the cycle and remains live.
        let timer = native
            .asynchronous
            .timer(callback.clone(), 1000.0, false)
            .unwrap();
        if round % 250 == 0 {
            let before = Rc::downgrade(record);
            collect(&mut native);
            assert!(before.upgrade().is_some());
            assert_eq!(record.borrow().properties.len(), 2);
        }
        let Value::Number(id) = timer else {
            unreachable!()
        };
        native
            .asynchronous
            .timers
            .retain(|timer| timer.id != id as u64);
        drop(callback);
        drop(cell);
        drop(object);
        peak = peak.max(native.retained_storage_bytes());
        assert!(native.retained_storage_bytes() <= baseline + 64 * 1024);
        if round % 250 == 249 {
            collect(&mut native);
            assert_eq!(native.retained_storage_bytes(), baseline);
            let retained = live_weak.upgrade().unwrap();
            assert_eq!(
                retained.borrow().items[1],
                Some(Value::String("retained across every callback".into()))
            );
        }
    }
    assert!(peak > baseline);
    assert!(native.gc.completed > 500);
    assert_eq!(native.gc.deferred, 0);
    assert_eq!(native.retained_storage_bytes(), baseline);
    assert_eq!(native.buffers.storage_bytes(), 0);
    native.asynchronous.timers.clear();
    collect(&mut native);
    assert!(live_weak.upgrade().is_none());
    assert_eq!(native.retained_storage_bytes(), 0);
}

#[test]
fn gc_oversized_deep_graph_defers_without_damaging_its_ownership_chain() {
    let mut native = NativeState::default();
    let root = array(&mut native);
    let weak = Rc::downgrade(&root);
    let mut next = Value::Array(root.clone());
    for _ in 0..MAX_NODES + 1 {
        next = Value::Error(Rc::new(ErrorValue {
            name: "Error",
            message: String::new(),
            errors: Some(next),
        }));
    }
    root.borrow_mut().items.push(Some(next));
    drop(root);
    let stats = native.collect_cycles();
    assert!(stats.deferred);
    assert_eq!(stats.reclaimed_nodes, 0);
    assert!(matches!(
        stats.reason,
        Some("cycle collector node limit" | "cycle collector scratch limit")
    ));
    // Every original edge remains intact after an incomplete graph walk.
    // Explicit iterative test cleanup also avoids relying on recursive Rc drop.
    let root = weak.upgrade().unwrap();
    let mut next = root.borrow_mut().items.pop().unwrap().unwrap();
    let mut visited = 0;
    while let Value::Error(error) = next {
        next = Rc::try_unwrap(error).unwrap().errors.take().unwrap();
        visited += 1;
    }
    assert_eq!(visited, MAX_NODES + 1);
    assert!(matches!(&next, Value::Array(array) if Rc::ptr_eq(array, &root)));
    drop(next);
    drop(root);
    assert!(weak.upgrade().is_none());
    assert_eq!(collect(&mut native).scanned_nodes, 0);
}

#[test]
fn gc_large_live_payload_rewrites_do_not_rescan_and_growth_keeps_quota_checks() {
    let mut native = NativeState::default();
    let mut roots = Vec::new();
    for _ in 0..3 {
        roots.push(
            native
                .buffers
                .operation(
                    2,
                    &[
                        &Value::Number(1.0),
                        &Value::Number(1024.0 * 1024.0),
                        &Value::Null,
                        &Value::Null,
                    ],
                    0,
                )
                .unwrap(),
        );
    }
    let object = native
        .values
        .new_object(None, native.buffers.storage_bytes())
        .unwrap();
    let key = Value::String("value".into());
    native
        .values
        .operation(
            2,
            &[&object, &key, &Value::Number(0.0)],
            native.buffers.storage_bytes(),
        )
        .unwrap();
    collect(&mut native);
    let attempts = native.gc.attempts;
    for index in 0..10000 {
        native
            .values
            .operation(
                2,
                &[&object, &key, &Value::Number(index as f64)],
                native.buffers.storage_bytes(),
            )
            .unwrap();
        native
            .buffers
            .operation(
                8,
                &[
                    &roots[0],
                    &Value::Number(0.0),
                    &Value::Number((index % 256) as f64),
                ],
                native.values.storage_bytes(),
            )
            .unwrap();
        assert!(!native.collect_cycles_if_needed());
    }
    assert_eq!(native.gc.attempts, attempts);
    // A larger value is new pressure and requests another pass.
    native
        .values
        .operation(
            2,
            &[&object, &key, &Value::String("larger".into())],
            native.buffers.storage_bytes(),
        )
        .unwrap();
    native.collect_cycles_if_needed();
    assert_eq!(native.gc.attempts, attempts + 1);
    // Both actual buffer growth and zero-growth writes still enforce quotas.
    assert!(native
        .buffers
        .operation(
            2,
            &[
                &Value::Number(1.0),
                &Value::Number(1024.0 * 1024.0),
                &Value::Null,
                &Value::Null
            ],
            native.values.storage_bytes()
        )
        .unwrap_err()
        .contains("4 MiB"));
    assert!(native
        .values
        .check_growth(0, crate::MAX_STRING_STORAGE_BYTES)
        .unwrap_err()
        .contains("4 MiB"));
    assert_eq!(native.buffers.storage_bytes(), 3 * 1024 * 1024);
    assert_eq!(
        native.values.operation(1, &[&object, &key], 0).unwrap(),
        Value::String("larger".into())
    );
}

#[test]
fn gc_async_payload_pressure_requires_growth_or_a_new_allocation() {
    let mut native = NativeState::default();
    let mut roots = Vec::new();
    for _ in 0..48 {
        roots.push(
            native
                .asynchronous
                .cell(Value::String("x".repeat(65536).into()))
                .unwrap(),
        );
    }
    native.asynchronous.check_storage().unwrap();
    collect(&mut native);
    let attempts = native.gc.attempts;
    for _ in 0..10000 {
        native.asynchronous.check_storage().unwrap();
        assert!(!native.collect_cycles_if_needed());
    }
    assert_eq!(native.gc.attempts, attempts);
    // A new scalar cell changes the allocation frontier without changing bytes.
    roots.push(native.asynchronous.cell(Value::Number(1.0)).unwrap());
    native.asynchronous.check_storage().unwrap();
    native.collect_cycles_if_needed();
    assert_eq!(native.gc.attempts, attempts + 1);
    // A retained cell growing beyond the quota is rejected on every check.
    let Value::Cell(cell) = &roots[0] else {
        unreachable!()
    };
    *cell.borrow_mut() = Value::String("x".repeat(2 * 1024 * 1024).into());
    for _ in 0..2 {
        assert!(native
            .asynchronous
            .check_storage()
            .unwrap_err()
            .contains("4 MiB"));
    }
}

struct TeardownProbes {
    array: Weak<RefCell<values::Array>>,
    cell: Weak<RefCell<Value>>,
    callback: Weak<async_state::Callable>,
    promise: Weak<RefCell<async_state::Promise>>,
    error: Weak<ErrorValue>,
}
impl TeardownProbes {
    fn assert_released(&self) {
        assert_eq!(self.array.strong_count(), 0);
        assert_eq!(self.cell.strong_count(), 0);
        assert_eq!(self.callback.strong_count(), 0);
        assert_eq!(self.promise.strong_count(), 0);
        assert_eq!(self.error.strong_count(), 0);
    }
}
fn oversized_teardown_cycle(native: &mut NativeState) -> TeardownProbes {
    let array = array(native);
    let cell_value = native
        .asynchronous
        .cell(Value::Array(array.clone()))
        .unwrap();
    let Value::Cell(cell) = &cell_value else {
        unreachable!()
    };
    let callback_value = native
        .asynchronous
        .callable(async_state::Callable::Function {
            function: 0,
            captures: vec![cell_value.clone()],
        })
        .unwrap();
    let Value::Callable(callback) = &callback_value else {
        unreachable!()
    };
    let promise = native.asynchronous.promise().unwrap();
    let mut next = Value::Array(array.clone());
    for _ in 0..MAX_NODES + 1 {
        next = Value::Error(Rc::new(ErrorValue {
            name: "Error",
            message: String::new(),
            errors: Some(next),
        }));
    }
    let Value::Error(error) = &next else {
        unreachable!()
    };
    let probes = TeardownProbes {
        array: Rc::downgrade(&array),
        cell: Rc::downgrade(cell),
        callback: Rc::downgrade(callback),
        promise: Rc::downgrade(&promise),
        error: Rc::downgrade(error),
    };
    // Preserve a scheduler obligation too; teardown must retire it even though
    // ordinary collection deliberately retains unresolved adoption promises.
    promise.borrow_mut().state = async_state::PromiseState::Adopt {
        next: promise.clone(), forwarding: false, handled: false,
    };
    array.borrow_mut().items.extend([
        Some(next),
        Some(callback_value.clone()),
        Some(Value::Promise(promise)),
    ]);
    native
        .asynchronous
        .timer(callback_value, 1000.0, true)
        .unwrap();
    probes
}
#[test]
fn gc_reset_and_dispose_reclaim_deferred_cycles_before_discarding_registries() {
    let mut runtime = Runtime::new(crate::tests::fixture(), 0).unwrap();
    for _ in 0..64 {
        let probes = oversized_teardown_cycle(&mut runtime.native);
        assert!(runtime.collect_cycles().deferred);
        runtime.reset();
        probes.assert_released();
        assert_eq!(runtime.native.tracked_gc_nodes(), 0);
    }
    let probes = oversized_teardown_cycle(&mut runtime.native);
    assert!(runtime.collect_cycles().deferred);
    runtime.release();
    probes.assert_released();
    assert!(runtime.disposed);
    assert_eq!(runtime.native.tracked_gc_nodes(), 0);
}
#[test]
fn gc_runtime_drop_and_fatal_cleanup_reclaim_deferred_graphs() {
    let mut runtime = Runtime::new(crate::tests::fixture(), 0).unwrap();
    let probes = oversized_teardown_cycle(&mut runtime.native);
    assert!(runtime.collect_cycles().deferred);
    drop(runtime);
    probes.assert_released();
    let mut runtime = Runtime::new(crate::tests::fixture(), 0).unwrap();
    let probes = oversized_teardown_cycle(&mut runtime.native);
    runtime.fail(crate::Failure {
        kind: "runtime",
        name: "RuntimeError",
        message: "test failure".into(),
        function: "test".into(),
        pc: 0,
        phase: "startup",
    });
    probes.assert_released();
    assert!(runtime.faulted);
}
#[test]
fn gc_teardown_keeps_immutable_callback_chain_destruction_bounded() {
    let mut native = NativeState::default();
    let array = array(&mut native);
    let mut next = Value::Array(array.clone());
    let mut probes = Vec::new();
    for _ in 0..256 {
        next = native
            .asynchronous
            .callable(async_state::Callable::Function {
                function: 0,
                captures: vec![next],
            })
            .unwrap();
        let Value::Callable(callback) = &next else {
            unreachable!()
        };
        probes.push(Rc::downgrade(callback));
    }
    array.borrow_mut().items.push(Some(next));
    let weak_array = Rc::downgrade(&array);
    drop(array);
    drop(native);
    assert_eq!(weak_array.strong_count(), 0);
    assert!(probes.iter().all(|callback| callback.strong_count() == 0));
}

#[test]
fn gc_teardown_severs_managed_root_chains_before_runtime_field_drop() {
    let mut runtime = Runtime::new(crate::tests::fixture(), 0).unwrap();
    let mut next = Value::Undefined;
    let mut probes = Vec::new();
    for _ in 0..1024 {
        let array = array(&mut runtime.native);
        array.borrow_mut().items.push(Some(next));
        probes.push(Rc::downgrade(&array));
        next = Value::Array(array);
    }
    runtime.states.push(next);
    drop(runtime);
    assert!(probes.iter().all(|array| array.strong_count() == 0));
}

#[cfg(any(not(target_os = "espidf"), feature = "regexp"))]
#[test]
fn gc_traces_named_array_properties_and_clears_them_on_disposal() {
    let mut native = NativeState::default();
    let value = native.values.new_array(Vec::new(), 0).unwrap();
    native
        .values
        .set(&value, "self".into(), value.clone(), 0)
        .unwrap();
    let Value::Array(array) = &value else {
        unreachable!()
    };
    let weak = Rc::downgrade(array);
    drop(value);
    assert_eq!(collect(&mut native).reclaimed_nodes, 2);
    assert!(weak.upgrade().is_none());
    assert_eq!(native.values.storage_bytes(), 0);
    let value = native.values.new_array(Vec::new(), 0).unwrap();
    native
        .values
        .set(&value, "self".into(), value.clone(), 0)
        .unwrap();
    native.values.clear();
    let Value::Array(array) = value else {
        unreachable!()
    };
    assert!(array.borrow().named_properties.is_none());
    assert_eq!(native.values.storage_bytes(), 0);
}

#[test]
fn gc_inline_captures_count_duplicate_cell_owners_and_defer_borrows() {
    let mut native = NativeState::default();
    let cell = native.asynchronous.cell(Value::Undefined).unwrap();
    let closure = async_state::Callable::closure(3, &[Some(cell.clone()), Some(cell.clone())]);
    let callback = native.asynchronous.callable(closure).unwrap();
    let Value::Cell(held) = cell else { unreachable!() };
    *held.borrow_mut() = callback;
    let weak = Rc::downgrade(&held);
    assert_eq!(collect(&mut native).reclaimed_nodes, 0);
    let guard = held.borrow_mut();
    assert!(native.collect_cycles().deferred);
    drop(guard);
    drop(held);
    assert!(collect(&mut native).reclaimed_nodes > 0);
    assert!(weak.upgrade().is_none());
}

#[test]
fn gc_mixed_cells_and_scalar_captures_skip_leaf_edges_then_rejoin_actual_cycles() {
    let mut native = NativeState::default();
    let root = array(&mut native);
    let weak = Rc::downgrade(&root);
    let layout = crate::record_layout::LayoutRef::new(crate::record_layout::Layout::new(vec![
        ("x".into(), 11), ("child".into(), 13),
    ]).unwrap());
    let mixed = native.values.new_struct(&layout, &Value::Null,
        &[Some(Value::Number(3.0)), Some(Value::String("safe".into()))], 0).unwrap();
    let cell = native.asynchronous.cell(Value::Number(1.0)).unwrap();
    let callback = native.asynchronous.callable(async_state::Callable::Function {
        function: 0, captures: vec![Value::String("capture".into()), Value::Bool(true)],
    }).unwrap();
    root.borrow_mut().items.extend([
        Some(Value::Array(root.clone())), Some(mixed.clone()), Some(cell.clone()), Some(callback),
    ]);
    native.values.storage_bytes();
    let bytes = native.retained_storage_bytes();
    let stats = collect(&mut native);
    assert_eq!((stats.scanned_nodes, stats.reclaimed_nodes), (1, 0));
    assert_eq!(native.retained_storage_bytes(), bytes);

    // Neither skipped owner left its quota registry. New reverse edges
    // enter the very next collection, preserving the external cell root.
    native.values.set_key(&mixed, "child", Value::Array(root.clone()), 0).unwrap();
    let Value::Cell(held) = cell else { panic!() };
    *held.borrow_mut() = Value::Array(root.clone());
    drop(mixed);
    drop(root);
    let live = collect(&mut native);
    assert_eq!((live.scanned_nodes, live.reclaimed_nodes), (3, 0));
    let guard = held.borrow();
    let deferred = native.collect_cycles();
    assert!(deferred.deferred);
    assert_eq!(deferred.reclaimed_nodes, 0);
    assert!(weak.upgrade().is_some());
    drop(guard);
    drop(held);
    assert_eq!(collect(&mut native).reclaimed_nodes, 3);
    assert!(weak.upgrade().is_none());
}

#[test]
fn gc_mixed_record_keeps_managed_slots_traced_before_and_after_shape_changes() {
    for change in [false, true] {
        let mut native = NativeState::default();
        let layout = crate::record_layout::LayoutRef::new(crate::record_layout::Layout::new(vec![
            ("counter".into(), 11), ("left".into(), 13), ("ready".into(), 12), ("right".into(), 13),
        ]).unwrap());
        let inputs = [Some(Value::Number(42.0)), Some(Value::Null), Some(Value::Bool(true)), Some(Value::Null)];
        let value = native.values.new_struct(&layout, &Value::Null, &inputs, 0).unwrap();
        let Value::Object(owner) = &value else { panic!() };
        let weak = Rc::downgrade(owner);
        assert!(!owner.borrow().scalar_leaf());
        assert_eq!(native.tracked_gc_nodes(), 1);
        for key in ["left", "right"] {
            native.values.set_key(&value, key, value.clone(), 0).unwrap();
        }
        assert!(matches!(owner.borrow().properties, crate::object_shapes::Properties::Mixed(_)));
        if change {
            native.values.set_key(&value, "counter", Value::String("changed".into()), 0).unwrap();
            assert!(matches!(owner.borrow().properties, crate::object_shapes::Properties::Dictionary(_)));
        }
        let alias = value.clone();
        drop(value);
        assert_eq!(collect(&mut native).reclaimed_nodes, 0);
        drop(alias);
        assert_eq!(collect(&mut native).reclaimed_nodes, 1);
        assert!(weak.upgrade().is_none());
        assert_eq!(native.values.storage_bytes(), 0);
    }
}

#[test]
fn gc_wide_mixed_record_releases_roots_after_quota_failure_and_cycle_cleanup() {
    let mut native = NativeState::default();
    let fields = (0..31).map(|i| (format!("p{i}"), if i == 29 { 11 } else { 13 })).collect();
    let layout = crate::record_layout::LayoutRef::new(crate::record_layout::Layout::new(fields).unwrap());
    let child = array(&mut native);
    let weak = Rc::downgrade(&child);
    let mut fields = vec![Some(Value::Array(child.clone())); 31];
    fields[29] = Some(Value::Number(5.0));
    let owners = Rc::strong_count(&child);
    assert!(native.values.new_struct(&layout, &Value::Null, &fields, usize::MAX).is_err());
    assert_eq!(Rc::strong_count(&child), owners);
    fields[30] = None;
    assert!(native.values.new_struct(&layout, &Value::Null, &fields, 0).is_err());
    assert_eq!(Rc::strong_count(&child), owners - 1);
    fields[30] = Some(Value::Null);
    let value = native.values.new_struct(&layout, &Value::Null, &fields, 0).unwrap();
    native.values.set_key(&value, "p30", value.clone(), 0).unwrap();
    drop(fields);
    drop(child);
    assert_eq!(weak.strong_count(), 29);
    assert_eq!(collect(&mut native).reclaimed_nodes, 0);
    let Value::Object(owner) = &value else { unreachable!() };
    assert!(matches!(owner.borrow().properties, crate::object_shapes::Properties::Mixed(_)));
    let charged = native.values.storage_bytes();
    native.values.set_key(&value, "p0", Value::String("abc".into()), 0).unwrap();
    assert_eq!(native.values.storage_bytes(), charged + 3);
    assert_eq!(weak.strong_count(), 28);
    native.values.set_key(&value, "p29", Value::Null, 0).unwrap();
    assert!(matches!(owner.borrow().properties, crate::object_shapes::Properties::Dictionary(_)));
    assert_eq!(weak.strong_count(), 28);
    assert_eq!(native.values.storage_bytes(), charged + 3);
    drop(value);
    assert!(collect(&mut native).reclaimed_nodes >= 1);
    assert!(weak.upgrade().is_none());
    assert_eq!(native.values.storage_bytes(), 0);
}

#[test]
fn gc_packed_record_fallback_traces_new_references_and_preserves_external_aliases() {
    let mut native = NativeState::default();
    let layout = crate::record_layout::LayoutRef::new(crate::record_layout::Layout::new(vec![("field".into(), 11)]).unwrap());
    let value = native.values.new_record(layout, 0).unwrap();
    native.values.set(&value, "field".into(), Value::Number(1.0), 0).unwrap();
    let Value::Object(object) = &value else { unreachable!() };
    assert!(object.borrow().properties.is_packed());
    assert_eq!(native.tracked_gc_nodes(), 0);
    let weak = Rc::downgrade(object);
    native.values.set(&value, "field".into(), value.clone(), 0).unwrap();
    assert!(!object.borrow().properties.is_packed());
    assert_eq!(native.tracked_gc_nodes(), 1);
    let alias = value.clone();
    drop(value);
    assert_eq!(collect(&mut native).reclaimed_nodes, 0);
    drop(alias);
    assert_eq!(collect(&mut native).reclaimed_nodes, 1);
    assert!(weak.upgrade().is_none());
    assert_eq!(native.values.storage_bytes(), 0);
}

fn scalar_record(native: &mut NativeState, prototype: &Value) -> Value {
    let layout = crate::record_layout::LayoutRef::new(crate::record_layout::Layout::new(vec![("x".into(), 11)]).unwrap());
    native.values.new_struct(&layout, prototype, &[Some(Value::Number(1.0))], 0).unwrap()
}

#[test]
fn gc_scalar_records_still_count_toward_byte_and_container_quotas() {
    let mut native = NativeState::default();
    let mut leaves = Vec::new();
    for _ in 0..1024 {
        leaves.push(scalar_record(&mut native, &Value::Null));
        assert!(!native.collect_cycles_if_needed());
    }
    assert_eq!(native.gc_allocations(), 0);
    assert_eq!(native.gc.attempts, 0);
    assert_eq!(native.tracked_gc_nodes(), 0);
    assert!(native.values.new_object(None, 0).is_err());
    assert_eq!(collect(&mut native).scanned_nodes, 0);
    let bytes = native.values.storage_bytes();
    assert!(bytes > 0);
    leaves.truncate(1);
    assert_eq!(native.values.storage_bytes() * 1024, bytes);
    let cycle = cycle(&mut native);
    // cycle() pushes a self-reference directly, outside Registry's mutation API.
    native.values.storage_bytes();
    for _ in 1..CONTAINER_PRESSURE - 1 {
        leaves.push(scalar_record(&mut native, &Value::Null));
    }
    assert_eq!(native.gc_allocations(), 1);
    assert!(native.collect_cycles_if_needed());
    assert!(cycle.upgrade().is_none());
    assert_eq!(native.gc.last.scanned_nodes, 1);
    native.values.clear();
    assert_eq!(native.tracked_gc_nodes(), 0);
    assert_eq!(native.values.storage_bytes(), 0);
}

#[cfg(any(not(target_os = "espidf"), feature = "regexp"))]
#[test]
fn gc_packed_promotion_uses_the_same_container_limit_as_regexp_allocation() {
    let mut native = NativeState::default();
    let mut bytes = b"RXP1".to_vec();
    bytes.extend_from_slice(&[0, 0, 0, 0, 1, 0, 0, 0, 0, 0]);
    bytes.extend_from_slice(&[0; 8]);
    let pattern = Value::RegExpProgram(crate::regexp::ProgramRef::local(crate::regexp::Program::decode(&bytes).unwrap()));
    let regexps: Vec<_> = (0..17).map(|_| {
        native.values.regexp_operation(192, &[&pattern], 0, || Ok(())).unwrap()
    }).collect();
    let mut leaves: Vec<_> = (0..1007).map(|_| scalar_record(&mut native, &Value::Null)).collect();
    assert_eq!(native.values.container_slots(), 1024);
    assert!(!native.collect_cycles_if_needed());
    let leaf = leaves.pop().unwrap();
    native.values.set(&leaf, "x".into(), leaf.clone(), 0).unwrap();
    drop(leaf);
    assert!(native.collect_cycles_if_needed());
    assert_eq!(native.gc.last.reclaimed_nodes, 1);
    let replacement = native.values.new_object(None, 0).unwrap();
    assert_eq!(native.values.container_slots(), 1024);
    assert_eq!(regexps.len() + leaves.len(), 1023);
    drop(replacement);
}

#[test]
fn gc_leaf_growth_cannot_hide_pressure_inside_a_quiet_window() {
    for prototype in [Value::Null, Value::Undefined] {
        let mut native = NativeState::default();
        assert!(!native.collect_cycles_if_needed());
        let leaves: Vec<_> = (0..CONTAINER_PRESSURE - 1)
            .map(|_| scalar_record(&mut native, &prototype))
            .collect();
        let weak = cycle(&mut native);
        assert!(inside_window(&native));
        assert!(native.collect_cycles_if_needed());
        assert!(weak.upgrade().is_none());
        assert_eq!(native.gc.last.scanned_nodes, 1);
        assert_eq!(native.values.object_count(), leaves.len());
    }
}

#[test]
fn gc_number_list_prunes_stale_headers_before_deciding_pressure() {
    let mut native = NativeState::default();
    let dead = native.values.new_object(None, 0).unwrap();
    let mut lists: Vec<_> = (0..CONTAINER_PRESSURE - 2)
        .map(|_| native.values.operation(219, &[&Value::from(0u64)], 0).unwrap())
        .collect();
    drop(dead);
    assert_eq!(native.values.container_slots(), CONTAINER_PRESSURE - 1);
    lists.push(native.values.operation(212, &[], 0).unwrap());
    assert_eq!(native.values.container_slots(), lists.len());
    assert!(!native.values.gc_requested.get());
    lists.push(native.values.operation(219, &[&Value::from(0u64)], 0).unwrap());
    assert!(native.values.gc_requested.get());
}

#[test]
fn gc_number_list_pressure_reclaims_prior_cycles_and_idle_turns_stay_quiet() {
    let mut native = NativeState::default();
    let weak = cycle(&mut native);
    native.values.storage_bytes();
    assert!(!native.collect_cycles_if_needed());
    let mut lists: Vec<_> = (0..CONTAINER_PRESSURE - 1)
        .map(|_| native.values.operation(212, &[], 0).unwrap())
        .collect();
    assert!(native.collect_cycles_if_needed());
    assert!(weak.upgrade().is_none());
    lists.push(native.values.operation(212, &[], 0).unwrap());
    assert!(!native.collect_cycles_if_needed());
    assert!(!native.values.gc_requested.get());
    for _ in 0..128 {
        assert!(!native.collect_cycles_if_needed());
    }
    assert_eq!(native.gc.attempts, 1);
    assert_eq!(native.values.object_count(), lists.len());
}

#[test]
fn gc_scalar_records_skip_incoming_edges_but_preserve_live_owners() {
    let mut native = NativeState::default();
    let leaf = scalar_record(&mut native, &Value::Null);
    let Value::Object(object) = &leaf else { unreachable!() };
    let weak = Rc::downgrade(object);
    let owner = native.values.new_object(None, 0).unwrap();
    native.values.set_key(&owner, "self", owner.clone(), 0).unwrap();
    native.values.set_key(&owner, "leaf", leaf.clone(), 0).unwrap();
    drop(owner);
    let stats = collect(&mut native);
    assert_eq!((stats.scanned_nodes, stats.reclaimed_nodes), (1, 1));
    assert_eq!(weak.strong_count(), 1);
    assert_eq!(native.tracked_gc_nodes(), 0);
    drop(leaf);
    assert!(weak.upgrade().is_none());
}

#[test]
fn gc_scalar_records_track_prototypes_hidden_edges_and_dictionary_transitions() {
    for case in 0..7 {
        let mut native = NativeState::default();
        let leaf = scalar_record(&mut native, &Value::Null);
        let key = Value::String("x".into());
        let expected = match case {
            0 | 1 => {
                let child = if case == 0 {
                    scalar_record(&mut native, &leaf)
                } else {
                    let child = scalar_record(&mut native, &Value::Null);
                    native.values.operation(22, &[&child, &leaf], 0).unwrap();
                    child
                };
                assert_eq!(native.tracked_gc_nodes(), 1);
                native.values.set_key(&leaf, "child", child, 0).unwrap();
                2
            }
            2 => {
                native.values.operation(30, &[&leaf, &leaf, &leaf], 0).unwrap();
                1
            }
            3 => {
                native.values.operation(2, &[&leaf, &Value::Symbol(0), &leaf], 0).unwrap();
                1
            }
            4 => {
                native.values.operation(25, &[&leaf, &key], 0).unwrap();
                native.values.set_key(&leaf, "x", leaf.clone(), 0).unwrap();
                1
            }
            5 => {
                let cell = native.asynchronous.cell(leaf.clone()).unwrap();
                let getter = native.asynchronous.callable(async_state::Callable::Function {
                    function: 0, captures: vec![cell],
                }).unwrap();
                native.values.operation(20, &[&leaf, &key, &getter, &Value::Undefined], 0).unwrap();
                3
            }
            _ => {
                let other_kind = Value::Bool(true);
                assert!(values::existing_data_store(&[&leaf, &key, &other_kind]).is_none());
                native.values.set_key(&leaf, "x", other_kind, 0).unwrap();
                native.values.set_key(&leaf, "x", leaf.clone(), 0).unwrap();
                1
            }
        };
        assert_eq!(native.tracked_gc_nodes(), expected, "case {case}");
        assert_eq!(collect(&mut native).reclaimed_nodes, 0);
        drop(leaf);
        assert_eq!(collect(&mut native).reclaimed_nodes, expected, "case {case}");
        assert_eq!(native.values.storage_bytes(), 0);
    }
}

fn xorshift(state: &mut u64) -> usize {
    *state ^= *state << 13;
    *state ^= *state >> 7;
    *state ^= *state << 17;
    *state as usize
}

#[test]
fn gc_reclaims_exactly_the_unreachable_part_of_random_cyclic_graphs() {
    let mut random = 0x853c_49e6_748f_ea9b;
    for round in 0..24 {
        let mut native = NativeState::default();
        let count = 50 + xorshift(&mut random) % 400;
        let nodes: Vec<Value> = (0..count)
            .map(|_| {
                if xorshift(&mut random) % 2 == 0 {
                    native.values.new_array(Vec::new(), 0).unwrap()
                } else {
                    native.values.new_object(None, 0).unwrap()
                }
            })
            .collect();
        let mut edges = vec![Vec::new(); count];
        for (from, node) in nodes.iter().enumerate() {
            for edge in 0..xorshift(&mut random) % 4 {
                let to = xorshift(&mut random) % count;
                edges[from].push(to);
                match node {
                    Value::Array(_) => {
                        native.values.operation(6, &[node, &nodes[to]], 0).unwrap();
                    }
                    Value::Object(object) => native
                        .values
                        .put(
                            object,
                            values::Property::data(format!("e{edge}"), nodes[to].clone()),
                            0,
                        )
                        .unwrap(),
                    _ => unreachable!(),
                }
            }
        }
        let roots: Vec<usize> = (0..count)
            .filter(|_| xorshift(&mut random) % 8 == 0)
            .collect();
        let mut reachable = vec![false; count];
        let mut stack = roots.clone();
        while let Some(node) = stack.pop() {
            if !std::mem::replace(&mut reachable[node], true) {
                stack.extend(&edges[node]);
            }
        }
        let held: Vec<Value> = roots.iter().map(|&node| nodes[node].clone()).collect();
        let probes: Vec<Box<dyn Fn() -> bool>> = nodes
            .iter()
            .map(|node| -> Box<dyn Fn() -> bool> {
                match node {
                    Value::Array(array) => {
                        let weak = Rc::downgrade(array);
                        Box::new(move || weak.upgrade().is_some())
                    }
                    Value::Object(object) => {
                        let weak = Rc::downgrade(object);
                        Box::new(move || weak.upgrade().is_some())
                    }
                    _ => unreachable!(),
                }
            })
            .collect();
        drop(nodes);
        collect(&mut native);
        for (node, live) in probes.iter().enumerate() {
            assert_eq!(live(), reachable[node], "round {round} node {node}");
        }
        drop(held);
        collect(&mut native);
        assert!(probes.iter().all(|live| !live()));
        assert_eq!(native.values.storage_bytes(), 0);
    }
}

#[cfg(not(target_os = "espidf"))]
#[test]
fn collector_leaves_check_every_key_value_cell_and_alternate_entry() {
    use crate::{aot::Identity, tests::{function, instruction as op}, typed::Rep};
    let mut p = crate::tests_v3::serial_package();
    let replace = |p: &mut crate::Package, code| {
        p.functions = vec![function(code, 5)];
        p.functions[0].register_reps = Some(Box::new([
            Rep::Dyn, Rep::Dyn, Rep::Dyn, Rep::Primitive(6), Rep::String,
        ]));
    };
    p.startup = Some(0);
    let map = || op(55, 0, 162, 3 << 16);
    let key = || op(69, 1, 3, 0);
    let value = || op(69, 2, 4, 0);
    let finish = || op(16, 0, 0, 0);
    replace(&mut p, vec![key(), value(), map(), finish()]);
    assert_eq!(p.collector_leaves(), None);
    p.identity = Identity::Checked(crate::aot::fingerprint, true);
    assert_eq!(p.collector_leaves(), Some((true, true)));
    for code in [
        vec![key(), map(), finish()],
        vec![value(), map(), finish()],
        vec![key(), value(), op(3, 1, 0, 0), map(), finish()],
        vec![op(15, 3, 0, 3), key(), value(), map(), finish()],
        vec![op(55, 0, 168, 2 << 16), finish()],
    ] {
        replace(&mut p, code);
        assert_eq!(p.collector_leaves(), Some((true, false)));
    }
    for write in [op(37, 0, 1, 0), op(39, 0, 1, 0)] {
        replace(&mut p, vec![write, finish()]);
        assert_eq!(p.collector_leaves(), Some((false, true)));
    }
    replace(&mut p, vec![op(37, 0, 65535, 0), key(), op(39, 0, 1, 0), finish()]);
    assert_eq!(p.collector_leaves(), Some((true, true)));
    p.functions[0].register_reps = None;
    assert_eq!(p.collector_leaves(), None);
}

#[cfg(not(target_os = "espidf"))]
#[test]
fn gc_scalar_proof_requires_checked_code_and_resolved_scalar_imports() {
    use crate::aot::Identity;
    use crate::native::{Binding, Call, Import, Invoke, Type};
    use crate::tests::{function, instruction as op};

    let mut p = crate::tests_v3::serial_package();
    assert!(!p.acyclic_collector_proof());
    p.identity = Identity::Fixed(1, true);
    assert!(!p.acyclic_collector_proof());
    p.identity = Identity::Checked(crate::aot::fingerprint, true);
    p.callables = Some(vec![None, Some(0)]);
    p.native_imports = vec![Import::ClockMicroseconds, Import::SchedulerYield];
    p.functions[0] = function(vec![op(35, 0, 0, 0), op(33, 0, 1, 0), op(16, 0, 0, 0)], 1);
    p.functions.push(function(vec![op(49, 0, 0, 0), op(16, 0, 0, 0)], 1));
    assert!(p.description_json().contains("\"collectorProof\":{\"kind\":\"acyclic-v1\",\"nativeImportCount\":2}"));

    // A same-named external registry entry is never evidence of a builtin.
    unsafe extern "C" fn unused(_: *mut Call) -> i32 { -1 }
    static SHADOW: Binding = Binding {
        name: "uvm.clock.microseconds", version: 1, library: "test",
        parameters: &[], result: Type::Number, invoke: Invoke::V1(unused), dispose: None,
    };
    for import in [Import::External(&SHADOW), Import::SsrSnapshot, Import::ResourceInfo] {
        p.native_imports.push(import);
        assert!(!p.acyclic_collector_proof());
        p.native_imports.pop();
    }
    p.hardware.as_mut().unwrap().uarts[0].on_readable = Some(1);
    assert!(!p.acyclic_collector_proof());
    p.hardware.as_mut().unwrap().uarts[0].on_readable = None;
    p.on_data = Some(vec![Some(1)]);
    assert!(!p.acyclic_collector_proof());
    p.on_data = Some(vec![None]);
    p.functions[1].is_async = true;
    assert!(!p.acyclic_collector_proof());
    p.functions[1].is_async = false;
    p.functions[1].rest_index = Some(0);
    assert!(!p.acyclic_collector_proof());
    p.functions[1].rest_index = None;
    assert!(p.acyclic_collector_proof());

    // Never ignore cold functions or an opcode without an explicit proof.
    p.functions.push(function(vec![op(55, 0, 32, 0)], 1));
    assert!(p.acyclic_collector_proof());
    for (opcode, selector) in [(54, 37), (54, 38), (54, 55), (54, 57), (55, 6), (55, 7), (55, 211), (55, 212), (55, 213),
        (72, 0), (73, 0), (74, 0), (81, 0), (82, 0), (83, 0), (84, 0)] {
        p.functions[2].code[0] = op(opcode, 0, selector, 0);
        assert!(p.acyclic_collector_proof(), "{opcode} / {selector}");
    }
    for selector in 58..=80 {
        p.functions[2].code[0] = op(54, 0, selector, 0);
        assert_eq!(p.collector_proof_kind(), Some("acyclic-v1"));
    }
    for selector in [12, 13, 219, 225, 226, 235] {
        p.functions[2].code[0] = op(55, 0, selector, 0);
        assert_eq!(p.collector_proof_kind(), Some("acyclic-v1"));
    }
    for (opcode, selector) in [(36, 0), (37, 0), (40, 0), (42, 0), (54, 56), (54, 81), (55, 0), (55, 5),
        (55, 220), (55, 224), (55, 236),
        (55, 76), (55, 160), (55, 210), (57, 0), (75, 0), (255, 0)] {
        p.functions[2].code[0] = op(opcode, 0, selector, 0);
        assert!(!p.acyclic_collector_proof(), "{opcode} / {selector}");
    }
    p.functions[2].code.clear();
    assert!(!p.acyclic_collector_proof());
}

#[cfg(not(target_os = "espidf"))]
#[test]
fn gc_screen_roots_keep_every_instruction_rule_and_are_named_in_the_proof() {
    use crate::native::Import;
    use crate::tests::{function, instruction as op};
    use crate::typed::Rep::{Dyn, String as Text};

    let mut p = crate::tests_v3::serial_package();
    p.identity = crate::aot::Identity::Checked(crate::aot::fingerprint, true);
    p.callables = Some(vec![None]);
    p.functions[0] = function(vec![op(39, 0, 1, 0), op(16, 0, 0, 0)], 2);
    p.functions[0].register_reps = Some(Box::new([Dyn, Text]));
    assert!(!p.screen_roots());
    assert!(!p.description_json().contains("\"screen\""));

    p.widgets.push(crate::tests::root());
    assert_eq!(p.collector_proof_kind(), Some("acyclic-data-v1"));
    assert!(p.screen_roots());
    assert!(p.description_json().contains("\"nativeImportCount\":0,\"screen\":true}"));
    // An unproved cell store still needs tracing on a screen.
    p.functions[0].register_reps = Some(Box::new([Dyn, Dyn]));
    assert_eq!(p.collector_proof_kind(), None);
    p.functions[0].register_reps = Some(Box::new([Dyn, Text]));

    // Handler registration writes only to the mount's own event table.
    p.widgets.clear();
    for import in [Import::DisplayBrightness, Import::UiBindEvent] {
        p.native_imports = vec![import];
        assert_eq!(p.collector_proof_kind(), Some("acyclic-data-v1"));
        assert!(p.screen_roots());
    }
}

#[cfg(not(target_os = "espidf"))]
#[test]
fn gc_timer_table_is_a_root_but_a_callback_in_its_own_cell_is_not_proved() {
    use crate::tests::{function, instruction as op};
    use crate::typed::Rep::Dyn;

    let mut p = crate::tests_v3::serial_package();
    p.identity = crate::aot::Identity::Checked(crate::aot::fingerprint, true);
    p.callables = Some(vec![None; 2]);
    // r0 is a cell, r1 a closure over it and r2 the timer identifier.
    let arm = |timer, store: bool| {
        let mut code = vec![op(37, 0, 65535, 0), op(36, 1, 1, 1 << 16)];
        if store { code.push(op(39, 0, 1, 0)); }
        code.extend([timer, op(47, 2, 0, 0), op(16, 2, 0, 0)]);
        code
    };
    let mut callback = function(vec![op(38, 0, 0, 0), op(16, 0, 0, 0)], 1);
    callback.arity = 1;
    callback.captures = 1;
    callback.register_reps = Some(Box::new([Dyn]));
    p.functions.push(callback);
    // One timeout, one interval and one animation frame.
    for mode in 0..3 {
        p.functions[0] = function(arm(op(46, 2, 1, mode << 16), false), 3);
        p.functions[0].register_reps = Some(Box::new([Dyn, Dyn, Dyn]));
        assert_eq!(p.collector_proof_kind(), Some("acyclic-data-v1"), "{mode}");
        assert!(p.timer_roots());
        assert!(p.description_json().contains("\"nativeImportCount\":0,\"timers\":true}"));
        // The cell now owns a closure that captures the cell.
        p.functions[0] = function(arm(op(46, 2, 1, mode << 16), true), 3);
        p.functions[0].register_reps = Some(Box::new([Dyn, Dyn, Dyn]));
        assert_eq!(p.collector_proof_kind(), None, "{mode}");
    }
    p.functions[0] = function(arm(op(46, 2, 1, 0), false), 3);
    p.functions[0].register_reps = Some(Box::new([Dyn, Dyn, Dyn]));
    p.functions[1].is_async = true;
    assert_eq!(p.collector_proof_kind(), None);
    p.functions[1].is_async = false;
    // Cancellation alone keeps no callback.
    p.functions[0].code[2] = op(0, 2, 0, 0);
    assert!(!p.timer_roots());
    assert!(!p.description_json().contains("\"timers\":true}"));
}

#[cfg(not(target_os = "espidf"))]
#[test]
fn gc_numeric_lists_are_leaves_but_ordinary_arrays_are_not() {
    use crate::tests::{function, instruction as op};
    use crate::typed::Rep::Dyn;

    let mut p = crate::tests_v3::serial_package();
    p.identity = crate::aot::Identity::Checked(crate::aot::fingerprint, true);
    p.callables = Some(vec![None]);
    // The cell in r0 receives a fresh container from r1.
    for (selector, proof) in [(219, Some("acyclic-data-v1")), (5, None)] {
        p.functions[0] = function(vec![op(55, 1, selector, 0), op(39, 0, 1, 0), op(16, 0, 0, 0)], 2);
        p.functions[0].register_reps = Some(Box::new([Dyn, Dyn]));
        assert_eq!(p.collector_proof_kind(), proof, "{selector}");
        // Another definition of the same register crosses a join.
        p.functions[0] = function(vec![op(55, 1, 219, 0), op(14, 0, 0, 3), op(55, 1, selector, 0),
            op(39, 0, 1, 0), op(16, 0, 0, 0)], 2);
        p.functions[0].register_reps = Some(Box::new([Dyn, Dyn]));
        assert_eq!(p.collector_proof_kind(), proof, "join {selector}");
    }
}

#[cfg(not(target_os = "espidf"))]
#[test]
fn gc_traced_field_stores_require_a_verified_leaf_source() {
    use crate::tests::{function, instruction as op};
    use crate::typed::Rep::{Dyn, String as Text};

    let mut p = crate::tests_v3::serial_package();
    p.identity = crate::aot::Identity::Checked(crate::aot::fingerprint, true);
    p.callables = Some(vec![None]);
    // Include the high byte so a field ordinal cannot mask the traced kind.
    let traced = (1 << 24) | (13 << 16);
    p.functions[0] = function(vec![op(73, 1, 0, traced), op(16, 0, 0, 0)], 2);
    assert_eq!(p.collector_proof_kind(), Some("acyclic-v1"));
    p.functions[0].code[0] = op(74, 1, 0, 11 << 16);
    assert_eq!(p.collector_proof_kind(), Some("acyclic-v1"));

    p.functions[0].code[0] = op(74, 1, 0, traced);
    assert_eq!(p.collector_proof_kind(), None);
    p.functions[0].register_reps = Some(Box::new([Dyn, Dyn]));
    assert_eq!(p.collector_proof_kind(), None);
    p.functions[0].register_reps = Some(Box::new([Dyn, Text]));
    assert_eq!(p.collector_proof_kind(), Some("acyclic-data-v1"));
    p.functions[0].code[0] = op(74, 0, 0, traced);
    assert_eq!(p.collector_proof_kind(), None);
}

#[cfg(not(target_os = "espidf"))]
#[test]
fn gc_record_graph_includes_initializers_branches_aliases_and_all_functions() {
    use crate::record_layout::{Layout, LayoutRef};
    use crate::tests::{function, instruction as op};
    use crate::typed::Rep::{Dyn, Number};

    let mut p = crate::tests_v3::serial_package();
    p.identity = crate::aot::Identity::Checked(crate::aot::fingerprint, true);
    let layout = |name: &str| Value::RecordLayout(LayoutRef::new(Layout::new(vec![
        (name.into(), 6), ("child".into(), 13),
    ]).unwrap()));
    p.constants = vec![Value::Null, Value::Number(1.0), layout("x"), layout("y"), Value::String("child".into())];
    let traced = (2 << 24) | (13 << 16) | 4;
    let mut f = function(vec![
        op(0, 0, 0, 0), op(0, 1, 1, 0), op(0, 2, 0, 0),
        op(72, 3, 2, 3 << 16), op(3, 2, 0, 0), op(72, 4, 3, 3 << 16),
        op(3, 5, 4, 0), op(74, 5, 3, traced), op(16, 3, 0, 0),
    ], 6);
    f.register_reps = Some(Box::new([Dyn, Number, Dyn, Dyn, Dyn, Dyn]));
    p.functions = vec![f.clone()];
    assert_eq!(p.collector_proof_kind(), Some("acyclic-records-v1"));
    for (index, op) in [
        (4, op(3, 2, 3, 0)),  // initial child already points back
        (6, op(3, 5, 3, 0)),  // alias of the receiver
        (6, op(73, 5, 4, traced)), // unknown field as source
        (6, op(14, 0, 0, 7)), // discard origins on the join
        (6, op(55, 5, 5, 0)), // a generic array is not a record
    ] {
        p.functions[0] = f.clone();
        p.functions[0].code[index] = op;
        assert_eq!(p.collector_proof_kind(), None, "rejected {op:?}");
    }
    p.functions = vec![f.clone(), f];
    p.functions[1].code[7] = op(74, 3, 4, traced);
    assert_eq!(p.collector_proof_kind(), None);
}

#[cfg(not(target_os = "espidf"))]
#[test]
fn gc_record_storage_proof_follows_copies_and_rejects_hidden_back_edges() {
    use crate::record_layout::{Layout, LayoutRef};
    use crate::tests::{function, instruction as op};
    use crate::typed::Rep::{Dyn, Number};

    let mut p = crate::tests_v3::serial_package();
    p.identity = crate::aot::Identity::Checked(crate::aot::fingerprint, true);
    let layout = Layout::new(vec![("child".into(), 13), ("x".into(), 6)]).unwrap();
    p.constants = vec![Value::Null, Value::Number(0.0),
        Value::RecordLayout(LayoutRef::new(layout)), Value::String("child".into())];
    let mut f = function(vec![
        op(55, 0, 5, 0), op(0, 1, 0, 0), op(0, 2, 0, 0), op(0, 3, 1, 0),
        op(72, 4, 2, (3 << 16) | 1), op(3, 5, 4, 0),
        op(15, 3, 0, 8), op(3, 5, 4, 0), op(65, 0, 0, 0),
        op(82, 0, 3, 5), op(16, 0, 0, 0),
    ], 6);
    f.register_reps = Some(Box::new([Dyn, Dyn, Dyn, Number, Dyn, Dyn]));
    p.functions = vec![f.clone()];
    assert_eq!(p.collector_proof_kind(), Some("acyclic-storage-v1"));
    for (index, bad) in [
        (1, op(3, 1, 0, 0)), // prototype is a container
        (2, op(3, 2, 0, 0)), // record contains the array
        (7, op(3, 5, 0, 0)), // receiver alias on the fallthrough path
        (7, op(74, 0, 4, (1 << 24) | (13 << 16) | 3)), // back edge via field
        (9, op(82, 0, 3, 0)), // array contains itself
    ] {
        p.functions[0] = f.clone();
        p.functions[0].code[index] = bad;
        assert_eq!(p.collector_proof_kind(), None, "rejected {bad:?}");
    }
    p.functions[0] = f.clone();
    p.functions[0].handlers.push(crate::Handler { start: 5, end: 7, catch_pc: 8, register: 5 });
    assert_eq!(p.collector_proof_kind(), None);
    p.functions[0] = f.clone();
    p.functions[0].arity = 6; // parameters have an independent origin
    assert_eq!(p.collector_proof_kind(), None);
    for (alloc, store) in [
        (op(37, 0, 65535, 0), op(39, 0, 1, 0)),
        (op(55, 0, 5, 0), op(55, 2, 6, 2 << 16)),
        (op(55, 0, 160, 0), op(55, 0, 162, 3 << 16)),
        (op(55, 0, 167, 0), op(55, 2, 168, 2 << 16)),
    ] {
        p.functions[0] = f.clone();
        let body = &mut p.functions[0];
        body.code[0] = alloc;
        body.code[8] = op(3, 1, 5, 0);
        body.code[9] = store;
        assert_eq!(p.collector_proof_kind(), Some("acyclic-storage-v1"), "{store:?}");
        p.functions[0].code[8] = op(3, 1, 0, 0);
        assert_eq!(p.collector_proof_kind(), None);
    }
}

#[cfg(not(target_os = "espidf"))]
#[test]
fn gc_data_proof_checks_every_stored_owner_across_function_boundaries() {
    use crate::tests::{function, instruction as op};
    use crate::typed::Rep::{Dyn, Number, String as Text};

    let mut p = crate::tests_v3::serial_package();
    p.identity = crate::aot::Identity::Checked(crate::aot::fingerprint, true);
    p.callables = Some(vec![None, Some(0)]);
    // The first function admits ordinary arrays. The other must never
    // apply the numeric-list-only rule to an arbitrary array store.
    p.functions[0] = function(vec![op(55, 0, 5, 0), op(16, 0, 0, 0)], 1);
    p.functions[0].register_reps = Some(Box::new([Dyn]));
    p.functions.push(function(vec![op(82, 0, 1, 2), op(16, 0, 0, 0)], 4));
    p.functions[1].register_reps = Some(Box::new([Dyn, Text, Number, Text]));
    assert_eq!(p.collector_proof_kind(), Some("acyclic-data-v1"));
    assert!(p.description_json().contains("\"kind\":\"acyclic-data-v1\""));
    p.functions[1].code[0] = op(82, 0, 1, 0);
    assert!(!p.acyclic_collector_proof());
    for (selector, count, first_written) in [(2, 3, 2), (6, 3, 1), (9, 2, 1),
        (11, 4, 3), (162, 3, 1), (168, 2, 1)] {
        p.functions[1].code[0] = op(55, 0, selector, count << 16);
        assert!(p.acyclic_collector_proof(), "selector {selector}");
        for slot in first_written..count {
            let reps = p.functions[1].register_reps.as_mut().unwrap();
            let old = std::mem::replace(&mut reps[slot], Dyn);
            assert!(!p.acyclic_collector_proof(), "selector {selector}, r{slot}");
            p.functions[1].register_reps.as_mut().unwrap()[slot] = old;
        }
    }
    for selector in [58, 67, 68, 77, 78, 80] {
        p.functions[1].code[0] = op(54, 0, selector, 0);
        assert_eq!(p.collector_proof_kind(), Some("acyclic-data-v1"));
    }
    p.functions[1].code[0] = op(54, 0, 81, 0);
    assert!(!p.acyclic_collector_proof());
    for selector in [1, 4, 129, 160, 167, 173, 209, 210, 214, 219, 225, 226, 235] {
        p.functions[1].code[0] = op(55, 0, selector, 2 << 16);
        assert!(p.acyclic_collector_proof(), "selector {selector}");
    }
    for selector in [17, 20, 22, 24, 26, 30, 45, 220, 224, 236] {
        p.functions[1].code[0] = op(55, 0, selector, 2 << 16);
        assert!(!p.acyclic_collector_proof(), "selector {selector}");
    }
    p.functions[1].code[0] = op(55, 0, 162, 3 << 16);
    p.functions[1].register_reps = None;
    assert!(!p.acyclic_collector_proof());
}

#[cfg(not(target_os = "espidf"))]
#[test]
fn gc_closure_proof_requires_immutable_edges_and_sync_targets() {
    use crate::tests::{function, instruction as op};
    use crate::typed::Rep::{Dyn, Number};
    let mut p = crate::tests_v3::serial_package();
    p.identity = crate::aot::Identity::Checked(crate::aot::fingerprint, true);
    p.callables = Some(vec![None, Some(0)]);
    let mut outer = function(vec![
        op(37, 0, 65535, 0), op(36, 1, 1, 1 << 16),
        op(40, 2, 1, 0), op(16, 2, 0, 0),
    ], 3);
    outer.register_reps = Some(Box::new([Dyn, Dyn, Dyn]));
    let mut inner = function(vec![
        op(49, 1, 0, 0), op(39, 0, 1, 0), op(38, 2, 0, 0), op(16, 2, 0, 0),
    ], 3);
    inner.arity = 1;
    inner.captures = 1;
    inner.register_reps = Some(Box::new([Dyn, Number, Dyn]));
    p.functions = vec![outer, inner];
    assert_eq!(p.collector_proof_kind(), Some("acyclic-data-v1"));
    p.functions[1].code[1] = op(39, 0, 0, 0); // a cell edge back to itself
    assert!(!p.acyclic_collector_proof());
    p.functions[1].code[1] = op(39, 0, 1, 0);
    p.functions[0].code[2] = op(39, 0, 1, 0); // captures owner of the new closure
    assert!(!p.acyclic_collector_proof());
    p.functions[0].code[2] = op(40, 2, 1, 0);
    p.functions[0].code[1] = op(36, 1, 1, 0); // missing capture
    assert!(!p.acyclic_collector_proof());
    p.functions[0].code[1] = op(36, 1, 1, 1 << 16);
    p.functions[1].is_async = true;
    assert!(!p.acyclic_collector_proof());
}

#[cfg(not(target_os = "espidf"))]
#[test]
fn gc_proves_only_closed_stored_callbacks_and_leaf_descriptors() {
    use crate::tests::{function, instruction as op};
    use crate::typed::Rep::Dyn;
    let mut p = crate::tests_v3::serial_package();
    p.identity = crate::aot::Identity::Checked(crate::aot::fingerprint, true);
    p.constants = vec![Value::Null, Value::String("read".into()), Value::Bool(true)];
    let mut callback = function(vec![op(16, 0, 0, 0)], 1);
    callback.arity = 1;
    callback.receives_this = true;
    callback.register_reps = Some(Box::new([Dyn]));
    let mut outer = function(vec![
        op(0, 0, 0, 0), op(55, 0, 0, 1 << 16), op(0, 1, 1, 0),
        op(36, 6, 1, 0), op(3, 2, 6, 0), op(0, 3, 2, 0),
        op(0, 4, 2, 0), op(0, 5, 2, 0), op(55, 7, 24, 6 << 16),
        op(57, 7, 6, 1 << 16), op(16, 7, 0, 0),
    ], 8);
    outer.register_reps = Some(Box::new([Dyn; 8]));
    p.functions = vec![outer.clone(), callback.clone()];
    assert_eq!(p.collector_proof_kind(), Some("acyclic-descriptors-v1"));
    for bad in [op(3, 2, 0, 0), op(37, 2, 6, 0), op(38, 2, 6, 0)] {
        p.functions[0].code[4] = bad;
        assert_eq!(p.collector_proof_kind(), None, "{bad:?}");
    }
    p.functions[0] = outer.clone();
    p.functions[0].code[8] = op(55, 7, 20, 4 << 16);
    p.functions[0].code[5] = op(3, 3, 6, 0);
    assert_eq!(p.collector_proof_kind(), Some("acyclic-descriptors-v1"));
    p.functions[0].code[5] = op(3, 3, 0, 0);
    assert_eq!(p.collector_proof_kind(), None);

    // Removing the last capture from a closure makes an ordinary property
    // assignment safe. Reintroducing the receiver as a capture is cyclic.
    p.functions[0] = outer;
    p.functions[0].code[8] = op(55, 7, 2, 3 << 16);
    assert_eq!(p.collector_proof_kind(), Some("acyclic-data-v1"));
    p.functions[1].receives_this = false;
    p.functions[1].captures = 1;
    p.functions[0].code[3] = op(36, 6, 1, 1 << 16);
    assert_eq!(p.collector_proof_kind(), None);
    p.functions[0].code[3] = op(36, 6, 1, (1 << 16) | 1);
    assert_eq!(p.collector_proof_kind(), Some("acyclic-data-v1"));
    // A mutable cell can later point back to its own callback.
    p.functions[0].code[2] = op(37, 1, 0, 0);
    assert_eq!(p.collector_proof_kind(), None);
}

#[cfg(not(target_os = "espidf"))]
#[test]
fn gc_class_constructor_reference_on_prototype_is_a_real_cycle() {
    use crate::tests::{function, instruction as op};
    use crate::typed::Rep::Dyn;
    let mut p = crate::tests_v3::serial_package();
    p.identity = crate::aot::Identity::Checked(crate::aot::fingerprint, true);
    p.constants = vec![Value::Null, Value::String("constructor".into()), Value::Bool(true)];
    let mut body = function(vec![
        op(0, 0, 0, 0), op(55, 1, 0, 1 << 16), op(0, 2, 0, 0),
        op(55, 3, 26, 3 << 16), op(16, 3, 0, 0),
    ], 7);
    body.register_reps = Some(Box::new([Dyn; 7]));
    p.functions = vec![body];
    assert_eq!(p.collector_proof_kind(), Some("acyclic-descriptors-v1"));
    let body = &mut p.functions[0];
    body.code.pop();
    body.code.extend([
        op(0, 2, 1, 0), op(0, 4, 2, 0), op(0, 5, 2, 0), op(0, 6, 2, 0),
        op(55, 0, 24, (6 << 16) | 1), op(16, 3, 0, 0),
    ]);
    body.instruction_count = body.code.len();
    assert_eq!(p.collector_proof_kind(), None);
}

#[cfg(not(target_os = "espidf"))]
#[test]
fn gc_scalar_proof_startup_completion_retires_without_graph_collection() {
    let mut p = crate::tests_v3::serial_package();
    p.identity = crate::aot::Identity::Checked(crate::aot::fingerprint, true);
    p.callables = Some(vec![None]);
    p.functions[0].is_async = true;
    assert!(p.acyclic_collector_proof());
    let mut runtime = Runtime::new(p, 100).unwrap();
    assert!(!runtime.is_faulted());
    let scheduler = &mut runtime.native.asynchronous;
    assert_eq!(scheduler.promises.len(), 1);
    assert_eq!(Rc::strong_count(&scheduler.promises[0]), 1);
    assert!(scheduler.rejected().is_none());
    assert!(scheduler.promises.is_empty());
    // Pressure from a backing store cannot make this program form cycles.
    runtime.native.buffers.gc_requested.set(true);
    assert!(!runtime.native.collect_cycles_if_needed());
    assert_eq!(runtime.collect_cycles(), CollectionStats::default());
    assert_eq!(runtime.memory_statistics().collection_attempts, 0);
    runtime.reset();
    assert!(runtime.native.gc.acyclic);
}

/// The collection rule as written before the quiet-window fast path.
fn inside_window(native: &NativeState) -> bool {
    native.gc.quiet_low.wrapping_sub(native.gc_allocations() as u32) as i32 > 0
}

fn original_gate(native: &NativeState) -> bool {
    let allocations = native.gc_allocations();
    let count = native.tracked_gc_nodes();
    let node_pressure = allocations != native.gc.attempted_at
        && (native.values.container_slots() >= 1008
            || native.asynchronous.cells.len() >= 248
            || native.asynchronous.closures.len() >= 248
            || native.asynchronous.promises.len() >= 248
            || native.generator_gc_stats().0 >= 248);
    let pressure = native.values.gc_requested.get()
        || native.asynchronous.gc_requested.get()
        || native.buffers.gc_requested.get()
        || node_pressure;
    if count == 0 {
        return false;
    }
    !(!pressure
        && (count < 64 || allocations.saturating_sub(native.gc.attempted_at) < ALLOCATION_INTERVAL))
}

#[test]
fn gc_gate_fast_path_matches_the_original_rule() {
    let mut native = NativeState::default();
    let mut random = 0x2545_f491_4f6c_dd1d;
    let mut values = Vec::new();
    let mut captures = Vec::new();
    let mut promises = Vec::new();
    let (mut collections, mut quiet) = (0, 0);
    for step in 0..40_000 {
        // Long growth phases reach the node thresholds; drops shrink lists.
        let growing = (step / 3000) % 2 == 0;
        match xorshift(&mut random) % 16 {
            0..=5 => {
                let value = if xorshift(&mut random) % 3 == 0 {
                    native.values.new_object(None, 0)
                } else {
                    native.values.new_array(Vec::new(), 0)
                };
                if let Ok(value) = value {
                    if let (Value::Array(_), 0) = (&value, xorshift(&mut random) % 4) {
                        native.values.operation(6, &[&value, &value], 0).unwrap();
                    }
                    if growing || xorshift(&mut random) % 2 == 0 {
                        values.push(value);
                    }
                }
            }
            6 | 7 => {
                if let Ok(cell) = native.asynchronous.cell(Value::Undefined) {
                    captures.push(cell);
                }
            }
            8 => {
                if let Ok(callable) =
                    native
                        .asynchronous
                        .callable(async_state::Callable::Function {
                            function: 0,
                            captures: Vec::new(),
                        })
                {
                    captures.push(callable);
                }
            }
            9 => {
                if let Ok(promise) = native.asynchronous.promise() {
                    promises.push(promise);
                }
            }
            10 => native.values.gc_requested.set(true),
            11 => native.asynchronous.gc_requested.set(true),
            12 | 13 if !growing => {
                let keep = values.len() / 2;
                values.truncate(keep);
                let keep = captures.len() / 2;
                captures.truncate(keep);
                promises.clear();
            }
            _ => {
                if !values.is_empty() {
                    let index = xorshift(&mut random) % values.len();
                    values.swap_remove(index);
                }
            }
        }
        quiet += usize::from(inside_window(&native));
        let expected = original_gate(&native);
        let attempts = native.gc.attempts;
        native.collect_cycles_if_needed();
        assert_eq!(
            native.gc.attempts - attempts,
            u64::from(expected),
            "step {step}"
        );
        collections += usize::from(expected);
    }
    // Both outcomes occurred, and most refusals took the quiet window.
    assert!(collections > 100, "{collections}");
    assert!(quiet > 10_000, "{quiet}");
}

#[test]
fn gc_private_waits_never_poll_but_garbage_between_them_stays_bounded() {
    let mut native = NativeState::default();
    let keep: Vec<_> = (0..80).map(|_| array(&mut native)).collect();
    // The first pass scans the graph, the next check derives its window.
    native.collect_cycles();
    assert!(!native.collect_cycles_if_needed());
    assert!(native.gc_quiet());
    let window = (native.gc.quiet_low, native.gc.attempts, native.asynchronous.allocations);
    for _ in 0..100_000 {
        assert!(native.asynchronous.consume_ready_await(None).unwrap());
        assert!(!native.collect_cycles_if_needed());
    }
    assert_eq!((native.gc.quiet_low, native.gc.attempts, native.asynchronous.allocations), window);

    // Every iteration drops an unreachable self-reference. Its own
    // allocation is what makes the next pass due.
    let mut peak = 0;
    for _ in 0..100_000 {
        assert!(native.asynchronous.consume_ready_await(None).unwrap());
        cycle(&mut native);
        native.collect_cycles_if_needed();
        peak = peak.max(native.tracked_gc_nodes());
    }
    assert!(peak <= keep.len() + 2 * ALLOCATION_INTERVAL as usize, "{peak}");
    assert!(native.gc.reclaimed >= 100_000 - 2 * ALLOCATION_INTERVAL);
}

#[test]
fn gc_counts_a_private_call_once_it_becomes_a_promise() {
    let mut native = NativeState::default();
    let parent = native.asynchronous.promise().unwrap();
    let before = (native.gc_allocations(), native.tracked_gc_nodes());
    assert!(native.asynchronous.start_private(&parent));
    assert_eq!((native.gc_allocations(), native.tracked_gc_nodes()), before);
    let child = native.asynchronous.materialize_private(false);
    assert_eq!((native.gc_allocations(), native.tracked_gc_nodes()), (before.0 + 1, before.1 + 1));
    drop(child);
}
