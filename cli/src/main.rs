// SilicTS portable manager. Project license not selected.
use serde_json::{Value, json};
use std::env;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitCode, Stdio};

const VERSION: &str = env!("CARGO_PKG_VERSION");
const PROTOCOL: u64 = 1;
const HELP: &str = "\
SilicTS   TypeScript and TSX for embedded devices

  silicts new <folder> [--template touch-counter|hello|blink|analog-read] [--target <board-id>] [--pin <GPIO>]
                                Blink uses the board LED or --pin. Analog Read requires --pin.
  silicts init [folder]          Create the starter in an empty folder
  silicts targets [--all]        List boards and desktop. Include references and reasons with --all
  silicts registry search [query]
  silicts registry install library|board|core <id> [version]
  silicts registry list|verify|restore [--offline]
  silicts registry update library|board|core <id> [version]
  silicts registry repair|remove library|board|core <id>
  silicts target <board-id>      Set the app target and update its lock
  silicts doctor [--device]      Check the installation, current project and optional device tools
  silicts update [--check | --yes]       Review or activate a verified stable update
  silicts self list                      List terminal releases
  silicts self install <version> [--yes]  Install a verified release alongside the current one
  silicts self use <version>             Activate an installed release
  silicts self rollback                  Switch to the previous selection
  silicts self repair [--yes]            Verify and repair the selected release
  silicts uninstall [version] [--yes]    Review removal or remove a verified inactive release
  silicts-init.exe --uninstall [--yes]   Remove its matching Windows installation externally
  silicts check                  Compile and verify the selected entry
  silicts sim                    Run the interactive simulator
  silicts sim --headless [--click ID]   Inspect the app without a window
  silicts sim --smoke            Exercise a control and close the window
  silicts sim --simulator <path>  Use an absolute path to a trusted simulator executable
  silicts core list                       Show available chip cores
  silicts core install <chip-id>          Install or verify the selected toolchain
  silicts core update|remove <chip-id> [--yes]   Review or apply core maintenance
  silicts cache clean [--yes]            Review or remove cached downloads
  silicts build                           Build and verify firmware for this project
  silicts upload --port <port> [--dry-run]    Verify and flash an existing build
  silicts monitor --port <port> [--baud 115200] [--duration-ms <ms>]
  silicts restore [--locked] [--yes]     Restore project files and allow a missing pinned engine
  silicts --version              Display the manager and engine versions

Native libraries
  silicts bind <header> --name <id> --source <file> [--version <version>] [--global]
      [--target host|esp32s3] [--include <dir>] [--sync-callback <name>]
  silicts add arduino <name> [--version <version>] [--global]
  silicts library list [--global]
  silicts library use <id> [--version <version>]
  silicts remove <id> [--global [--version <version>]]
  -g, --global                   Use the shared store instead of this app
  --clang <path>                 Select Clang for binding a native library

Global options
  --project <folder|silicts.json>   Select an app explicitly
  --entry <path>                    Choose a declared entry relative to the app
  --from-source <checkout>          Use a trusted local development checkout
  --offline                         Use only installed components and cached downloads
  --json                            Emit one machine-readable result";

