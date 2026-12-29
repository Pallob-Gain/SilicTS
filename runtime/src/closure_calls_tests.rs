// SilicTS tests of native calls of function values. Project license not selected.
// One callee runs behind both forms of the call. Everything that a program or
// a host can observe must agree, and a declined call must change nothing.
use super::aot_scalar_tests::with_function_machine;
use super::*;
use crate::aot::*;
use crate::tests::{function, instruction};
use std::cell::{Cell, RefCell};

const CALLER_REGISTERS: usize = 60;
const RESULT: usize = 1;
const CALLEE: usize = 40;

/// What the callee does after it has recorded its arguments.
#[derive(Clone, Copy, Debug, PartialEq)]
enum End {
    /// Return this register, or name it in the storage of the caller.
    Register(usize),
    /// Overwrite this register before it is returned.
    Replaced(usize),
    Number,
    Nothing,
    /// Leave the result in the runtime.
    Runtime(usize),
    Throw,
    Trap,
}

thread_local! {
    static END: Cell<End> = const { Cell::new(End::Nothing) };
    static SEEN: RefCell<Vec<Vec<Option<Value>>>> = const { RefCell::new(Vec::new()) };
}

/// The work of the callee. The managed form hands its result to the runtime.
unsafe fn act(ctx: *mut Context, returned: Option<*mut u64>) -> i32 {
    let machine = &mut *ctx.cast::<Machine<'_>>();
    machine.assert_invocation();
    let arity = machine.functions[1].arity;
    let depth = machine.call_depth() as f64;
    SEEN.with_borrow_mut(|seen| {
        seen.push(machine.registers[..arity].to_vec());
        seen.push(vec![Some(Value::Number(depth)), Some(Value::Number(machine.invocation.register_strings as f64)),
            Some(Value::Number(machine.failure_function() as f64)), Some(Value::Number(machine.failure_pc() as f64))]);
    });
    // The body writes a local register with an owner of its own.
    let local = machine.registers.len() - 1;
    if local >= arity { assert_eq!(machine.assign(local, Value::String("local".into())), Ok(())); }
    machine.invocation.position.pc = 0;
    let managed = |machine: &mut Machine<'_>, register: usize| match returned {
        Some(returned) => {
            returned.write(register as u64);
            (RETURN_SLOT | 5 << 8) as i32
        }
        None => machine.return_counted(register, 5),
    };
    match END.get() {
        End::Register(register) => managed(machine, register),
        End::Replaced(register) => match machine.assign(register, Value::String("replaced".into())) {
            Ok(()) => managed(machine, register),
            Err(error) => machine.trap(error),
        },
        End::Number => match returned {
            Some(returned) => { returned.write((-0.0f64).to_bits()); 5 << 8 }
            None => machine.return_scalar_counted(11, (-0.0f64).to_bits(), 5),
        },
        End::Nothing => match returned {
            Some(_) => 5 << 8,
            None => machine.return_scalar_counted(RETURN_UNDEFINED, 0, 5),
        },
        End::Runtime(register) => machine.return_counted(register, 5),
        End::Throw => {
            machine.account(5);
            machine.error = Some(ExecutionError::Thrown(Value::String("thrown".into())));
            THROWN
        }
        End::Trap => { machine.account(5); machine.trap("broken") }
    }
}

unsafe extern "C" fn body(ctx: *mut Context, _: *mut Position, returned: *mut u64) -> i32 { act(ctx, Some(returned)) }

unsafe extern "C" fn managed(ctx: *mut Context) -> i32 {
    if uvm_aot_enter(ctx, 1, 0).is_null() { TRAP } else { act(ctx, None) }
}

unsafe extern "C" fn startup(_: *mut Context) -> i32 { TRAP }

/// A program with one function value of this shape.
struct Shape {
    captures: Vec<Value>,
    arity: usize,
    registers: usize,
    this: bool,
    lend: u8,
}

