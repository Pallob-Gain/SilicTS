// SilicTS fixed firmware registration boundary tests. Project license not selected.
use std::fs;
use std::path::PathBuf;
use std::process::{Command, Output};
use std::sync::atomic::{AtomicUsize, Ordering};
use uvm_aot::{emit_fixed_llvm, emit_fixed_registration_with_registries, emit_llvm, ir::Program};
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

// Independent minimal UVM40 encoder: a valid headless startup with optional GPIO.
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
    // Empty UARTs, handlers, assets, images, extra bindings, progress,
    // UART callbacks, callables and native imports.
    payload.extend_from_slice(&[0; 9 * 2]);
    payload.extend_from_slice(&[1, 0, 0, 0]); // startup is synchronous
    payload.extend_from_slice(&[0; 4]); // peripherals, interrupts
    payload.extend_from_slice(&[1, 0, 0, 255]); // startup has no thread entry
    payload.extend_from_slice(&[0; 2]); // resources
    payload.extend_from_slice(&[0, 0]); // touch, display orientation
    payload.extend_from_slice(&[0; 2]); // native widgets
    payload.push(0); // touch calibration
    payload.extend_from_slice(&[0; 2]); // drives
    // This frozen board allows GPIO 7 only. Mutating the requested GPIO
    // above does not change policy and the package still has a valid CRC.
    payload.push(1);
    text(&mut payload, &"a".repeat(64));
    u16(&mut payload, 1);
    payload.extend_from_slice(&[7, 3, 0, 1]); // pin, input/output, available
    payload.extend_from_slice(&[2, 2, 3, 2, 0, 1, 3, 0, 1, 2]); // SPI/I2C/UART
    payload.push(1);
    u16(&mut payload, 240);
    payload.extend_from_slice(&[16, 0]); // flash MiB, no UART console
    u16(&mut payload, u16::MAX); // no backlight
    payload.extend_from_slice(&[0, 4, 4, 2, 4, 0]); // ADC pins, capacities, drivers
    payload.extend_from_slice(&[0; 3]); // fonts, audio
    payload.extend_from_slice(&[1, 1, 0, 0, 1, 0, 1, 0, 4, 0]); // typed, r0 = null
    payload.extend_from_slice(&[0, 4, 0, 0]); // startup signature and effects
    let mut output = b"UVMe".to_vec();
    u16(&mut output, 40);
    u16(&mut output, 40);
    u32(&mut output, payload.len() as u32);
    u32(&mut output, crc32(&payload));
    output.extend_from_slice(&payload);
    output
}

