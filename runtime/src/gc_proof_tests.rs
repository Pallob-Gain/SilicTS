// SilicTS tests of the collector omission proof. Project license not selected.
use super::*;
use crate::aot::Identity;
use crate::gc::Node as Live;
use crate::record_layout::{Layout, LayoutRef};
use crate::tests::{function, instruction as op};
use crate::typed::Rep::{Dyn, Number};
use crate::{Handler, Instruction, Runtime, State};

const NULL: usize = 0;
const X: usize = 1;
const LAYOUT: usize = 2;
const TRUE: usize = 3;
const ONE: usize = 4;
const CHILD: usize = 5;
/// The step function called by startup, and a callback that takes one capture.
const STEP: usize = 1;
const CALLBACK: usize = 2;
const ASYNC: usize = 3;
const GENERATOR: usize = 4;
const REST: usize = 5;
const THIS: usize = 6;
const SETTLE: usize = 7;
const ECHO: usize = 8;

fn window(first: usize, count: usize) -> usize {
    count << 16 | first
}

fn body(code: Vec<Instruction>) -> Function {
    let mut body = function(code, 16);
    body.register_reps = Some(Box::new([Dyn; 16]));
    body
}

// Startup runs STEP once, or for ever.
fn package(step: Vec<Instruction>, repeated: bool) -> Package {
    let mut p = crate::tests_v3::serial_package();
    p.identity = Identity::Checked(crate::aot::fingerprint, true);
    let layout = Layout::new(vec![("child".into(), 13), ("y".into(), 11)]).unwrap();
    p.constants = vec![Value::Null, Value::String("x".into()), Value::RecordLayout(LayoutRef::new(layout)),
        Value::Bool(true), Value::Number(1.0), Value::String("child".into())];
    let mut startup = vec![op(65, 0, 0, 0), op(33, 0, STEP, 0)];
    startup.push(if repeated { op(14, 0, 0, 0) } else { op(16, 0, 0, 0) });
    let mut callback = body(vec![op(16, 0, 0, 0)]);
    (callback.arity, callback.captures) = (1, 1);
    let mut asynchronous = body(vec![op(16, 0, 0, 0)]);
    (asynchronous.arity, asynchronous.is_async) = (1, true);
    let mut generator = body(vec![op(62, 0, 0, 0), op(63, 1, 0, 2), op(16, 0, 0, 0)]);
    (generator.arity, generator.is_generator) = (1, true);
    let mut rest = body(vec![op(16, 0, 0, 0)]);
    (rest.arity, rest.rest_index) = (1, Some(0));
    let mut this = body(vec![op(16, 0, 0, 0)]);
    (this.arity, this.receives_this) = (1, true);
    // An executor calls its first argument with its capture.
    let mut settle = body(vec![op(40, 3, 1, window(0, 1)), op(16, 3, 0, 0)]);
    (settle.arity, settle.captures) = (3, 1);
    // Yields its parameter, and then the value sent into it.
    let mut echo = body(vec![op(62, 0, 0, 0), op(63, 1, 0, 2), op(63, 3, 1, 4), op(16, 3, 0, 0)]);
    (echo.arity, echo.is_generator) = (1, true);
    p.functions = vec![body(startup), body(step), callback, asynchronous, generator, rest, this, settle, echo];
    p.callables = Some(vec![None, Some(0), Some(1), Some(1), Some(1), Some(1), Some(1), Some(3), Some(1)]);
    p.states = vec![State { name: "last".into(), initial: Value::Null }];
    p
}

fn omission(step: Vec<Instruction>, repeated: bool) -> Omission {
    package(step, repeated).collector_omission()
}

fn object(register: usize) -> [Instruction; 2] {
    [op(0, 15, NULL, 0), op(55, register, 0, window(15, 1))]
}