impl Shape {
    fn functions(&self) -> [crate::Function; 2] {
        let mut callee = function(vec![instruction(16, 0, 0, 0)], self.registers);
        callee.arity = self.arity;
        callee.captures = self.captures.len();
        callee.receives_this = self.this;
        [function(vec![instruction(16, 0, 0, 0); 9], CALLER_REGISTERS), callee]
    }

    fn compiled(&self, end: End) -> CompiledProgram {
        // Every register is in the list, which also covers lent arguments.
        let owned: Vec<u8> = std::iter::once(self.registers as u8).chain(0..self.registers as u8).collect();
        let entry = ClosureEntry {
            body,
            owned: Box::leak(owned.into_boxed_slice()).as_ptr(),
            registers: self.registers as u8,
            captures: self.captures.len() as u8,
            arity: self.arity as u8,
            lend: self.lend | if self.this { CLOSURE_THIS } else { 0 },
            result: match end {
                End::Number => 11,
                End::Nothing => RETURN_UNDEFINED as u8,
                End::Register(_) => CLOSURE_SOURCE,
                _ => CLOSURE_REGISTER,
            },
            source: if let End::Register(register) = end { register as u8 } else { 0 },
        };
        let mut compiled = unsafe { CompiledProgram::new(0, vec![startup, managed]) }.fast_only();
        compiled.closures = Closures { entries: Box::leak(Box::new([entry])), index: &[NO_CLOSURE, 0] };
        compiled
    }
}

#[derive(Debug, PartialEq)]
struct Observed {
    status: i32,
    registers: Vec<Option<Value>>,
    strings: (usize, usize),
    frames: (usize, usize),
    position: Position,
    turn: (usize, bool),
    instructions: u64,
    error: Option<String>,
    seen: Vec<Vec<Option<Value>>>,
}

#[derive(Clone, Copy, Debug)]
struct Setting { depth: usize, live: usize, stop: bool, budget: u64 }

const FREE: Setting = Setting { depth: 0, live: 0, stop: false, budget: 0 };

