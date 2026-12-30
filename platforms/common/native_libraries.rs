// SilicTS desktop host native-library loader. Project license not selected.
//
// Reads a `uvm-host-natives-v1` registry written by the SilicTS tools, loads the
// one host shared library it names and resolves every binding's C symbol. The
// library is trusted build output, exactly like the code linked into firmware or
// host AOT executables: it is loaded once per registry and never unloaded, so
// the `&'static` descriptors handed to `Package::from_reader_with_registry`
// remain valid for the whole process. Only `std` is used.
//
// File format (UTF-8, LF, tab-separated, no comments):
//   uvm-host-natives-v1
//   library<TAB><absolute shared library path>                      (optional)
//   <id><TAB><version><TAB><library id><TAB><parameters><TAB><result>
//       <TAB><abi 1|2><TAB><invoke symbol><TAB><dispose symbol or ->  (0..256)
// A file without a library line is metadata only: its descriptors fail every
// call with "native library is not loaded on this host".
#![allow(dead_code)] // Shared by the headless runtime and the GTK simulator.

use std::collections::{HashMap, HashSet};
use std::ffi::c_void;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock, PoisonError};
use uvm_runtime::native::{Binding, Call, CallV2, Invoke, Type};

/// The exact first line of a host native registry.
pub const HEADER: &str = "uvm-host-natives-v1";
/// The runtime accepts at most 256 native descriptors per package registry.
pub const MAX_BINDINGS: usize = 256;
/// The shared-library file name the SilicTS tools build for this host.
#[cfg(windows)]
pub const LIBRARY_FILE_NAME: &str = "silicts-native.dll";
#[cfg(target_os = "macos")]
pub const LIBRARY_FILE_NAME: &str = "libsilicts-native.dylib";
#[cfg(all(unix, not(target_os = "macos")))]
pub const LIBRARY_FILE_NAME: &str = "libsilicts-native.so";

const MAX_FILE_BYTES: u64 = 1024 * 1024;
const MAX_PARAMETERS: usize = 32;
const MAX_SYMBOL_BYTES: usize = 256;
const NOT_LOADED: &str = "native library is not loaded on this host";

/// Native descriptors for one registry file.
#[derive(Clone, Copy, Debug)]
pub struct HostNatives {
    pub bindings: &'static [Binding],
    /// False for a metadata-only registry (no `library` line).
    pub loaded: bool,
}

/// Load a registry once per canonical path. Later calls, including the
/// simulator's repeated package loads, share the same descriptors and library.
pub fn load(path: &Path) -> Result<HostNatives, String> {
    let fail = |error: String| format!("native registry {}: {error}", path.display());
    let canonical = std::fs::canonicalize(path).map_err(|error| fail(error.to_string()))?;
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, HostNatives>>> = OnceLock::new();
    // Hold the lock while loading so concurrent callers never load twice.
    let mut cache = CACHE
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    if let Some(natives) = cache.get(&canonical) {
        return Ok(*natives);
    }
    let natives = read(&canonical)
        .and_then(|text| parse(&text))
        .and_then(Registry::materialize)
        .map_err(fail)?;
    cache.insert(canonical, natives);
    Ok(natives)
}

fn read(path: &Path) -> Result<String, String> {
    let file = std::fs::File::open(path).map_err(|error| error.to_string())?;
    let metadata = file.metadata().map_err(|error| error.to_string())?;
    if !metadata.is_file() || metadata.len() > MAX_FILE_BYTES {
        return Err("must be a regular file of at most 1 MiB".into());
    }
    let mut bytes = Vec::new();
    file.take(MAX_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err("exceeds 1 MiB".into());
    }
    String::from_utf8(bytes).map_err(|_| "must be UTF-8 text".into())
}

#[derive(Debug)]
struct Record {
    line: usize,
    id: String,
    version: u16,
    library: String,
    parameters: Vec<Type>,
    result: Type,
    abi: u8,
    invoke: String,
    dispose: Option<String>,
}

#[derive(Debug)]
struct Registry {
    library: Option<PathBuf>,
    records: Vec<Record>,
}

fn kind(value: &str) -> Option<Type> {
    Some(match value {
        "void" => Type::Void,
        "number" => Type::Number,
        "boolean" => Type::Boolean,
        "string" => Type::String,
        "buffer" => Type::Buffer,
        "u8" => Type::Primitive(1),
        "i8" => Type::Primitive(2),
        "u16" => Type::Primitive(3),
        "i16" => Type::Primitive(4),
        "u32" => Type::Primitive(5),
        "i32" => Type::Primitive(6),
        "u64" => Type::Primitive(7),
        "i64" => Type::Primitive(8),
        "f32" => Type::Primitive(9),
        "f64" => Type::Primitive(10),
        "callback_i32_i32" => Type::CallbackI32I32,
        "callback_i32_void" => Type::CallbackI32Void,
        _ => return None,
    })
}

