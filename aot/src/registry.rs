// uVM build-time native binding signatures. Project license not yet selected.
// This file loads data only; native library code is never executed by the compiler.
use std::io::Read;
use std::path::Path;
use uvm_runtime::native::{Binding, Call, CallV2, Invoke, Type};

unsafe extern "C" fn metadata_only(_: *mut Call) -> i32 {
    1
}

unsafe extern "C" fn metadata_only_v2(_: *mut CallV2) -> i32 {
    1
}

fn kind(value: &str) -> Result<Type, String> {
    match value {
        "void" => Ok(Type::Void),
        "number" => Ok(Type::Number),
        "boolean" => Ok(Type::Boolean),
        "string" => Ok(Type::String),
        "buffer" => Ok(Type::Buffer),
        "u8" => Ok(Type::Primitive(1)),
        "i8" => Ok(Type::Primitive(2)),
        "u16" => Ok(Type::Primitive(3)),
        "i16" => Ok(Type::Primitive(4)),
        "u32" => Ok(Type::Primitive(5)),
        "i32" => Ok(Type::Primitive(6)),
        "u64" => Ok(Type::Primitive(7)),
        "i64" => Ok(Type::Primitive(8)),
        "f32" => Ok(Type::Primitive(9)),
        "f64" => Ok(Type::Primitive(10)),
        "callback_i32_i32" => Ok(Type::CallbackI32I32),
        "callback_i32_void" => Ok(Type::CallbackI32Void),
        _ => Err(format!("unsupported native signature type {value}")),
    }
}

fn name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._/-".contains(&byte))
}

pub fn load(path: Option<&Path>) -> Result<&'static [Binding], String> {
    parse(&read(path)?)
}

/// Asynchronous metadata uses four TSV fields: name, version, parameters, result.
/// Its names resolve only through the separate trusted async registry at runtime.
pub fn load_async(
    path: Option<&Path>,
) -> Result<&'static [uvm_runtime::native_async::Binding], String> {
    parse_async(&read(path)?)
}

fn read(path: Option<&Path>) -> Result<String, String> {
    let Some(path) = path else {
        return Ok(String::new());
    };
    let file = std::fs::File::open(path).map_err(|error| error.to_string())?;
    let metadata = file.metadata().map_err(|error| error.to_string())?;
    if !metadata.is_file() || metadata.len() > 1024 * 1024 {
        return Err("native registry must be a regular file of at most 1 MiB".into());
    }
    let mut text = String::new();
    file.take(1024 * 1024 + 1)
        .read_to_string(&mut text)
        .map_err(|error| error.to_string())?;
    if text.len() > 1024 * 1024 {
        return Err("native registry exceeds 1 MiB".into());
    }
    Ok(text)
}

fn parse_async(text: &str) -> Result<&'static [uvm_runtime::native_async::Binding], String> {
    let mut bindings = Vec::new();
    let mut names = std::collections::HashSet::new();
    for line in text.lines().filter(|line| !line.is_empty()) {
        let fields: Vec<_> = line.split('\t').collect();
        if fields.len() != 4 || !name(fields[0]) || fields[0].starts_with("uvm.") {
            return Err("invalid async native registry record".into());
        }
        if !names.insert(fields[0]) {
            return Err("duplicate async native registry name".into());
        }
        let version = fields[1]
            .parse::<u16>()
            .ok()
            .filter(|version| *version > 0)
            .ok_or("invalid async native binding version")?;
        let parameters = if fields[2].is_empty() {
            Vec::new()
        } else {
            fields[2]
                .split(',')
                .map(kind)
                .collect::<Result<Vec<_>, _>>()?
        };
        if parameters.len() > 32 || parameters.contains(&Type::Void) {
            return Err("invalid async native binding parameters".into());
        }
        let result = kind(fields[3])?;
        if parameters
            .iter()
            .chain(std::iter::once(&result))
            .any(|kind| kind.is_callback() || matches!(kind, Type::Primitive(_)))
        {
            return Err("async primitive signatures are not supported".into());
        }
        bindings.push(uvm_runtime::native_async::Binding {
            name: Box::leak(fields[0].to_string().into_boxed_str()),
            version,
            parameters: Box::leak(parameters.into_boxed_slice()),
            result,
        });
        if bindings.len() > 256 {
            return Err("async native registry exceeds 256 bindings".into());
        }
    }
    Ok(Box::leak(bindings.into_boxed_slice()))
}

