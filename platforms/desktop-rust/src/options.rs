// uVM native simulator arguments. Project license not yet selected.
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;

#[derive(Clone, Debug)]
pub struct Options {
    pub package: PathBuf,
    pub audio: crate::audio::Settings,
    pub list_audio_devices: bool,
    pub budget: u64,
    pub unchecked_types: bool,
    pub asset_cache_mib: u32,
    pub hardware: Option<String>,
    pub display: Option<(u32, u32)>,
    pub serial: BTreeMap<u8, String>,
    /// A `uvm-host-natives-v1` file naming the host-built native libraries.
    pub native_registry: Option<PathBuf>,
    pub smoke: bool,
    pub gui: bool,
    pub help: bool,
}

impl Options {
    pub const HELP: &'static str = "SilicTS Rust GTK4 simulator\n\n  uvm-simulator PACKAGE.uvm [--gui] [--hardware esp32s3|desktop]\n      [--display WIDTHxHEIGHT] [--budget INSTRUCTIONS] [--unchecked-types] [--asset-cache-mib 1..64]\n      [--serial UART1=auto|pty|COM11:COM12|tcp:PORT ...] [--smoke-test]\n      [--audio system|silent] [--audio-input default|input:N|NAME]\n      [--audio-output default|output:N|NAME] [--native-registry PATH]\n  uvm-simulator --list-audio-devices\n\nRuns the verified package on an execution worker. No Python or runtime helper is required.\nExecution has no instruction cap by default; --budget sets an explicit positive limit.\n--unchecked-types skips register checks for interpreter profiling only.\nVisible images load on demand; the image pixel cache defaults to 4 MiB.\nSerial defaults to a native PTY on POSIX or setup-required on Windows.\nFor a COM pair, the first device is the simulator and the second is the monitor.\nTCP is explicit opt-in; tcp:0 selects an available loopback port.\nSystem audio uses the OS default endpoints; capture/playback open only when requested.\nSmoke tests always use deterministic silent audio.\n--native-registry loads C/C++ libraries bound with `silicts bind` and built for this host.\n";

    pub fn parse(arguments: impl IntoIterator<Item = String>) -> Result<Self, String> {
        let mut options = Self {
            package: PathBuf::new(),
            audio: crate::audio::Settings::default(),
            list_audio_devices: false,
            budget: uvm_runtime::DEFAULT_BUDGET,
            unchecked_types: false,
            asset_cache_mib: 4,
            hardware: None,
            display: None,
            serial: BTreeMap::new(),
            native_registry: None,
            smoke: false,
            gui: false,
            help: false,
        };
        let mut arguments = arguments.into_iter();
        let mut seen = BTreeSet::new();
        while let Some(argument) = arguments.next() {
            if argument == "--help" || argument == "-h" {
                options.help = true;
                return Ok(options);
            }
            if argument.starts_with('-') {
                if argument != "--serial" && !seen.insert(argument.clone()) {
                    return Err(format!("Duplicate option: {argument}"));
                }
                match argument.as_str() {
                    "--gui" => options.gui = true,
                    "--unchecked-types" => options.unchecked_types = true,
                    "--list-audio-devices" => options.list_audio_devices = true,
                    "--smoke-test" => options.smoke = true,
                    "--hardware" | "--display" | "--budget" | "--serial" | "--asset-cache-mib"
                    | "--audio" | "--audio-input" | "--audio-output" | "--native-registry" => {
                        let value = arguments
                            .next()
                            .filter(|value| !value.starts_with("--"))
                            .ok_or_else(|| format!("Missing value for {argument}"))?;
                        match argument.as_str() {
                            "--audio" => {
                                options.audio.enabled = match value.as_str() {
                                    "system" => true,
                                    "silent" => false,
                                    _ => return Err("Audio must be system or silent".into()),
                                }
                            }
                            "--audio-input" | "--audio-output" => {
                                if value.is_empty()
                                    || value.len() > 512
                                    || value.chars().any(|c| c.is_ascii_control())
                                {
                                    return Err("Invalid audio device selector".into());
                                }
                                let direction = if argument == "--audio-input" {
                                    "input"
                                } else {
                                    "output"
                                };
                                if value.starts_with("input:") || value.starts_with("output:") {
                                    if !value.strip_prefix(&format!("{direction}:")).is_some_and(
                                        |id| {
                                            !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit())
                                        },
                                    ) {
                                        return Err(format!(
                                            "Audio {direction} selector must use {direction}:N"
                                        ));
                                    }
                                }
                                if argument == "--audio-input" {
                                    options.audio.input = Some(value);
                                } else {
                                    options.audio.output = Some(value);
                                }
                            }
                            "--hardware" => {
                                if !matches!(value.as_str(), "esp32s3" | "desktop") {
                                    return Err("Hardware must be esp32s3 or desktop".into());
                                }
                                options.hardware = Some(value);
                            }
                            "--display" => options.display = Some(parse_display(&value)?),
                            "--native-registry" => {
                                if value.is_empty() {
                                    return Err("Native registry path must not be empty".into());
                                }
                                options.native_registry = Some(PathBuf::from(value));
                            }
                            "--asset-cache-mib" => {
                                options.asset_cache_mib = value
                                    .parse::<u32>()
                                    .ok()
                                    .filter(|n| (1..=64).contains(n))
                                    .filter(|_| value.bytes().all(|byte| byte.is_ascii_digit()))
                                    .ok_or("Asset cache must be an integer from 1 to 64 MiB")?;
                            }
                            "--budget" => {
                                options.budget = value
                                    .parse::<u64>()
                                    .ok()
                                    .filter(|value| *value > 0)
                                    .filter(|_| value.bytes().all(|byte| byte.is_ascii_digit()))
                                    .ok_or("Budget must be a positive integer")?;
                            }
                            "--serial" => {
                                let (port, endpoint) = parse_serial(&value)?;
                                if options.serial.insert(port, endpoint).is_some() {
                                    return Err(format!(
                                        "UART{port} has more than one serial mapping"
                                    ));
                                }
                            }
                            _ => unreachable!(),
                        }
                    }
                    _ => return Err(format!("Unknown option: {argument}")),
                }
            } else if options.package.as_os_str().is_empty() && !options.list_audio_devices {
                options.package = PathBuf::from(argument);
            } else {
                return Err(format!("Unexpected argument: {argument}"));
            }
        }
        if options.list_audio_devices {
            if !options.package.as_os_str().is_empty() || seen.len() != 1 {
                return Err(
                    "--list-audio-devices does not accept a package or other options".into(),
                );
            }
            return Ok(options);
        }
        if options.package.as_os_str().is_empty() {
            return Err("A compiled package path is required; use --help for usage".into());
        }
        if options.smoke {
            options.audio.enabled = false;
        }
        validate_serial(&options.serial)?;
        Ok(options)
    }
}

