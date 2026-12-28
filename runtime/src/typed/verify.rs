// SilicTS builder/simulator representation proofs. Project license not selected.
use super::{cells::{Cells, View}, numeric_bytecode as numeric, Rep, Signature};
use crate::{arguments, writes, Function, Instruction, Result, Value};
use std::collections::VecDeque;

// No input from the serialized table participates in this computation. Operand
// bounds, valid primitive selectors, catch ranges and definite assignment have
// all been checked by verify_function_full before the proof runs.
pub(super) fn fixed_result(instruction: Instruction, constants: &[Value], states: &[Rep]) -> Rep {
    if let Some(rep) = numeric::result(instruction) {
        return rep;
    }
    match instruction.opcode {
        0 => Rep::of(&constants[instruction.b]),
        1 => states.get(instruction.b).copied().unwrap_or(Rep::Dyn),
        9..=12 | 20 | 26 | 68 | 85 => Rep::Bool,
        69 => Rep::Dyn, // BOX intentionally forgets the source representation.
        72 if instruction.b < Rep::RECORD
            && matches!(constants.get(instruction.b), Some(Value::RecordLayout(_))) =>
            Rep::Record(instruction.b as u16),
        73 => field_rep(instruction), // The successful read already checked the exact kind.
        17 | 24 | 25 | 32 => Rep::String,
        52 | 53 => Rep::Number,
        55 if instruction.b == 32 => Rep::Bool,
        // Every successful result of these predicates is a Boolean: in, class
        // and object tests, nullish, array test, own property, text searches,
        // finite and NaN tests, Map and Set removals and type tests. A has()
        // result stays unproven: its exact check selects the native lookup.
        55 if matches!(instruction.b, 3 | 28 | 29 | 33 | 47 | 48 | 70..=72 | 112 | 113
            | 164 | 170 | 175..=177) => Rep::Bool,
        // Join, typeof, String conversion, charAt, slices, trims, case
        // changes, replace, repeat and fromCharCode create text or fail.
        55 if matches!(instruction.b, 14 | 34 | 36 | 65 | 67 | 68 | 73..=75 | 77..=79) => Rep::String,
        // Number(x), the Math functions, parseInt and parseFloat produce a
        // binary64 value or fail.
        55 if matches!(instruction.b, 35 | 96..=109 | 114 | 115) => Rep::Number,
        // String switch returns a checked u8 ordinal, including 255 for a miss.
        55 if instruction.b == 211 => Rep::Primitive(1),
        // A bad receiver fails before assignment.
        55 if instruction.b == 218 => Rep::Number,
        // The steps of a text loop: a UTF-8 length and one character.
        55 if instruction.b == 236 => Rep::Primitive(6),
        55 if instruction.b == 237 => Rep::String,
        // Includes native/indirect calls, untyped heap reads and yield.
        // None of their payloads are trusted.
        _ => Rep::Dyn,
    }
}

fn field_rep(instruction: Instruction) -> Rep {
    match instruction.c >> 16 {
        10 | 11 => Rep::Number,
        12 => Rep::Bool,
        13 => Rep::Dyn, // A traced slot carries its actual Value without claiming a scalar tag.
        kind => Rep::Primitive(kind as u8), // operand validation bounds this to 1..=9
    }
}

