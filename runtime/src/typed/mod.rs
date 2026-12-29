// SilicTS register and direct-call contracts. Project license not selected.
use crate::{Function, Reader, Result};

#[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
pub(crate) mod decode;
#[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
pub(crate) mod heap;
#[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
pub(crate) mod list;
pub(crate) mod numeric_bytecode;
pub(crate) mod panic;
#[cfg(any(feature = "reuse-scalar-block", feature = "reuse-list-block"))]
mod reuse;
mod reps;
#[cfg(not(target_os = "espidf"))]
pub(crate) mod cells;
#[cfg(not(target_os = "espidf"))]
mod error_paths;
#[cfg(not(target_os = "espidf"))]
mod expansion;
#[cfg(not(target_os = "espidf"))]
mod liveness;
#[cfg(not(target_os = "espidf"))]
mod replaced;
#[cfg(not(target_os = "espidf"))]
mod verify;
pub(super) use reps::Rep;
#[cfg(not(target_os = "espidf"))]
pub(super) use expansion::release_expanded;
#[cfg(not(target_os = "espidf"))]
pub(super) use verify::{state_rep, verify_program};
#[cfg(all(test, not(target_os = "espidf")))]
use verify::verify_registers;

const TYPED: usize = 1;
const HEAP: usize = 2;
const CONTRACTS: usize = 1 << 8;
const MAY_FAIL: u8 = 4;
const EXPANDED: u8 = 8;

// Signatures live only until independent program verification finishes.
#[cfg(not(target_os = "espidf"))]
#[derive(Debug, PartialEq, Eq)]
pub(super) struct Signature {
    inputs: Vec<Rep>,
    result: Rep,
}

#[cfg(not(target_os = "espidf"))]
pub(super) type Contracts = Vec<Signature>;
#[cfg(target_os = "espidf")]
pub(super) type Contracts = ();

// Recompute the capability from all code, including unreachable instructions.
// Neither the feature word nor compiler register claims establish that a
// constant is a checked layout or a usable field key.
fn verify_heap_features(
    features: usize,
    functions: &[Function],
    constants: &[crate::Value],
) -> Result<()> {
    let mut expected = TYPED | CONTRACTS;
    for function in functions {
        for (pc, op) in function.code.iter().enumerate() {
            let valid = match op.opcode {
                #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
                72 => matches!(constants.get(op.b), Some(crate::Value::RecordLayout(layout))
                    if (op.c >> 16) == layout.len() + 1),
                #[cfg(all(target_os = "espidf", not(feature = "packed-records")))]
                72 => false,
                73 | 74 => matches!(constants.get(op.c & 0xffff), Some(crate::Value::String(key))
                    if !key.is_empty() && key.len() <= 4096),
                _ => continue,
            };
            if !valid {
                return Err(format!(
                    "invalid typed heap operand in {} at {pc}",
                    function.name
                ));
            }
            expected |= HEAP;
        }
    }
    if features != expected {
        return Err("unsupported package type features or inconsistent HEAP flag".into());
    }
    Ok(())
}

// Called by full-package readers only. Registration gets no copy of these
// bytes: fixed images omit the complete section, including its header.
pub(super) fn read(
    reader: &mut Reader<'_>,
    functions: &mut [Function],
    constants: &[crate::Value],
) -> Result<Contracts> {
    // Register and signature tables carry descriptor provenance.
    // UNBOX and TAG_TEST still accept scalar tags only. No claim is used
    // before the independent program proof checks its exact layout index.
    let decode = |id: usize| {
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        if id & Rep::RECORD != 0 {
            let layout = id & (Rep::RECORD - 1);
            if !matches!(constants.get(layout), Some(crate::Value::RecordLayout(_))) {
                return Err(format!("invalid UVM40 record descriptor {layout}"));
            }
            return Ok(Rep::Record(layout as u16));
        }
        numeric_bytecode::decode(id)
    };
    let features = reader.u32()?;
    if features == TYPED {
        return Err(
            "Typed package lacks direct-call contracts, rebuild it with the current compiler"
                .into(),
        );
    }
    verify_heap_features(features, functions, constants)?;
    if functions.is_empty() || reader.u16()? != functions.len() {
        return Err("invalid UVM40 type function count".into());
    }
    for function in functions.iter_mut() {
        // The earlier code section already bounded these counts (1..=256).
        if reader.u16()? != function.registers {
            return Err("invalid UVM40 type register count".into());
        }
        #[cfg(not(target_os = "espidf"))]
        {
            let reps = (0..function.registers)
                .map(|_| decode(reader.u16()?))
                .collect::<Result<Vec<_>>>()?;
            function.register_reps = Some(reps.into_boxed_slice());
        }
        // VM firmware executes the original operations with their own safety
        // checks. It parses but never uses the compiler's representation claims.
        #[cfg(target_os = "espidf")]
        for _ in 0..function.registers {
            decode(reader.u16()?)?;
        }
    }
    #[cfg(not(target_os = "espidf"))]
    let mut signatures = Vec::with_capacity(functions.len());
    for function in functions {
        let suspends = u8::from(function.is_async) | (u8::from(function.is_generator) << 1);
        let (arity, flags) = (usize::from(reader.u8()?), reader.u8()?);
        // No method is expanded in a generator.
        let expanded = flags & EXPANDED != 0 && !function.is_generator;
        if arity != function.arity || flags != MAY_FAIL | suspends | (u8::from(expanded) << 3) {
            return Err("invalid UVM40 signature arity or flags".into());
        }
        #[cfg(not(target_os = "espidf"))]
        {
            function.expanded = expanded;
        }
        let result = decode(reader.u16()?)?;
        #[cfg(not(target_os = "espidf"))]
        {
            let inputs = (0..function.arity)
                .map(|_| decode(reader.u16()?))
                .collect::<Result<Vec<_>>>()?;
            signatures.push(Signature { inputs, result });
        }
        #[cfg(target_os = "espidf")]
        {
            let _ = result;
            for _ in 0..function.arity {
                decode(reader.u16()?)?;
            }
        }
    }
    #[cfg(not(target_os = "espidf"))]
    return Ok(signatures);
    #[cfg(target_os = "espidf")]
    Ok(())
}