fn derived_image(bytes: &[u8]) -> Vec<u8> {
    Package::from_bytes_with_fixed_image(bytes.to_vec(), &[], &[])
        .unwrap()
        .1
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
    // Checked builds keep budget dispatch; fixed firmware links fast-only code
    // and its registration declares it, so explicit budgets are rejected.
    let program = Program::from_package(&Package::from_bytes(&bytes).unwrap()).unwrap();
    let checked_llvm = fs::read_to_string(fixture.directory.join("checked.ll")).unwrap();
    let fixed_llvm = fs::read_to_string(fixture.directory.join("fixed.ll")).unwrap();
    assert_eq!(checked_llvm, emit_llvm(&program, "xtensa-esp-elf").unwrap());
    assert_eq!(
        fixed_llvm,
        emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap()
    );
    assert!(checked_llvm.contains("call i32 @uvm_aot_fast_enabled(ptr %ctx)"));
    assert!(!fixed_llvm.contains("uvm_aot_fast_enabled"));
    assert!(!fixed_llvm.contains("call i32 @uvm_aot_tick("));
    let checked = fs::read_to_string(fixture.directory.join("checked.rs")).unwrap();
    assert!(!checked.contains(".fast_only()"));
    assert!(checked.contains("Package::from_reader("));
    assert!(!checked.contains("from_fixed_aot_execution"));
    assert!(checked.contains("const _: () = assert!(uvm_runtime::aot::TYPED_ABI_VERSION == "));
    assert!(!checked.contains("FIXED_EXECUTION"));
    let fixed = fs::read_to_string(fixture.directory.join("fixed.rs")).unwrap();
    assert!(fixed
        .contains("from_fixed_aot_with_constants(bytes, &FIXED_EXECUTION, &[], &[], &FIXED_CONSTANTS)"));
    assert!(!fixed.contains("Package::from_reader"));
    assert!(fixed.contains("property_kernels) }.with_typed_features(5)?.fast_only();"));
    assert!(fixed.contains("bootloader"));
    // Build-time constants are compared by the compiler, not on the device.
    assert!(fixed.contains(&format!(
        "const _: () = assert!(uvm_runtime::aot::FIXED_EXECUTION_VERSION == {},",
        uvm_runtime::aot::FIXED_EXECUTION_VERSION
    )));
    assert!(!fixed.contains("version:") && !fixed.contains("abi_version"));
    // The registration embeds the stripped image (default: next to it), never
    // the package; the image is exactly the derivation from the verified bytes.
    let image_path = fs::canonicalize(fixture.directory.join("fixed.fixed")).unwrap();
    assert!(fixed.contains(&format!(
        "uvm_runtime::aot::FixedImage(*include_bytes!({:?}));",
        image_path.to_str().unwrap()
    )));
    assert!(fixed.contains("let bytes: &'static [u8] = FIXED_IMAGE;"));
    assert!(!fixed.contains("application.uvm"));
    let image = fs::read(&image_path).unwrap();
    assert_eq!(image, derived_image(&bytes));
    // rustc ties the linked file to this registration: same length and header,
    // including the source package CRC32. Nothing of it reaches the device.
    assert!(fixed.contains(&format!("let header: [u8; 16] = {:?};", &image[..16])));
    assert!(fixed.contains(&format!("assert!(FIXED_IMAGE.len() == {},", image.len())));
    assert!(fixed.contains("assert!(FIXED_IMAGE[at] == header[at],"));
    assert_eq!(&image[..4], b"SFXI");
    // Two instructions, the empty handler count and the typed suffix
    // disappear. The aligned "startup" string record adds 16 bytes.
    let policy = 98; // schema 1, board digest, one pin and controller limits
    assert!(!image.windows(64).any(|bytes| bytes == [b'a'; 64]));
    let omitted = 2 * 8 + 2 + 14 + policy;
    assert_eq!(image.len(), bytes.len() - omitted + 16);
    assert!(fixed.contains("uvm_fixed_image.literal(20)"));
    assert_eq!(&image[40..47], b"startup");
    assert_eq!(&image[12..16], &crc32(&bytes).to_le_bytes());
    assert!(!fixture.directory.join("checked.fixed").exists());
}

