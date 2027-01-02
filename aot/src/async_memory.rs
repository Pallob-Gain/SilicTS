// SilicTS host-only inputs for the firmware async planner. Project license not selected.
use std::fmt::Write;
use uvm_runtime::{aot::Constant, Package, MAX_BUFFER_BYTES, MAX_STRING_STORAGE_BYTES};

// Only expose unsigned integer operands that can prove a literal size or a
// view kind. Never pass user strings, object layouts or source names through.
fn size(value: &Constant) -> Option<u32> {
    match *value {
        Constant::Number(n) if n == f64::from(n as u32) => Some(n as u32),
        Constant::Primitive { kind, bits } => {
            let max = match kind {
                1 => u8::MAX as u64,
                2 => i8::MAX as u64,
                3 => u16::MAX as u64,
                4 => i16::MAX as u64,
                5 | 7 | 8 => u32::MAX as u64,
                6 => i32::MAX as u64,
                _ => return None,
            };
            (bits <= max).then_some(bits as u32)
        }
        _ => None,
    }
}

// Keep host and device results independent of the compiler machine's own
// pointer width. The planner consumes the same slot stride and suspension
// proof as the target emitter. This data never enters the fixed image.
pub fn describe(package: &Package, triple: &str) -> Result<String, String> {
    let mut output = package.description_json();
    let layout = uvm_aot::layout::select(package, triple)?;
    let program = package.aot_ir();
    if output.pop() != Some('}') {
        return Err("invalid verified description".into());
    }
    write!(output,
        r#","asyncInputs":{{"stride":{},"payloadLimit":{MAX_STRING_STORAGE_BYTES},"bufferLimit":{MAX_BUFFER_BYTES},"functions":["#,
        layout.stride
    ).unwrap();
    let mut comma = "";
    for (id, function) in program.functions.iter().enumerate() {
        // A synchronous startup can also allocate a buffer before any
        // application-controlled branch. Omit all other synchronous bodies.
        if !function.is_async && Some(id) != package.aot_startup() {
            continue;
        }
        write!(output,
            r#"{comma}{{"id":{id},"registers":{},"captures":{},"handlers":{},"code":["#,
            function.registers, function.captures, !function.handlers.is_empty()
        ).unwrap();
        comma = ",";
        for (pc, op) in function.code.iter().enumerate() {
            if pc != 0 {
                output.push(',');
            }
            if op.opcode == 0 {
                // -1 means opaque, never use it as a length.
                let length = program.constants.get(op.b).and_then(size).map_or(-1, i64::from);
                write!(output, "[0,{},{}]", op.a, length).unwrap();
            } else if op.opcode == 42 {
                // The element's index in code is the verified instruction PC.
                // Encode killed slots in blocks of 32, without repeating the PC
                // or allocating a JSON object for every word in long frames.
                write!(output, "[42,{},{}", op.a, op.b).unwrap();
                let masks = package.aot_suspensions(id);
                let start = masks.partition_point(|row| (row.pc as usize) < pc);
                let mut first = 0;
                for row in masks[start..].iter().take_while(|row| row.pc as usize == pc) {
                    while first < row.first as usize {
                        output.push_str(",0");
                        first += 32;
                    }
                    write!(output, ",{}", row.dead).unwrap();
                    first += 32;
                }
                output.push(']');
            } else {
                write!(output, "[{},{},{},{}]", op.opcode, op.a, op.b, op.c).unwrap();
            }
        }
        output.push_str("]}");
    }
    output.push_str("]}}");
    Ok(output)
}