fn dependent_result(instruction: Instruction, reps: &[Option<Rep>]) -> Option<Rep> {
    let (left, right) = match instruction.opcode {
        3 => return reps[instruction.b],
        42 => {
            // Bare numbers and booleans cannot adopt a promise. Successful
            // resumption preserves the exact tag even after a suspension.
            let input = reps[instruction.b]?;
            return Some(match input {
                Rep::Number | Rep::Bool | Rep::Primitive(1..=9) => input,
                _ => Rep::Dyn,
            });
        }
        55 if instruction.b == 213 => {
            let args = arguments(instruction.c, reps.len())?;
            let result = reps[args.start + 1]?;
            return Some(match result {
                Rep::Number | Rep::Primitive(1..=9) => result,
                _ => Rep::Dyn,
            });
        }
        // A checked read of a string produces a string of one unit.
        81 => {
            return Some(match reps[instruction.b]? {
                Rep::String => Rep::String,
                _ => Rep::Dyn,
            });
        }
        13 => (reps[instruction.b]?, Rep::Number),
        55 => {
            // The validated window contains one operand for ~ and two otherwise.
            let args = arguments(instruction.c, reps.len())?;
            (reps[args.start]?, reps[args.end - 1]?)
        }
        _ => (reps[instruction.b]?, reps[instruction.c]?),
    };
    Some(match (left, right) {
        (Rep::Number, Rep::Number) => Rep::Number,
        (Rep::String, Rep::String | Rep::Number | Rep::Primitive(1..=9))
        | (Rep::Number | Rep::Primitive(1..=9), Rep::String) if instruction.opcode == 4 => Rep::String,
        _ => Rep::Dyn,
    })
}

/// What every read of a state yields. The state starts with this constant, and
/// STORE_STATE traps before it assigns a value of any other type. A reset
/// restores the constant. No other operation or host interface writes a state.
pub(crate) fn state_rep(initial: &Value) -> Rep {
    match Rep::of(initial) {
        Rep::Null | Rep::Undefined => Rep::Dyn,
        rep => rep,
    }
}

struct Proof {
    facts: Vec<Option<Rep>>,
    pending: VecDeque<usize>,
    users: Vec<Vec<usize>>,
}

impl Proof {
    // Bottom -> one exact representation -> Dyn. A register can change at
    // most twice, even when either the code or the moves contain cycles.
    fn merge(&mut self, slot: usize, value: Rep) {
        match self.facts[slot] {
            Some(Rep::Dyn) => return,
            Some(rep) if rep == value => return,
            Some(_) => self.facts[slot] = Some(Rep::Dyn),
            None => self.facts[slot] = Some(value),
        }
        self.pending.push_back(slot);
    }

    fn propagate(&mut self, code: &[Instruction]) {
        while let Some(slot) = self.pending.pop_front() {
            for index in 0..self.users[slot].len() {
                let instruction = code[self.users[slot][index]];
                if let Some(rep) = dependent_result(instruction, &self.facts) {
                    self.merge(instruction.a, rep);
                }
            }
        }
    }
}

/// What an await of each register delivers, or Dyn. Only a direct call of an
/// async function can settle its Promise, with the value that the function
/// returns. A value of a known representation is no Promise, so the caller
/// gets exactly that value. Every other write to the register, a parameter
/// and a catch binding end the proof.
fn promised_results(function: &Function, delivered: &[Rep]) -> Vec<Rep> {
    let has = |opcode| function.code.iter().any(|op| op.opcode == opcode);
    if !has(41) || !has(42) { return vec![Rep::Dyn; function.registers]; }
    let mut promised = vec![None; function.registers];
    for slot in (0..function.arity).chain(function.handlers.iter().map(|handler| handler.register)) {
        promised[slot] = Some(Rep::Dyn);
    }
    for op in &function.code {
        match op.opcode {
            3 => {}
            41 => observe(&mut promised[op.a], delivered[op.b]),
            // A resumed generator also receives its status.
            63 => for slot in [op.a, op.c & 65535] { promised[slot] = Some(Rep::Dyn); },
            _ => if let Some(slot) = writes(op) { promised[slot] = Some(Rep::Dyn); }
        }
    }
    loop {
        let before = promised.clone();
        for op in function.code.iter().filter(|op| op.opcode == 3) {
            if let Some(rep) = promised[op.b] { observe(&mut promised[op.a], rep); }
        }
        if promised == before { break; }
    }
    promised.into_iter().map(|rep| rep.unwrap_or(Rep::Dyn)).collect()
}

