// SilicTS Windows release removal. MIT license, see LICENSE.
use super::{Release, Result, io_error};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{self, Read},
    path::{Path, PathBuf},
};

const PREVIEW: &str = "engine/preview.json";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Preview {
    protocol_version: u32,
    host: String,
    version: String,
    package_version: u32,
    aot_abi_version: u32,
    digest: String,
    files: Vec<Entry>,
}

#[derive(Deserialize)]
struct Entry {
    path: String,
    sha256: String,
    bytes: u64,
}

struct Inventory {
    files: Vec<PathBuf>,
    directories: Vec<PathBuf>,
    bytes: u64,
}

// Windows can briefly keep a directory busy after a simulator process exits.
// Retry only the rename while the install lock is held. Inventory validation,
// deactivation and removal must each run exactly once.
fn move_release(from: &Path, to: &Path) -> io::Result<()> {
    #[cfg(windows)]
    for delay in [25, 50, 100, 200, 400, 800] {
        match fs::rename(from, to) {
            Err(e) if matches!(e.raw_os_error(), Some(5 | 32 | 33)) => {
                std::thread::sleep(std::time::Duration::from_millis(delay));
            }
            result => return result,
        }
    }
    fs::rename(from, to)
}

fn metadata(path: &Path) -> Result<fs::Metadata> {
    let info = path
        .symlink_metadata()
        .map_err(|e| format!("{}: {e}", path.display()))?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if info.file_attributes() & 0x400 != 0 {
            return Err(format!(
                "Refusing a Windows reparse point at {}",
                path.display()
            ));
        }
    }
    if !info.is_file() && !info.is_dir() {
        return Err(format!(
            "Refusing a link or special file at {}",
            path.display()
        ));
    }
    Ok(info)
}

fn open_regular(path: &Path, removing: bool) -> Result<File> {
    if !metadata(path)?.is_file() {
        return Err(format!("Expected a file at {}", path.display()));
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // FILE_FLAG_OPEN_REPARSE_POINT. Check exclusive delete access in
        // staging before changing PATH or removing even one file.
        options.custom_flags(0x00200000).share_mode(1);
        if removing {
            options.access_mode(0x80010000).share_mode(0);
        }
    }
    let file = options
        .open(path)
        .map_err(|e| format!("Close SilicTS and retry. {}: {e}", path.display()))?;
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
        };
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: The borrowed file handle and output storage remain valid for the call.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
            return Err(io_error(io::Error::last_os_error()));
        }
        if info.nNumberOfLinks != 1 || info.dwFileAttributes & 0x400 != 0 {
            return Err(format!("Refusing a linked file at {}", path.display()));
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let _ = removing;
        if file.metadata().map_err(io_error)?.nlink() != 1 {
            return Err(format!("Refusing a linked file at {}", path.display()));
        }
    }
    Ok(file)
}