/// Each case closes one cycle through one kind of stored edge. The marked
/// instruction is that store.
fn cycles() -> Vec<(&'static str, Vec<Instruction>, usize)> {
    let array = |register| op(55, register, 5, 0);
    let x = |register| op(0, register, X, 0);
    let flags = |first| (first..first + 3).map(|register| op(0, register, TRUE, 0));
    // r0 is an object, r1 its name and r2 a second reference to r0.
    let named = || [object(0).as_slice(), &[x(1), op(3, 2, 0, 0)]].concat();
    let with = |mut code: Vec<Instruction>, more: Vec<Instruction>| {
        code.extend(more);
        let store = code.len() - 1;
        code.push(op(16, 0, 0, 0));
        (code, store)
    };
    let callback = |register, capture| op(36, register, CALLBACK, window(capture, 1));
    let cases = vec![
        ("cell", with(vec![op(37, 0, 65535, 0), callback(1, 0)], vec![op(39, 0, 1, 0)])),
        ("property", with(named(), vec![op(55, 3, 2, window(0, 3))])),
        ("definition", with(named(), flags(3).chain([op(55, 6, 24, window(0, 6))]).collect())),
        ("getter", with(object(0).to_vec(), vec![callback(2, 0), x(1), op(0, 3, NULL, 0),
            op(55, 4, 20, window(0, 4))])),
        ("setter", with(object(0).to_vec(), vec![callback(3, 0), x(1), op(0, 2, NULL, 0),
            op(55, 4, 20, window(0, 4))])),
        // r1 inherits from r0, which then stores r1.
        ("prototype input", with(object(0).to_vec(), vec![op(55, 1, 132, window(0, 1)), op(3, 2, 0, 0),
            x(3), op(3, 4, 1, 0), op(55, 5, 2, window(2, 3))])),
        ("prototype", with([object(0), object(2)].concat(), vec![x(3), op(3, 4, 0, 0),
            op(55, 5, 2, window(2, 3)), op(3, 1, 2, 0), op(55, 5, 22, window(0, 2))])),
        ("private value", with([object(0), object(1)].concat(), vec![op(3, 2, 0, 0),
            op(55, 3, 30, window(0, 3))])),
        ("private update", with([object(0), object(1)].concat(), vec![op(3, 2, 0, 0),
            op(55, 3, 45, window(0, 3))])),
        ("private brand", with([object(0), object(2)].concat(), vec![op(3, 1, 0, 0), op(0, 2, NULL, 0),
            op(55, 3, 30, window(0, 3))])),
        ("push", with(vec![array(0), op(3, 1, 0, 0)], vec![op(55, 2, 6, window(0, 2))])),
        ("unshift", with(vec![array(0), op(3, 1, 0, 0)], vec![op(55, 2, 9, window(0, 2))])),
        ("splice", with(vec![array(0), op(0, 1, ONE, 0), op(0, 2, ONE, 0), op(3, 3, 0, 0)],
            vec![op(55, 4, 11, window(0, 4))])),
        ("element", with(vec![array(0), op(0, 1, ONE, 0)], vec![op(82, 0, 1, 0)])),
        ("map value", with(vec![op(55, 0, 160, 0), x(1), op(3, 2, 0, 0)], vec![op(55, 3, 162, window(0, 3))])),
        ("map key", with(vec![op(55, 0, 160, 0), op(3, 1, 0, 0), x(2)], vec![op(55, 3, 162, window(0, 3))])),
        ("set", with(vec![op(55, 0, 167, 0), op(3, 1, 0, 0)], vec![op(55, 3, 168, window(0, 2))])),
        ("iterator source", with(vec![array(0), op(0, 1, ONE, 0), op(55, 2, 173, window(0, 2)), op(3, 1, 2, 0)],
            vec![op(55, 3, 6, window(0, 2))])),
        ("record field", with(vec![op(0, 0, NULL, 0), op(0, 1, NULL, 0), op(0, 2, ONE, 0),
            op(72, 3, LAYOUT, window(0, 3))], vec![op(74, 3, 3, 1 << 24 | 13 << 16 | CHILD)])),
        ("record input", with(vec![array(4), op(0, 0, NULL, 0), op(3, 1, 4, 0), op(0, 2, ONE, 0),
            op(72, 5, LAYOUT, window(0, 3))], vec![op(55, 6, 6, window(4, 2))])),
        ("assign", with([object(0), object(1)].concat(), vec![op(3, 2, 1, 0), x(3), op(3, 4, 0, 0),
            op(55, 5, 2, window(2, 3)), op(55, 5, 17, window(0, 2))])),
        ("slice", with(vec![array(0), op(3, 1, 0, 0)], vec![op(55, 5, 5, window(0, 1)), op(3, 6, 0, 0),
            op(3, 7, 0, 0), op(55, 1, 10, window(5, 3)), op(55, 2, 6, window(0, 2))])),
        ("concat", with(named(), vec![op(55, 4, 5, 0), op(3, 5, 0, 0), op(55, 2, 16, window(4, 2)),
            op(55, 3, 2, window(0, 3))])),
        ("flattened", with(named(), vec![op(55, 4, 5, 0), op(55, 5, 5, window(0, 1)),
            op(55, 2, 16, window(4, 2)), op(55, 3, 2, window(0, 3))])),
        // Entries, keys and values leave a collection through a cursor.
        ("cursor result", with(vec![op(55, 0, 160, 0), x(1), op(55, 2, 5, 0), op(55, 3, 162, window(0, 3)),
            op(0, 1, ONE, 0), op(55, 4, 173, window(0, 2)), op(55, 0, 174, window(4, 1)),
            op(73, 0, 0, 13 << 16 | X), op(3, 1, 0, 0)], vec![op(55, 3, 6, window(0, 2))])),
        // The object owns a promise that settles with the object.
        ("async result", with(named(), vec![op(41, 2, ASYNC, window(0, 1)), op(55, 3, 2, window(0, 3))])),
        ("resolved promise", with(named(), vec![op(44, 2, 0, 0), op(55, 3, 2, window(0, 3))])),
        ("rejected promise", with(named(), vec![op(45, 2, 0, 0), op(55, 3, 2, window(0, 3))])),
        ("all", with(named(), vec![op(55, 4, 5, window(0, 1)), op(59, 2, 2, window(4, 1)),
            op(55, 3, 2, window(0, 3))])),
        ("race", with(named(), vec![op(55, 4, 5, window(0, 1)), op(59, 2, 3, window(4, 1)),
            op(55, 3, 2, window(0, 3))])),
        ("all settled", with(named(), vec![op(55, 4, 5, window(0, 1)), op(59, 2, 4, window(4, 1)),
            op(55, 3, 2, window(0, 3))])),
        ("any", with(named(), vec![op(55, 4, 5, window(0, 1)), op(59, 2, 5, window(4, 1)),
            op(55, 3, 2, window(0, 3))])),
        // The callback returns its capture, which is the object.
        ("then", with(named(), vec![op(44, 4, 1, 0), callback(5, 0), op(0, 6, NULL, 0),
            op(59, 2, 0, window(4, 3)), op(55, 3, 2, window(0, 3))])),
        ("catch", with(named(), vec![op(44, 4, 1, 0), op(0, 5, NULL, 0), callback(6, 0),
            op(59, 2, 0, window(4, 3)), op(55, 3, 2, window(0, 3))])),
        ("finally", with(named(), vec![op(44, 4, 0, 0), callback(5, 1),
            op(59, 2, 1, window(4, 2)), op(55, 3, 2, window(0, 3))])),
        ("generator frame", with(named(), vec![op(61, 2, GENERATOR, window(0, 1)), op(55, 3, 2, window(0, 3))])),
        ("yielded value", with(named(), vec![op(55, 4, 5, window(0, 1)), op(61, 5, GENERATOR, window(4, 1)),
            op(64, 6, 3, window(5, 1)), op(3, 2, 6, 0), op(55, 3, 2, window(0, 3))])),
        // The rest array of the callee owns the object, which stores it.
        ("rest array", with(named(), vec![op(36, 4, REST, 0), op(40, 2, 4, window(0, 1)),
            op(55, 3, 2, window(0, 3))])),
        // A load returns the object, a closure over it or its owner. The
        // last store then puts that result into the object.
        ("variable", with(named(), vec![op(37, 4, 65535, 0), op(39, 4, 0, 0), op(38, 2, 4, 0), op(55, 3, 2, window(0, 3))])),
        ("initial variable", with(named(), vec![op(37, 4, 0, 0), callback(2, 4), op(55, 3, 2, window(0, 3))])),
        ("state", with(named(), vec![op(2, 0, 0, 0), op(1, 2, 0, 0), op(55, 3, 2, window(0, 3))])),
        ("property read", with(named(), vec![op(55, 4, 0, window(15, 1)), x(5), op(3, 6, 0, 0),
            op(55, 7, 2, window(4, 3)), op(55, 2, 1, window(4, 2)), op(55, 3, 2, window(0, 3))])),
        ("pop", with(named(), vec![op(55, 4, 5, window(0, 1)), op(55, 2, 7, window(4, 1)), op(55, 3, 2, window(0, 3))])),
        ("element read", with(named(), vec![op(55, 4, 5, window(0, 1)), op(0, 5, ONE, 0), op(81, 2, 4, 5),
            op(55, 3, 2, window(0, 3))])),
        ("getter read", with(named(), vec![op(55, 4, 0, window(15, 1)), x(5), callback(6, 0), op(0, 7, NULL, 0),
            op(55, 8, 20, window(4, 4)), op(55, 2, 18, window(4, 2)), op(55, 3, 2, window(0, 3))])),
        ("setter read", with(named(), vec![op(55, 4, 0, window(15, 1)), x(5), callback(7, 0), op(0, 6, NULL, 0),
            op(55, 8, 20, window(4, 4)), op(55, 2, 19, window(4, 2)), op(55, 3, 2, window(0, 3))])),
        ("prototype read", with(named(), vec![op(55, 4, 0, window(0, 1)), op(55, 2, 21, window(4, 1)),
            op(55, 3, 2, window(0, 3))])),
        ("class prototype", with(named(), vec![op(36, 4, THIS, 0), op(3, 5, 0, 0), op(0, 6, NULL, 0),
            op(55, 2, 26, window(4, 3)), op(55, 3, 2, window(0, 3))])),
        ("base class", with(named(), vec![op(36, 4, THIS, 0), op(55, 5, 0, window(15, 1)), op(3, 6, 0, 0),
            op(55, 2, 26, window(4, 3)), op(55, 3, 2, window(0, 3))])),
        ("class constructor", with(named(), vec![callback(4, 0), op(55, 5, 0, window(15, 1)), op(0, 6, NULL, 0),
            op(55, 7, 26, window(4, 3)), op(55, 2, 27, window(7, 1)), op(55, 3, 2, window(0, 3))])),
        ("private read", with(named(), vec![op(55, 4, 0, window(15, 1)), op(55, 5, 0, window(15, 1)), op(3, 6, 0, 0),
            op(55, 7, 30, window(4, 3)), op(55, 2, 31, window(4, 2)), op(55, 3, 2, window(0, 3))])),
        ("map read", with(named(), vec![op(55, 4, 160, 0), x(5), op(3, 6, 0, 0), op(55, 7, 162, window(4, 3)),
            op(55, 2, 161, window(4, 2)), op(55, 3, 2, window(0, 3))])),
        ("cursor key", with(named(), vec![op(55, 4, 167, 0), op(3, 5, 0, 0), op(55, 6, 168, window(4, 2)),
            op(0, 5, ONE, 0), op(55, 7, 173, window(4, 2)), op(55, 2, 216, window(7, 1)), op(55, 3, 2, window(0, 3))])),
        ("method receiver", with(named(), vec![op(36, 5, THIS, 0), op(57, 2, 5, window(0, 1)), op(55, 3, 2, window(0, 3))])),
        ("spread method", with(named(), vec![op(36, 6, REST, 0), op(55, 5, 5, window(0, 1)), op(0, 4, NULL, 0),
            op(58, 2, 6, window(4, 2)), op(55, 3, 2, window(0, 3))])),
        ("await", with(named(), vec![op(44, 4, 0, 0), op(42, 2, 4, 0), op(55, 3, 2, window(0, 3))])),
        ("executor", with(named(), vec![op(36, 4, SETTLE, window(0, 1)), op(43, 2, 4, 0), op(55, 3, 2, window(0, 3))])),
        ("sent value", with(named(), vec![op(0, 5, NULL, 0), op(61, 4, ECHO, window(5, 1)), op(3, 5, 0, 0),
            op(64, 2, 3, window(4, 2)), op(55, 3, 2, window(0, 3))])),
        ("spread call", with(named(), vec![op(55, 4, 5, window(0, 1)), op(36, 5, REST, 0),
            op(56, 2, 5, 4), op(55, 3, 2, window(0, 3))])),
    ];
    cases.into_iter().map(|(name, (code, store))| (name, code, store)).collect()
}