/// Binding names follow the build-time registry: [A-Za-z0-9._/-]{1,128}.
fn binding_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._/-".contains(&byte))
}

/// Library ids: ^[a-z0-9][a-z0-9-]{0,63}$.
fn library_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    (1..=64).contains(&bytes.len())
        && bytes[0] != b'-'
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
}

fn c_identifier(value: &str) -> bool {
    value
        .bytes()
        .next()
        .is_some_and(|byte| byte.is_ascii_alphabetic() || byte == b'_')
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}

/// Names the runtime reserves for its own imports; it rejects such descriptors.
fn reserved(name: &str) -> bool {
    [
        "uvm.",
        "silicts.thread.",
        "silicts.canvas.",
        "silicts.video.",
    ]
    .iter()
    .any(|prefix| name.starts_with(prefix))
        || name == "silicts.ui.bindEvent"
        || name == "silicts.audio.isSimulated"
        || uvm_runtime::network::BINDINGS
            .iter()
            .chain(uvm_runtime::filesystem::BINDINGS.iter())
            .chain(uvm_runtime::audio::BINDINGS.iter())
            .chain(uvm_runtime::video::BINDINGS.iter())
            .any(|binding| binding.name == name)
}

/// Every symbol of library `a-b` is `uvm_library_a_b_<C identifier>`.
fn library_symbol(symbol: &str, library: &str) -> bool {
    let prefix = format!("uvm_library_{}_", library.replace('-', "_"));
    symbol.len() <= MAX_SYMBOL_BYTES
        && symbol
            .strip_prefix(prefix.as_str())
            .is_some_and(c_identifier)
}

fn parse(text: &str) -> Result<Registry, String> {
    let body = text.strip_suffix('\n').unwrap_or(text);
    let mut lines = body
        .split('\n')
        .enumerate()
        .map(|(index, line)| (index + 1, line));
    if lines.next().map(|(_, line)| line) != Some(HEADER) {
        return Err(format!("line 1 must be exactly {HEADER}"));
    }
    let mut registry = Registry {
        library: None,
        records: Vec::new(),
    };
    let mut versions = HashSet::new();
    // Library id -> (first line, dispose symbol).
    let mut disposal: HashMap<String, (usize, Option<String>)> = HashMap::new();
    for (line, text) in lines {
        let error = |message: String| format!("line {line}: {message}");
        if text.is_empty() {
            return Err(error("empty lines are not allowed".into()));
        }
        if text.contains('\r') {
            return Err(error(
                "carriage return found; the registry uses LF line endings".into(),
            ));
        }
        let fields: Vec<&str> = text.split('\t').collect();
        if fields[0] == "library" && fields.len() != 8 {
            if line != 2 {
                return Err(error(
                    "at most one library line is allowed, directly after the header".into(),
                ));
            }
            let [_, path] = fields[..] else {
                return Err(error(
                    "a library line has exactly 2 tab-separated fields".into(),
                ));
            };
            let path = PathBuf::from(path);
            if path.as_os_str().is_empty() || !path.is_absolute() || text.contains('\0') {
                return Err(error("the library path must be absolute".into()));
            }
            registry.library = Some(path);
            continue;
        }
        let [id, version, library, parameters, result, abi, invoke, dispose] = fields[..] else {
            return Err(error(format!(
                "a binding line has exactly 8 tab-separated fields, found {}",
                fields.len()
            )));
        };
        if !binding_name(id) {
            return Err(error(format!("invalid binding name {id:?}")));
        }
        if reserved(id) {
            return Err(error(format!(
                "binding name {id} is reserved by the runtime"
            )));
        }
        let version = Some(version)
            .filter(|value| {
                !value.is_empty()
                    && !value.starts_with('0')
                    && value.bytes().all(|byte| byte.is_ascii_digit())
            })
            .and_then(|value| value.parse::<u16>().ok())
            .ok_or_else(|| error(format!("binding version {version:?} must be 1..65535")))?;
        if !library_id(library) {
            return Err(error(format!("invalid library id {library:?}")));
        }
        let parameters = if parameters.is_empty() {
            Vec::new()
        } else {
            parameters
                .split(',')
                .map(|name| {
                    kind(name)
                        .filter(|kind| *kind != Type::Void)
                        .ok_or_else(|| error(format!("unsupported parameter type {name:?}")))
                })
                .collect::<Result<Vec<_>, _>>()?
        };
        if parameters.len() > MAX_PARAMETERS {
            return Err(error("a binding has at most 32 parameters".into()));
        }
        let result =
            kind(result).ok_or_else(|| error(format!("unsupported result type {result:?}")))?;
        let abi = match abi {
            "1" => 1,
            "2" => 2,
            _ => return Err(error(format!("native ABI {abi:?} must be 1 or 2"))),
        };
        if !uvm_runtime::native::valid_callback_signature(&parameters, result, abi as u32, dispose != "-") {
            return Err(error("invalid synchronous callback signature".into()));
        }
        if abi == 1
            && parameters
                .iter()
                .chain(std::iter::once(&result))
                .any(|kind| matches!(kind, Type::Primitive(_)))
        {
            return Err(error("exact primitive types require native ABI 2".into()));
        }
        if !library_symbol(invoke, library) {
            return Err(error(format!(
                "invoke symbol {invoke:?} must be uvm_library_{}_<export name>",
                library.replace('-', "_")
            )));
        }
        let dispose = match dispose {
            "-" => None,
            symbol if library_symbol(symbol, library) => Some(symbol.to_owned()),
            symbol => {
                return Err(error(format!(
                    "dispose symbol {symbol:?} must be - or uvm_library_{}_<name>",
                    library.replace('-', "_")
                )));
            }
        };
        if !versions.insert((id.to_owned(), version)) {
            return Err(error(format!("duplicate binding {id} version {version}")));
        }
        match disposal.get(library) {
            Some((first, symbol)) if *symbol != dispose => {
                return Err(error(format!(
                    "library {library} must use one dispose symbol; line {first} names {}",
                    symbol.as_deref().unwrap_or("-")
                )));
            }
            Some(_) => {}
            None => {
                disposal.insert(library.to_owned(), (line, dispose.clone()));
            }
        }
        if registry.records.len() == MAX_BINDINGS {
            return Err(error(format!(
                "the registry exceeds {MAX_BINDINGS} bindings"
            )));
        }
        registry.records.push(Record {
            line,
            id: id.to_owned(),
            version,
            library: library.to_owned(),
            parameters,
            result,
            abi,
            invoke: invoke.to_owned(),
            dispose,
        });
    }
    // A dispose function receives library state, never a call record.
    if let Some(record) = registry.records.iter().find(|record| {
        registry
            .records
            .iter()
            .any(|other| record.dispose.as_deref() == Some(other.invoke.as_str()))
    }) {
        return Err(format!(
            "line {}: dispose symbol {} is also an invoke symbol",
            record.line,
            record.dispose.as_deref().unwrap_or_default()
        ));
    }
    Ok(registry)
}

