// uVM AOT compiler command line. Project license not yet selected.
use std::fs::{self, File, OpenOptions};
use std::io::{BufReader, Cursor, Read, Write};
use std::path::{Path, PathBuf};
use uvm_aot::{
    emit_fixed_registration_with_registries, emit_host_with_registries, emit_llvm,
    emit_registration_with_registries, ir::Program,
};
use uvm_runtime::{Package, MAX_PACKAGE_BYTES};
mod registry;
#[path = "../../platforms/common/asset_files.rs"]
mod asset_files;

struct Options {
    input: PathBuf,
    llvm: Option<PathBuf>,
    host: Option<PathBuf>,
    host_module: PathBuf,
    triple: String,
    registration: Option<PathBuf>,
    native_registry: Option<PathBuf>,
    native_module: Option<PathBuf>,
    async_native_registry: Option<PathBuf>,
    async_native_module: Option<PathBuf>,
    describe: bool,
    fixed_firmware: bool,
    validate_fonts: bool,
    asset_root: Option<PathBuf>,
}

fn default_triple() -> Result<&'static str, String> {
    if cfg!(all(
        target_arch = "x86_64",
        target_os = "windows",
        target_env = "msvc"
    )) {
        Ok("x86_64-pc-windows-msvc")
    } else if cfg!(all(
        target_arch = "x86_64",
        target_os = "linux",
        target_env = "gnu"
    )) {
        Ok("x86_64-unknown-linux-gnu")
    } else if cfg!(all(
        target_arch = "aarch64",
        target_os = "linux",
        target_env = "gnu"
    )) {
        Ok("aarch64-unknown-linux-gnu")
    } else if cfg!(all(target_arch = "aarch64", target_os = "macos")) {
        Ok("aarch64-apple-darwin")
    } else if cfg!(all(target_arch = "x86_64", target_os = "macos")) {
        Ok("x86_64-apple-darwin")
    } else {
        Err("this host requires an explicit --target-triple".into())
    }
}

fn help() {
    println!("uVM LLVM ahead-of-time compiler\n\n  uvm-aot PACKAGE.uvm --emit-llvm OUTPUT.ll [--emit-host OUTPUT.rs]\n          [--emit-registration OUTPUT.rs] [--target-triple TRIPLE]\n          [--host-module MODULE.rs] [--native-registry SIGNATURES.tsv]\n          [--native-module BINDINGS.rs] [--describe] [--fixed-firmware]\n          [--validate-fonts] [--asset-root DIRECTORY]\n          [--async-native-registry SIGNATURES.tsv] [--async-native-module BINDINGS.rs]\n\nVerifies the package, lowers all functions into LLVM IR, and optionally emits\na Rust executable host or reusable firmware registration module.\n--describe prints verified package metadata and can be used without --emit-llvm.\n--validate-fonts also checks every packaged font payload and its supported TTF profile.\n--asset-root selects the directory containing external assets (default: package parent);\nit requires --validate-fonts or --fixed-firmware.\n--fixed-firmware requires --emit-registration and excludes --emit-host; static\nhardware checks run on the host for the exact immutable embedded package. Every font\npayload is validated in this mode even without --validate-fonts.\nNative library and runtime linking are managed by node tools/silicts.mjs aot or firmware.");
}