/// Encode the section `read` accepts for these functions. The claims of code
/// that is not `proven` are opaque: its loader reports the code error first.
#[cfg(all(test, not(target_os = "espidf")))]
pub(super) fn contracts(
    functions: &[Function],
    constants: &[crate::Value],
    states: &[Rep],
    external: impl IntoIterator<Item = usize>,
    proven: bool,
) -> Vec<u8> {
    let facts = if proven {
        verify::derive_program(functions, constants, states, external).ok()
    } else {
        None
    };
    let heap = functions
        .iter()
        .flat_map(|function| &function.code)
        .any(|op| matches!(op.opcode, 72..=74));
    let features = TYPED | CONTRACTS | if heap { HEAP } else { 0 };
    let mut out = (features as u32).to_le_bytes().to_vec();
    let mut word = |value: usize| out.extend_from_slice(&(value as u16).to_le_bytes());
    word(functions.len());
    for (id, function) in functions.iter().enumerate() {
        word(function.registers);
        for slot in 0..function.registers {
            word(
                facts
                    .as_ref()
                    .map_or(0, |facts| facts[id].1[slot].wire_id()),
            );
        }
    }
    for (id, function) in functions.iter().enumerate() {
        let flags = MAY_FAIL | u8::from(function.is_async) | (u8::from(function.is_generator) << 1)
            | (u8::from(function.expanded) << 3);
        word(function.arity | usize::from(flags) << 8);
        let signature = facts.as_ref().map(|facts| &facts[id].0);
        word(signature.map_or(0, |signature| signature.result.wire_id()));
        for slot in 0..function.arity {
            word(signature.map_or(0, |signature| signature.inputs[slot].wire_id()));
        }
    }
    out
}

// Operands have been checked. Every cycle must encounter a POLL, so a linear
// longest-path pass over forward edges suffices. An exception settles work
// before entering the handler. Examine disconnected code as well.
pub(super) fn verify_polls(function: &Function) -> Result<()> {
    let code = &function.code;
    let require_poll = |target: usize| {
        if code.get(target).is_some_and(|op| op.opcode == 65) {
            Ok(())
        } else {
            Err(format!(
                "backward target requires POLL in {} at {target}",
                function.name
            ))
        }
    };
    for handler in &function.handlers {
        if handler.catch_pc < handler.end {
            require_poll(handler.catch_pc)?;
        }
    }
    let mut distance = vec![0u16; code.len()];
    for (pc, op) in code.iter().enumerate() {
        if op.opcode == 65 {
            continue;
        }
        let next = distance[pc] + 1;
        if next > 256 {
            return Err(format!(
                "POLL distance exceeds 256 in {} at {pc}",
                function.name
            ));
        }
        if matches!(op.opcode, 14 | 15) {
            if op.c <= pc {
                require_poll(op.c)?;
            } else {
                distance[op.c] = distance[op.c].max(next);
            }
        }
        if !matches!(op.opcode, 14 | 16 | 27 | 66) && pc + 1 < code.len() {
            distance[pc + 1] = distance[pc + 1].max(next);
        }
    }
    Ok(())
}

#[cfg(not(target_os = "espidf"))]
impl Function {
    pub(super) fn check_register(&self, id: usize, value: &crate::Value, pc: usize) -> Result<()> {
        let Some(reps) = self.register_reps.as_deref() else {
            return Ok(());
        };
        let expected = *reps.get(id).ok_or("invalid register")?;
        let matches = match expected {
            Rep::Record(_) => matches!(value, crate::Value::Object(_) | crate::Value::Heap(_)),
            _ => expected == Rep::Dyn || expected == Rep::of(value),
        };
        if !matches {
            return Err(format!(
                "typed register violation in {}@{pc}: r{id} expected {expected:?}, found {:?} (compiler bug)",
                self.name,
                Rep::of(value)
            ));
        }
        Ok(())
    }
}

#[cfg(all(test, not(target_os = "espidf")))]
mod verify_tests;