fn parse(text: &str) -> Result<&'static [Binding], String> {
    let mut bindings = Vec::new();
    let mut names = std::collections::HashSet::new();
    for line in text.lines().filter(|line| !line.is_empty()) {
        let fields: Vec<_> = line.split('\t').collect();
        if !(fields.len() == 5 || fields.len() == 6) || !name(fields[0]) || !name(fields[2]) {
            return Err("invalid native registry record".into());
        }
        if !names.insert(fields[0]) {
            return Err("duplicate native registry name".into());
        }
        let version = fields[1]
            .parse::<u16>()
            .ok()
            .filter(|version| *version > 0)
            .ok_or("invalid native binding version")?;
        let parameters = if fields[3].is_empty() {
            Vec::new()
        } else {
            fields[3]
                .split(',')
                .map(kind)
                .collect::<Result<Vec<_>, _>>()?
        };
        if parameters.len() > 32 || parameters.contains(&Type::Void) {
            return Err("invalid native binding parameters".into());
        }
        let result = kind(fields[4])?;
        let abi = if fields.len() == 6 {
            fields[5].parse::<u8>().map_err(|_| "invalid native ABI")?
        } else {
            1
        };
        if !uvm_runtime::native::valid_callback_signature(&parameters, result, abi as u32, false)
            || !(1..=2).contains(&abi)
            || (abi == 1
                && parameters
                    .iter()
                    .chain(std::iter::once(&result))
                    .any(|kind| matches!(kind, Type::Primitive(_))))
        {
            return Err("invalid native ABI signature".into());
        }
        bindings.push(Binding {
            name: Box::leak(fields[0].to_string().into_boxed_str()),
            version,
            library: Box::leak(fields[2].to_string().into_boxed_str()),
            parameters: Box::leak(parameters.into_boxed_slice()),
            result,
            invoke: if abi == 2 {
                Invoke::V2(metadata_only_v2)
            } else {
                Invoke::V1(metadata_only)
            },
            dispose: None,
        });
        if bindings.len() > 256 {
            return Err("native registry exceeds 256 bindings".into());
        }
    }
    // The compiler process owns this bounded metadata until it exits. It cannot
    // invoke descriptors; the linked host replaces them with actual bindings.
    Ok(Box::leak(bindings.into_boxed_slice()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_versioned_library_signatures_without_executing_them() {
        let bindings = parse(
            "example.add\t2\texample\tnumber,number\tnumber\nexample.reset\t1\texample\t\tvoid\n",
        )
        .unwrap();
        assert_eq!(bindings.len(), 2);
        assert_eq!(bindings[0].version, 2);
        assert_eq!(bindings[0].parameters, &[Type::Number, Type::Number]);
        assert_eq!(bindings[1].result, Type::Void);
    }

    #[test]
    fn sync_callbacks_are_last_exact_owned_by_the_call_and_never_async() {
        for callback in ["callback_i32_i32", "callback_i32_void"] {
            assert!(parse(&format!("f\t1\tdemo\ti32,{callback}\ti32\t2")).is_ok());
            for bad in [
                format!("f\t1\tdemo\t{callback}\ti32\t1"),
                format!("f\t1\tdemo\t{callback},i32\tvoid\t2"),
                format!("f\t1\tdemo\tbuffer,{callback}\tvoid\t2"),
                format!("f\t1\tdemo\t{callback},{callback}\tvoid\t2"),
                format!("f\t1\tdemo\t\t{callback}\t2"),
            ] { assert!(parse(&bad).is_err(), "{bad}"); }
            assert!(parse_async(&format!("f\t1\t{callback}\tvoid")).is_err());
        }
    }

    #[test]
    fn rejects_ambiguous_or_unsupported_native_metadata() {
        for invalid in [
            "x\t0\tx\t\tvoid",
            "x\t1\tx\tvoid\tnumber",
            "x\t1\tx\tpointer\tvoid",
            "x\t1\tx\t\tvoid\nx\t2\tx\t\tvoid",
            "../x\t1\tx\t\tobject",
            "x\t1\tx\t\tvoid\textra",
        ] {
            assert!(parse(invalid).is_err(), "{invalid}");
        }
        let too_many = (0..257)
            .map(|i| format!("example.f{i}\t1\texample\t\tvoid\n"))
            .collect::<String>();
        assert!(parse(&too_many).is_err());
    }
    #[test]
    fn async_metadata_is_separate_and_rejects_invalid_capabilities() {
        let bindings =
            parse_async("platform.read\t1\tnumber,buffer\tbuffer\nplatform.flush\t2\t\tvoid\n")
                .unwrap();
        assert_eq!(bindings[0].parameters, &[Type::Number, Type::Buffer]);
        assert_eq!(bindings[1].result, Type::Void);
        for invalid in [
            "uvm.forged\t1\t\tvoid",
            "x\t0\t\tvoid",
            "x\t1\tvoid\tnumber",
            "x\t1\t\tpromise",
            "x\t1\t\tvoid\nx\t2\t\tvoid",
            "x\t1\tlibrary\t\tvoid",
        ] {
            assert!(parse_async(invalid).is_err(), "{invalid}");
        }
    }
}