unsafe extern "C" fn not_loaded(call: *mut Call) -> i32 {
    // SAFETY: the runtime passes an exclusive call record for this call only.
    if let Some(call) = unsafe { call.as_mut() } {
        call.error = NOT_LOADED.as_ptr();
        call.error_len = NOT_LOADED.len();
    }
    2
}

unsafe extern "C" fn not_loaded_v2(call: *mut CallV2) -> i32 {
    // SAFETY: the runtime passes an exclusive call record for this call only.
    if let Some(call) = unsafe { call.as_mut() } {
        call.error = NOT_LOADED.as_ptr();
        call.error_len = NOT_LOADED.len();
    }
    2
}

/// Metadata-only descriptors never create library state, so nothing is disposed.
unsafe extern "C" fn not_loaded_dispose(_: *mut c_void) {}

type Dispose = unsafe extern "C" fn(*mut c_void);

impl Registry {
    fn materialize(self) -> Result<HostNatives, String> {
        let library = match &self.library {
            Some(path) => {
                let metadata = std::fs::metadata(path).map_err(|error| {
                    format!(
                        "line 2: cannot inspect native library {}: {error}",
                        path.display()
                    )
                })?;
                if !metadata.is_file() {
                    return Err(format!(
                        "line 2: native library {} is not a regular file",
                        path.display()
                    ));
                }
                Some(platform::Library::open(path).map_err(|error| format!("line 2: {error}"))?)
            }
            None => None,
        };
        // Resolve every symbol before leaking any descriptor.
        let mut resolved = Vec::with_capacity(self.records.len());
        for record in &self.records {
            let Some(library) = &library else {
                let invoke = if record.abi == 2 {
                    Invoke::V2(not_loaded_v2)
                } else {
                    Invoke::V1(not_loaded)
                };
                let dispose = record
                    .dispose
                    .as_ref()
                    .map(|_| not_loaded_dispose as Dispose);
                resolved.push((invoke, dispose));
                continue;
            };
            let symbol = |name: &str| {
                library.symbol(name).ok_or_else(|| {
                    format!(
                        "line {}: symbol {name} is not exported by {}",
                        record.line,
                        self.library.as_deref().unwrap_or(Path::new("")).display()
                    )
                })
            };
            let address = symbol(&record.invoke)?;
            // SAFETY: the trusted SilicTS build generated this symbol with the
            // C signature its ABI column names; code and data pointers share a
            // representation on every supported desktop host.
            let invoke = unsafe {
                if record.abi == 2 {
                    Invoke::V2(std::mem::transmute::<
                        *mut c_void,
                        unsafe extern "C" fn(*mut CallV2) -> i32,
                    >(address))
                } else {
                    Invoke::V1(std::mem::transmute::<
                        *mut c_void,
                        unsafe extern "C" fn(*mut Call) -> i32,
                    >(address))
                }
            };
            let dispose = match &record.dispose {
                // SAFETY: as above; the generated dispose takes the state pointer.
                Some(name) => {
                    Some(unsafe { std::mem::transmute::<*mut c_void, Dispose>(symbol(name)?) })
                }
                None => None,
            };
            resolved.push((invoke, dispose));
        }
        // The library handle is intentionally leaked: descriptors and any state
        // it hands out must stay valid until the process exits.
        let loaded = library.is_some();
        let mut libraries: HashMap<String, &'static str> = HashMap::new();
        let mut bindings = Vec::with_capacity(self.records.len());
        for (record, (invoke, dispose)) in self.records.into_iter().zip(resolved) {
            let library = *libraries
                .entry(record.library)
                .or_insert_with_key(|id| &*Box::leak(id.clone().into_boxed_str()));
            bindings.push(Binding {
                name: Box::leak(record.id.into_boxed_str()),
                version: record.version,
                library,
                parameters: Box::leak(record.parameters.into_boxed_slice()),
                result: record.result,
                invoke,
                dispose,
            });
        }
        Ok(HostNatives {
            bindings: Box::leak(bindings.into_boxed_slice()),
            loaded,
        })
    }
}