#[test]
fn default_machine_package_registers_fixed_firmware() {
    let fixture = Fixture::new(&package(None));
    let mut command = Command::new("node");
    command.current_dir(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(".."))
        .args(["--input-type=module", "-e", r#"
            import fs from 'node:fs';
            import {compileSource} from './compiler/index.mjs';
            fs.writeFileSync(process.argv[1], compileSource('console.log(2 + 3);',
                {target: 'uvm-esp32s3-reference'}));
        "#])
        .arg(&fixture.input);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let compiled = command.output().unwrap();
    assert!(compiled.status.success(), "{}", String::from_utf8_lossy(&compiled.stderr));
    let bytes = fs::read(&fixture.input).unwrap();
    let package = Package::from_bytes(&bytes).unwrap();
    let typed = Program::from_package(&package).unwrap();
    assert_eq!(u16::from_le_bytes([bytes[4], bytes[5]]), 40);
    assert!(package.aot_machine_numbers());
    assert_eq!(typed.abi_version, 10);
    let dual = uvm_aot::emit_registration(&typed, &fixture.input, None).unwrap();
    assert!(dual.contains(".with_typed_features(5)?;"));
    assert!(!dual.contains(".fast_only()"));
    let args = ["--emit-llvm", "app.ll", "--emit-registration", "app.rs", "--fixed-firmware"];
    let read = |file| fs::read_to_string(fixture.directory.join(file)).unwrap();
    let result = fixture.run(&args);
    assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
    assert!(read("app.rs").contains("TYPED_ABI_VERSION == 10"));
    assert!(!read("app.rs").contains("uvm_aot_lane_list_window"));
    assert!(!read("app.ll").contains("uvm_aot_lane_list_window"));
    assert!(read("app.rs").contains("static FIXED_CONSTANTS:"));
    assert!(read("app.rs").contains("Package::from_fixed_aot_with_constants("));
    assert!(read("app.rs").contains("CompiledProgram::new_with_fixed_kernels("));
    assert!(read("app.rs").contains("let functions: &'static [NativeFunction]"));
    assert!(!read("app.rs").contains("vec!["));
    assert!(read("app.rs").contains(".with_typed_features(5)?.fast_only();"));
    let fixed = read("app.ll");
    assert!(fixed.contains("AOT ABI 10,"));
    assert_eq!(fixed.matches("define i32 @uvm_aot_fn_").count(), typed.functions.len());
    for forbidden in ["_strict", "guard_fallback", "uvm_aot_try_get_", "uvm_aot_enter_strict"] {
        assert!(!fixed.contains(forbidden), "{forbidden}");
    }
    let image = fs::read(fixture.directory.join("app.fixed")).unwrap();
    assert_eq!(u16::from_le_bytes([image[4], image[5]]), 40);
    let mut wrong = image.clone();
    wrong[4..6].copy_from_slice(&38_u16.to_le_bytes());
    assert!(emit_fixed_registration_with_registries(&typed, &fixture.input, &wrong, None, None).is_err());
}

#[test]
fn fixed_shape_uses_firmware_dispatch_with_the_checked_host_loader() {
    let bytes = package(None);
    let fixture = Fixture::new(&bytes);
    let result = fixture.run(&[
        "--emit-llvm",
        "host.ll",
        "--emit-host",
        "host.rs",
        "--target-triple",
        "x86_64-unknown-linux-gnu",
        "--fixed-shape",
    ]);
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let program = Program::from_package(&Package::from_bytes(&bytes).unwrap()).unwrap();
    let ir = fs::read_to_string(fixture.directory.join("host.ll")).unwrap();
    assert_eq!(
        ir,
        emit_fixed_llvm(&program, "x86_64-unknown-linux-gnu").unwrap()
    );
    assert!(!ir.contains("uvm_aot_fast_enabled"));
    let host = fs::read_to_string(fixture.directory.join("host.rs")).unwrap();
    assert!(host.contains("headless::embedded_main(compiled_package)"));
    assert!(host.contains("Package::from_reader(std::io::Cursor::new(bytes))?"));
    assert!(host.contains(".fast_only()"));
    assert!(!host.contains("from_fixed_aot_execution"));
    assert!(!fixture.directory.join("host.fixed").exists());
}

#[test]
fn fixed_shape_rejects_ambiguous_outputs_and_corrupt_packages() {
    let fixture = Fixture::new(&package(None));
    for options in [
        vec!["--describe"],
        vec!["--emit-llvm", "bad.ll", "--fixed-shape"],
        vec!["--emit-llvm", "bad.ll", "--fixed-firmware"],
        vec!["--emit-llvm", "bad.ll", "--emit-registration", "bad.rs"],
        vec!["--emit-llvm", "bad.ll", "--emit-fixed-image", "bad.fixed"],
    ] {
        let mut args = vec!["--fixed-shape"];
        args.extend(options);
        let result = fixture.run(&args);
        assert!(!result.status.success());
        assert!(String::from_utf8_lossy(&result.stderr).contains("--fixed-shape"));
    }
    let mut corrupted = package(None);
    corrupted[12] ^= 1;
    fs::write(&fixture.input, corrupted).unwrap();
    let result = fixture.run(&[
        "--fixed-shape",
        "--emit-llvm",
        "bad.ll",
        "--emit-host",
        "bad.rs",
    ]);
    assert!(!result.status.success());
    assert!(String::from_utf8_lossy(&result.stderr).contains("checksum"));
    for name in ["bad.ll", "bad.rs", "bad.fixed"] {
        assert!(!fixture.directory.join(name).exists());
    }
}

#[test]
fn flash_lists_require_one_fixed_build() {
    let fixture = Fixture::new(&package(None));
    for options in [
        vec!["--describe"],
        vec!["--emit-llvm", "bad.ll"],
        vec!["--emit-llvm", "bad.ll", "--emit-host", "bad.rs"],
        vec!["--emit-llvm", "bad.ll", "--fixed-shape", "--flash-lists"],
    ] {
        let mut args = vec!["--flash-lists"];
        args.extend(options);
        let result = fixture.run(&args);
        assert!(!result.status.success());
        assert!(String::from_utf8_lossy(&result.stderr).contains("--flash-lists"));
        assert!(!fixture.directory.join("bad.ll").exists());
    }
    let result = fixture.run(&["--flash-lists", "--fixed-shape", "--emit-llvm", "good.ll"]);
    assert!(result.status.success());
}

#[test]
fn fixed_image_can_be_derived_alone_or_written_to_an_explicit_path() {
    let bytes = package(Some(7));
    let fixture = Fixture::new(&bytes);
    let alone = fixture.run(&["--emit-fixed-image", "alone.fixed"]);
    assert!(
        alone.status.success(),
        "{}",
        String::from_utf8_lossy(&alone.stderr)
    );
    assert!(alone.stdout.is_empty());
    assert_eq!(
        fs::read(fixture.directory.join("alone.fixed")).unwrap(),
        derived_image(&bytes)
    );
    let explicit = fixture.run(&[
        "--emit-llvm",
        "explicit.ll",
        "--emit-registration",
        "explicit.rs",
        "--fixed-firmware",
        "--emit-fixed-image",
        "image.bin",
    ]);
    assert!(
        explicit.status.success(),
        "{}",
        String::from_utf8_lossy(&explicit.stderr)
    );
    let registration = fs::read_to_string(fixture.directory.join("explicit.rs")).unwrap();
    let image_path = fs::canonicalize(fixture.directory.join("image.bin")).unwrap();
    assert!(registration.contains(&format!(
        "include_bytes!({:?})",
        image_path.to_str().unwrap()
    )));
    assert!(!fixture.directory.join("explicit.fixed").exists());
    assert_eq!(fs::read(image_path).unwrap(), derived_image(&bytes));
    // The image is a distinct output and never one of the inputs.
    for args in [
        vec!["--emit-fixed-image", "application.uvm"],
        vec![
            "--emit-fixed-image",
            "a.fixed",
            "--emit-fixed-image",
            "b.fixed",
        ],
        vec!["--emit-llvm", "same.ll", "--emit-fixed-image", "same.ll"],
    ] {
        let result = fixture.run(&args);
        assert!(!result.status.success());
        assert!(!fixture.directory.join("a.fixed").exists());
        assert!(!fixture.directory.join("same.ll").exists());
    }
    assert_eq!(fs::read(&fixture.input).unwrap(), bytes);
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
        assert!(!fixture.directory.join("bad.fixed").exists());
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
        assert!(!fixture.directory.join("bad.fixed").exists());
    }
}

#[test]
fn fixed_text_emitter_keeps_registry_arguments_and_checks_ir() {
    let bytes = package(None);
    let package = Package::from_bytes(&bytes).unwrap();
    let mut program = Program::from_package(&package).unwrap();
    let path = std::path::Path::new("application.fixed");
    let image = derived_image(&bytes);
    let source = emit_fixed_registration_with_registries(
        &program,
        path,
        &image,
        Some(std::path::Path::new("sync.rs")),
        Some(std::path::Path::new("async.rs")),
    )
    .unwrap();
    assert!(source.contains("native_bindings::BINDINGS, native_async_bindings::BINDINGS"));
    assert!(source.contains("include_bytes!(\"application.fixed\")"));
    // Only a stripped image (magic and consistent body length) is accepted.
    let mut package_header = image.clone();
    package_header[..4].copy_from_slice(&bytes[..4]);
    let mut length = image.clone();
    length[8] ^= 1;
    for bad in [&bytes[..], &image[..15], &package_header, &length] {
        assert!(emit_fixed_registration_with_registries(&program, path, bad, None, None).is_err());
    }
    program.functions[0].blocks.clear();
    assert!(emit_fixed_registration_with_registries(&program, path, &image, None, None).is_err());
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
    let image = derived_image(&package(None));
    let text = emit_fixed_registration_with_registries(
        &program,
        std::path::Path::new("fixture.fixed"),
        &image,
        None,
        None,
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
        std::path::Path::new("empty.fixed"),
        &image,
        None,
        None,
    )
    .unwrap();
    assert_eq!(text.matches("FixedCatch {").count(), 0);
}

// Descriptor built from the checked inspection IR, independently of the text
// generator, as the registration's FIXED_EXECUTION would be.
fn descriptor(package: &Package, image: &'static [u8]) -> &'static uvm_runtime::aot::FixedExecution {
    use uvm_runtime::aot::{FixedCatch, FixedExecution, FixedFunction};
    let ir = package.aot_ir();
    let functions: Vec<FixedFunction> = ir
        .functions
        .iter()
        .enumerate()
        .map(|(id, function)| {
            let mut catches: Vec<FixedCatch> = Vec::new();
            for (pc, handler) in function.handler_at.iter().enumerate() {
                let Some(handler) = *handler else { continue };
                match catches.last_mut() {
                    Some(last) if last.end as usize == pc && last.handler as usize == handler => {
                        last.end += 1
                    }
                    _ => catches.push(FixedCatch {
                        start: pc as u32,
                        end: pc as u32 + 1,
                        handler: handler as u16,
                    }),
                }
            }
            FixedFunction {
                instructions: function.code.len() as u32,
                handlers: Box::leak(function.handlers.clone().into_boxed_slice()),
                suspensions: Box::leak(package.aot_suspensions(id).into()),
                owners: &[],
                catches: Box::leak(catches.into_boxed_slice()),
            }
        })
        .collect();
    Box::leak(Box::new(FixedExecution {
        fingerprint: ir.fingerprint,
        strings: uvm_runtime::aot::FixedString::leak_for_probe(image).unwrap(),
        layouts: uvm_runtime::aot::FixedLayout::leak_for_probe(&ir.constants).unwrap(),
        patterns: uvm_runtime::aot::FixedRegExp::leak_for_probe(&ir.constants).unwrap(),
        functions: Box::leak(functions.into_boxed_slice()),
    }))
}

#[test]
fn fixed_image_resolves_embedded_fonts_of_a_compiled_gui_package() {
    let fixture = Fixture::new(&package(None));
    let output = fixture.directory.join("gui.uvm");
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
    let script = r#"
        import fs from 'node:fs';
        import path from 'node:path';
        import { compileSourceArtifact } from './compiler/index.mjs';
        const [output] = process.argv.slice(1);
        const artifact = compileSourceArtifact(`import {View,Text,render} from '@silicts/ui';
            import {createDisplay} from '@silicts/display';
            const display=createDisplay({driver:'virtual',width:320,height:240});
            function Screen(){return <View><Text>Fixed image</Text><Text style={{fontWeight:'bold'}}>Bold</Text></View>;}
            render(Screen,{display});`,
            { fileName: path.join(path.dirname(output), 'main.tsx'), target: 'desktop', assets: 'embedded' });
        fs.writeFileSync(output, artifact.binary);
    "#;
    let mut command = Command::new("node");
    command
        .current_dir(&root)
        .args(["--input-type=module", "-e", script])
        .arg(&output);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let result = command
        .output()
        .expect("Node.js and the LVGL font cache are required for compiled GUI fixtures");
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let bytes = fs::read(&output).unwrap();
    let checked = Package::from_reader(std::io::Cursor::new(bytes.clone())).unwrap();
    let image: &'static [u8] = Box::leak(derived_image(&bytes).into_boxed_slice());
    // SAFETY: the image was derived from bytes the checked loader accepted, and
    // the descriptor comes from that package's unchanged inspection IR.
    let fixed = unsafe {
        Package::from_fixed_aot_execution_with_registries(image, descriptor(&checked, image), &[], &[])
    }
    .unwrap();
    let fonts = checked.font_descriptors();
    assert!(!fonts.is_empty());
    assert_eq!(fixed.font_families(), checked.font_families());
    assert_eq!(fixed.default_font_family(), checked.default_font_family());
    for font in fonts {
        assert!(matches!(
            font.storage,
            uvm_runtime::FontStorage::Embedded { .. }
        ));
        let expected = checked.load_font(font.id).unwrap();
        // SAFETY: the same builder-verified, immutable image as above.
        let actual = unsafe { fixed.load_fixed_font(font.id) }.unwrap();
        assert_eq!(actual.as_ref(), expected.as_ref());
        // Borrowed in place from the linked image at its shifted offset.
        assert!(image.as_ptr_range().contains(&actual.as_ref().as_ptr()));
    }
    let instructions: usize = checked
        .aot_ir()
        .functions
        .iter()
        .map(|function| function.code.len())
        .sum();
    let literals = uvm_runtime::aot::FixedString::spans(image).unwrap();
    assert!(image.len() <= bytes.len() - 8 * instructions + 19 * literals.len());
    for (payload, len) in literals {
        assert_eq!(payload % 4, 0);
        assert_eq!(u32::from_le_bytes(image[payload - 12..payload - 8].try_into().unwrap()) as usize, len);
    }
}