#[test]
fn a_repeated_cycle_through_any_kind_of_edge_keeps_the_collector() {
    for (name, code, store) in cycles() {
        let report = package(code.clone(), true).collector_report();
        assert!(!report.reasons.is_empty(), "{name}");
        assert!(report.reasons.iter().all(|reason| reason.ends_with("in a repeated cycle")), "{name}: {:?}", report.reasons);
        // The same cycle made once can stay until the mount ends, unless one
        // operation can put any number of elements or keys into its objects.
        let report = package(code.clone(), false).collector_report();
        let filled = ["slice", "concat", "flattened", "all", "all settled", "any", "rest array", "cursor result",
            "spread method", "spread call", "assign"];
        if filled.contains(&name) {
            assert!(report.reasons.iter().all(|reason| reason.ends_with("whose contents have no size limit")), "{name}");
        }
        assert_eq!(report.reasons.is_empty(), !filled.contains(&name), "{name}: {:?}", report.reasons);
        // Without its last store the graph has no cycle at all.
        let mut open = code;
        open[store] = op(65, 0, 0, 0);
        let report = package(open, true).collector_report();
        assert!(report.reasons.is_empty(), "{name}: {:?}", report.reasons);
    }
}

#[test]
fn a_site_runs_once_only_if_nothing_can_start_it_again() {
    let (_, cycle, _) = cycles().swap_remove(0);
    let prove = |change: &dyn Fn(&mut Package)| {
        let mut p = package(cycle.clone(), false);
        change(&mut p);
        p.collector_omission()
    };
    let code = |p: &mut Package, id: usize, code: Vec<Instruction>| {
        p.functions[id] = Function { arity: p.functions[id].arity, captures: p.functions[id].captures, ..body(code) };
    };
    assert_eq!(prove(&|_| {}), Omission::Complete);
    // Two calls in a row, a call on each arm of a branch, and recursion.
    assert_eq!(prove(&|p| code(p, 0, vec![op(33, 0, STEP, 0), op(33, 0, STEP, 0), op(16, 0, 0, 0)])),
        Omission::Retained);
    assert_eq!(prove(&|p| code(p, 0, vec![op(0, 1, TRUE, 0), op(15, 1, 0, 4), op(33, 0, STEP, 0),
        op(14, 0, 0, 5), op(33, 0, STEP, 0), op(16, 0, 0, 0)])), Omission::Retained);
    assert_eq!(prove(&|p| {
        let end = p.functions[STEP].code.len() - 1;
        let mut step = p.functions[STEP].code.clone();
        step.insert(end, op(33, 2, STEP, 0));
        code(p, STEP, step);
    }), Omission::Retained);
    // A handler that leads back to the call is a loop.
    assert_eq!(prove(&|p| {
        code(p, 0, vec![op(65, 0, 0, 0), op(33, 0, STEP, 0), op(16, 0, 0, 0), op(14, 0, 0, 0)]);
        p.functions[0].handlers.push(Handler { start: 1, end: 2, catch_pc: 3, register: 2 });
        p.functions[0].handler_at[1] = Some(0);
    }), Omission::Retained);
    // Host callbacks start any number of times.
    let mut events = package(cycle.clone(), false);
    events.events = vec![Some(STEP)];
    assert_eq!(events.collector_omission(), Omission::Retained);
    code(&mut events, 0, vec![op(16, 0, 0, 0)]);
    assert_eq!(events.collector_omission(), Omission::Retained);
    for on_data in [false, true] {
        let mut p = package(cycle.clone(), false);
        code(&mut p, 0, vec![op(16, 0, 0, 0)]);
        assert_eq!(p.collector_omission(), Omission::Complete);
        if on_data { p.on_data = Some(vec![Some(STEP)]); }
        else { p.hardware.as_mut().unwrap().uarts[0].on_readable = Some(STEP); }
        assert_eq!(p.collector_omission(), Omission::Retained);
    }
    // A timeout and an animation frame run once for each request.
    for (mode, omission) in [(0, Omission::Complete), (1, Omission::Retained), (2, Omission::Complete)] {
        let timer = vec![op(36, 1, STEP, 0), op(0, 2, ONE, 0), op(46, 3, 1, mode << 16 | 2), op(16, 0, 0, 0)];
        assert_eq!(prove(&|p| code(p, 0, timer.clone())), omission, "{mode}");
        // A callback that requests itself is a loop.
        assert_eq!(prove(&|p| {
            code(p, 0, timer.clone());
            let mut step = p.functions[STEP].code.clone();
            step.splice(step.len() - 1.., timer.clone());
            code(p, STEP, step);
        }), Omission::Retained, "{mode}");
    }
    // The widget event table repeats a registered closure.
    #[cfg(feature = "native-widgets")]
    {
        let mut p = package(cycle.clone(), false);
        p.native_imports = vec![Import::UiBindEvent];
        code(&mut p, 0, vec![op(0, 1, ONE, 0), op(36, 2, STEP, 0), op(35, 3, 0, window(1, 2)), op(16, 0, 0, 0)]);
        assert_eq!(p.collector_omission(), Omission::Retained);
    }
}

