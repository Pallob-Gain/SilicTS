// SilicTS fixed firmware registration boundary tests. Project license not selected.
use std::fs;
use std::path::PathBuf;
use std::process::{Command, Output};
use std::sync::atomic::{AtomicUsize, Ordering};
use uvm_aot::{emit_fixed_registration_with_registries, ir::Program};
use uvm_runtime::Package;

static NEXT: AtomicUsize = AtomicUsize::new(0);

struct Fixture {
    directory: PathBuf,
    input: PathBuf,
}
impl Fixture {
    fn new(bytes: &[u8]) -> Self {
        let directory = std::env::temp_dir().join(format!(
            "silicts-fixed-aot-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed),
        ));
        fs::create_dir(&directory).unwrap();
        let input = directory.join("application.uvm");
        fs::write(&input, bytes).unwrap();
        Self { directory, input }
    }
    fn run(&self, args: &[&str]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_uvm-aot"))
            .arg(&self.input)
            .args(args)
            .current_dir(&self.directory)
            .output()
            .unwrap()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        assert_eq!(
            self.directory.parent(),
            Some(std::env::temp_dir().as_path())
        );
        fs::remove_dir_all(&self.directory).unwrap();
    }
}

fn crc32(bytes: &[u8]) -> u32 {
    let mut value = u32::MAX;
    for byte in bytes {
        value ^= u32::from(*byte);
        for _ in 0..8 {
            value = (value >> 1) ^ (0xedb88320 & 0u32.wrapping_sub(value & 1));
        }
    }
    !value
}

// Independent minimal UVM2 encoder: a valid headless startup with optional GPIO.
fn package(pin: Option<u16>) -> Vec<u8> {
    fn u16(out: &mut Vec<u8>, value: u16) {
        out.extend_from_slice(&value.to_le_bytes());
    }
    fn u32(out: &mut Vec<u8>, value: u32) {
        out.extend_from_slice(&value.to_le_bytes());
    }
    fn text(out: &mut Vec<u8>, value: &str) {
        u32(out, value.len() as u32);
        out.extend_from_slice(value.as_bytes());
    }
    let mut payload = Vec::new();
    u16(&mut payload, 2);
    payload.push(0);
    payload.push(3);
    text(&mut payload, "startup");
    u16(&mut payload, 0); // states
    u16(&mut payload, 1); // functions
    u16(&mut payload, 1);
    u16(&mut payload, 1);
    u32(&mut payload, 2);
    for opcode in [0, 16] {
        payload.push(opcode);
        payload.push(0);
        u16(&mut payload, 0);
        u32(&mut payload, 0);
    }
    for _ in 0..3 {
        u16(&mut payload, 0);
    } // widgets, bindings, events
    u16(&mut payload, 0); // startup function
    text(&mut payload, "uvm-esp32s3-reference");
    text(&mut payload, "esp32s3");
    text(&mut payload, "1");
    u16(&mut payload, 0); // buses
    u16(&mut payload, u16::from(pin.is_some()));
    if let Some(pin) = pin {
        u16(&mut payload, pin);
        payload.extend_from_slice(&[1, 0, 0]);
    }
    payload.push(0); // display
    let mut output = b"UVM2".to_vec();
    u16(&mut output, 2);
    u16(&mut output, 2);
    u32(&mut output, payload.len() as u32);
    u32(&mut output, crc32(&payload));
    output.extend_from_slice(&payload);
    output
}

#[test]
fn fixed_registration_is_explicit_and_preserves_llvm() {
    let bytes = package(Some(7));
    Package::from_bytes(&bytes).unwrap();
    let fixture = Fixture::new(&bytes);
    let checked = fixture.run(&[
        "--emit-llvm",
        "checked.ll",
        "--emit-registration",
        "checked.rs",
        "--target-triple",
        "xtensa-esp-elf",
    ]);
    assert!(
        checked.status.success(),
        "{}",
        String::from_utf8_lossy(&checked.stderr)
    );
    let fixed = fixture.run(&[
        "--emit-llvm",
        "fixed.ll",
        "--emit-registration",
        "fixed.rs",
        "--target-triple",
        "xtensa-esp-elf",
        "--fixed-firmware",
    ]);
    assert!(
        fixed.status.success(),
        "{}",
        String::from_utf8_lossy(&fixed.stderr)
    );
    assert_eq!(
        fs::read(fixture.directory.join("checked.ll")).unwrap(),
        fs::read(fixture.directory.join("fixed.ll")).unwrap()
    );
    let checked = fs::read_to_string(fixture.directory.join("checked.rs")).unwrap();
    assert!(checked.contains("Package::from_reader("));
    assert!(!checked.contains("from_fixed_aot_execution"));
    let fixed = fs::read_to_string(fixture.directory.join("fixed.rs")).unwrap();
    assert!(fixed.contains(&format!(
        "from_fixed_aot_execution_with_registries(bytes, {}usize, {}u32, &FIXED_EXECUTION, &[], &[])",
        bytes.len(),
        crc32(&bytes)
    )));
    assert!(!fixed.contains("Package::from_reader"));
    assert!(fixed.contains("not authentication"));
    // The identity includes the header, not just the package payload CRC field.
    assert_ne!(
        crc32(&bytes),
        u32::from_le_bytes(bytes[12..16].try_into().unwrap())
    );
}