#[cfg(windows)]
mod platform {
    use std::ffi::{c_void, CString};
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;

    const LOAD_WITH_ALTERED_SEARCH_PATH: u32 = 0x0000_0008;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn LoadLibraryExW(name: *const u16, file: *mut c_void, flags: u32) -> *mut c_void;
        fn GetProcAddress(module: *mut c_void, name: *const u8) -> *mut c_void;
        fn GetLastError() -> u32;
    }

    /// A loaded module. It has no destructor: modules are never unloaded.
    pub struct Library(*mut c_void);

    impl Library {
        pub fn open(path: &Path) -> Result<Self, String> {
            let wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
            if wide[..wide.len() - 1].contains(&0) {
                return Err("the library path contains NUL".into());
            }
            // SAFETY: `wide` is a NUL-terminated absolute path. The altered
            // search path resolves the library's own dependencies (such as the
            // C++ runtime) next to it first. Loading runs trusted build output.
            let module = unsafe {
                LoadLibraryExW(
                    wide.as_ptr(),
                    std::ptr::null_mut(),
                    LOAD_WITH_ALTERED_SEARCH_PATH,
                )
            };
            if module.is_null() {
                // SAFETY: reads this thread's error from the failed call above.
                let code = unsafe { GetLastError() };
                return Err(format!(
                    "cannot load native library {}: {}",
                    path.display(),
                    std::io::Error::from_raw_os_error(code as i32)
                ));
            }
            Ok(Self(module))
        }

        pub fn symbol(&self, name: &str) -> Option<*mut c_void> {
            let name = CString::new(name).ok()?;
            // SAFETY: the module stays loaded; `name` is NUL-terminated.
            let address = unsafe { GetProcAddress(self.0, name.as_ptr().cast()) };
            (!address.is_null()).then_some(address)
        }
    }
}

#[cfg(unix)]
mod platform {
    use std::ffi::{c_char, c_int, c_void, CStr, CString};
    use std::os::unix::ffi::OsStrExt;
    use std::path::Path;

    const RTLD_NOW: c_int = 2;
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    const RTLD_LOCAL: c_int = 4;
    #[cfg(not(any(target_os = "macos", target_os = "ios")))]
    const RTLD_LOCAL: c_int = 0;

    #[cfg_attr(all(target_os = "linux", target_env = "gnu"), link(name = "dl"))]
    unsafe extern "C" {
        fn dlopen(path: *const c_char, flags: c_int) -> *mut c_void;
        fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
        fn dlerror() -> *mut c_char;
    }

    fn last_error() -> String {
        // SAFETY: dlerror returns null or a NUL-terminated thread-local message.
        let message = unsafe { dlerror() };
        if message.is_null() {
            "unknown dynamic loader error".into()
        } else {
            // SAFETY: checked non-null above; copied before any other dl call.
            unsafe { CStr::from_ptr(message) }
                .to_string_lossy()
                .into_owned()
        }
    }