#[test]
fn a_cycle_made_once_can_keep_only_a_small_fixed_amount() {
    // After the constants of the package and two lengths.
    const KEYS: usize = CHILD + 3;
    const LENGTH: usize = KEYS + 23;
    const FOUR: usize = LENGTH + 1;
    // r0 is an object that owns itself, r1 an array and r2 a map. Both belong
    // to r0. The loop then changes what r0 owns for ever.
    let report = |before: &[Instruction], turn: &[Instruction]| {
        let set = |owner, key, value| [op(3, 12, owner, 0), op(0, 13, key, 0), op(3, 14, value, 0),
            op(55, 11, 2, window(12, 3))];
        let mut code = [object(0).as_slice(), &set(0, X, 0), &[op(55, 1, 5, 0)], &set(0, CHILD, 1),
            &[op(55, 2, 160, 0)], &set(0, KEYS, 2), before].concat();
        let start = code.len();
        code.push(op(65, 0, 0, 0));
        code.extend(turn);
        code.push(op(14, 0, 0, start));
        let mut p = package(code, false);
        p.constants.extend([8192.0, 8193.0].map(Value::Number));
        p.constants.extend((0..20).map(|key| Value::String(format!("k{key}").into())));
        p.constants.extend([SMALL_TEXT, SMALL_TEXT + 1, TINY_TEXT].map(|length| Value::String("x".repeat(length).into())));
        p.constants.extend([Value::String("length".into()), Value::Number(4.0)]);
        p.states.push(State { name: "long".into(), initial: Value::String("x".repeat(SMALL_TEXT + 1).into()) });
        p.collector_report()
    };
    let set = |key, value| [op(3, 3, 0, 0), op(0, 4, KEYS + key, 0), op(3, 5, value, 0), op(55, 6, 2, window(3, 3))];
    let join = |parts: &[&[Instruction]]| parts.concat();
    let text = op(55, 7, 36, window(10, 1));
    let bytes = |length| [op(0, 8, ONE, 0), op(0, 9, length, 0), op(54, 7, 2, window(8, 4))];
    let fixed: Vec<(&str, Vec<Instruction>, usize, usize)> = vec![
        ("nothing", vec![], 0, 0),
        ("one object at a time", join(&[&object(7), &set(1, 7)]), 1, 0),
        ("an object that owns another", join(&[&object(8), &[op(37, 7, 8, 0)], &set(1, 7)]), 2, 0),
        ("either of two objects", join(&[&object(7), &set(1, 7), &object(7), &set(1, 7)]), 1, 0),
        ("the longer of two chains", join(&[&object(8), &[op(37, 7, 8, 0)], &set(1, 7), &object(7), &set(1, 7)]), 2, 0),
        ("text", join(&[&[text], &set(1, 7)]), 0, 1),
        ("a short literal", join(&[&[op(0, 7, KEYS + 20, 0)], &set(1, 7)]), 0, 0),
        ("a number", join(&[&[op(0, 7, ONE, 0)], &set(1, 7)]), 0, 0),
        ("a long literal", join(&[&[op(0, 7, KEYS + 21, 0)], &set(1, 7)]), 0, 1),
        ("a long literal in two fields", join(&[&[op(0, 7, KEYS + 21, 0)], &set(1, 7), &set(2, 7)]), 0, 2),
        ("a state that starts with a long literal", join(&[&[op(1, 7, 1, 0)], &set(1, 7)]), 0, 1),
        ("a buffer of a constant length", join(&[&bytes(CHILD + 1), &set(1, 7)]), 0, 1),
        ("a closure over text", join(&[&[text, op(36, 7, CALLBACK, window(7, 1))], &set(1, 7)]), 1, 1),
        ("the first object again", set(1, 0).to_vec(), 0, 0),
        ("the elements of a list", join(&[&[op(3, 8, 1, 0), op(0, 9, ONE, 0), op(55, 7, 173, window(8, 2))], &set(1, 7)]), 1, 0),
    ];
    for (name, turn, objects, texts) in fixed {
        let report = report(&[], &turn);
        assert_eq!((report.reasons, report.kept.objects, report.kept.texts), (vec![], objects, texts), "{name}");
    }
    // Each instruction outside the loop adds one element.
    let push = |value| [op(3, 3, 1, 0), op(3, 4, value, 0), op(55, 6, 6, window(3, 2))];
    let twice = report(&join(&[&push(0), &object(7), &push(7)]), &[]);
    assert_eq!((twice.reasons, twice.kept.objects, twice.kept.texts), (vec![], 0, 0));
    let number = op(0, 7, ONE, 0);
    let unlimited: Vec<(&str, Vec<Instruction>)> = vec![
        ("elements", join(&[&object(7), &push(7)])),
        ("numbers", join(&[&[number], &push(7)])),
        ("indexed numbers", vec![number, op(82, 1, 7, 7)]),
        ("map entries", vec![number, op(3, 3, 2, 0), op(3, 4, 7, 0), op(3, 5, 7, 0), op(55, 6, 162, window(3, 3))]),
        ("computed keys", vec![number, op(3, 3, 0, 0), op(3, 4, 7, 0), op(3, 5, 7, 0), op(55, 6, 2, window(3, 3))]),
        ("a long key", vec![number, op(3, 3, 0, 0), op(0, 4, KEYS + 21, 0), op(3, 5, 7, 0), op(55, 6, 2, window(3, 3))]),
        ("a chain", join(&[&object(7), &[op(3, 3, 0, 0), op(0, 4, KEYS + 1, 0), op(55, 8, 1, window(3, 2)), op(3, 3, 7, 0),
            op(3, 5, 8, 0), op(55, 6, 2, window(3, 3))], &set(1, 7)])),
        ("a long buffer", join(&[&bytes(CHILD + 2), &set(1, 7)])),
        ("a buffer of any length", join(&[&[op(0, 8, ONE, 0), op(3, 9, 10, 0), op(54, 7, 2, window(8, 4))], &set(1, 7)])),
        ("decoded data", join(&[&[op(55, 7, 129, window(10, 1))], &set(1, 7)])),
        ("a list of numbers", join(&[&[op(55, 7, 212, 0)], &set(1, 7)])),
        ("the plan of a replacement", join(&[&[op(55, 7, 204, window(10, 2))], &set(1, 7)])),
        ("the keys of a loop", join(&[&[op(3, 8, 0, 0), op(0, 9, FOUR, 0), op(55, 7, 173, window(8, 2))], &set(1, 7)])),
        ("a loop of any kind", join(&[&[op(3, 8, 0, 0), op(3, 9, 10, 0), op(55, 7, 173, window(8, 2))], &set(1, 7)])),
        ("private brands", join(&[&object(4), &[op(3, 3, 0, 0), op(0, 5, ONE, 0), op(55, 6, 30, window(3, 3))]])),
        ("a key of any text", vec![number, op(3, 3, 0, 0), op(3, 4, 10, 0), op(3, 5, 7, 0), op(55, 6, 2, window(3, 3))]),
        ("a slice", join(&[&[op(3, 3, 1, 0), op(0, 4, ONE, 0), op(0, 5, ONE, 0), op(55, 7, 10, window(3, 3))], &set(1, 7)])),
        ("copied keys", join(&[&object(3), &[number, op(3, 4, 7, 0), op(3, 5, 7, 0), op(55, 6, 2, window(3, 3)), op(3, 4, 3, 0),
            op(3, 3, 0, 0), op(55, 6, 17, window(3, 2))]])),
    ];
    for (name, turn) in unlimited {
        let report = report(&[], &turn);
        assert_eq!((report.reasons.len(), report.kept), (1, Kept::default()), "{name}: {:?}", report.reasons);
        assert!(report.reasons[0].ends_with("whose contents have no size limit"), "{name}: {:?}", report.reasons);
    }
    // One instruction can also add any number of elements. It counts as
    // unlimited where it runs once.
    let store = |key, value| vec![op(0, 7, ONE, 0), op(3, 3, 1, 0), key, value, op(55, 6, 2, window(3, 3))];
    let literal = |register, constant| op(0, register, constant, 0);
    for (name, code) in [
        ("a length", store(literal(4, LENGTH), literal(5, CHILD + 1))),
        ("a length of any kind", store(literal(4, LENGTH), op(3, 5, 10, 0))),
        ("a far index", store(literal(4, CHILD + 1), literal(5, ONE))),
        ("a key of any kind", store(op(3, 4, 10, 0), literal(5, ONE))),
        ("a copied length", join(&[&object(8), &[op(3, 3, 8, 0), literal(4, LENGTH), literal(5, CHILD + 1), op(55, 6, 2, window(3, 3)),
            op(3, 3, 1, 0), op(3, 4, 8, 0), op(55, 6, 17, window(3, 2))]])),
        ("the indices of a text", vec![op(3, 3, 0, 0), literal(4, KEYS + 22), op(55, 6, 17, window(3, 2))]),
        ("a joined list", join(&[&[op(55, 3, 5, 0), literal(4, ONE), op(55, 7, 16, window(3, 2))], &set(1, 7)])),
    ] {
        let reasons = report(&code, &[]).reasons;
        assert!(reasons.len() == 1 && reasons[0].ends_with("whose contents have no size limit"), "{name}: {reasons:?}");
    }
    // Each named field keeps one object or text.
    let fill = |count: usize, value: &[Instruction]| report(&[], &(1..=count).flat_map(|key| join(&[value, &set(key, 7)])).collect::<Vec<_>>());
    for (limit, value) in [(OBJECTS, object(7).to_vec()), (TEXTS, vec![text])] {
        let accepted = fill(limit, &value);
        assert_eq!((accepted.reasons.len(), accepted.kept.objects + accepted.kept.texts), (0, limit));
        let refused = fill(limit + 1, &value).reasons;
        assert!(refused.len() == 1 && refused[0].contains(&(limit + 1).to_string()), "{refused:?}");
    }
    // Code that runs once adds one entry with each instruction. An entry costs
    // a small amount and the longest literals that are stored there.
    let once = |count: usize, code: &[Instruction]| report(&code.repeat(count), &[]).reasons;
    let key = |name| vec![op(0, 7, ONE, 0), op(3, 3, 0, 0), name, op(3, 5, 7, 0), op(55, 6, 2, window(3, 3))];
    let element = |value| join(&[&[value], &push(7)]);
    for (name, limit, code) in [
        ("numbers", SLOT_BYTES / SLOT.bytes, element(op(0, 7, ONE, 0))),
        ("names", SLOT_BYTES / SLOT.bytes, element(op(0, 7, KEYS + 22, 0))),
        ("short literals", SLOT_BYTES / (SLOT.bytes + SMALL_TEXT), element(op(0, 7, KEYS + 20, 0))),
        ("objects", SINGLES, join(&[&object(7), &push(7)])),
        ("cells", ASYNC_SINGLES, element(op(37, 7, 65535, 0))),
        ("callbacks", ASYNC_SINGLES, join(&[&[op(0, 7, ONE, 0), op(36, 7, CALLBACK, window(7, 1))], &push(7)])),
        ("short keys", SLOT_BYTES / (2 * SLOT.bytes + SMALL_TEXT), key(op(0, 4, KEYS + 20, 0))),
        ("long keys", TEXTS, key(op(0, 4, KEYS + 21, 0))),
        ("keys of any text", TEXTS, key(op(55, 4, 36, window(10, 1)))),
        ("records of short literals", SLOT_BYTES / (20 * (SLOT.bytes + SMALL_TEXT)), join(&[&object(8), &(0..20).flat_map(|name|
            [op(3, 3, 8, 0), op(0, 4, KEYS + name, 0), op(0, 5, KEYS + 20, 0), op(55, 6, 2, window(3, 3))]).collect::<Vec<_>>(),
            &push(8)])),
    ] {
        assert_eq!(once(limit * 9 / 10, &code), Vec::<String>::new(), "{name}");
        let refused = once(limit * 11 / 10 + 1, &code);
        assert!(refused.len() == 1 && refused[0].starts_with("cycles made once can keep"), "{name}: {refused:?}");
    }
}