pub fn parse_display(value: &str) -> Result<(u32, u32), String> {
    let error = "Display must be WIDTHxHEIGHT with integer dimensions from 1 to 4096";
    let (width, height) = value.trim().split_once(['x', 'X']).ok_or(error)?;
    let dimension = |value: &str| -> Result<u32, String> {
        if value.is_empty() || value.len() > 4 || !value.bytes().all(|byte| byte.is_ascii_digit()) {
            return Err(error.into());
        }
        value
            .parse::<u32>()
            .ok()
            .filter(|value| (1..=4096).contains(value))
            .ok_or_else(|| error.into())
    };
    Ok((dimension(width)?, dimension(height)?))
}

fn valid_com(value: &str) -> bool {
    value.strip_prefix("COM").is_some_and(|digits| {
        !digits.is_empty()
            && digits.len() <= 4
            && !digits.starts_with('0')
            && digits.bytes().all(|byte| byte.is_ascii_digit())
    })
}

pub fn parse_serial(value: &str) -> Result<(u8, String), String> {
    let error = "Serial mapping must be UART1=auto, UART1=pty, UART1=COM11:COM12, UART1=COM11 or UART1=tcp:PORT";
    let (uart, endpoint) = value.split_once('=').ok_or(error)?;
    let uart = uart.to_ascii_uppercase();
    let port = match uart.as_str() {
        "UART0" => 0,
        "UART1" => 1,
        "UART2" => 2,
        _ => return Err(error.into()),
    };
    let lower = endpoint.to_ascii_lowercase();
    if lower == "auto" || lower == "pty" {
        return Ok((port, lower));
    }
    if let Some(number) = lower.strip_prefix("tcp:") {
        if number.is_empty()
            || number.len() > 5
            || !number.bytes().all(|byte| byte.is_ascii_digit())
        {
            return Err(error.into());
        }
        return Ok((
            port,
            format!("tcp:{}", number.parse::<u16>().map_err(|_| error)?),
        ));
    }
    let upper = endpoint.to_ascii_uppercase();
    let sides: Vec<_> = upper.split(':').collect();
    if !(1..=2).contains(&sides.len()) || sides.iter().any(|side| !valid_com(side)) {
        return Err(error.into());
    }
    if sides.len() == 2 && sides[0] == sides[1] {
        return Err("Simulator and monitor COM ports must differ".into());
    }
    Ok((port, upper))
}