#[test]
fn fixed_registration_rejects_host_and_incomplete_or_duplicate_options() {
    let fixture = Fixture::new(&package(None));
    for args in [
        vec!["--describe", "--fixed-firmware"],
        vec!["--emit-llvm", "bad.ll", "--fixed-firmware"],
        vec![
            "--emit-llvm",
            "bad.ll",
            "--emit-registration",
            "bad.rs",
            "--emit-host",
            "host.rs",
            "--fixed-firmware",
        ],
        vec![
            "--emit-llvm",
            "bad.ll",
            "--emit-registration",
            "bad.rs",
            "--fixed-firmware",
            "--fixed-firmware",
        ],
    ] {
        let result = fixture.run(&args);
        assert!(!result.status.success());
        assert!(String::from_utf8_lossy(&result.stderr).contains("--fixed-firmware"));
        assert!(!fixture.directory.join("bad.ll").exists());
        assert!(!fixture.directory.join("bad.rs").exists());
    }
}

#[test]
fn fixed_registration_still_fully_validates_crc_and_hardware_on_the_host() {
    let mut corrupted = package(None);
    corrupted[12] ^= 1;
    for (bytes, expected) in [(corrupted, "checksum"), (package(Some(63)), "GPIO")] {
        let fixture = Fixture::new(&bytes);
        let result = fixture.run(&[
            "--emit-llvm",
            "bad.ll",
            "--emit-registration",
            "bad.rs",
            "--fixed-firmware",
        ]);
        assert!(!result.status.success());
        let error = String::from_utf8_lossy(&result.stderr);
        assert!(error.contains(expected), "{error}");
        assert!(!fixture.directory.join("bad.ll").exists());
        assert!(!fixture.directory.join("bad.rs").exists());
    }
}

#[test]
fn fixed_text_emitter_keeps_registry_arguments_and_checks_ir_and_length() {
    let bytes = package(None);
    let package = Package::from_bytes(&bytes).unwrap();
    let mut program = Program::from_package(&package).unwrap();
    let path = std::path::Path::new("application.uvm");
    let source = emit_fixed_registration_with_registries(
        &program,
        path,
        Some(std::path::Path::new("sync.rs")),
        Some(std::path::Path::new("async.rs")),
        bytes.len(),
        crc32(&bytes),
    )
    .unwrap();
    assert!(source.contains("native_bindings::BINDINGS, native_async_bindings::BINDINGS"));
    assert!(emit_fixed_registration_with_registries(&program, path, None, None, 0, 0).is_err());
    program.functions[0].blocks.clear();
    assert!(emit_fixed_registration_with_registries(
        &program,
        path,
        None,
        None,
        bytes.len(),
        crc32(&bytes)
    )
    .is_err());
}

#[test]
fn fixed_registration_emits_sparse_innermost_exception_ranges() {
    use uvm_runtime::aot::{self, Handler, Instruction};
    let mut function = Package::from_bytes(&package(None))
        .unwrap()
        .aot_ir()
        .functions
        .remove(0);
    function.registers = 3;
    function.code = vec![
        Instruction {
            opcode: 16,
            a: 0,
            b: 0,
            c: 0
        };
        20
    ];
    function.handlers = vec![
        Handler {
            start: 2,
            end: 10,
            catch_pc: 12,
            register: 0,
        },
        Handler {
            start: 4,
            end: 7,
            catch_pc: 9,
            register: 1,
        },
        Handler {
            start: 14,
            end: 18,
            catch_pc: 19,
            register: 2,
        },
    ];
    function.handler_at = (0..20)
        .map(|pc| match pc {
            4..=6 => Some(1),
            2..=9 => Some(0),
            14..=17 => Some(2),
            _ => None,
        })
        .collect();
    let program = Program::lower(aot::Program {
        abi_version: aot::ABI_VERSION,
        fingerprint: 123,
        constants: vec![aot::Constant::Null],
        functions: vec![function],
    })
    .unwrap();
    let text = emit_fixed_registration_with_registries(
        &program,
        std::path::Path::new("fixture.uvm"),
        None,
        None,
        1000,
        1234,
    )
    .unwrap();
    for segment in [
        "start: 2, end: 4, handler: 0",
        "start: 4, end: 7, handler: 1",
        "start: 7, end: 10, handler: 0",
        "start: 14, end: 18, handler: 2",
    ] {
        assert!(text.contains(segment), "missing {segment}");
    }
    assert_eq!(text.matches("FixedCatch {").count(), 4);
    let empty = Program::from_package(&Package::from_bytes(&package(None)).unwrap()).unwrap();
    let text = emit_fixed_registration_with_registries(
        &empty,
        std::path::Path::new("empty.uvm"),
        None,
        None,
        1000,
        1234,
    )
    .unwrap();
    assert_eq!(text.matches("FixedCatch {").count(), 0);
}