#[test]
fn a_literal_can_only_own_older_values_until_it_escapes() {
    // r10 is the previous node. Startup never clears it, so this is a list.
    let list = || [object(0).as_slice(), &[op(0, 1, X, 0), op(38, 2, 10, 0), op(55, 3, 2, window(0, 3)),
        op(39, 10, 0, 0), op(16, 0, 0, 0)]].concat();
    let prove = |step: Vec<Instruction>| {
        let mut p = package(vec![op(16, 0, 0, 0)], true);
        let mut step = body(step);
        step.arity = 11;
        p.functions[STEP] = step;
        // One cell outlives the loop and another belongs to each turn.
        p.functions[0] = body(vec![op(65, 0, 0, 0), op(37, 11, 65535, 0),
            op(33, 0, STEP, window(1, 11)), op(14, 0, 0, 0)]);
        p.collector_omission()
    };
    assert_eq!(prove(list()), Omission::Complete);
    // Nothing owns the object before the store at index 4.
    for (name, at, more) in [
        ("the object is its own field", 4, vec![op(3, 2, 0, 0)]),
        ("the cell owns the object first", 4, vec![op(39, 10, 0, 0)]),
        ("a call receives the object", 4, vec![op(36, 5, REST, 0), op(40, 6, 5, window(0, 1))]),
        ("an older object is the receiver", 5, vec![op(3, 4, 2, 0), op(0, 5, X, 0), op(3, 6, 0, 0),
            op(55, 7, 2, window(4, 3))]),
    ] {
        let mut step = list();
        step.splice(at..at, more);
        assert_eq!(prove(step), Omission::Retained, "{name}");
    }
    // The branch chooses the field and can give the object an owner.
    let branch = |arm: Instruction| {
        let mut step = list();
        step.splice(4..4, [op(0, 7, TRUE, 0), op(15, 7, 0, 7), arm]);
        step
    };
    assert_eq!(prove(branch(op(0, 2, NULL, 0))), Omission::Complete);
    assert_eq!(prove(branch(op(39, 10, 0, 0))), Omission::Retained);
    assert_eq!(prove(branch(op(3, 9, 0, 0))), Omission::Complete);
    // Around a loop the older object is the receiver.
    let mut step = list();
    step.splice(4..4, [op(3, 4, 0, 0), op(0, 5, X, 0), op(3, 6, 2, 0), op(65, 0, 0, 0),
        op(55, 7, 2, window(4, 3)), op(39, 10, 0, 0), op(0, 8, TRUE, 0), op(15, 8, 0, 7)]);
    assert_eq!(prove(step), Omission::Retained);
}

