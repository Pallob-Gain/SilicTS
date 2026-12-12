// SilicTS UVM38 register section. Project license not selected.
use crate::{Function, Reader, Result};

mod reps;
#[cfg(not(target_os = "espidf"))]
mod verify;
pub(super) use reps::Rep;
#[cfg(not(target_os = "espidf"))]
pub(super) use verify::verify_registers;

const TYPED: usize = 1;

// Called by full-package readers only. Registration gets no copy of these
// bytes: fixed images omit the complete section, including its header.
pub(super) fn read(reader: &mut Reader<'_>, functions: &mut [Function]) -> Result<()> {
    if reader.u32()? != TYPED {
        return Err("unsupported UVM38 type features".into());
    }
    if functions.is_empty() || reader.u16()? != functions.len() {
        return Err("invalid UVM38 type function count".into());
    }
    for function in functions {
        // The earlier code section already bounded these counts (1..=256).
        if reader.u16()? != function.registers {
            return Err("invalid UVM38 type register count".into());
        }
        #[cfg(not(target_os = "espidf"))]
        {
            let reps = (0..function.registers)
                .map(|_| Rep::decode(reader.u16()?))
                .collect::<Result<Vec<_>>>()?;
            function.register_reps = Some(reps.into_boxed_slice());
        }
        // VM firmware executes the original operations with their own safety
        // checks. It parses but never uses the compiler's representation claims.
        #[cfg(target_os = "espidf")]
        for _ in 0..function.registers {
            Rep::decode(reader.u16()?)?;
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
        if expected != Rep::Dyn && expected != Rep::of(value) {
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