impl Release {
    // No installed executable is trusted to authorize its own deletion. The
    // embedded preview hash authenticates the entire inventory, including
    // files supplied by the separately downloaded GTK archive.
    fn inventory(&self, root: &Path, removing: bool) -> Result<Inventory> {
        for parent in root
            .join("engine")
            .ancestors()
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
        {
            if !metadata(parent)?.is_dir() {
                return Err(format!("Expected a directory at {}", parent.display()));
            }
        }
        let mut raw = Vec::new();
        open_regular(&root.join(PREVIEW), removing)?
            .take(8 * 1024 * 1024 + 1)
            .read_to_end(&mut raw)
            .map_err(io_error)?;
        if raw.len() > 8 * 1024 * 1024
            || format!("{:x}", Sha256::digest(&raw)) != self.preview_sha256
        {
            return Err(
                "The installed preview.json differs from this installer. Use the matching release."
                    .into(),
            );
        }
        let preview: Preview =
            serde_json::from_slice(&raw).map_err(|e| format!("Invalid preview.json: {e}"))?;
        if preview.version != self.version
            || preview.host != self.host
            || preview.protocol_version != self.protocol_version
            || preview.package_version != self.package_version
            || preview.aot_abi_version != self.aot_abi_version
            || preview.digest != self.inventory_sha256
            || preview.files.len()
                != self.entries - 1 + self.gtk.as_ref().map_or(0, |g| g.files.len())
        {
            return Err("Release inventory does not match the installer.".into());
        }
        let mut pending = HashMap::new();
        let mut folders = HashSet::new();
        for item in &preview.files {
            for (end, _) in item.path.match_indices('/') {
                folders.insert(&item.path[..end]);
            }
            if pending.insert(item.path.as_str(), item).is_some() || item.path == PREVIEW {
                return Err("Duplicate release inventory entry.".into());
            }
        }
        if !pending.contains_key("bin/silicts.exe") {
            return Err("Missing SilicTS launcher in the inventory.".into());
        }

        // Use only actual directory entries as paths. Reject unknown files
        // and even empty extra folders, without descending into them.
        let mut tree = Inventory {
            files: vec![],
            directories: vec![],
            bytes: raw.len() as u64,
        };
        let mut dirs = vec![root.to_owned()];
        while let Some(dir) = dirs.pop() {
            for entry in dir.read_dir().map_err(io_error)? {
                let file = entry.map_err(io_error)?.path();
                let name = file
                    .strip_prefix(root)
                    .unwrap()
                    .to_str()
                    .ok_or("Invalid release filename")?
                    .replace(std::path::MAIN_SEPARATOR, "/");
                let info = metadata(&file)?;
                if info.is_dir() {
                    if !folders.contains(name.as_str()) {
                        return Err(format!("Unexpected directory {name}"));
                    }
                    dirs.push(file);
                    continue;
                }
                if name != PREVIEW {
                    let item = pending
                        .remove(name.as_str())
                        .ok_or_else(|| format!("Unexpected file {name}"))?;
                    let input = open_regular(&file, removing)?;
                    let mut hash = Sha256::new();
                    if info.len() != item.bytes
                        || io::copy(&mut input.take(item.bytes), &mut hash).map_err(io_error)?
                            != item.bytes
                        || format!("{:x}", hash.finalize()) != item.sha256
                    {
                        return Err(format!("Modified release file {name}"));
                    }
                    tree.bytes = tree
                        .bytes
                        .checked_add(item.bytes)
                        .ok_or("Invalid release size")?;
                }
                tree.files.push(file);
            }
            tree.directories.push(dir);
        }
        let extra = self
            .gtk
            .as_ref()
            .map_or(0, |g| g.files.iter().map(|f| f.bytes).sum::<u64>());
        if !pending.is_empty()
            || tree.files.len() != preview.files.len() + 1
            || tree.bytes != self.unpacked_bytes + extra
        {
            return Err("Incomplete SilicTS installation. No files were removed.".into());
        }
        Ok(tree)
    }

    pub(super) fn uninstall(
        &self,
        local: &Path,
        apply: bool,
        modify_path: bool,
        deactivate: impl FnOnce(&Path) -> Result<()>,
    ) -> Result<()> {
        let dest = self.destination(local)?;
        let parent = dest.parent().unwrap();
        let bin = dest.join("bin");
        let tree = self.inventory(&dest, false)?;
        println!(
            "SilicTS {} at {} ({} verified files, {} bytes)",
            self.version,
            dest.display(),
            tree.files.len(),
            tree.bytes
        );
        if modify_path {
            println!(
                "Remove only {} from the user PATH if present.",
                bin.display()
            );
        }
        if !apply {
            println!("No changes made. Repeat --uninstall with --yes to remove this release.");
            return Ok(());
        }
        let _lock = super::install_lock(parent)?;
        // Never let a temporary-directory destructor recursively delete a
        // tree that failed validation or could not be restored.
        let stage = tempfile::Builder::new()
            .prefix(".uninstall-")
            .tempdir_in(parent)
            .map_err(io_error)?
            .keep();
        let moved = stage.join("bundle");
        if let Err(e) = move_release(&dest, &moved) {
            let _ = fs::remove_dir(&stage);
            return Err(format!(
                "Close SilicTS and retry. Could not move {}: {e}",
                dest.display()
            ));
        }
        let checked = self.inventory(&moved, true).and_then(|tree| {
            if modify_path {
                deactivate(&bin)?;
            }
            Ok(tree)
        });
        let tree = match checked {
            Ok(tree) => tree,
            Err(reason) => {
                move_release(&moved, &dest)
                    .map_err(|e| format!("{reason} Could not restore {}: {e}", moved.display()))?;
                let _ = fs::remove_dir(stage);
                return Err(reason);
            }
        };
        for file in tree.files {
            fs::remove_file(&file)
                .map_err(|e| format!("Could not remove {}: {e}", file.display()))?;
        }
        for dir in tree.directories.into_iter().rev().chain([stage]) {
            fs::remove_dir(&dir).map_err(|e| format!("Could not remove {}: {e}", dir.display()))?;
        }
        println!(
            "Removed SilicTS {}. Projects, other versions and shared tools were kept.",
            self.version
        );
        Ok(())
    }
}