/// Call the function value once, in the native form if it does not decline.
/// The second result is true if the call used that form.
fn run(shape: &Shape, end: End, arguments: &[Value], first: usize, method: bool, setting: Setting, native: bool) -> (Observed, bool) {
    let functions = shape.functions();
    let compiled = shape.compiled(end);
    let mut registers = vec![None; CALLER_REGISTERS];
    registers[0] = Some(Value::String("own".into()));
    for (slot, value) in arguments.iter().enumerate() { registers[first + slot] = Some(value.clone()); }
    END.set(end);
    SEEN.with_borrow_mut(Vec::clear);
    let mut result = None;
    with_function_machine(&functions, registers, setting.budget, Some(&compiled), |machine| unsafe {
        let captures: Vec<_> = shape.captures.iter().cloned().map(Some).collect();
        let callable = async_state::Callable::closure(1, &captures);
        let callable = machine.native.asynchronous.callable(callable).unwrap();
        machine.registers[CALLEE] = Some(callable);
        machine.base_depth = setting.depth;
        *machine.live_strings = setting.live;
        if setting.stop { machine.native.system.control.cancel(); }
        machine.resume = 77;
        machine.repeat_admitted = true;
        machine.invocation.position = Position::at(0, 6);
        let ctx = (machine as *mut Machine<'_>).cast::<Context>();
        let window = if arguments.is_empty() { 0 } else { first | arguments.len() << 16 } as u32;
        let mut open = None;
        if native {
            let (before, retained) = ((*machine).registers.to_vec(), (*machine).registers.is_child());
            let destination = RESULT | if method { CLOSURE_METHOD } else { 0 };
            open = uvm_aot_open_closure(ctx, CALLEE as u32, window, destination as u32);
            if open.is_none() {
                // Nothing has changed.
                (*machine).assert_invocation();
                assert_eq!((*machine).registers.to_vec(), before);
                assert_eq!((*machine).registers.is_child(), retained);
                assert!((*machine).suspended.is_empty() && (*machine).suspended_strings == 0 && (*machine).function_id == 0);
                assert_eq!((*machine).invocation.position, Position::at(0, 6));
                assert!((*machine).error.is_none());
            }
        }
        let status = if let Some(body) = open {
            let mut returned = u64::MAX;
            let turn = uvm_aot_save_turn(ctx);
            let status = body(ctx, uvm_aot_position(ctx), &mut returned);
            (*machine).resume = 0;
            (*machine).repeat_admitted = false;
            let status = uvm_aot_close_closure(ctx, status as u32, &returned, 6);
            uvm_aot_restore_turn(ctx, turn);
            status
        } else if method {
            uvm_aot_invoke_method(ctx, RESULT as u32, CALLEE as u32, window)
        } else {
            uvm_aot_invoke(ctx, RESULT as u32, CALLEE as u32, window)
        };
        machine.assert_invocation();
        // Each run makes its own function value.
        assert!(matches!(machine.registers[CALLEE].take(), Some(Value::Callable(_))));
        result = Some((Observed {
            status,
            registers: machine.registers.to_vec(),
            strings: (machine.invocation.register_strings, machine.suspended_strings),
            frames: (machine.function_id, machine.suspended.len()),
            position: machine.invocation.position,
            turn: (machine.resume, machine.repeat_admitted),
            instructions: machine.metrics.instructions,
            error: machine.error.as_ref().map(|error| match error {
                ExecutionError::Trap(message) => message.to_string(),
                ExecutionError::Thrown(value) => format!("thrown {value:?}"),
            }),
            seen: SEEN.with_borrow(Clone::clone),
        }, open.is_some()));
    });
    result.unwrap()
}

unsafe fn uvm_aot_position(ctx: *mut Context) -> *mut Position {
    &raw mut (*ctx.cast::<Machine<'_>>()).invocation.position
}

fn same(shape: &Shape, end: End, arguments: &[Value], first: usize, method: bool, setting: Setting) -> (Observed, bool) {
    let (general, _) = run(shape, end, arguments, first, method, setting, false);
    let (native, lean) = run(shape, end, arguments, first, method, setting, true);
    assert_eq!(native, general, "{} captures, arity {}, lend {:#b}, {end:?}, {} arguments at {first}, method {method}, {setting:?}",
        shape.captures.len(), shape.arity, shape.lend, arguments.len());
    (native, lean)
}

fn cell(value: f64) -> Value { Value::Cell(crate::variable::CellRef::new(Value::Number(value))) }

fn text(index: usize) -> Value { Value::String(format!("text {index}").as_str().into()) }

#[test]
fn a_function_value_opens_the_frame_of_the_general_call() {
    let captures = [
        vec![],
        vec![Value::Number(-0.0)],
        vec![Value::Bool(true), Value::primitive(primitives::Primitive { kind: 6, bits: 40 })],
        vec![cell(1.0)],
        vec![cell(1.0), cell(2.0)],
        vec![text(90), cell(3.0), Value::Null],
        (0..9).map(|index| if index % 2 == 0 { text(index) } else { cell(index as f64) }).collect(),
    ];
    let ends = [End::Register(0), End::Register(2), End::Register(3), End::Replaced(2), End::Number, End::Nothing,
        End::Runtime(1), End::Throw, End::Trap];
    let mut calls = 0;
    for captures in captures {
        let count = captures.len();
        let arguments: Vec<_> = (0..4).map(|index| match index { 1 => cell(8.0), 2 => Value::Number(6.5), _ => text(index) }).collect();
        for (this, method) in [(false, false), (false, true), (true, false), (true, true)] {
            for parameters in 0..4 {
                let arity = count + usize::from(this) + parameters;
                for lend in [0, 0b111_1111, 0b010_1010] {
                    let shape = Shape {
                        captures: captures.clone(), arity, registers: arity.max(4) + 1, this,
                        lend: lend & !((1u32 << count.min(7)) - 1) as u8 & ((1u32 << arity.min(7)) - 1) as u8,
                    };
                    for given in usize::from(method)..=4 {
                        for end in ends {
                            // A body never writes a parameter that it lends.
                            let written = if let End::Replaced(register) = end { register } else { usize::MAX };
                            if written < 7 && shape.lend & 1 << written != 0 { continue; }
                            // It returns only registers that hold something.
                            if let End::Register(register) | End::Runtime(register) = end { if register >= arity { continue; } }
                            if written != usize::MAX && written >= shape.registers - 1 { continue; }
                            for first in [2, 50] {
                                let (_, lean) = same(&shape, end, &arguments[..given], first, method, FREE);
                                assert!(lean, "no reason to decline");
                                calls += 1;
                            }
                        }
                    }
                }
            }
        }
    }
    assert!(calls > 5000, "{calls}");
}

#[test]
fn a_call_with_32_slots_is_the_largest_one() {
    for (captures, arity, given, lean) in [(0, 32, 32, true), (9, 32, 23, true), (9, 32, 24, false), (9, 10, 23, true), (9, 10, 24, false), (0, 7, 7, true), (0, 8, 8, true)] {
        let shape = Shape {
            captures: (0..captures).map(text).collect(), arity, registers: 34, this: false,
            lend: if captures == 0 { 0b111_1111 } else { 0 },
        };
        let arguments: Vec<_> = (0..given).map(text).collect();
        for end in [End::Register(arity - 1), End::Register(0), End::Register(arity.min(7)), End::Nothing] {
            if end == End::Register(arity) { continue; }
            let (observed, native) = same(&shape, end, &arguments, 2, false, FREE);
            assert_eq!(native, lean);
            assert_eq!(observed.status == OK, lean);
        }
    }
}

#[test]
fn limits_decline_before_any_effect_and_fail_in_the_general_call() {
    let shape = Shape { captures: vec![text(1), cell(2.0)], arity: 4, registers: 6, this: false, lend: 0b1100 };
    let arguments = [text(2), text(3)];
    let bytes = "text 1".len();
    let own = "own".len();
    for (setting, lean, status) in [
        (FREE, true, OK),
        (Setting { depth: MAX_CALL_DEPTH - 2, ..FREE }, true, OK),
        (Setting { depth: MAX_CALL_DEPTH - 1, ..FREE }, false, TRAP),
        (Setting { stop: true, ..FREE }, false, TRAP),
        // The registers of the caller, the captured text and both arguments
        // twice, then the local text of the callee.
        (Setting { live: MAX_STRING_STORAGE_BYTES - own - 2 * bytes - 3 * bytes - bytes - "local".len(), ..FREE }, true, OK),
        (Setting { live: MAX_STRING_STORAGE_BYTES - own - 2 * bytes - 3 * bytes - bytes + 1, ..FREE }, false, TRAP),
    ] {
        let (observed, native) = same(&shape, End::Number, &arguments, 2, false, setting);
        assert_eq!((native, observed.status), (lean, status), "{setting:?}: {:?}", observed.error);
    }
    // An explicit budget needs the strict code of the general call.
    let (_, native) = run(&shape, End::Number, &arguments, 2, false, Setting { budget: 100, ..FREE }, true);
    assert!(!native);
}

#[test]
fn only_a_closure_with_an_entry_is_opened() {
    let shape = Shape { captures: vec![], arity: 1, registers: 3, this: false, lend: 1 };
    let functions = shape.functions();
    let mut compiled = shape.compiled(End::Nothing);
    let open = |compiled: &CompiledProgram, value: Option<Value>| {
        let mut opened = false;
        with_function_machine(&functions, vec![None; CALLER_REGISTERS], 0, Some(compiled), |machine| unsafe {
            machine.registers[CALLEE] = value.clone().or_else(|| {
                let callable = async_state::Callable::closure(1, &[]);
                Some(machine.native.asynchronous.callable(callable).unwrap())
            });
            let ctx = (machine as *mut Machine<'_>).cast::<Context>();
            opened = uvm_aot_open_closure(ctx, CALLEE as u32, 0, 0).is_some();
        });
        opened
    };
    assert!(open(&compiled, None));
    for value in [Value::Null, Value::Undefined, Value::Number(1.0)] { assert!(!open(&compiled, Some(value))); }
    compiled.closures.index = &[0];
    assert!(!open(&compiled, None), "no row for this function");
    compiled.closures.index = &[0, NO_CLOSURE];
    assert!(!open(&compiled, None), "a row without an entry");
}

#[test]
fn a_list_names_its_functions_and_keeps_them() {
    let functions = [function(vec![instruction(16, 0, 0, 0)], 1)];
    let captured = crate::variable::CellRef::new(Value::Number(1.0));
    with_function_machine(&functions, vec![None; 4], 0, None, |machine| {
        let closure = |captures: &[Option<Value>]| std::rc::Rc::new(crate::async_state::Callable::closure(7, captures));
        let held = closure(&[Some(Value::Cell(captured.clone())), Some(Value::Bool(true))]);
        let list = machine.native.values.new_array(vec![
            Some(Value::Callable(held.clone())), Some(Value::Number(5.0)), None, Some(Value::Undefined),
        ], 0).unwrap();
        machine.registers[0] = Some(list);
        machine.assign(1, Value::String("old".into())).unwrap();
        let ctx = (machine as *mut Machine<'_>).cast::<Context>();
        // SAFETY: the context names this machine, and all registers exist.
        unsafe {
            // Everything else leaves the register alone.
            for (list, index) in [(0, 1), (0, 2), (0, 3), (0, 4), (0, -1), (0, i32::MIN), (1, 0), (2, 0)] {
                assert_eq!(uvm_aot_list_function(ctx, 1, list, index), u32::MAX);
            }
            assert_eq!(machine.registers[1], Some(Value::String("old".into())));
            let bytes = machine.invocation.register_strings;
            assert_eq!(uvm_aot_list_function(ctx, 1, 0, 0), 7);
            assert!(machine.registers[1].is_none() && machine.invocation.register_strings < bytes);
            assert_eq!(std::rc::Rc::strong_count(&held), 2, "nobody else owns the function");
            // The second read finds the same variable in the register.
            for _ in 0..2 {
                assert_eq!(uvm_aot_list_capture(ctx, 2, 0, 0, 7), OK);
                assert!(matches!(&machine.registers[2], Some(Value::Cell(cell)) if crate::variable::CellRef::ptr_eq(cell, &captured)));
                assert_eq!(crate::variable::CellRef::strong_count(&captured), 3);
            }
            assert_eq!(uvm_aot_list_capture(ctx, 2, 0, 0, 1 << 16 | 7), OK);
            assert_eq!(machine.registers[2], Some(Value::Bool(true)));
            // A wrong element, function or variable traps.
            for (index, capture) in [(1, 7), (4, 7), (-1, 7), (0, 6), (0, 2 << 16 | 7)] {
                assert_ne!(uvm_aot_list_capture(ctx, 2, 0, index, capture), OK);
                assert!(machine.error.take().is_some());
            }
        }
    });
}

#[test]
fn a_lent_argument_keeps_its_one_owner() {
    let owner = crate::variable::CellRef::new(Value::Number(1.0));
    let shape = Shape { captures: vec![cell(1.0)], arity: 3, registers: 5, this: false, lend: 0b010 };
    let arguments = [Value::Cell(owner.clone()), Value::Cell(owner.clone())];
    for end in [End::Register(1), End::Register(2), End::Nothing, End::Throw, End::Trap] {
        same(&shape, end, &arguments, 2, false, FREE);
        SEEN.with_borrow_mut(Vec::clear);
        assert_eq!(crate::variable::CellRef::strong_count(&owner), 3, "{end:?}");
    }
}

#[test]
fn the_saved_turn_keeps_every_site() {
    let functions = [function(vec![instruction(16, 0, 0, 0)], 1)];
    with_function_machine(&functions, vec![None], 0, None, |machine| {
        for (resume, admitted) in [(0, false), (5, true), (65535, false), (usize::MAX, true), (usize::MAX, false)] {
            (machine.resume, machine.repeat_admitted) = (resume, admitted);
            let turn = machine.save_turn();
            (machine.resume, machine.repeat_admitted) = (1, !admitted);
            machine.restore_turn(turn);
            assert_eq!((machine.resume, machine.repeat_admitted), (resume, admitted));
        }
    });
}
