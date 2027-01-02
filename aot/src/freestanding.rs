// SilicTS verified input for freestanding targets. MIT licensed.
use std::fmt::Write;
use uvm_runtime::{aot::Constant, Package};

// Emit only numeric operands and tagged literals from the verified IR.
// This is a host-only interchange. No bytecode or interpreter is linked.
pub fn describe(package: &Package) -> String {
    let program = package.aot_ir();
    let mut out = package.description_json();
    assert_eq!(out.pop(), Some('}'));
    out.push_str(r#","freestanding":{"constants":["#);
    for (id, value) in program.constants.iter().enumerate() {
        if id != 0 { out.push(','); }
        match value {
            Constant::Null => out.push_str(r#"["null"]"#),
            Constant::Undefined => out.push_str(r#"["undefined"]"#),
            Constant::Bool(b) => write!(out, r#"["bool",{b}]"#).unwrap(),
            Constant::Number(n) if n.is_finite() => write!(out, r#"["number",{n}]"#).unwrap(),
            Constant::Primitive { kind, bits } => write!(out, r#"["primitive",{kind},"{bits}"]"#).unwrap(),
            Constant::String(s) => {
                out.push_str(r#"["utf8","#);
                write!(out, "{}", s.len()).unwrap();
                for b in s.as_bytes() { write!(out, ",{b}").unwrap(); }
                out.push(']');
            }
            _ => out.push_str("null"),
        }
    }
    out.push_str(r#"],"functions":["#);
    for (id, f) in program.functions.iter().enumerate() {
        if id != 0 { out.push(','); }
        if f.is_async || f.is_generator || f.receives_this ||
            f.rest_index.is_some() || !f.handlers.is_empty() {
            out.push_str("null");
            continue;
        }
        write!(out, r#"{{"arity":{},"captures":{},"code":["#, f.arity, f.captures).unwrap();
        for (pc, op) in f.code.iter().enumerate() {
            if pc != 0 { out.push(','); }
            write!(out, "[{},{},{},{}]", op.opcode, op.a, op.b, op.c).unwrap();
        }
        out.push_str("]}");
    }
    out.push_str("]}}");
    out
}