fn parse() -> Result<Option<Options>, String> {
    let mut args = std::env::args_os().skip(1);
    let Some(input) = args.next() else {
        help();
        return Ok(None);
    };
    if input == "--help" || input == "-h" {
        if args.next().is_some() {
            return Err("help does not accept additional arguments".into());
        }
        help();
        return Ok(None);
    }
    if input.to_string_lossy().starts_with('-') {
        return Err("expected a package path before options".into());
    }
    let mut llvm = None;
    let mut host = None;
    let mut host_module = None;
    let mut triple = None;
    let mut registration = None;
    let mut native_registry = None;
    let mut native_module = None;
    let mut async_native_registry = None;
    let mut async_native_module = None;
    let mut describe = false;
    let mut fixed_firmware = false;
    let mut validate_fonts = false;
    let mut asset_root = None;
    while let Some(option) = args.next() {
        let option = option.to_str().ok_or("option must be UTF-8")?;
        if option == "--describe" && !describe {
            describe = true;
            continue;
        }
        if option == "--validate-fonts" && !validate_fonts {
            validate_fonts = true;
            continue;
        }
        if option == "--fixed-firmware" {
            if fixed_firmware {
                return Err("duplicate AOT option: --fixed-firmware".into());
            }
            fixed_firmware = true;
            continue;
        }
        if ![
            "--emit-llvm",
            "--emit-host",
            "--host-module",
            "--target-triple",
            "--emit-registration",
            "--native-registry",
            "--native-module",
            "--async-native-registry",
            "--async-native-module",
            "--asset-root",
        ]
        .contains(&option)
        {
            return Err(format!("unknown AOT option: {option}"));
        }
        let value = args
            .next()
            .ok_or_else(|| format!("missing value for {option}"))?;
        if value.to_string_lossy().starts_with("--") {
            return Err(format!("missing value for {option}"));
        }
        match option {
            "--asset-root" if asset_root.is_none() => asset_root = Some(PathBuf::from(value)),
            "--emit-llvm" if llvm.is_none() => llvm = Some(PathBuf::from(value)),
            "--emit-host" if host.is_none() => host = Some(PathBuf::from(value)),
            "--host-module" if host_module.is_none() => host_module = Some(PathBuf::from(value)),
            "--emit-registration" if registration.is_none() => {
                registration = Some(PathBuf::from(value))
            }
            "--native-registry" if native_registry.is_none() => {
                native_registry = Some(PathBuf::from(value))
            }
            "--native-module" if native_module.is_none() => {
                native_module = Some(PathBuf::from(value))
            }
            "--async-native-registry" if async_native_registry.is_none() => {
                async_native_registry = Some(PathBuf::from(value))
            }
            "--async-native-module" if async_native_module.is_none() => {
                async_native_module = Some(PathBuf::from(value))
            }
            "--target-triple" if triple.is_none() => {
                triple = Some(
                    value
                        .into_string()
                        .map_err(|_| "target triple must be UTF-8")?,
                );
            }
            _ => return Err(format!("duplicate AOT option: {option}")),
        }
    }
    let input =
        fs::canonicalize(input).map_err(|error| format!("cannot resolve package: {error}"))?;
    if llvm.is_none() && !describe {
        return Err("--emit-llvm or --describe is required".into());
    }
    if fixed_firmware && (registration.is_none() || host.is_some()) {
        return Err(
            "--fixed-firmware requires --emit-registration and excludes --emit-host".into(),
        );
    }
    if asset_root.is_some() && !validate_fonts && !fixed_firmware {
        return Err("--asset-root requires --validate-fonts or --fixed-firmware".into());
    }
    let llvm = llvm.map(absolute).transpose()?;
    let host = host.map(absolute).transpose()?;
    let registration = registration.map(absolute).transpose()?;
    let native_registry = native_registry
        .map(fs::canonicalize)
        .transpose()
        .map_err(|error| error.to_string())?;
    let native_module = native_module
        .map(fs::canonicalize)
        .transpose()
        .map_err(|error| error.to_string())?;
    let async_native_registry = async_native_registry
        .map(fs::canonicalize)
        .transpose()
        .map_err(|error| error.to_string())?;
    let async_native_module = async_native_module
        .map(fs::canonicalize)
        .transpose()
        .map_err(|error| error.to_string())?;
    if native_registry.is_some()
        && (host.is_some() || registration.is_some())
        && native_module.is_none()
    {
        return Err("native registry host/registration output requires --native-module".into());
    }
    if async_native_registry.is_some()
        && (host.is_some() || registration.is_some())
        && async_native_module.is_none()
    {
        return Err(
            "async native registry host/registration output requires --async-native-module".into(),
        );
    }
    if host_module.is_some() && host.is_none() {
        return Err("--host-module requires --emit-host".into());
    }
    let host_module = host_module.unwrap_or_else(|| {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../platforms/common/headless.rs")
    });
    let host_module = if host.is_some() {
        fs::canonicalize(host_module)
            .map_err(|error| format!("cannot resolve native host module: {error}"))?
    } else {
        host_module
    };
    let inputs: Vec<&Path> = [
        Some(input.as_path()),
        Some(host_module.as_path()),
        native_registry.as_deref(),
        native_module.as_deref(),
        async_native_registry.as_deref(),
        async_native_module.as_deref(),
    ]
    .into_iter()
    .flatten()
    .collect();
    let outputs: Vec<&Path> = [llvm.as_deref(), host.as_deref(), registration.as_deref()]
        .into_iter()
        .flatten()
        .collect();
    for (id, output) in outputs.iter().enumerate() {
        if inputs.iter().any(|input| same_path(input, output))
            || outputs[..id]
                .iter()
                .any(|earlier| same_path(earlier, output))
        {
            return Err(
                "input, native modules and generated outputs must be different files".into(),
            );
        }
    }
    Ok(Some(Options {
        input,
        llvm,
        host,
        host_module,
        registration,
        native_registry,
        native_module,
        async_native_registry,
        async_native_module,
        describe,
        fixed_firmware,
        validate_fonts,
        asset_root,
        triple: match triple {
            Some(triple) => triple,
            None => default_triple()?.into(),
        },
    }))
}

fn absolute(path: PathBuf) -> Result<PathBuf, String> {
    let path = if path.is_absolute() {
        path
    } else {
        std::env::current_dir()
            .map_err(|error| error.to_string())?
            .join(path)
    };
    if path.exists() {
        let metadata = fs::symlink_metadata(&path).map_err(|error| error.to_string())?;
        if !metadata.is_file() || metadata.file_type().is_symlink() {
            return Err("AOT outputs must be regular files, not links".into());
        }
        return fs::canonicalize(path).map_err(|error| error.to_string());
    }
    let parent = path.parent().ok_or("AOT output has no parent directory")?;
    fs::create_dir_all(parent)
        .map_err(|error| format!("cannot create AOT output directory: {error}"))?;
    let parent = fs::canonicalize(parent).map_err(|error| error.to_string())?;
    Ok(parent.join(path.file_name().ok_or("AOT output has no filename")?))
}