#[test]
fn unverified_or_unknown_code_never_gets_a_proof() {
    let leaf = || vec![op(0, 0, NULL, 0), op(16, 0, 0, 0)];
    let refuse = |change: &dyn Fn(&mut Package)| {
        let mut p = package(leaf(), true);
        change(&mut p);
        let report = p.collector_report();
        assert_eq!(report.reasons.len(), 1);
        assert_eq!((report.sites, p.collector_omission()), (0, Omission::Retained));
        report.reasons[0].clone()
    };
    assert_eq!(omission(leaf(), true), Omission::Complete);
    refuse(&|p| p.identity = Identity::Checked(crate::aot::fingerprint, false));
    refuse(&|p| p.identity = Identity::Fixed(1, true));
    refuse(&|p| p.startup = None);
    refuse(&|p| p.functions[STEP].register_reps = None);
    refuse(&|p| p.functions[STEP].instruction_count += 1);
    refuse(&|p| p.functions[STEP].code.clear());
    refuse(&|p| p.functions[STEP].captures = 1);
    refuse(&|p| { p.functions[STEP].is_async = true; p.functions[STEP].is_generator = true; });
    refuse(&|p| p.constants.push(Value::Object(Default::default())));
    // The verifier rejects these packages. The proof does not rely on that.
    for (instruction, reason) in [
        (op(71, 0, 0, 0), "opcode 71"), (op(75, 0, 0, 0), "opcode 75"), (op(255, 0, 0, 0), "opcode 255"),
        (op(54, 0, 56, 0), "opcode 54 with selector 56"), (op(54, 0, 81, 0), "opcode 54 with selector 81"),
        (op(55, 0, 236, 0), "value operation 236"), (op(55, 0, 5, 33 << 16), "argument window"),
        (op(59, 0, 6, window(0, 1)), "opcode 59 with selector 6"),
        (op(0, 0, 99, 0), "missing constant"), (op(33, 0, 99, 0), "mismatched function"),
        (op(33, 0, ASYNC, window(0, 1)), "mismatched function"), (op(41, 0, STEP, 0), "mismatched function"),
        (op(61, 0, ASYNC, window(0, 1)), "mismatched function"), (op(33, 0, CALLBACK, 0), "mismatched function"),
        (op(36, 0, CALLBACK, 0), "capture list"), (op(35, 0, 7, 0), "native import 7"),
        (op(72, 0, ONE, window(0, 3)), "record layout"), (op(72, 0, LAYOUT, window(0, 2)), "record window"),
        (op(73, 0, 0, 13 << 16 | ONE), "field name"), (op(14, 0, 0, 99), "jump target"),
    ] {
        let found = refuse(&|p| p.functions[STEP].code[0] = instruction);
        assert!(found.contains(reason), "{instruction:?}: {found}");
    }
    refuse(&|p| { p.functions[STEP].code[1] = op(65, 0, 0, 0); });
}

#[test]
fn only_resolved_builtin_imports_have_an_ownership_rule() {
    use crate::native::{Binding, Call, Invoke, Type};
    unsafe extern "C" fn unused(_: *mut Call) -> i32 { -1 }
    static SHADOW: Binding = Binding {
        name: "uvm.clock.microseconds", version: 1, library: "test",
        parameters: &[], result: Type::Number, invoke: Invoke::V1(unused), dispose: None,
    };
    let mut p = package(vec![op(16, 0, 0, 0)], true);
    p.native_imports = vec![Import::ClockMicroseconds, Import::SchedulerYield, Import::SsrSnapshot,
        Import::ResourceInfo, Import::DisplayBrightness];
    assert_eq!(p.collector_omission(), Omission::Complete);
    assert!(p.description_json().contains(
        "\"collectorProof\":{\"kind\":\"points-to-v1\",\"nativeImportCount\":5,\"promises\":false}"));
    p.native_imports.push(Import::External(&SHADOW));
    assert_eq!(p.collector_omission(), Omission::Retained);
    assert!(!p.description_json().contains("collectorProof"));
    assert!(p.describe_collector().contains("\"omitted\":false"));
}

#[test]
fn scalar_registers_and_leaf_results_hold_no_reference() {
    // The rejected value is a number, and the verifier typed its register.
    let store = |rep| {
        let mut p = package(vec![op(55, 0, 5, 0), op(3, 1, 0, 0), op(55, 2, 6, window(0, 2)), op(16, 0, 0, 0)], true);
        p.functions[STEP].register_reps.as_mut().unwrap()[1] = rep;
        p.functions[STEP].code[1] = op(49, 1, 0, 0);
        p.collector_omission()
    };
    assert_eq!((store(Number), store(Dyn)), (Omission::Complete, Omission::Complete));
    for selector in [4, 34, 36, 64, 76, 96, 128, 194, 203, 218, 219, 223, 224, 225, 235, 236, 237] {
        let count = (0..8).find(|count| crate::valid_value_operation(selector, *count)).unwrap();
        let result = op(55, 8, selector, if count == 0 { 0 } else { window(0, count) });
        // The result goes into a cell that the result can never name.
        let code = vec![op(37, 9, 65535, 0), result, op(39, 9, 8, 0), op(16, 0, 0, 0)];
        assert_eq!(omission(code, true), Omission::Complete, "{selector}");
        // Only a fresh array can own itself.
        let array = [4, 76, 194, 203, 223].contains(&selector);
        let code = vec![result, op(3, 3, 8, 0), op(3, 4, 8, 0), op(55, 5, 6, window(3, 2)), op(16, 0, 0, 0)];
        assert_eq!(omission(code, true) == Omission::Retained, array, "{selector}");
    }
}