fn derive_registers(
    function: &Function,
    constants: &[Value],
    states: &[Rep],
    inputs: &[Rep],
    previous: &[Signature],
    promised: &[Rep],
    cells: View<'_>,
) -> Result<Vec<Option<Rep>>> {
    let mut proof = Proof {
        facts: vec![None; function.registers],
        pending: VecDeque::new(),
        users: vec![Vec::new(); function.registers],
    };
    for (slot, &rep) in inputs.iter().enumerate() {
        proof.merge(slot, rep);
    }
    for handler in &function.handlers {
        proof.merge(handler.register, Rep::Dyn);
    }
    for (pc, &instruction) in function.code.iter().enumerate() {
        let Some(destination) = writes(&instruction) else {
            continue;
        };
        match instruction.opcode {
            3..=8 | 13 => {
                proof.users[instruction.b].push(pc);
                if (4..=8).contains(&instruction.opcode) && instruction.b != instruction.c {
                    proof.users[instruction.c].push(pc);
                }
            }
            33 => proof.merge(destination, previous[instruction.b].result),
            // The parameter had this type at each creation of a closure.
            86 => {
                let input = previous.get(instruction.c & 0xffff)
                    .and_then(|signature| signature.inputs.get(instruction.c >> 16));
                proof.merge(destination, input.copied().unwrap_or(Rep::Dyn));
            }
            38 => {
                if let Some(rep) = cells.result(instruction.b) { proof.merge(destination, rep); }
            }
            42 if promised.get(instruction.b).is_some_and(|&rep| rep != Rep::Dyn) =>
                proof.merge(destination, promised[instruction.b]),
            42 | 81 => proof.users[instruction.b].push(pc),
            // A successful pop produces exactly the checked fallback lane.
            55 if instruction.b == 213 => {
                let args = arguments(instruction.c, function.registers)
                    .filter(|a| a.len() == 2).ok_or("invalid numeric list pop window")?;
                proof.users[args.start + 1].push(pc);
            }
            // Bitwise selectors also accept BigInt. Revisit every use if an
            // operand widens, including on loop edges and from implicit writes.
            55 if (37..=43).contains(&instruction.b) => {
                for arg in arguments(instruction.c, function.registers).unwrap() {
                    proof.users[arg].push(pc);
                }
            }
            63 => {
                proof.merge(destination, Rep::Dyn);
                proof.merge(instruction.c & 65535, Rep::Dyn);
            }
            // Successful UNBOX proves exactly the requested tag, even when
            // the operand is opaque. The failed path traps before assignment.
            70 => proof.merge(destination, numeric::decode(instruction.c)?),
            _ => proof.merge(destination, fixed_result(instruction, constants, states)),
        }
    }
    proof.propagate(&function.code);
    if !cells.last { return Ok(proof.facts); }
    // A statically absent value has no successful UNWRAP result. Keep
    // the trap and require checked uses instead of proving a numeric tag.
    if proof
        .facts
        .iter()
        .any(|r| matches!(r, Some(Rep::Null | Rep::Undefined)))
    {
        for op in &function.code {
            if op.opcode == 67 && matches!(proof.facts[op.a], Some(Rep::Null | Rep::Undefined)) {
                proof.merge(op.a, Rep::Dyn);
            }
        }
    }
    for slot in 0..function.registers {
        if proof.facts[slot].is_none() {
            proof.merge(slot, Rep::Dyn);
        }
    }
    proof.propagate(&function.code);
    Ok(proof.facts)
}