fn main() -> ExitCode {
    let args: Vec<_> = env::args().skip(1).collect();
    let structured = args.iter().any(|a| a == "--json");
    let request_id = format!(
        "{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    );
    if args.is_empty() || args.iter().any(|a| matches!(a.as_str(), "--help" | "-h")) {
        if structured {
            println!(
                "{}",
                json!({"protocolVersion": PROTOCOL, "requestId": request_id, "command":"help","status":"ok","help":HELP})
            );
        } else {
            println!("{HELP}");
        }
        return ExitCode::SUCCESS;
    }
    match launch(args, &request_id) {
        Ok(code) => ExitCode::from(code),
        Err(message) => {
            if structured {
                println!(
                    "{}",
                    json!({"protocolVersion": PROTOCOL, "requestId": request_id,
                    "command":"launcher", "status":"error", "diagnostics":[{"code":"SIL1001",
                    "severity":"error", "message":message}]})
                );
            } else {
                eprintln!("SilicTS: {message}");
            }
            ExitCode::from(2)
        }
    }
}

fn option(args: &mut Vec<String>, flag: &str) -> Result<Option<String>, String> {
    let Some(index) = args.iter().position(|s| s == flag) else {
        return Ok(None);
    };
    args.remove(index);
    if args
        .get(index)
        .is_none_or(|s| s.is_empty() || s.starts_with('-'))
        || args.iter().any(|s| s == flag)
    {
        return Err(format!("Supply exactly one path after {flag}"));
    }
    Ok(Some(args.remove(index)))
}

fn locate(cwd: &Path, project: Option<String>) -> Option<PathBuf> {
    if let Some(value) = project {
        let selected = cwd.join(value);
        return Some(
            if selected
                .file_name()
                .is_some_and(|name| name == "silicts.json")
            {
                selected
            } else {
                selected.join("silicts.json")
            },
        );
    }
    cwd.ancestors()
        .map(|p| p.join("silicts.json"))
        .find(|p| match p.symlink_metadata() {
            Err(error) => error.kind() != std::io::ErrorKind::NotFound,
            Ok(_) => true,
        })
}

// Never put the caller's PATH on the private runtime or simulator. Native
// builds need only the selected tool executables, resolved before isolation.
// Ignore relative entries so starting in a project cannot select its tools.
fn path_tool(paths: &std::ffi::OsStr, executable: &std::ffi::OsStr) -> Option<PathBuf> {
    env::split_paths(paths)
        .filter(|p| p.is_absolute())
        .map(|p| p.join(executable))
        .find(|p| p.is_file())
}

fn native_environment(cmd: &mut Command, engine: &Path, args: &[String]) {
    cmd.env_remove("SILICTS_PATH_CLANG");
    let Some(command) = args.iter().find(|s| !s.starts_with('-')) else {
        return;
    };
    let device = matches!(
        command.as_str(),
        "core" | "build" | "upload" | "monitor" | "cache"
    ) || (command == "doctor" && args.iter().any(|s| s == "--device"));
    if !device && !matches!(command.as_str(), "bind" | "add" | "sim" | "restore") {
        return;
    }
    let paths = env::var_os("PATH").unwrap_or_default();
    let absolute = |name: &str| {
        env::var_os(name)
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
    };
    if let Some(clang) = absolute("UVM_CLANG") {
        cmd.env("UVM_CLANG", clang);
    } else {
        if let Some(llvm) = absolute("UVM_LLVM_DIR") {
            cmd.env("UVM_LLVM_DIR", llvm);
        }
        if let Some(clang) = path_tool(&paths, "clang.exe".as_ref()) {
            cmd.env("SILICTS_PATH_CLANG", clang);
        }
    }
    if device || matches!(command.as_str(), "add" | "restore") {
        let python = absolute("UVM_PYTHON")
            .or_else(|| path_tool(&paths, "python.exe".as_ref()))
            .unwrap_or_else(|| engine.join("bin/python.exe"));
        cmd.env("UVM_PYTHON", python);
    }
}

fn launch(mut args: Vec<String>, request_id: &str) -> Result<u8, String> {
    let exe = env::current_exe().map_err(|e| e.to_string())?;
    let cwd = env::current_dir().map_err(|e| e.to_string())?;
    let source = option(&mut args, "--from-source")?;
    let explicit = option(&mut args, "--project")?;
    let engine = exe
        .parent()
        .and_then(Path::parent)
        .ok_or("Invalid launcher path")?
        .join("engine");
    let script_root = source
        .as_ref()
        .map_or_else(|| engine.clone(), |path| cwd.join(path));
    let script = script_root.join("tools/managed.mjs");
    let node = engine.join(if cfg!(windows) { "node.exe" } else { "node" });
    let packaged = engine.join("preview.json");
    let preview = if packaged.is_file() {
        let data = fs::read(&packaged).map_err(|e| e.to_string())?;
        let manifest: Value = serde_json::from_slice(&data)
            .map_err(|_| "Damaged preview.json. Extract a complete SilicTS preview.")?;
        if manifest["protocolVersion"] != PROTOCOL
            || manifest["version"] != VERSION
            || manifest["host"] != "win32-x64"
            || !cfg!(all(windows, target_arch = "x86_64"))
        {
            return Err("Manager and preview versions or host do not match. Extract a matching SilicTS preview.".into());
        }
        true
    } else {
        false
    };
    if !preview && source.is_none() {
        return Err("Missing engine/preview.json. Extract the complete preview or select --from-source <checkout>.".into());
    }
    if !script.is_file() {
        return Err(format!(
            "Missing {}. Select a compatible engine or checkout.",
            script.display()
        ));
    }
    let mut cmd = if preview {
        if !node.is_file() {
            return Err(format!(
                "Missing private runtime at {}. Extract the complete preview.",
                node.display()
            ));
        }
        Command::new(&node)
    } else {
        // Only a developer explicitly running a source tree may use host Node.
        Command::new("node")
    };
    for (name, _) in env::vars_os() {
        let upper = name.to_string_lossy().to_ascii_uppercase();
        if upper.starts_with("NODE_")
            || (source.is_none()
                && (upper.starts_with("UVM_")
                    || upper.starts_with("GTK_")
                    || upper.starts_with("GDK_")
                    || upper.starts_with("GIO_")
                    || upper.starts_with("GSETTINGS_")
                    || matches!(
                        upper.as_str(),
                        "SILICTS_TOOLCHAIN" | "LD_PRELOAD" | "GI_TYPELIB_PATH"
                    )))
        {
            cmd.env_remove(name);
        }
    }
    if source.is_none() {
        let system = env::var_os("SystemRoot")
            .map(PathBuf::from)
            .ok_or("Windows SystemRoot is unavailable")?;
        native_environment(&mut cmd, &engine, &args);
        let mut paths = vec![engine.join("bin"), system.join("System32"), system];
        // IDF uses Git for checkout and version discovery. Keep the rest of
        // the user's PATH out of the portable engine, including global Cargo.
        let command = args
            .iter()
            .find(|s| !s.starts_with('-'))
            .map(String::as_str);
        if matches!(command, Some("core" | "build" | "upload" | "monitor"))
            || (command == Some("doctor") && args.iter().any(|a| a == "--device"))
        {
            let path = env::var_os("PATH").unwrap_or_default();
            if let Some(git) = path_tool(&path, "git.exe".as_ref()) {
                if let Some(dir) = git.parent() {
                    paths.push(dir.to_owned());
                }
            }
        }
        cmd.env("PATH", env::join_paths(paths).map_err(|e| e.to_string())?);
    }
    let request = json!({
        "protocolVersion": PROTOCOL, "requestId": request_id, "managerVersion": VERSION,
        "manager": exe, "mode": if source.is_some() { "source" } else { "preview" },
        "cwd": cwd, "explicit": explicit.is_some(), "project": locate(&cwd,explicit), "args": args,
    });
    let mut child = cmd
        .current_dir(&script_root)
        .args(["--no-global-search-paths", "--no-addons"])
        .arg(&script)
        .stdin(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Cannot start the SilicTS engine. {e}"))?;
    // The engine waits for the request on stdin. Attach our process group
    // before releasing it so cancellation cannot leave a simulator behind.
    let _guard = match supervise(&child) {
        Ok(guard) => guard,
        Err(e) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("Cannot supervise SilicTS processes. {e}"));
        }
    };
    let data = serde_json::to_vec(&request).map_err(|e| e.to_string())?;
    let sent = child
        .stdin
        .take()
        .ok_or("Missing request channel")?
        .write_all(&data);
    let status = child.wait().map_err(|e| e.to_string())?;
    sent.map_err(|e| e.to_string())?;
    Ok(status
        .code()
        .and_then(|n| u8::try_from(n).ok())
        .unwrap_or(130))
}