#[test]
fn a_loose_comparison_operand_can_be_the_object_itself() {
    // Mode 0 returns r0, which then owns itself.
    let mut code = [object(0).as_slice(), &[op(3, 1, 0, 0), op(0, 2, 6, 0), op(55, 4, 131, window(1, 2)),
        op(3, 5, 0, 0), op(0, 6, X, 0), op(3, 7, 4, 0), op(55, 8, 2, window(5, 3)), op(16, 0, 0, 0)]].concat();
    let prove = |code: &[Instruction]| {
        let mut p = package(code.to_vec(), true);
        p.constants.push(Value::Number(0.0));
        p.collector_omission()
    };
    assert_eq!(prove(&code), Omission::Retained);
    // A comparison itself returns a Boolean.
    code[4].b = 130;
    assert_eq!(prove(&code), Omission::Complete);
}

/// Runs straight-line code on real values. Returns the values, and for each
/// object the instruction that created it.
fn trace(native: &mut crate::NativeState, code: &[Instruction], constants: &[Value])
    -> Option<(Vec<Value>, BTreeMap<(u8, usize), usize>, Vec<Live>)> {
    use crate::async_state::{settle, Callable};
    let mut registers = vec![Value::Null; 64];
    let mut created = BTreeMap::new();
    let mut live: Vec<Live> = Vec::new();
    for (pc, op) in code.iter().enumerate() {
        let window: Vec<_> = arguments(op.c, 64).unwrap_or(0..0).map(|register| registers[register].clone()).collect();
        let value = match op.opcode {
            0 => constants[op.b].clone(),
            3 => registers[op.b].clone(),
            36 => native.asynchronous.callable(Callable::Function { function: op.b, captures: window.into() }).unwrap(),
            44 => {
                let promise = native.asynchronous.promise().unwrap();
                settle(&promise, registers[op.b].clone(), false);
                Value::Promise(promise)
            }
            55 => match native.values.operation(op.b, &window.iter().collect::<Vec<_>>(), 0) {
                Ok(value) => value,
                Err(_) if pc + 1 == code.len() => return None,
                Err(error) => panic!("{pc}: {error:?}"),
            },
            _ => unreachable!(),
        };
        registers[op.a] = value;
        // The instruction also created whatever can be reached for the first
        // time. The named properties of an array are a part of the array.
        let edges = |owner: &Live, at: usize, queue: &mut Vec<(Live, usize)>| {
            let _ = owner.visit(|node| {
                let part = matches!((owner, &node), (Live::Array(_), Live::Object(_)));
                queue.push((node, if part { at } else { pc }));
                Ok(())
            });
        };
        let mut queue: Vec<_> = Live::value(&registers[op.a]).map(|node| (node, pc)).into_iter().collect();
        for owner in &live { edges(owner, created[&owner.key()], &mut queue); }
        while let Some((node, at)) = queue.pop() {
            if created.contains_key(&node.key()) { continue; }
            created.insert(node.key(), at);
            edges(&node, at, &mut queue);
            live.push(node);
        }
    }
    Some((registers, created, live))
}

#[test]
fn every_value_operation_stores_returns_and_adds_only_what_the_proof_expects() {
    const ZERO: usize = 6;
    const SYMBOL: usize = 7;
    const LONG: usize = 8;
    const UNDEFINED: usize = 9;
    const FAR: usize = 10;
    const LENGTH: usize = 11;
    const TINY: usize = 12;
    const RESULT: usize = 63;
    // Each operand owns the object in the register after it.
    let operand = |kind: usize, r: usize| {
        let inner = op(55, r + 1, 0, window(60, 1));
        let property = |key, selector| vec![inner, op(55, r, 0, window(60, 1)), op(3, r + 2, r, 0), op(0, r + 3, key, 0),
            op(3, r + 4, r + 1, 0), op(55, 61, selector, window(r + 2, 3))];
        let closure = op(36, r, CALLBACK, window(r + 1, 1));
        Some(match kind {
            0..=4 => vec![op(0, r, [NULL, ONE, ZERO, UNDEFINED, SYMBOL][kind], 0)],
            // A constant costs nothing, so make a new text.
            5 => vec![op(0, r + 1, LONG, 0), op(55, r + 2, 5, window(r + 1, 1)), op(0, r + 3, X, 0), op(55, r, 14, window(r + 2, 2))],
            6 => property(X, 2),
            7 => property(SYMBOL, 2),
            8 => vec![inner, op(55, r, 5, window(r + 1, 1))],
            9 => vec![inner, op(55, r + 2, 5, window(r + 1, 1)), op(0, r + 3, ONE, 0), op(55, r, 173, window(r + 2, 2))],
            10 => vec![inner, op(55, r, 160, 0), op(3, r + 2, r, 0), op(0, r + 3, X, 0), op(3, r + 4, r + 1, 0),
                op(55, 61, 162, window(r + 2, 3))],
            11 => vec![inner, op(55, r, 167, 0), op(3, r + 2, r, 0), op(3, r + 3, r + 1, 0), op(55, 61, 168, window(r + 2, 2))],
            12 => vec![inner, closure],
            13 => vec![inner, closure, op(3, r + 2, r, 0), op(55, r + 3, 0, window(60, 1)), op(0, r + 4, NULL, 0),
                op(55, r, 26, window(r + 2, 3))],
            14 => vec![inner, op(44, r, r + 1, 0)],
            15 => vec![inner, closure, op(3, r + 4, r, 0), op(55, r, 0, window(60, 1)), op(3, r + 2, r, 0),
                op(0, r + 3, X, 0), op(0, r + 5, UNDEFINED, 0), op(55, 61, 20, window(r + 2, 4))],
            // Operands that can make a list long.
            16..=18 => vec![op(0, r, [FAR, LENGTH, TINY][kind - 16], 0)],
            19 => property(LENGTH, 2),
            _ => return None,
        })
    };
    let kinds = (0..).take_while(|kind| operand(*kind, 0).is_some()).count();
    let mut seed = 88172645463325252u64;
    let mut executed = BTreeSet::new();
    let mut wrong = BTreeMap::new();
    for selector in 0..256 {
        for count in (0..=6).filter(|count| crate::valid_value_operation(selector, *count)) {
            let all = kinds.pow(count as u32);
            let mut runtime = Runtime::new(package(vec![op(16, 0, 0, 0)], false), 0).unwrap();
            // An assignment stores under any key, so try every group of operands.
            let samples = if selector == 2 { 8000 } else { 300 };
            for sample in 0..all.min(samples) {
                let mut choice = sample;
                if all > samples {
                    seed ^= seed << 13;
                    seed ^= seed >> 7;
                    seed ^= seed << 17;
                    choice = seed as usize % all;
                }
                let chosen: Vec<_> = (0..count).map(|at| choice / kinds.pow(at as u32) % kinds).collect();
                let mut code: Vec<_> = chosen.iter().enumerate().flat_map(|(at, kind)| operand(*kind, 1 + at * 6).unwrap()).collect();
                code.extend((0..count).map(|at| op(3, 50 + at, 1 + at * 6, 0)));
                code.push(op(55, RESULT, selector, if count == 0 { 0 } else { window(50, count) }));
                let mut p = package(vec![op(16, 0, 0, 0)], true);
                p.constants.extend([Value::Number(0.0), Value::Symbol(1), Value::String("long ".repeat(50).into()), Value::Undefined,
                    Value::Number(40.0), Value::String("length".into()), Value::String("tiny".into())]);
                let Some((registers, created, live)) = trace(&mut runtime.native, &code, &p.constants) else { continue };
                executed.insert(selector);
                code.push(op(16, RESULT, 0, 0));
                p.functions[STEP] = Function { register_reps: Some(Box::new([Dyn; 64])), ..function(code, 64) };
                // A refused operation needs no model.
                let Ok(proof) = Proof::new(&p).and_then(Proof::settled) else { continue };
                let sites = |set: &Set| -> BTreeSet<usize> { set.iter().filter(|node| *node >= SHARED).map(|node| proof.nodes[node].0.1).collect() };
                let returned = &proof.sets[proof.returns[STEP]];
                let mut check = |correct: bool, what: &str| if !correct {
                    wrong.entry((selector, what.to_string())).or_insert_with(|| chosen.clone());
                };
                match &registers[RESULT] {
                    Value::String(text) => check(text.len() < 200 || returned.iter().any(|node| proof.nodes[node].1 == Kind::Text),
                        "returns text"),
                    value => if let Some(node) = Live::value(value) {
                        check(sites(returned).contains(&created[&node.key()]), "returns an object");
                    },
                }
                for owner in &live {
                    let pc = created[&owner.key()];
                    let nodes = || (SHARED..proof.nodes.len()).filter(|node| proof.nodes[*node].0.1 == pc);
                    let entries = match owner {
                        Live::Object(object) => {
                            let object = object.borrow();
                            object.properties.iter().count() + object.symbols.as_ref().map_or(0, |symbols| symbols.len())
                        }
                        Live::Array(array) => array.borrow().items.len(),
                        Live::Table(table) => table.borrow().rows().count(),
                        _ => 0,
                    };
                    let counted: usize = nodes().map(|node| {
                        let slots: BTreeSet<_> = proof.fields[node].iter().filter(|(slot, _)| !unnamed(*slot)
                            && matches!(slot.0, Place::Field | Place::Getter | Place::Setter)).map(|(slot, _)| slot.1).collect();
                        slots.len() + proof.entries_at.get(&node).map_or(0, BTreeSet::len)
                    }).sum();
                    check(entries <= counted || nodes().any(|node| proof.open.contains(&node)), "adds entries");
                    let owned: BTreeSet<_> = nodes()
                        .flat_map(|node| &proof.fields[node]).flat_map(|(_, field)| sites(&proof.sets[*field])).collect();
                    let _ = owner.visit(|node| {
                        let part = matches!((owner, &node), (Live::Array(_), Live::Object(_))) && created[&node.key()] == pc;
                        check(part || owned.contains(&created[&node.key()]), "stores an object");
                        Ok(())
                    });
                }
            }
        }
    }
    assert!(wrong.is_empty(), "{wrong:?}");
    assert!(executed.len() > 120, "{}", executed.len());
}

