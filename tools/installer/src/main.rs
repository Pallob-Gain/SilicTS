// SilicTS Windows release installer.
// Each signed executable embeds one manifest. No channel lookup or checksum
// supplied by the download server can change what this executable installs.
mod archive;
mod uninstall;
mod user_path;

use serde::Deserialize;
use serde_json::Value;
use std::{
    env, fs,
    io::{self, Write},
    path::{Path, PathBuf},
    process::{Command, ExitCode},
};

const MANIFEST: &str = include_str!(concat!(env!("OUT_DIR"), "/release.json"));
const RELEASES: &str = "https://github.com/Pallob-Gain/SilicTS/releases/download";
type Result<T> = std::result::Result<T, String>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Release {
    schema_version: u32,
    host: String,
    version: String,
    archive: String,
    bytes: u64,
    unpacked_bytes: u64,
    entries: usize,
    sha256: String,
    inventory_sha256: String,
    preview_sha256: String,
    protocol_version: u32,
    package_version: u32,
    aot_abi_version: u32,
    gtk: Option<archive::Gtk>,
}

fn valid_hash(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

impl Release {
    fn parse(data: &str) -> Result<Self> {
        let r: Self = serde_json::from_str(data).map_err(
            |_| "Missing or invalid release manifest. Use an official silicts-init.exe.",
        )?;
        if let Some(gtk) = &r.gtk {
            gtk.validate()?;
            r.entries
                .checked_add(gtk.files.len())
                .ok_or("Too many GTK files")?;
            gtk.files
                .iter()
                .try_fold(r.unpacked_bytes, |sum, file| sum.checked_add(file.bytes))
                .ok_or("Invalid GTK expanded size")?;
        }
        if r.schema_version != 1
            || r.protocol_version != 1
            || r.host != "win32-x64"
            || !r
                .version
                .split('.')
                .all(|n| n.parse::<u32>().is_ok_and(|v| v.to_string() == n))
            || r.version.split('.').count() != 3
            || r.archive != format!("SilicTS-{}-win32-x64.zip", r.version)
            || !valid_hash(&r.sha256)
            || !valid_hash(&r.inventory_sha256)
            || !valid_hash(&r.preview_sha256)
            || r.bytes == 0
            || r.unpacked_bytes == 0
            || r.entries < 2
            || r.package_version == 0
            || r.aot_abi_version == 0
        {
            return Err("Invalid Windows x64 release metadata.".into());
        }
        Ok(r)
    }

    fn destination(&self, local: &Path) -> Result<PathBuf> {
        if !local.is_absolute()
            || local
                .components()
                .any(|part| matches!(part, std::path::Component::ParentDir))
        {
            return Err("Windows LocalAppData directory is unavailable.".into());
        }
        Ok(local.join("Programs/SilicTS/releases").join(&self.version))
    }

    fn url(&self) -> String {
        format!("{RELEASES}/v{}/{}", self.version, self.archive)
    }

    fn check(&self, home: &Path) -> Result<()> {
        let exe = home.join("bin/silicts.exe");
        for action in ["--version", "doctor"] {
            let output = Command::new(&exe)
                .args([action, "--json", "--offline"])
                .env("SILICTS_EXACT_ENGINE", "1")
                .current_dir(home)
                .env_remove("NODE_OPTIONS")
                .env_remove("NODE_PATH")
                .output()
                .map_err(|e| format!("Cannot start silicts {action}: {e}"))?;
            #[cfg(windows)]
            if output.status.code() == Some(0xc0000135_u32 as i32) {
                return Err("A required DLL is missing. Install the Microsoft Visual C++ Redistributable (x64) and retry.".into());
            }
            let value: Value = serde_json::from_slice(&output.stdout)
                .map_err(|_| format!("Invalid response from silicts {action}"))?;
            let engine = &value["engine"];
            if !output.status.success()
                || value["status"] != "ok"
                || value["mode"] != "preview"
                || value["protocolVersion"] != self.protocol_version
                || engine["host"] != self.host
                || engine["version"] != self.version
                || engine["digest"] != self.inventory_sha256
                || engine["packageVersion"] != self.package_version
                || engine["aotAbiVersion"] != self.aot_abi_version
                || (action == "doctor"
                    && value["installation"]["files"]
                        != self.entries - 1 + self.gtk.as_ref().map_or(0, |gtk| gtk.files.len()))
            {
                return Err(format!(
                    "silicts {action} did not verify the selected release."
                ));
            }
        }
        Ok(())
    }

    fn install(
        &self,
        dest: &Path,
        portable: bool,
        fetch: impl Fn(&str, &Path, u64) -> Result<()>,
    ) -> Result<PathBuf> {
        let parent = dest.parent().ok_or("Choose a new directory for SilicTS")?;
        fs::create_dir_all(parent).map_err(io_error)?;
        // Portable installations never write install.lock in a user-selected
        // directory. Activation on Windows fails if the destination exists.
        let _lock = if portable {
            None
        } else {
            Some(install_lock(parent)?)
        };
        if !matches!(dest.symlink_metadata(), Err(e) if e.kind() == io::ErrorKind::NotFound) {
            return Err(format!(
                "{} already exists. Existing installations are never replaced.",
                dest.display()
            ));
        }
        let stage = tempfile::Builder::new()
            .prefix(".install-")
            .tempdir_in(parent)
            .map_err(io_error)?;
        let zip = stage.path().join("package.zip");
        let bundle = stage.path().join("bundle");
        fetch(&self.url(), &zip, self.bytes)?;
        fs::create_dir(&bundle).map_err(io_error)?;
        archive::extract(
            &zip,
            &bundle,
            &self.sha256,
            self.bytes,
            self.unpacked_bytes,
            self.entries,
        )?;
        if let Some(gtk) = &self.gtk {
            let kit = stage.path().join("gtk.zip");
            fetch(archive::Gtk::URL, &kit, gtk.bytes)?;
            gtk.extract(&kit, &bundle)?;
        }
        self.check(&bundle)?;
        // After doctor exits, Windows can briefly retain a handle to the
        // staged executable. Retry only sharing failures, never copy over
        // another installation or fall back to an in-place extraction.
        let mut attempts = 0;
        loop {
            match fs::rename(&bundle, dest) {
                Ok(()) => break,
                Err(e)
                    if cfg!(windows)
                        && matches!(e.raw_os_error(), Some(5 | 32 | 33))
                        && attempts < 7
                        && !dest.try_exists().map_err(io_error)? =>
                {
                    std::thread::sleep(std::time::Duration::from_millis(50 << attempts));
                    attempts += 1;
                }
                Err(e) => return Err(format!("Cannot activate {}: {e}", dest.display())),
            }
        }
        Ok(dest.join("bin"))
    }
}

fn install_lock(parent: &Path) -> Result<fs::File> {
    let file = parent.join("install.lock");
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(file)
        .map_err(io_error)?;
    lock.try_lock()
        .map_err(|_| "Another SilicTS installation or removal is in progress.")?;
    Ok(lock)
}

fn io_error(e: io::Error) -> String {
    e.to_string()
}

#[cfg(windows)]
fn system_directory() -> Result<PathBuf> {
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;
    let mut dir = [0u16; 512];
    // Use the Windows curl, never an executable in the current project.
    let n = unsafe { GetSystemDirectoryW(dir.as_mut_ptr(), dir.len() as u32) } as usize;
    if n == 0 || n >= dir.len() {
        return Err("Could not locate the Windows system directory.".into());
    }
    Ok(PathBuf::from(std::ffi::OsString::from_wide(&dir[..n])))
}

#[cfg(windows)]
fn download(url: &str, path: &Path, bytes: u64) -> Result<()> {
    let curl = system_directory()?.join("curl.exe");
    let status = Command::new(curl)
        .args([
            "--disable",
            "--fail",
            "--location",
            "--proto",
            "=https",
            "--proto-redir",
            "=https",
            "--connect-timeout",
            "30",
            "--max-time",
            "1800",
            "--max-filesize",
            &bytes.to_string(),
            "--output",
        ])
        .arg(path)
        .arg(url)
        .status()
        .map_err(|e| format!("Cannot start Windows curl: {e}"))?;
    if !status.success() {
        return Err("Release download failed. No installation was activated.".into());
    }
    Ok(())
}

#[cfg(not(windows))]
fn download(_: &str, _: &Path, _: u64) -> Result<()> {
    Err("Windows x64 is required.".into())
}

fn run() -> Result<()> {
    let mut yes = false;
    let mut uninstall = false;
    let mut path = true;
    let mut dry = false;
    let mut portable = None;
    let mut args = env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--yes" => yes = true,
            "--uninstall" if !uninstall => uninstall = true,
            "--no-modify-path" => path = false,
            "--dry-run" => dry = true,
            "--portable" if portable.is_none() => {
                let dir = args
                    .next()
                    .filter(|p| !p.is_empty() && !p.starts_with('-'))
                    .ok_or("Expected a new directory after --portable")?;
                portable = Some(std::path::absolute(dir).map_err(io_error)?);
                path = false;
            }
            "--license" => {
                print!("{}", include_str!("../../../LICENSE"));
                return Ok(());
            }
            "--help" | "-h" => {
                println!(
                    "silicts-init [--yes] [--portable NEW_DIRECTORY] [--no-modify-path] [--dry-run] [--license]\nInstall the matching Windows x64 CLI, SDK and simulator for this user.\n\nsilicts-init --uninstall [--yes] [--no-modify-path]\nPreview removal of this exact per-user release. Add --yes to apply."
                );
                return Ok(());
            }
            _ => return Err(format!("Unknown option {arg}. See --help.")),
        }
    }
    if !cfg!(all(windows, target_arch = "x86_64")) {
        return Err("This installer requires Windows x64.".into());
    }
    let r = Release::parse(MANIFEST)?;
    let is_portable = portable.is_some();
    let dest = match portable {
        Some(_) if uninstall => {
            return Err("--uninstall only supports the default per-user installation.".into());
        }
        Some(dir) => dir,
        None => {
            let local = PathBuf::from(
                env::var_os("LOCALAPPDATA")
                    .ok_or("Windows LocalAppData directory is unavailable.")?,
            );
            if uninstall {
                return r.uninstall(&local, yes && !dry, path, user_path::deactivate);
            }
            r.destination(&local)?
        }
    };
    let mut installed = r.unpacked_bytes;
    println!(
        "SilicTS {} for Windows x64\n{} ({} bytes)",
        r.version,
        r.url(),
        r.bytes
    );
    if let Some(gtk) = &r.gtk {
        installed += gtk.files.iter().map(|file| file.bytes).sum::<u64>();
        println!(
            "GTK simulator dependencies from wingtk\n{} ({} bytes)",
            archive::Gtk::URL,
            gtk.bytes
        );
        println!("Requires Microsoft Visual C++ Redistributable (x64).");
    }
    println!(
        "Installed {} bytes\nDestination: {}\nUpdate user PATH: {}",
        installed,
        dest.display(),
        path
    );
    if dry {
        return Ok(());
    }
    if !yes {
        print!("Install SilicTS for this user? [y/N] ");
        io::stdout().flush().map_err(io_error)?;
        let mut reply = String::new();
        io::stdin().read_line(&mut reply).map_err(io_error)?;
        if !matches!(reply.trim().to_ascii_lowercase().as_str(), "y" | "yes") {
            println!("Cancelled.");
            return Ok(());
        }
    }
    #[cfg(windows)]
    if r.gtk.is_some() {
        let system = system_directory()?;
        for dll in ["vcruntime140.dll", "vcruntime140_1.dll", "msvcp140.dll"] {
            if !system.join(dll).is_file() {
                return Err(format!(
                    "Missing {dll}. Install the Microsoft Visual C++ Redistributable (x64) from https://aka.ms/vs/17/release/vc_redist.x64.exe and retry."
                ));
            }
        }
    }
    let bin = r.install(&dest, is_portable, download)?;
    println!("Verified SilicTS at {}", bin.join("silicts.exe").display());
    if path {
        user_path::activate(&bin)
            .map_err(|e| format!("{e} Add {} to your user PATH manually.", bin.display()))?;
        println!("Open a new terminal and run silicts --version.");
    }
    Ok(())
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("SilicTS: {e}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests;