pub fn validate_serial(mappings: &BTreeMap<u8, String>) -> Result<(), String> {
    let mut claimed = BTreeSet::new();
    for (port, endpoint) in mappings {
        let (_, normalized) = parse_serial(&format!("UART{port}={endpoint}"))?;
        if normalized.starts_with("COM") {
            for side in normalized.split(':') {
                if !claimed.insert(side.to_owned()) {
                    return Err(
                        "A COM port can connect to only one UART, including the monitor side"
                            .into(),
                    );
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn parse(values: &[&str]) -> Result<Options, String> {
        Options::parse(values.iter().map(|value| (*value).to_owned()))
    }
    #[test]
    fn interpreter_checks_are_enabled_unless_profiling_is_requested() {
        assert!(!parse(&["app.uvm"]).unwrap().unchecked_types);
        assert!(parse(&["app.uvm", "--unchecked-types"]).unwrap().unchecked_types);
        assert!(parse(&["app.uvm", "--unchecked-types", "--unchecked-types"]).is_err());
    }
    #[test]
    fn audio_device_listing_does_not_require_a_package() {
        assert!(parse(&["--list-audio-devices"]).unwrap().list_audio_devices);
        assert!(parse(&["--list-audio-devices", "--help"]).unwrap().help);
        for args in [
            vec!["x.uvm", "--list-audio-devices"],
            vec!["--list-audio-devices", "x.uvm"],
            vec!["--list-audio-devices", "--audio", "system"],
            vec!["--list-audio-devices", "--list-audio-devices"],
        ] {
            assert!(parse(&args).is_err(), "{args:?}");
        }
    }
    #[test]
    fn audio_defaults_selectors_and_smoke_mode_are_explicit() {
        let defaults = parse(&["x.uvm"]).unwrap();
        assert!(defaults.audio.enabled);
        assert!(defaults.audio.input.is_none() && defaults.audio.output.is_none());
        let selected = parse(&[
            "x.uvm",
            "--audio-input",
            "input:2",
            "--audio-output",
            "Speakers (USB)",
        ])
        .unwrap();
        assert_eq!(selected.audio.input.as_deref(), Some("input:2"));
        assert_eq!(selected.audio.output.as_deref(), Some("Speakers (USB)"));
        assert!(
            !parse(&["x.uvm", "--audio", "silent"])
                .unwrap()
                .audio
                .enabled
        );
        assert!(
            !parse(&["x.uvm", "--audio", "system", "--smoke-test"])
                .unwrap()
                .audio
                .enabled
        );
        for args in [
            vec!["x.uvm", "--audio", "bad"],
            vec!["x.uvm", "--audio-input", "output:0"],
            vec!["x.uvm", "--audio-output", "output:x"],
            vec!["x.uvm", "--audio-input", "a\nb"],
            vec!["x.uvm", "--audio-input", ""],
            vec!["x.uvm", "--audio", "system", "--audio", "silent"],
        ] {
            assert!(parse(&args).is_err(), "{args:?}");
        }
        assert!(parse(&["x.uvm", "--audio-input", &"a".repeat(513)]).is_err());
    }
    #[test]
    fn native_options_are_bounded_and_do_not_select_tcp_implicitly() {
        let options = parse(&[
            "app.uvm",
            "--display",
            " 0800X0480 ",
            "--serial",
            "uart1=com11:com12",
        ])
        .unwrap();
        assert_eq!(options.display, Some((800, 480)));
        assert_eq!(options.serial.get(&1).unwrap(), "COM11:COM12");
        assert!(parse(&["app.uvm"]).unwrap().serial.is_empty());
        assert_eq!(parse(&["app.uvm"]).unwrap().asset_cache_mib, 4);
        assert_eq!(
            parse(&["app.uvm", "--asset-cache-mib", "64"])
                .unwrap()
                .asset_cache_mib,
            64
        );
        assert!(parse(&["--help"]).unwrap().help);
        assert!(parse(&["app.uvm"]).unwrap().native_registry.is_none());
        assert_eq!(
            parse(&["app.uvm", "--native-registry", "out/native-registry.tsv"])
                .unwrap()
                .native_registry,
            Some(PathBuf::from("out/native-registry.tsv"))
        );
        for values in [
            &["app.uvm", "--display", "0x480"][..],
            &["app.uvm", "--budget", "0"],
            &["app.uvm", "--budget", "+1"],
            &["app.uvm", "--serial", "UART1=tcp:65536"],
            &["app.uvm", "--serial", "UART1=auto\n"],
            &["app.uvm", "--gui", "--gui"],
            &["app.uvm", "--asset-cache-mib", "0"],
            &["app.uvm", "--asset-cache-mib", "65"],
            &["app.uvm", "--asset-cache-mib", "+4"],
            &["app.uvm", "--asset-cache-mib", "1.5"],
            &["app.uvm", "--native-registry"],
            &["app.uvm", "--native-registry", ""],
            &[
                "app.uvm",
                "--native-registry",
                "a.tsv",
                "--native-registry",
                "b.tsv",
            ],
        ] {
            assert!(parse(values).is_err(), "{values:?}");
        }
    }
    #[test]
    fn both_com_pair_sides_are_reserved_across_uart_mappings() {
        for second in ["UART2=COM12", "UART2=COM13:COM11", "UART2=COM12:COM13"] {
            assert!(
                parse(&[
                    "app.uvm",
                    "--serial",
                    "UART1=COM11:COM12",
                    "--serial",
                    second
                ])
                .is_err()
            );
        }
        assert!(parse(&["app.uvm", "--serial", "UART1=COM11:COM11"]).is_err());
    }
}