#[test]
fn a_catch_register_receives_every_value_that_can_be_thrown() {
    // STEP throws an object. Startup catches it and stores it in itself.
    let prove = |handler: bool| {
        let mut p = package([object(0).as_slice(), &[op(27, 0, 0, 0)]].concat(), true);
        p.functions[0] = body(vec![op(65, 0, 0, 0), op(33, 5, STEP, 0), op(14, 0, 0, 0),
            op(0, 1, X, 0), op(3, 2, 0, 0), op(55, 3, 2, window(0, 3)), op(14, 0, 0, 0)]);
        if handler {
            p.functions[0].handlers.push(Handler { start: 1, end: 2, catch_pc: 3, register: 0 });
            p.functions[0].handler_at[1] = Some(0);
        }
        p.collector_omission()
    };
    assert_eq!((prove(true), prove(false)), (Omission::Retained, Omission::Complete));
}

#[test]
fn an_omitted_mount_releases_settled_promises_under_pressure() {
    // An asynchronous call leaves its result in the registry.
    let code = vec![op(55, 0, 5, 0), op(41, 1, ASYNC, window(0, 1)), op(0, 0, NULL, 0),
        op(0, 1, NULL, 0), op(16, 0, 0, 0)];
    let p = package(code, false);
    assert_eq!(p.collector_omission(), Omission::Promises);
    assert!(p.description_json().contains("\"promises\":true}"));
    let mut runtime = Runtime::new(p, 0).unwrap();
    assert!(!runtime.is_faulted());
    assert_eq!(runtime.native.gc.omission, Omission::Promises);
    // Two dead promises: the second is the value of the first.
    let native = &mut runtime.native;
    native.asynchronous.release_settled_promises();
    let inner = native.asynchronous.promise().unwrap();
    crate::async_state::settle(&inner, Value::Null, false);
    let array = native.values.new_array(vec![Some(Value::Promise(inner))], 0).unwrap();
    let outer = native.asynchronous.promise().unwrap();
    crate::async_state::settle(&outer, array, false);
    drop(outer);
    assert_eq!(native.asynchronous.promises.len(), 2);
    assert!(native.gc_quiet());
    runtime.native.buffers.gc_requested.set(true);
    assert!(runtime.native.collect_cycles_if_needed());
    assert!(runtime.native.asynchronous.promises.is_empty() && runtime.native.gc_quiet());
    assert_eq!(runtime.collect_cycles(), Default::default());
    runtime.reset();
    assert_eq!(runtime.native.gc.omission, Omission::Promises);
}

#[test]
fn an_asynchronous_startup_alone_needs_no_pressure_rule() {
    let mut p = package(vec![op(0, 0, NULL, 0), op(16, 0, 0, 0)], false);
    p.functions[0].is_async = true;
    assert_eq!(p.collector_omission(), Omission::Complete);
    let mut runtime = Runtime::new(p, 0).unwrap();
    assert!(!runtime.is_faulted(), "{:?}", runtime.failure);
    assert!(runtime.native.asynchronous.promises.len() <= 1);
    runtime.native.buffers.gc_requested.set(true);
    assert!(runtime.native.gc_quiet() && !runtime.native.collect_cycles_if_needed());
    assert_eq!(runtime.memory_statistics().collection_attempts, 0);
}

#[test]
fn a_cycle_made_once_stays_until_the_mount_ends() {
    for (name, code, _) in cycles() {
        if name != "cell" && name != "push" && name != "record field" { continue; }
        let mut runtime = Runtime::new(package(code, false), 0).unwrap();
        assert!(!runtime.is_faulted(), "{name}: {:?}", runtime.failure);
        assert_eq!(runtime.native.gc.omission, Omission::Complete);
        let live = |runtime: &Runtime| runtime.memory_statistics().tracked_nodes;
        let before = live(&runtime);
        assert_ne!(before, 0, "{name}");
        runtime.collect_cycles();
        assert_eq!(live(&runtime), before, "{name}");
        // A reset starts from nothing and disposal leaves nothing.
        runtime.reset();
        assert_eq!(live(&runtime), before, "{name}");
        runtime.release();
        assert_eq!(live(&runtime), 0, "{name}");
    }
}