    /// A loaded module. It has no destructor: modules are never unloaded.
    pub struct Library(*mut c_void);

    impl Library {
        pub fn open(path: &Path) -> Result<Self, String> {
            let name = CString::new(path.as_os_str().as_bytes())
                .map_err(|_| "the library path contains NUL".to_string())?;
            // SAFETY: `name` is a NUL-terminated absolute path; loading runs
            // trusted build output with all symbols bound immediately.
            let handle = unsafe { dlopen(name.as_ptr(), RTLD_NOW | RTLD_LOCAL) };
            if handle.is_null() {
                return Err(format!(
                    "cannot load native library {}: {}",
                    path.display(),
                    last_error()
                ));
            }
            Ok(Self(handle))
        }

        pub fn symbol(&self, name: &str) -> Option<*mut c_void> {
            let name = CString::new(name).ok()?;
            // SAFETY: the handle stays loaded; `name` is NUL-terminated.
            let address = unsafe { dlsym(self.0, name.as_ptr()) };
            (!address.is_null()).then_some(address)
        }
    }
}

#[cfg(not(any(windows, unix)))]
mod platform {
    use std::ffi::c_void;
    use std::path::Path;

    pub struct Library;

    impl Library {
        pub fn open(_: &Path) -> Result<Self, String> {
            Err("this host cannot load native libraries".into())
        }