fn same_path(left: &Path, right: &Path) -> bool {
    if cfg!(windows) {
        left.to_string_lossy()
            .eq_ignore_ascii_case(&right.to_string_lossy())
    } else {
        left == right
    }
}

fn write_output(path: &Path, text: &str) -> Result<(), String> {
    let name = path
        .file_name()
        .ok_or("output has no filename")?
        .to_string_lossy();
    let temp = path.with_file_name(format!(".{name}.uvm-aot-{}.tmp", std::process::id()));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .map_err(|error| format!("cannot create AOT temporary output: {error}"))?;
    let result = (|| {
        file.write_all(text.as_bytes())
            .map_err(|error| error.to_string())?;
        file.sync_all().map_err(|error| error.to_string())?;
        drop(file);
        fs::rename(&temp, path).map_err(|error| format!("cannot publish AOT output: {error}"))
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

fn run() -> Result<(), String> {
    let Some(options) = parse()? else {
        return Ok(());
    };
    let file =
        File::open(&options.input).map_err(|error| format!("cannot read package: {error}"))?;
    let metadata = file.metadata().map_err(|error| error.to_string())?;
    if !metadata.is_file() || metadata.len() > MAX_PACKAGE_BYTES as u64 {
        return Err("package must be a regular file no larger than 8 MiB".into());
    }
    let bindings = registry::load(options.native_registry.as_deref())?;
    let async_bindings = registry::load_async(options.async_native_registry.as_deref())?;
    let (mut package, fixed_identity) = if options.fixed_firmware {
        // Identity and full verification must use the same bounded snapshot.
        // Reopening the source after validation would admit a changed board.
        let mut bytes = Vec::new();
        file.take(MAX_PACKAGE_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|error| format!("cannot snapshot package: {error}"))?;
        if bytes.len() > MAX_PACKAGE_BYTES {
            return Err("package exceeds 8 MiB".into());
        }
        let identity = (bytes.len(), whole_package_crc32(&bytes));
        let package =
            Package::from_reader_with_registries(Cursor::new(bytes), bindings, async_bindings)?;
        (package, Some(identity))
    } else {
        (
            Package::from_reader_with_registries(BufReader::new(file), bindings, async_bindings)?,
            None,
        )
    };
    if options.validate_fonts || options.fixed_firmware {
        let asset_package = options.asset_root.as_ref()
            .map(|root| root.join("application.uvm"))
            .unwrap_or_else(|| options.input.clone());
        package.set_asset_source(Box::new(asset_files::AssetFiles::new(&asset_package)?));
        for font in package.font_descriptors() {
            package.load_font(font.id)?;
        }
    }
    if options.describe {
        println!("{}", package.description_json());
    }
    if options.llvm.is_none() && options.host.is_none() && options.registration.is_none() {
        return Ok(());
    }
    let program = Program::from_package(&package)?;
    let llvm = emit_llvm(&program, &options.triple)?;
    let host = options
        .host
        .as_ref()
        .map(|_| {
            emit_host_with_registries(
                &program,
                &options.input,
                &options.host_module,
                options.native_module.as_deref(),
                options.async_native_module.as_deref(),
            )
        })
        .transpose()?;
    if let Some(path) = &options.llvm {
        write_output(path, &llvm)?;
    }
    if let (Some(path), Some(text)) = (&options.host, host) {
        write_output(path, &text)?;
    }
    if let Some(path) = &options.registration {
        let registration = if let Some((length, checksum)) = fixed_identity {
            emit_fixed_registration_with_registries(
                &program,
                &options.input,
                options.native_module.as_deref(),
                options.async_native_module.as_deref(),
                length,
                checksum,
            )?
        } else {
            emit_registration_with_registries(
                &program,
                &options.input,
                options.native_module.as_deref(),
                options.async_native_module.as_deref(),
            )?
        };
        write_output(path, &registration)?;
    }
    if !options.describe {
        println!(
            "LLVM AOT: {} functions, target {}, ABI {}, fingerprint {:016x}",
            program.functions.len(),
            options.triple,
            program.abi_version,
            program.fingerprint
        );
    }
    Ok(())
}

fn whole_package_crc32(bytes: &[u8]) -> u32 {
    let mut crc = u32::MAX;
    for byte in bytes {
        crc ^= u32::from(*byte);
        for _ in 0..8 {
            crc = (crc >> 1) ^ (0xedb88320 & 0u32.wrapping_sub(crc & 1));
        }
    }
    !crc
}

fn main() {
    if let Err(error) = run() {
        eprintln!("uvm-aot: {error}");
        std::process::exit(1);
    }
}
