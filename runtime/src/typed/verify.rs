// SilicTS builder/simulator representation proofs. Project license not selected.
use super::Rep;
use crate::{writes, Function, Instruction, Result, Value};
use std::collections::VecDeque;

// No input from the serialized table participates in this computation. Operand
// bounds, valid primitive selectors, catch ranges and definite assignment have
// all been checked by verify_function_full before the proof runs.
fn fixed_result(instruction: Instruction, constants: &[Value]) -> Rep {
    match instruction.opcode {
        0 => Rep::of(&constants[instruction.b]),
        9..=12 | 20 | 26 => Rep::Bool,
        17 | 24 | 25 | 32 => Rep::String,
        30 | 31 | 48 | 49 | 52 | 53 => Rep::Number,
        60 => match (instruction.c >> 8) & 255 {
            12..=14 => Rep::Bool,
            _ => Rep::Primitive((instruction.c & 255) as u8),
        },
        // Includes state, native/ordinary calls, legacy heap reads, closure
        // cells, await and yield. None of their payloads are trusted.
        _ => Rep::Dyn,
    }
}

fn dependent_result(instruction: Instruction, reps: &[Option<Rep>]) -> Option<Rep> {
    let left = reps[instruction.b]?;
    if instruction.opcode == 3 {
        return Some(left);
    }
    let right = if instruction.opcode == 13 {
        Rep::Number
    } else {
        reps[instruction.c]?
    };
    Some(match (left, right) {
        (Rep::Number, Rep::Number) => Rep::Number,
        (Rep::String, Rep::String) if instruction.opcode == 4 => Rep::String,
        _ => Rep::Dyn,
    })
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

pub(crate) fn verify_registers(function: &Function, constants: &[Value]) -> Result<()> {
    let claims = function
        .register_reps
        .as_deref()
        .filter(|reps| reps.len() == function.registers)
        .ok_or("missing UVM38 register representations")?;
    let mut proof = Proof {
        facts: vec![None; function.registers],
        pending: VecDeque::new(),
        users: vec![Vec::new(); function.registers],
    };
    for slot in 0..function.arity {
        proof.merge(slot, Rep::Dyn);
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
            63 => {
                proof.merge(destination, Rep::Dyn);
                proof.merge(instruction.c & 65535, Rep::Dyn);
            }
            _ => proof.merge(destination, fixed_result(instruction, constants)),
        }
    }
    proof.propagate(&function.code);
    for slot in 0..function.registers {
        if proof.facts[slot].is_none() {
            proof.merge(slot, Rep::Dyn);
        }
    }
    proof.propagate(&function.code);
    for (id, &claim) in claims.iter().enumerate() {
        if proof.facts[id] != Some(claim) {
            return Err(format!(
                "UVM38 register representation mismatch in {} r{id}: declared {claim:?}, derived {:?}",
                function.name, proof.facts[id].unwrap()
            ));
        }
    }
    Ok(())
}