        pub fn symbol(&self, _: &str) -> Option<*mut c_void> {
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    const LIBRARY: &str = "C:\\natives\\silicts-native.dll";
    #[cfg(not(windows))]
    const LIBRARY: &str = "/natives/libsilicts-native.so";

    fn binding(id: &str, fields: &str) -> String {
        format!("{id}\t{fields}")
    }

    fn file(lines: &[String]) -> String {
        let mut text = String::from(HEADER);
        for line in lines {
            text.push('\n');
            text.push_str(line);
        }
        text.push('\n');
        text
    }

    fn error(lines: &[String]) -> String {
        parse(&file(lines)).unwrap_err()
    }

    fn library() -> String {
        format!("library\t{LIBRARY}")
    }

    fn add() -> String {
        binding(
            "demo.add",
            "1\tdemo-lib\tnumber,number\tnumber\t1\tuvm_library_demo_lib_add\t-",
        )
    }

    #[test]
    fn parses_a_library_registry() {
        let registry = parse(&file(&[
            library(),
            add(),
            binding(
                "demo.mix",
                "2\tdemo-lib\tu8,i64,f32,buffer,string,boolean\tu64\t2\tuvm_library_demo_lib_mix\t-",
            ),
            binding("demo.reset", "1\tdemo-lib\t\tvoid\t2\tuvm_library_demo_lib_reset\t-"),
            binding(
                "counter/value",
                "65535\tcounter\t\tnumber\t1\tuvm_library_counter_value\tuvm_library_counter_dispose",
            ),
        ]))
        .unwrap();
        assert_eq!(registry.library.as_deref(), Some(Path::new(LIBRARY)));
        assert_eq!(registry.records.len(), 4);
        let mix = &registry.records[1];
        assert_eq!(mix.line, 4);
        assert_eq!(mix.version, 2);
        assert_eq!(mix.abi, 2);
        assert_eq!(
            mix.parameters,
            [
                Type::Primitive(1),
                Type::Primitive(8),
                Type::Primitive(9),
                Type::Buffer,
                Type::String,
                Type::Boolean
            ]
        );
        assert_eq!(mix.result, Type::Primitive(7));
        assert!(registry.records[2].parameters.is_empty());
        assert_eq!(registry.records[2].result, Type::Void);
        assert_eq!(registry.records[3].version, 65535);
        assert_eq!(
            registry.records[3].dispose.as_deref(),
            Some("uvm_library_counter_dispose")
        );
        // The final newline is optional; an empty registry is valid.
        assert!(parse(HEADER).unwrap().records.is_empty());
        assert!(parse(&format!("{HEADER}\n")).unwrap().library.is_none());
    }

    #[test]
    fn metadata_only_registries_fail_every_call_with_a_static_message() {
        let natives = parse(&file(&[
            add(),
            binding(
                "demo.exact",
                "1\tdemo-two\ti32\ti32\t2\tuvm_library_demo_two_exact\tuvm_library_demo_two_dispose",
            ),
        ]))
        .and_then(Registry::materialize)
        .unwrap();
        assert!(!natives.loaded);
        assert_eq!(natives.bindings.len(), 2);
        assert_eq!(natives.bindings[0].name, "demo.add");
        assert_eq!(natives.bindings[0].library, "demo-lib");
        assert_eq!(
            natives.bindings[0].parameters,
            &[Type::Number, Type::Number]
        );
        assert!(natives.bindings[0].dispose.is_none());
        assert!(natives.bindings[1].dispose.is_some());
        let message = |error: *const u8, len: usize| {
            std::str::from_utf8(unsafe { std::slice::from_raw_parts(error, len) })
                .unwrap()
                .to_owned()
        };
        let Invoke::V1(invoke) = natives.bindings[0].invoke else {
            panic!("ABI 1 descriptors use the V1 call record");
        };
        let mut state = std::ptr::null_mut();
        let mut call = Call {
            abi_version: 1,
            arguments: std::ptr::null(),
            argument_count: 0,
            result: Default::default(),
            state: &mut state,
            error: std::ptr::null(),
            error_len: 0,
        };
        assert_eq!(unsafe { invoke(&mut call) }, 2);
        assert_eq!(message(call.error, call.error_len), NOT_LOADED);
        let Invoke::V2(invoke) = natives.bindings[1].invoke else {
            panic!("ABI 2 descriptors use the V2 call record");
        };
        let mut call = CallV2 {
            abi_version: 2,
            arguments: std::ptr::null(),
            argument_count: 0,
            result: Default::default(),
            state: &mut state,
            error: std::ptr::null(),
            error_len: 0,
        };
        assert_eq!(unsafe { invoke(&mut call) }, 2);
        assert_eq!(message(call.error, call.error_len), NOT_LOADED);
        assert!(state.is_null());
    }

    #[test]
    fn malformed_structure_names_the_line() {
        let cases: Vec<(String, &str)> = vec![
            (String::new(), "line 1"),
            ("uvm-host-natives-v2\n".into(), "line 1"),
            (format!("{HEADER}\r\n"), "line 1"),
            (format!("{HEADER}\n\n"), "line 2: empty"),
            (format!("{HEADER}\n{}\n\n{}\n", add(), add()), "line 3: empty"),
            (format!("{HEADER}\n{}\r\n", add()), "line 2: carriage return"),
            (format!("{HEADER}\n{}\n{}\n", add(), library()), "line 3: at most one"),
            (format!("{HEADER}\n{}\n{}\n", library(), library()), "line 3: at most one"),
            (format!("{HEADER}\nlibrary\n"), "line 2: a library line"),
            (format!("{HEADER}\nlibrary\t{LIBRARY}\textra\n"), "line 2: a library line"),
            (format!("{HEADER}\nlibrary\tnatives/silicts-native.dll\n"), "line 2: the library path"),
            (format!("{HEADER}\nlibrary\t\n"), "line 2: the library path"),
            (format!("{HEADER}\n# comment\n"), "line 2: a binding line"),
            (
                format!("{HEADER}\ndemo.add\t1\tdemo-lib\tnumber\tnumber\t1\tuvm_library_demo_lib_add\n"),
                "line 2: a binding line has exactly 8",
            ),
            (format!("{HEADER}\n{}\t-\n", add()), "line 2: a binding line has exactly 8"),
        ];
        for (text, expected) in cases {
            let error = parse(&text).unwrap_err();
            assert!(error.starts_with(expected), "{text:?}: {error}");
        }
    }

    #[test]
    fn malformed_fields_name_the_line() {
        let field = |fields: &str| binding("demo.f", fields);
        let symbol = "uvm_library_demo_f";
        let cases = [
            (
                binding("", &format!("1\tdemo\t\tvoid\t1\t{symbol}\t-")),
                "invalid binding name",
            ),
            (
                binding("demo f", &format!("1\tdemo\t\tvoid\t1\t{symbol}\t-")),
                "invalid binding name",
            ),
            (
                binding(
                    &"a".repeat(129),
                    &format!("1\tdemo\t\tvoid\t1\t{symbol}\t-"),
                ),
                "invalid binding name",
            ),
            (
                binding("uvm.gpio.read", &format!("1\tdemo\t\tvoid\t1\t{symbol}\t-")),
                "reserved",
            ),
            (
                binding(
                    "silicts.thread.spawn",
                    &format!("1\tdemo\t\tvoid\t1\t{symbol}\t-"),
                ),
                "reserved",
            ),
            (
                binding(
                    "silicts.ui.bindEvent",
                    &format!("1\tdemo\t\tvoid\t1\t{symbol}\t-"),
                ),
                "reserved",
            ),
            (
                field(&format!("0\tdemo\t\tvoid\t1\t{symbol}\t-")),
                "binding version",
            ),
            (
                field(&format!("65536\tdemo\t\tvoid\t1\t{symbol}\t-")),
                "binding version",
            ),
            (
                field(&format!("+1\tdemo\t\tvoid\t1\t{symbol}\t-")),
                "binding version",
            ),
            (
                field(&format!("01\tdemo\t\tvoid\t1\t{symbol}\t-")),
                "binding version",
            ),
            (
                field(&format!("\tdemo\t\tvoid\t1\t{symbol}\t-")),
                "binding version",
            ),
            (
                field("1\tDemo\t\tvoid\t1\tuvm_library_Demo_f\t-"),
                "invalid library id",
            ),
            (
                field("1\t-demo\t\tvoid\t1\tuvm_library__demo_f\t-"),
                "invalid library id",
            ),
            (
                field("1\tdemo.lib\t\tvoid\t1\tuvm_library_demo.lib_f\t-"),
                "invalid library id",
            ),
            (
                field(&format!(
                    "1\t{}\t\tvoid\t1\tuvm_library_{}_f\t-",
                    "a".repeat(65),
                    "a".repeat(65)
                )),
                "invalid library id",
            ),
            (
                field(&format!("1\tdemo\tvoid\tvoid\t1\t{symbol}\t-")),
                "unsupported parameter type \"void\"",
            ),
            (
                field(&format!("1\tdemo\tnumber,,number\tvoid\t1\t{symbol}\t-")),
                "unsupported parameter type \"\"",
            ),
            (
                field(&format!("1\tdemo\thandle\tvoid\t1\t{symbol}\t-")),
                "unsupported parameter type",
            ),
            (
                field(&format!("1\tdemo\tNumber\tvoid\t1\t{symbol}\t-")),
                "unsupported parameter type",
            ),
            (
                field(&format!(
                    "1\tdemo\t{}\tvoid\t2\t{symbol}\t-",
                    vec!["u8"; 33].join(",")
                )),
                "at most 32",
            ),
            (
                field(&format!("1\tdemo\t\tdata\t1\t{symbol}\t-")),
                "unsupported result type",
            ),
            (
                field(&format!("1\tdemo\t\t\t1\t{symbol}\t-")),
                "unsupported result type",
            ),
            (
                field(&format!("1\tdemo\t\tvoid\t3\t{symbol}\t-")),
                "native ABI",
            ),
            (
                field(&format!("1\tdemo\t\tvoid\t\t{symbol}\t-")),
                "native ABI",
            ),
            (
                field(&format!("1\tdemo\tu8\tvoid\t1\t{symbol}\t-")),
                "exact primitive types require native ABI 2",
            ),
            (
                field(&format!("1\tdemo\t\tf64\t1\t{symbol}\t-")),
                "exact primitive types require native ABI 2",
            ),
            (
                field("1\tdemo\t\tvoid\t1\tuvm_library_other_f\t-"),
                "invoke symbol",
            ),
            (
                field("1\tdemo-lib\t\tvoid\t1\tuvm_library_demo-lib_f\t-"),
                "invoke symbol",
            ),
            (
                field("1\tdemo\t\tvoid\t1\tuvm_library_demo_\t-"),
                "invoke symbol",
            ),
            (
                field("1\tdemo\t\tvoid\t1\tuvm_library_demo_9f\t-"),
                "invoke symbol",
            ),
            (
                field(&format!(
                    "1\tdemo\t\tvoid\t1\tuvm_library_demo_{}\t-",
                    "f".repeat(240)
                )),
                "invoke symbol",
            ),
            (
                field(&format!("1\tdemo\t\tvoid\t1\t{symbol}\t")),
                "dispose symbol",
            ),
            (
                field(&format!("1\tdemo\t\tvoid\t1\t{symbol}\tdispose")),
                "dispose symbol",
            ),
            (
                field(&format!(
                    "1\tdemo\t\tvoid\t1\t{symbol}\tuvm_library_other_dispose"
                )),
                "dispose symbol",
            ),
        ];
        for (line, expected) in cases {
            let error = error(&[add(), line.clone()]);
            assert!(error.starts_with("line 3: "), "{line:?}: {error}");
            assert!(error.contains(expected), "{line:?}: {error}");
        }
    }

    #[test]
    fn registry_wide_rules_are_checked() {
        // Duplicate name and version; a new version of the same name is allowed.
        assert!(error(&[add(), add()]).starts_with("line 3: duplicate binding demo.add version 1"));
        let v2 = binding(
            "demo.add",
            "2\tdemo-lib\tnumber,number\tnumber\t1\tuvm_library_demo_lib_add\t-",
        );
        assert_eq!(parse(&file(&[add(), v2])).unwrap().records.len(), 2);
        // One dispose symbol per library, including "no dispose".
        let disposed = |id: &str, dispose: &str| {
            binding(
                id,
                &format!("1\tcounter\t\tnumber\t1\tuvm_library_counter_value\t{dispose}"),
            )
        };
        for (first, second) in [
            ("uvm_library_counter_dispose", "-"),
            ("-", "uvm_library_counter_dispose"),
            (
                "uvm_library_counter_dispose",
                "uvm_library_counter_dispose_",
            ),
        ] {
            let error = error(&[disposed("counter.a", first), disposed("counter.b", second)]);
            assert!(
                error.starts_with("line 3: library counter must use one dispose symbol; line 2"),
                "{error}"
            );
        }
        assert!(parse(&file(&[
            disposed("counter.a", "uvm_library_counter_dispose"),
            disposed("counter.b", "uvm_library_counter_dispose"),
            add(),
        ]))
        .is_ok());
        // A dispose function must not be one of the library's call entries.
        let message = error(&[disposed("counter.a", "uvm_library_counter_value")]);
        assert!(
            message.starts_with(
                "line 2: dispose symbol uvm_library_counter_value is also an invoke symbol"
            ),
            "{message}"
        );
        // At most 256 bindings.
        let many: Vec<String> = (1..=MAX_BINDINGS)
            .map(|version| {
                binding(
                    "demo.v",
                    &format!("{version}\tdemo\t\tvoid\t1\tuvm_library_demo_v\t-"),
                )
            })
            .collect();
        assert_eq!(parse(&file(&many)).unwrap().records.len(), MAX_BINDINGS);
        let mut too_many = many;
        too_many.insert(0, library());
        too_many.push(binding(
            "demo.w",
            "1\tdemo\t\tvoid\t1\tuvm_library_demo_w\t-",
        ));
        assert!(error(&too_many).starts_with("line 259: the registry exceeds 256 bindings"));
    }

    fn temporary(name: &str, text: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "silicts-native-registry-{}-{name}.tsv",
            std::process::id()
        ));
        std::fs::write(&path, text).unwrap();
        path
    }

