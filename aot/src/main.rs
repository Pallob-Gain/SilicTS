// uVM AOT compiler command line. Project license not yet selected.
use std::fs::{self, File, OpenOptions};
use std::io::{BufReader, Read, Write};
use std::path::{Path, PathBuf};
use uvm_aot::{
    emit_fixed_llvm_configured, emit_fixed_llvm_with_loop_report,
    emit_fixed_registration_with_registries, emit_fixed_shape_host_with_registries,
    emit_host_with_registries, emit_llvm_configured, emit_registration_with_registries,
    ir::{FixedOwnershipProof, Program},
};
use uvm_runtime::{AssetStorage, FontStorage, Package, MAX_PACKAGE_BYTES};
#[path = "../../platforms/common/asset_files.rs"]
mod asset_files;
mod async_memory;
mod freestanding;
mod countdown;
use uvm_aot::layout;
mod registry;

struct Options {
    input: PathBuf,
    llvm: Option<PathBuf>,
    layout: Option<PathBuf>,
    host: Option<PathBuf>,
    host_module: PathBuf,
    triple: String,
    registration: Option<PathBuf>,
    fixed_image: Option<PathBuf>,
    native_registry: Option<PathBuf>,
    native_module: Option<PathBuf>,
    async_native_registry: Option<PathBuf>,
    async_native_module: Option<PathBuf>,
    describe: bool,
    async_memory: bool,
    describe_lifetimes: bool,
    describe_collector: bool,
    fixed_firmware: bool,
    fixed_shape: bool,
    ownership_proof: Option<FixedOwnershipProof>,
    ownership_trial: bool,
    validate_fonts: bool,
    asset_root: Option<PathBuf>,
    loop_report: Option<PathBuf>,
    integer_loops: bool,
    no_instruction_count: bool,
    plain_callbacks: Vec<usize>,
    flash_lists: bool,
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
    println!("uVM LLVM ahead-of-time compiler\n\n  uvm-aot PACKAGE.uvm --emit-llvm OUTPUT.ll [--emit-layout HEADER.h] [--emit-host OUTPUT.rs]\n          [--emit-registration OUTPUT.rs] [--target-triple TRIPLE]\n          [--host-module MODULE.rs] [--native-registry SIGNATURES.tsv]\n          [--native-module BINDINGS.rs] [--describe | --describe-lifetimes | --describe-collector]\n          [--fixed-firmware | --fixed-shape]\n          [--emit-loop-report OUTPUT.json] [--no-integer-loops] [--no-instruction-count]\n          [--flash-lists] [--emit-fixed-image OUTPUT.fixed] [--validate-fonts] [--asset-root DIRECTORY]\n          [--async-native-registry SIGNATURES.tsv] [--async-native-module BINDINGS.rs]\n\nVerifies the package, lowers all functions into LLVM IR, and optionally emits\na Rust executable host or reusable firmware registration module.\n--describe prints verified package metadata and can be used without --emit-llvm.\n--async-memory adds planner inputs to --describe and requires --target-triple.\n--describe-lifetimes prints proposed UVM40 reference releases as JSON without code generation.\n--describe-collector prints why the package needs a cycle collector, or that it needs none.\n--emit-loop-report writes the integer loop coverage report (silicts-loop-coverage-v1\nJSON) of the fast-only IR; it requires --fixed-firmware or --fixed-shape.\n--no-integer-loops disables integer loop versions of counted loop nests in fast\nbodies (board A/B control); the report then lists every loop nest as disabled.\n--plain-callback INDEX requests a proven unary function pointer for a native import.\n--no-instruction-count uses a checkpoint countdown in fixed ABI v10 LLVM IR.\nIt requires --fixed-firmware without a counter reader or --fixed-shape for IR\ninspection only. It excludes --emit-host.\n--flash-lists keeps constant numeric lists that nothing can change in the image.\nIt requires --fixed-firmware or --fixed-shape.\n--validate-fonts also checks every packaged font payload and its supported TTF profile.\n--asset-root selects the directory containing external assets (default: package parent);\nit requires --validate-fonts or --fixed-firmware.\n--fixed-shape emits fast-only firmware code for host tests. It requires --emit-llvm,\nallows --emit-host and excludes firmware registration and image outputs. The host\nkeeps checked package loading and rejects explicit instruction budgets.\n--fixed-firmware requires --emit-registration and excludes --emit-host; static\nhardware checks run on the host for the exact immutable package. The registration\nembeds the stripped fixed-execution image derived from it (no instruction bytes or\nexception records), written to --emit-fixed-image or, by default, next to the\nregistration with the .fixed extension. Every font payload is validated in this\nmode even without --validate-fonts.\n--emit-fixed-image alone verifies the package and writes only that derived image.\nNative library and runtime linking are managed by node tools/silicts.mjs aot or firmware.");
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
    let mut layout = None;
    let mut host = None;
    let mut host_module = None;
    let mut triple = None;
    let mut registration = None;
    let mut fixed_image = None;
    let mut native_registry = None;
    let mut native_module = None;
    let mut async_native_registry = None;
    let mut async_native_module = None;
    let mut describe = false;
    let mut async_memory = false;
    let mut describe_lifetimes = false;
    let mut describe_collector = false;
    let mut fixed_firmware = false;
    let mut fixed_shape = false;
    let mut ownership_proof = None;
    let mut validate_fonts = false;
    let mut asset_root = None;
    let mut loop_report = None;
    let mut integer_loops = true;
    let mut no_instruction_count = false;
    let mut plain_callbacks = Vec::new();
    let mut flash_lists = false;
    while let Some(option) = args.next() {
        let option = option.to_str().ok_or("option must be UTF-8")?;
        if option == "--describe" && !describe {
            describe = true;
            continue;
        }
        if option == "--async-memory" && !async_memory {
            async_memory = true;
            continue;
        }
        if option == "--describe-lifetimes" {
            if describe_lifetimes {
                return Err("duplicate AOT option: --describe-lifetimes".into());
            }
            describe_lifetimes = true;
            continue;
        }
        if option == "--describe-collector" {
            if describe_collector {
                return Err("duplicate AOT option: --describe-collector".into());
            }
            describe_collector = true;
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
        if option == "--no-instruction-count" {
            if no_instruction_count {
                return Err("duplicate AOT option: --no-instruction-count".into());
            }
            no_instruction_count = true;
            continue;
        }
        if option == "--flash-lists" {
            if flash_lists {
                return Err("duplicate AOT option: --flash-lists".into());
            }
            flash_lists = true;
            continue;
        }
        if option == "--no-integer-loops" {
            if !integer_loops {
                return Err("duplicate AOT option: --no-integer-loops".into());
            }
            integer_loops = false;
            continue;
        }
        if option == "--fixed-shape" {
            if fixed_shape {
                return Err("duplicate AOT option: --fixed-shape".into());
            }
            fixed_shape = true;
            continue;
        }
        if ![
            "--emit-llvm",
            "--emit-layout",
            "--emit-host",
            "--host-module",
            "--target-triple",
            "--emit-registration",
            "--emit-fixed-image",
            "--native-registry",
            "--plain-callback",
            "--native-module",
            "--async-native-registry",
            "--async-native-module",
            "--asset-root",
            "--emit-loop-report",
            "--ownership-proof",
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
            "--ownership-proof" if ownership_proof.is_none() => {
                ownership_proof = Some(value.into_string().map_err(|_| "ownership proof must be UTF-8")?);
            }
            "--asset-root" if asset_root.is_none() => asset_root = Some(PathBuf::from(value)),
            "--emit-loop-report" if loop_report.is_none() => {
                loop_report = Some(PathBuf::from(value))
            }
            "--emit-layout" if layout.is_none() => layout = Some(PathBuf::from(value)),
            "--emit-llvm" if llvm.is_none() => llvm = Some(PathBuf::from(value)),
            "--emit-host" if host.is_none() => host = Some(PathBuf::from(value)),
            "--host-module" if host_module.is_none() => host_module = Some(PathBuf::from(value)),
            "--emit-registration" if registration.is_none() => {
                registration = Some(PathBuf::from(value))
            }
            "--emit-fixed-image" if fixed_image.is_none() => {
                fixed_image = Some(PathBuf::from(value))
            }
            "--plain-callback" => {
                let id = value.to_str().and_then(|s| s.parse::<usize>().ok())
                    .ok_or("expected a native import index after --plain-callback")?;
                if plain_callbacks.len() >= 256 || plain_callbacks.contains(&id) {
                    return Err("duplicate or excessive native callback selection".into());
                }
                plain_callbacks.push(id);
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
    if fixed_shape
        && (llvm.is_none() || fixed_firmware || registration.is_some() || fixed_image.is_some())
    {
        return Err("--fixed-shape requires --emit-llvm and excludes --fixed-firmware, --emit-registration and --emit-fixed-image".into());
    }
    // A trial emitter can only process its one compiled-in board probe.
    // A production proof never grants entry to this path, or vice versa.
    let ownership_trial = cfg!(feature = "ownership-audit")
        && fixed_firmware && llvm.is_some() && fixed_image.is_some()
        && ownership_proof.as_ref().is_some_and(|value| value.len() == 64
            && option_env!("SILICTS_D7_TRIAL") == Some(value.as_str()));
    let ownership_proof = FixedOwnershipProof::requested(
        ownership_proof.as_deref().filter(|_| !ownership_trial),
        llvm.is_some() && (fixed_firmware || fixed_shape),
    )?;
    if !plain_callbacks.is_empty() && !(fixed_firmware && no_instruction_count) {
        return Err("--plain-callback requires uncounted fixed firmware".into());
    }
    if no_instruction_count
        && (llvm.is_none() || !(fixed_firmware || fixed_shape) || host.is_some())
    {
        return Err("--no-instruction-count requires --emit-llvm with --fixed-firmware or --fixed-shape, and excludes --emit-host".into());
    }
    if flash_lists && (llvm.is_none() || !(fixed_firmware || fixed_shape)) {
        return Err("--flash-lists requires --emit-llvm with --fixed-firmware or --fixed-shape".into());
    }
    if loop_report.is_some()
        && (llvm.is_none() || !(fixed_firmware || fixed_shape))
    {
        return Err("--emit-loop-report requires --emit-llvm with --fixed-firmware or --fixed-shape".into());
    }
    if describe_lifetimes
        && (describe || llvm.is_some() || fixed_image.is_some() || host.is_some() || registration.is_some())
    {
        return Err("--describe-lifetimes excludes --describe and code generation".into());
    }
    if describe_collector
        && (describe || describe_lifetimes || llvm.is_some() || fixed_image.is_some()
            || host.is_some() || registration.is_some())
    {
        return Err("--describe-collector excludes the other descriptions and code generation".into());
    }
    if llvm.is_none() && !describe && !describe_lifetimes && !describe_collector && fixed_image.is_none() {
        return Err("--emit-llvm, --describe, --describe-lifetimes, --describe-collector or --emit-fixed-image is required".into());
    }
    if fixed_firmware && (registration.is_none() || host.is_some()) {
        return Err(
            "--fixed-firmware requires --emit-registration and excludes --emit-host".into(),
        );
    }
    if asset_root.is_some() && !validate_fonts && !fixed_firmware {
        return Err("--asset-root requires --validate-fonts or --fixed-firmware".into());
    }
    if async_memory && (!describe || triple.is_none()) {
        return Err("--async-memory requires --describe and --target-triple".into());
    }
    if layout.is_some() && llvm.is_none() {
        return Err("--emit-layout requires --emit-llvm".into());
    }
    let layout = layout.map(absolute).transpose()?;
    let loop_report = loop_report.map(absolute).transpose()?;
    let llvm = llvm.map(absolute).transpose()?;
    let host = host.map(absolute).transpose()?;
    let registration = registration.map(absolute).transpose()?;
    // A fixed registration cannot compile without its image, so it always has one.
    let fixed_image = match (fixed_image, &registration) {
        (Some(path), _) => Some(absolute(path)?),
        (None, Some(registration)) if fixed_firmware => Some(registration.with_extension("fixed")),
        (None, _) => None,
    };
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
    let outputs: Vec<&Path> = [
        llvm.as_deref(),
        layout.as_deref(),
        loop_report.as_deref(),
        host.as_deref(),
        registration.as_deref(),
        fixed_image.as_deref(),
    ]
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
        layout,
        host,
        host_module,
        registration,
        fixed_image,
        native_registry,
        native_module,
        async_native_registry,
        async_native_module,
        describe,
        async_memory,
        describe_lifetimes,
        describe_collector,
        fixed_firmware,
        fixed_shape,
        ownership_proof,
        ownership_trial,
        validate_fonts,
        asset_root,
        loop_report,
        integer_loops,
        no_instruction_count,
        plain_callbacks,
        flash_lists,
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
    write_bytes(path, text.as_bytes())
}

fn write_bytes(path: &Path, bytes: &[u8]) -> Result<(), String> {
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
        file.write_all(bytes).map_err(|error| error.to_string())?;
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
    let (mut package, fixed_image) = if options.fixed_image.is_some() {
        // The image and full verification must use the same bounded snapshot.
        // Reopening the source after validation would admit a changed board.
        let mut bytes = Vec::new();
        file.take(MAX_PACKAGE_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|error| format!("cannot snapshot package: {error}"))?;
        if bytes.len() > MAX_PACKAGE_BYTES {
            return Err("package exceeds 8 MiB".into());
        }
        if options.ownership_trial {
            let expected = option_env!("SILICTS_D7_TRIAL_PACKAGE").unwrap_or_default().as_bytes();
            let hex = b"0123456789abcdef";
            if expected.len() != bytes.len() * 2 || bytes.is_empty()
                || bytes.iter().zip(expected.chunks_exact(2)).any(|(&byte, pair)|
                    pair != [hex[(byte >> 4) as usize], hex[(byte & 15) as usize]])
            {
                return Err("D7 trial emitter only accepts the audited device probe".into());
            }
        }
        let (package, image) =
            Package::from_bytes_with_fixed_image(bytes, bindings, async_bindings)?;
        (package, Some(image))
    } else {
        (
            Package::from_reader_with_registries(BufReader::new(file), bindings, async_bindings)?,
            None,
        )
    };
    if options.validate_fonts || options.fixed_firmware {
        let asset_package = options
            .asset_root
            .as_ref()
            .map(|root| root.join("application.uvm"))
            .unwrap_or_else(|| options.input.clone());
        package.set_asset_source(Box::new(asset_files::AssetFiles::new(&asset_package)?));
        for font in package.font_descriptors() {
            package.load_font(font.id)?;
        }
    }
    if options.describe_lifetimes {
        return package
            .describe_lifetimes(std::io::BufWriter::new(std::io::stdout().lock()))
            .map_err(|error| error.to_string());
    }
    if options.describe_collector {
        println!("{}", package.describe_collector());
        return Ok(());
    }
    if options.async_memory {
        println!("{}", async_memory::describe(&package, &options.triple)?);
    } else if options.describe && options.triple == "thumbv7em-none-eabihf" {
        println!("{}", freestanding::describe(&package));
    } else if options.describe {
        println!("{}", package.description_json());
    }
    if let Some(image) = &fixed_image {
        check_fixed_image(&package, image, bindings, async_bindings)?;
    }
    // Publish the image before any registration that include_bytes! it, and
    // only after every check and code generation step has succeeded.
    let publish_image = || match (&options.fixed_image, &fixed_image) {
        (Some(path), Some(image)) => write_bytes(path, image),
        _ => Ok(()),
    };
    if options.llvm.is_none() && options.host.is_none() && options.registration.is_none() {
        return publish_image();
    }
    let mut program = if let Some(proof) = options.ownership_proof {
        Program::from_audited_fixed_package(&package, proof)?
    } else {
        #[cfg(feature = "ownership-audit")]
        let lower = if options.ownership_trial {
            Program::from_ownership_audit
        } else if std::env::var_os("SILICTS_D7_AUDIT").is_some() {
            if options.triple != "x86_64-pc-windows-msvc" || options.host.is_none() || options.llvm.is_none()
                || options.registration.is_some() || options.fixed_image.is_some() || options.fixed_firmware
            {
                return Err("D7 audit requires an isolated desktop host and LLVM output".into());
            }
            Program::from_ownership_audit
        } else {
            Program::from_package
        };
        #[cfg(not(feature = "ownership-audit"))]
        let lower = Program::from_package;
        lower(&package)?
    };
    if options.no_instruction_count && program.abi_version != uvm_runtime::aot::TYPED_ABI_VERSION {
        return Err("--no-instruction-count requires typed ABI v10".into());
    }
    if options.flash_lists {
        program.keep_constant_lists();
    }
    // The desktop parity host uses the identical fast-only emitter, with the
    // checked package loader and the firmware's budget restriction.
    let mut loop_report = None;
    // Build tools map UVM_AOT_INTEGER_LOOPS to this switch; the emitter reads
    // only its explicit options.
    let integer_loops = options.integer_loops;
    let target_layout = options.layout.as_ref()
        .map(|_| layout::select(&package, &options.triple)).transpose()?;
    let llvm = if let Some(target) = target_layout {
        let (llvm, report) = uvm_aot::emit_linked_llvm(&program, &options.triple, integer_loops,
            options.fixed_firmware || options.fixed_shape, options.loop_report.is_some(), target)?;
        loop_report = report;
        llvm
    } else if (options.fixed_firmware || options.fixed_shape) && options.loop_report.is_some() {
        let (llvm, report) =
            emit_fixed_llvm_with_loop_report(&program, &options.triple, integer_loops)?;
        loop_report = Some(report);
        llvm
    } else if options.fixed_firmware || options.fixed_shape {
        emit_fixed_llvm_configured(&program, &options.triple, integer_loops)?
    } else {
        emit_llvm_configured(&program, &options.triple, integer_loops)?
    };
    let llvm = if options.no_instruction_count {
        let mut lowered = countdown::lower(&llvm)?;
        uvm_aot::emit_plain_callbacks(&mut lowered, &package, &program, &options.plain_callbacks);
        lowered
    } else {
        llvm
    };
    let mut host = options
        .host
        .as_ref()
        .map(|_| {
            let emit_host = if options.fixed_shape {
                emit_fixed_shape_host_with_registries
            } else {
                emit_host_with_registries
            };
            emit_host(
                &program,
                &options.input,
                &options.host_module,
                options.native_module.as_deref(),
                options.async_native_module.as_deref(),
            )
        })
        .transpose()?;
    let mut registration = options
        .registration
        .as_ref()
        .map(|_| {
            if options.fixed_firmware {
                let mut registration = emit_fixed_registration_with_registries(
                    &program,
                    options
                        .fixed_image
                        .as_deref()
                        .ok_or("missing fixed image path")?,
                    fixed_image.as_deref().ok_or("missing fixed image")?,
                    options.native_module.as_deref(),
                    options.async_native_module.as_deref(),
                )?;
                // The fixed image and Cargo must agree even if the generated
                // registration gets reused under another feature selection.
                registration.push_str(&format!(
                    "\nconst _: () = assert!(uvm_runtime::aot::INSTRUCTION_COUNT == {}, \"AOT instruction count mismatch\");\n",
                    !options.no_instruction_count
                ));
                Ok(registration)
            } else {
                emit_registration_with_registries(
                    &program,
                    &options.input,
                    options.native_module.as_deref(),
                    options.async_native_module.as_deref(),
                )
            }
        })
        .transpose()?;
    if let (Some(path), Some(target)) = (&options.layout, target_layout) {
        if llvm.len() > uvm_aot::MAX_LLVM_BYTES {
            return Err("generated LLVM IR exceeds 128 MiB".into());
        }
        for module in [&mut host, &mut registration].into_iter().flatten() {
            layout::assert_target(module, target);
        }
        write_output(path, &layout::header(target))?;
        if !options.describe {
            println!("Native layout fingerprint {:016x}", target.fingerprint());
        }
    }
    publish_image()?;
    if let Some(path) = &options.llvm {
        write_output(path, &llvm)?;
    }
    if let (Some(path), Some(text)) = (&options.loop_report, loop_report) {
        write_output(path, &text)?;
    }
    if let (Some(path), Some(text)) = (&options.host, host) {
        write_output(path, &text)?;
    }
    if let (Some(path), Some(text)) = (&options.registration, registration) {
        write_output(path, &text)?;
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

/// The device parses the image without re-verifying it, so parse it here once
/// with the same fixed loader before publishing: a builder or format-version
/// mistake then fails the build instead of the boot. Embedded images and fonts
/// must read back byte for byte from their shifted offsets. External payloads
/// are not in the image and keep their own checks.
fn check_fixed_image(
    package: &Package,
    image: &[u8],
    bindings: &'static [uvm_runtime::native::Binding],
    async_bindings: &'static [uvm_runtime::native_async::Binding],
) -> Result<(), String> {
    use uvm_runtime::aot::{FixedExecution, FixedFunction};
    let ir = package.aot_ir();
    let functions: Vec<FixedFunction> = ir
        .functions
        .iter()
        .enumerate()
        .map(|(id, function)| FixedFunction {
            instructions: function.code.len() as u32,
            suspensions: Box::leak(package.aot_suspensions(id).into()),
            owners: &[],
            handlers: &[],
            catches: &[],
        })
        .collect();
    // Leaked once per run; this process exits after publishing its outputs.
    let image: &'static [u8] = Box::leak(image.to_vec().into_boxed_slice());
    let execution: &'static FixedExecution = Box::leak(Box::new(FixedExecution {
        strings: uvm_runtime::aot::FixedString::leak_for_probe(image)?,
        fingerprint: 0,
        layouts: uvm_runtime::aot::FixedLayout::leak_for_probe(&ir.constants)?,
        patterns: uvm_runtime::aot::FixedRegExp::leak_for_probe(&ir.constants)?,
        functions: Box::leak(functions.into_boxed_slice()),
    }));
    // SAFETY: the image was just derived from the package that the checked
    // loader accepted with these registries. It is only parsed and read here;
    // nothing is mounted or executed.
    let fixed = unsafe {
        Package::from_fixed_aot_execution_with_registries(
            image,
            execution,
            bindings,
            async_bindings,
        )
    }
    .map_err(|error| format!("derived fixed image does not load: {error}"))?;
    let mismatch = || String::from("derived fixed image disagrees with the verified package");
    let assets = package.asset_descriptors();
    if fixed.aot_ir().constants != ir.constants
        || fixed.asset_descriptors() != assets
        || fixed.font_descriptors().len() != package.font_descriptors().len()
    {
        return Err(mismatch());
    }
    for asset in assets {
        if asset.storage == AssetStorage::Embedded
            && fixed.read_asset(asset.id)? != package.read_asset(asset.id)?
        {
            return Err(mismatch());
        }
    }
    for font in package.font_descriptors() {
        if matches!(font.storage, FontStorage::Embedded { .. }) {
            // SAFETY: as above; the checked package validates the same face.
            let linked = unsafe { fixed.load_fixed_font(font.id) }?;
            if linked.as_ref() != package.load_font(font.id)?.as_ref() {
                return Err(mismatch());
            }
        }
    }
    Ok(())
}

fn main() {
    if let Err(error) = run() {
        eprintln!("uvm-aot: {error}");
        std::process::exit(1);
    }
}