fn check_registers(function: &Function, facts: &[Rep]) -> Result<()> {
    // Concrete incompatible operands cannot be valid. Dyn values are checked
    // at consumption. STRUCT_NEW field kinds are storage hints, so a wider
    // initializer can still construct an ordinary data object without coercion.
    for (pc, op) in function.code.iter().enumerate() {
        if !numeric::compatible(*op, facts) {
            return Err(format!("UVM40 numeric operand mismatch in {} at {pc}", function.name));
        }
        let valid = match op.opcode {
            72 => matches!(facts[op.c & 0xffff], Rep::Dyn | Rep::Record(_) | Rep::Null | Rep::Undefined),
            73 | 74 => {
                facts[op.b].managed()
                    && (op.opcode == 73
                        || op.c >> 16 == 13
                        || facts[op.a] == Rep::Dyn
                        || facts[op.a] == field_rep(*op))
            }
            _ => continue,
        };
        if !valid {
            return Err(format!(
                "UVM40 heap operand mismatch in {} at {pc}",
                function.name
            ));
        }
    }
    let claims = function
        .register_reps
        .as_deref()
        .filter(|reps| reps.len() == function.registers)
        .ok_or("missing UVM40 register representations")?;
    for (id, &claim) in claims.iter().enumerate() {
        if facts[id] != claim {
            return Err(format!(
                "UVM40 register representation mismatch in {} r{id}: declared {claim:?}, derived {:?}",
                function.name, facts[id]
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
fn local_registers(function: &Function, constants: &[Value], inputs: &[Rep]) -> Result<Vec<Rep>> {
    Ok(derive_registers(function, constants, &[], inputs, &[], &[], View::OPAQUE)?.into_iter().map(Option::unwrap).collect())
}

#[cfg(test)]
pub(super) fn verify_registers(function: &Function, constants: &[Value]) -> Result<()> {
    check_registers(function, &local_registers(function, constants, &vec![Rep::Dyn; function.arity])?)
}

#[test]
fn scalar_await_rederives_exact_results_and_rejects_forged_claims() {
    use crate::tests::{function, instruction as op};
    use Rep::{Bool, Dyn, Number, Primitive};

    let constants = [Value::from(17u64)];
    let mut f = function(
        vec![
            op(0, 0, 0, 0),
            op(42, 1, 0, 0),
            op(42, 2, 1, 0),
            op(44, 3, 2, 0), // PROMISE_RESOLVE hides the payload.
            op(42, 4, 3, 0),
            op(16, 4, 0, 0),
        ],
        5,
    );
    f.is_async = true;
    let check = |f: &Function| {
        verify_program(
            std::slice::from_ref(f),
            &constants,
            &[],
            [0],
            &[Signature {
                inputs: vec![],
                result: Dyn,
            }],
        )
    };
    let exact = Primitive(7);
    let claims = [exact, exact, exact, Dyn, Dyn];
    f.register_reps = Some(Box::new(claims));
    check(&f).unwrap();
    for (slot, forged) in [(1, Dyn), (1, Number), (2, Bool), (2, Primitive(8)), (4, exact)] {
        let mut bad = claims;
        bad[slot] = forged;
        f.register_reps = Some(Box::new(bad));
        assert!(check(&f)
            .unwrap_err()
            .contains("register representation mismatch"));
    }
}

#[test]
fn scalar_await_revisits_cycles_and_conflicting_writes() {
    use crate::tests::{function, instruction as op};
    use Rep::{Bool, Dyn, Number};

    let mut f = function(
        vec![
            op(0, 0, 0, 0),
            op(42, 1, 0, 0),
            op(3, 0, 1, 0),
            op(16, 1, 0, 0),
        ],
        2,
    );
    f.is_async = true;
    let constants = [Value::Bool(true), Value::Number(1.0)];
    let infer = |f: &Function| local_registers(f, &constants, &[]).unwrap();
    assert_eq!(infer(&f), [Bool, Bool]);
    f.code[0].b = 1;
    assert_eq!(infer(&f), [Number, Number]);
    f.handlers.push(crate::Handler {
        start: 1,
        end: 2,
        catch_pc: 3,
        register: 1,
    });
    assert_eq!(infer(&f), [Dyn, Dyn]);
    f.handlers.clear();
    f.code.push(op(0, 0, 0, 0));
    assert_eq!(infer(&f), [Dyn, Dyn]);
    f.code.pop();
    f.code.remove(0);
    assert_eq!(infer(&f), [Dyn, Dyn]);
}

#[test]
fn string_length_proves_only_the_successful_result_and_widens_on_conflict() {
    use crate::tests::{function, instruction};
    use Rep::{Bool, Dyn, Number, String};
    const LENGTH: Rep = Rep::Primitive(6);

    let mut f = function(
        vec![
            instruction(55, 1, 64, 1 << 16),
            instruction(3, 2, 1, 0),
            instruction(16, 2, 0, 0),
        ],
        3,
    );
    f.arity = 1;
    f.register_reps = Some(Box::new([Dyn, LENGTH, LENGTH]));
    verify_registers(&f, &[]).unwrap();
    for (slot, forged) in [(0, String), (1, Dyn), (1, Bool), (1, Number), (2, Dyn)] {
        let previous = f.register_reps.as_mut().unwrap()[slot];
        f.register_reps.as_mut().unwrap()[slot] = forged;
        assert!(verify_registers(&f, &[]).is_err());
        f.register_reps.as_mut().unwrap()[slot] = previous;
    }
    f.code.insert(1, instruction(3, 1, 0, 0));
    assert!(verify_registers(&f, &[]).is_err());
    f.register_reps = Some(Box::new([Dyn; 3]));
    verify_registers(&f, &[]).unwrap();
}

#[test]
fn pop_result_is_proven_from_the_verified_fallback_and_requires_two_arguments() {
    use crate::tests::{function, instruction};
    use Rep::{Dyn, Primitive};
    let constants = [Value::from(17u64)];
    let mut f = function(vec![
        instruction(0, 1, 0, 0),
        instruction(55, 2, 213, 2 << 16),
        instruction(16, 2, 0, 0),
    ], 3);
    let infer = |f: &Function| local_registers(f, &constants, &[]);
    assert_eq!(infer(&f).unwrap(), vec![Dyn, Primitive(7), Primitive(7)]);
    f.code.insert(1, instruction(3, 1, 0, 0));
    assert_eq!(infer(&f).unwrap(), vec![Dyn, Dyn, Dyn]);
    f.code[2].c = 0;
    assert!(infer(&f).is_err());
}

#[test]
fn bitwise_results_require_number_evidence_for_the_entire_window() {
    use crate::tests::{function, instruction};
    use Rep::{Dyn, Number};

    let constants = [
        Value::Number(1.0),
        Value::BigInt(crate::bigint::BigInt::from_i64(1)),
    ];
    for selector in 37..=43 {
        let count = if selector == 40 { 1 } else { 2 };
        let mut f = function(
            vec![
                instruction(0, 1, 0, 0),
                instruction(0, 2, 0, 0),
                instruction(55, 3, selector, (count << 16) | 1),
                instruction(55, 0, 40, (1 << 16) | 3),
                instruction(16, 0, 0, 0),
            ],
            4,
        );
        for left in 0..=1 {
            for right in 0..=1 {
                f.code[0].b = left;
                f.code[1].b = right;
                let result = if left == 0 && (count == 1 || right == 0) {
                    Number
                } else {
                    Dyn
                };
                let input = [Number, Dyn];
                f.register_reps = Some(Box::new([result, input[left], input[right], result]));
                verify_registers(&f, &constants).unwrap();
                f.register_reps.as_mut().unwrap()[3] = if result == Number { Dyn } else { Number };
                assert!(verify_registers(&f, &constants).is_err());
            }
        }
    }
}

// Unseen is distinct from Dyn. A single conflicting or opaque use makes
// that parameter opaque, without weakening the other parameters.
struct Evidence {
    inputs: Vec<Option<Rep>>,
    result: Option<Rep>,
}

fn observe(slot: &mut Option<Rep>, rep: Rep) {
    *slot = Some(match *slot {
        Some(previous) if previous != rep => Rep::Dyn,
        _ => rep,
    });
}

impl Evidence {
    fn finish(self) -> Signature {
        Signature {
            inputs: self
                .inputs
                .into_iter()
                .map(|rep| rep.unwrap_or(Rep::Dyn))
                .collect(),
            result: self.result.unwrap_or(Rep::Dyn),
        }
    }
}

/// The instructions that something else than the previous one can start.
fn entry_points(function: &Function) -> Vec<bool> {
    let mut entries = vec![false; function.code.len()];
    let jumps = function.code.iter().filter(|op| matches!(op.opcode, 14 | 15)).map(|op| op.c);
    for target in jumps.chain(function.handlers.iter().map(|handler| handler.catch_pc)) {
        if let Some(entry) = entries.get_mut(target) { *entry = true; }
    }
    entries
}

/// Whether a direct call only hands the captured value of a closure on to the
/// parameter that got it when the closure was created. The value adds no type
/// there. Without this rule the first round, which knows no parameter, would
/// keep the parameter opaque for ever.
fn passes_capture(function: &Function, entries: &[bool], call: usize, arg: usize, index: usize) -> bool {
    let target = function.code[call].b;
    let mut pc = call;
    while pc != 0 && !entries[pc] {
        pc -= 1;
        let op = &function.code[pc];
        if op.opcode == 63 && op.c & 0xffff == arg { return false; }
        if writes(op) == Some(arg) { return op.opcode == 86 && op.c == index << 16 | target; }
    }
    false
}

/// The signatures that four rounds prove, and the registers that they imply.
fn derive(
    functions: &[Function],
    constants: &[Value],
    states: &[Rep],
    external: impl IntoIterator<Item = usize>,
) -> Result<(Vec<Signature>, Vec<Vec<Rep>>)> {
    let mut opaque: Vec<bool> = functions
        .iter()
        .map(|f| {
            f.is_generator
                || f.captures != 0
                || f.receives_this
                || f.rest_index.is_some()
        })
        .collect();
    let external: Vec<_> = external.into_iter().collect();
    for &id in &external {
        *opaque.get_mut(id).ok_or("invalid typed callback")? = true;
    }
    let cells = Cells::new(functions, &external);
    for op in functions.iter().flat_map(|f| &f.code) {
        if matches!(op.opcode, 36 | 61) {
            opaque[op.b] = true;
        }
    }
    let entries: Vec<_> = functions.iter()
        .map(|f| if f.code.iter().any(|op| op.opcode == 86) { entry_points(f) } else { vec![true; f.code.len()] })
        .collect();
    // A bounded number of synchronous rounds is part of the wire format.
    // Seed every entry and result with Dyn so recursive or long call chains
    // cannot use a serialized claim (or a partial current round) as evidence.
    let mut previous: Vec<Signature> = functions
        .iter()
        .map(|f| Signature {
            inputs: vec![Rep::Dyn; f.arity],
            result: Rep::Dyn,
        })
        .collect();
    // The caller of an async function receives its Promise. What the Promise
    // settles with stays out of the signature.
    let mut delivered = vec![Rep::Dyn; functions.len()];
    let registers = |previous: &[Signature], delivered: &[Rep]| {
        let promised: Vec<_> = functions.iter().map(|f| promised_results(f, delivered)).collect();
        cells.solve(functions, |id, view| {
            derive_registers(&functions[id], constants, states, &previous[id].inputs, previous, &promised[id], view)
        })
    };
    for _ in 0..4 {
        let round = registers(&previous, &delivered)?;
        let mut next: Vec<Evidence> = functions
            .iter()
            .map(|f| Evidence {
                inputs: vec![None; f.arity],
                result: None,
            })
            .collect();
        for (id, function) in functions.iter().enumerate() {
            let reps = &round[id];
            for (pc, op) in function.code.iter().enumerate() {
                match op.opcode {
                    // Only CLOSURE and direct calls supply the captures. An
                    // unknown caller can choose the arguments that follow.
                    33 | 41 => {
                        let args = arguments(op.window_operand(), function.registers).unwrap();
                        let known = if opaque[op.b] { functions[op.b].captures } else { args.len() };
                        for (index, arg) in args.enumerate().take(known) {
                            if !passes_capture(function, &entries[id], pc, arg, index) {
                                observe(&mut next[op.b].inputs[index], reps[arg]);
                            }
                        }
                    }
                    36 => {
                        let args = arguments(op.c, function.registers).unwrap();
                        for (slot, arg) in next[op.b].inputs.iter_mut().zip(args) {
                            observe(slot, reps[arg]);
                        }
                    }
                    16 if !opaque[id] => observe(&mut next[id].result, reps[op.a]),
                    _ => {}
                }
            }
        }
        previous = next.into_iter().map(Evidence::finish).collect();
        for (id, function) in functions.iter().enumerate().filter(|(_, f)| f.is_async) {
            debug_assert!(!function.is_generator || previous[id].result == Rep::Dyn);
            // A nullish value stays opaque, like in a state.
            delivered[id] = match std::mem::replace(&mut previous[id].result, Rep::Dyn) {
                Rep::Null | Rep::Undefined => Rep::Dyn,
                rep => rep,
            };
        }
    }
    let registers = registers(&previous, &delivered)?;
    Ok((previous, registers))
}

/// The exact claims `verify_program` accepts, for the unit fixture writer.
#[cfg(test)]
pub(super) fn derive_program(
    functions: &[Function],
    constants: &[Value],
    states: &[Rep],
    external: impl IntoIterator<Item = usize>,
) -> Result<Vec<(Signature, Vec<Rep>)>> {
    let (signatures, registers) = derive(functions, constants, states, external)?;
    Ok(signatures.into_iter().zip(registers).collect())
}

pub(crate) fn verify_program(
    functions: &[Function],
    constants: &[Value],
    states: &[Rep],
    external: impl IntoIterator<Item = usize>,
    claims: &[Signature],
) -> Result<()> {
    let (signatures, registers) = derive(functions, constants, states, external)?;
    for (id, function) in functions.iter().enumerate() {
        if signatures[id] != claims[id] {
            return Err(format!(
                "UVM40 signature mismatch in {} (function {id})",
                function.name
            ));
        }
        for op in &function.code {
            if op.discards_result() && !matches!(signatures[op.b].result,
                Rep::Number | Rep::Primitive(_) | Rep::Bool | Rep::Null | Rep::Undefined)
            {
                return Err(format!(
                    "UVM40 discarded CALL requires immediate result in {}",
                    function.name
                ));
            }
        }
        check_registers(function, &registers[id])?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::{function, instruction as op};

    /// A closure of function 1 captures an i32. The caller reads it back and
    /// passes it to a direct call. `between` comes before the call.
    fn captured(between: &[Instruction]) -> Vec<(Signature, Vec<Rep>)> {
        let mut code = vec![op(0, 1, 0, 0), op(36, 2, 1, 1 << 16 | 1), op(85, 0, 2, 1), op(86, 3, 2, 1)];
        code.extend(between);
        code.extend([op(33, 4, 1, 1 << 16 | 3), op(27, 4, 0, 0)]);
        let inner = Function { arity: 1, captures: 1, ..function(vec![op(16, 0, 0, 0)], 1) };
        let number = Value::primitive(crate::primitives::Primitive::new(6, 7).unwrap());
        derive_program(&[function(code, 6), inner], &[number, Value::String("x".into())], &[], [0]).unwrap()
    }

    #[test]
    fn a_capture_has_the_type_of_the_parameter() {
        let i32 = Rep::Primitive(6);
        for between in [&[][..], &[op(0, 5, 1, 0)], &[op(65, 0, 0, 0), op(3, 5, 3, 0)]] {
            let proof = captured(between);
            assert_eq!(proof[1].0.inputs, [i32]);
            assert_eq!((proof[0].1[0], proof[0].1[3]), (Rep::Bool, i32));
        }
    }

    #[test]
    fn every_other_argument_counts_for_the_parameter() {
        // Another value, a copy of the capture, a value that a jump can
        // bring, and a capture that is no argument of its own index.
        for between in [&[op(0, 3, 1, 0)][..], &[op(3, 3, 3, 0)], &[op(14, 0, 0, 5)]] {
            let proof = captured(between);
            assert_eq!(proof[1].0.inputs, [Rep::Dyn]);
            assert_eq!(proof[0].1[3], Rep::Dyn);
        }
    }
}