    #[test]
    fn loads_are_cached_per_canonical_path() {
        let path = temporary("cache", &file(&[add()]));
        let first = load(&path).unwrap();
        // Later edits do not replace descriptors the runtime may still hold.
        std::fs::write(&path, format!("{HEADER}\n")).unwrap();
        let second = load(&path).unwrap();
        assert!(std::ptr::eq(first.bindings, second.bindings));
        assert!(!second.loaded);
        let _ = std::fs::remove_file(&path);
        let error = load(&path).unwrap_err();
        assert!(error.starts_with("native registry "), "{error}");
        let path = temporary("invalid", "uvm-host-natives-v1\nlibrary\n");
        let error = load(&path).unwrap_err();
        assert!(error.contains(": line 2: a library line"), "{error}");
        let _ = std::fs::remove_file(&path);
        let path = temporary("binary", "");
        std::fs::write(&path, b"uvm-host-natives-v1\n\xff\n").unwrap();
        assert!(load(&path).unwrap_err().contains("must be UTF-8"));
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn missing_libraries_and_symbols_are_reported() {
        let missing = std::env::temp_dir().join(format!(
            "silicts-missing-{}-{LIBRARY_FILE_NAME}",
            std::process::id()
        ));
        let path = temporary(
            "missing",
            &format!("{HEADER}\nlibrary\t{}\n{}\n", missing.display(), add()),
        );
        let error = load(&path).unwrap_err();
        assert!(
            error.contains(": line 2: cannot inspect native library"),
            "{error}"
        );
        let _ = std::fs::remove_file(&path);
    }

    #[cfg(windows)]
    #[test]
    fn windows_modules_resolve_exports_and_report_missing_symbols() {
        let system = std::env::var_os("SystemRoot").expect("SystemRoot");
        let kernel32 = PathBuf::from(system).join("System32").join("kernel32.dll");
        let library = platform::Library::open(&kernel32).unwrap();
        assert!(library.symbol("GetTickCount").is_some());
        assert!(library.symbol("uvm_library_demo_lib_add").is_none());
        assert!(library.symbol("bad\0name").is_none());
        let path = temporary(
            "symbols",
            &format!("{HEADER}\nlibrary\t{}\n{}\n", kernel32.display(), add()),
        );
        let error = load(&path).unwrap_err();
        assert!(
            error.contains(": line 3: symbol uvm_library_demo_lib_add is not exported by"),
            "{error}"
        );
        let _ = std::fs::remove_file(&path);
        let error = platform::Library::open(&std::env::temp_dir().join("silicts-none.dll"))
            .err()
            .unwrap();
        assert!(error.starts_with("cannot load native library"), "{error}");
    }
}