#[cfg(windows)]
fn supervise(child: &Child) -> std::io::Result<std::os::windows::io::OwnedHandle> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
        SetInformationJobObject,
    };
    // SAFETY: the unnamed job has a single owned handle, the process handle
    // is borrowed for assignment only, and the information buffer is live.
    unsafe {
        let raw = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if raw.is_null() {
            return Err(std::io::Error::last_os_error());
        }
        let job = OwnedHandle::from_raw_handle(raw);
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            raw,
            JobObjectExtendedLimitInformation,
            std::ptr::from_ref(&info).cast(),
            std::mem::size_of_val(&info) as u32,
        ) == 0
            || AssignProcessToJobObject(raw, child.as_raw_handle()) == 0
        {
            return Err(std::io::Error::last_os_error());
        }
        Ok(job)
    }
}

#[cfg(not(windows))]
fn supervise(_child: &Child) -> std::io::Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn library_flags_are_preserved_for_the_engine() {
        let forwarded = "add arduino TFT_eSPI --global --version 2.5.43 --offline";
        let mut args: Vec<_> = forwarded
            .split_ascii_whitespace()
            .map(String::from)
            .collect();
        args.extend(["--project".into(), "my project".into()]);
        assert_eq!(
            option(&mut args, "--project").unwrap().as_deref(),
            Some("my project")
        );
        assert_eq!(args.join(" "), forwarded);
    }

    #[test]
    fn native_tools_must_resolve_from_absolute_path_entries() {
        let exe = env::current_exe().unwrap();
        let name = exe.file_name().unwrap();
        let paths = env::join_paths([Path::new("."), exe.parent().unwrap()]).unwrap();
        assert_eq!(path_tool(&paths, name).as_ref(), Some(&exe));
        assert_eq!(path_tool(".".as_ref(), name), None);
    }

    #[test]
    fn overrides_are_explicit_and_unique() {
        let mut args = vec!["sim".into(), "--project".into(), "my project".into()];
        assert_eq!(
            option(&mut args, "--project").unwrap().as_deref(),
            Some("my project")
        );
        assert_eq!(args, ["sim"]);
        assert!(
            option(
                &mut vec!["--project".into(), "--project".into()],
                "--project"
            )
            .is_err()
        );
        let base = Path::new("workspace");
        assert_eq!(
            locate(base, Some("app".into())),
            locate(base, Some("app/silicts.json".into()))
        );
    }
}
