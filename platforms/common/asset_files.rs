// uVM platform asset-file provider. Project license not yet selected.
// Included by desktop hosts; the portable VM has no filesystem dependency.
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use uvm_runtime::ExternalAssetSource;

pub struct AssetFiles {
    root: PathBuf,
}

impl AssetFiles {
    pub fn new(package_path: &Path) -> Result<Self, String> {
        let root = fs::canonicalize(
            package_path
                .parent()
                .filter(|path| !path.as_os_str().is_empty())
                .unwrap_or(Path::new(".")),
        )
        .map_err(|error| format!("Cannot resolve package directory: {error}"))?;
        Ok(Self { root })
    }
}

fn linked(metadata: &Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    false
}

#[cfg(windows)]
fn opened_path(file: &File) -> Result<PathBuf, String> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::AsRawHandle;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetFinalPathNameByHandleW(
            handle: *mut std::ffi::c_void,
            path: *mut u16,
            length: u32,
            flags: u32,
        ) -> u32;
    }
    let mut buffer = vec![0u16; 32768];
    // Query the actual opened handle, rather than trusting a pathname that may
    // have been replaced between validation and open.
    let length = unsafe {
        GetFinalPathNameByHandleW(
            file.as_raw_handle(),
            buffer.as_mut_ptr(),
            buffer.len() as u32,
            0,
        )
    };
    if length == 0 || length as usize >= buffer.len() {
        return Err(format!(
            "Cannot verify opened asset path: {}",
            std::io::Error::last_os_error()
        ));
    }
    Ok(PathBuf::from(OsString::from_wide(
        &buffer[..length as usize],
    )))
}

#[cfg(target_os = "linux")]
fn opened_path(file: &File) -> Result<PathBuf, String> {
    use std::os::fd::AsRawFd;
    fs::read_link(format!("/proc/self/fd/{}", file.as_raw_fd()))
        .map_err(|error| format!("Cannot verify opened asset path: {error}"))
}

/// A generated sidecar name: `assets/<64 lowercase hex>.<kind>`, where the kind
/// is an image pixel format (UVM36 adds the panel formats), raw web bytes or a font.
fn generated_path(path: &str) -> bool {
    let Some((digest, extension)) = path
        .strip_prefix("assets/")
        .and_then(|name| name.split_at_checked(64))
    else {
        return false;
    };
    digest
        .bytes()
        .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        && matches!(
            extension,
            ".rgba8" | ".rgb565" | ".rgb565a8" | ".bin" | ".ttf"
        )
}

impl AssetFiles {
    fn open_file(&self, path: &str) -> Result<File, String> {
        if !generated_path(path) {
            return Err("Invalid external asset path".into());
        }
        let directory = self.root.join("assets");
        let candidate = self.root.join(path);
        let directory_metadata = fs::symlink_metadata(&directory)
            .map_err(|error| format!("Cannot inspect asset directory: {error}"))?;
        let metadata = fs::symlink_metadata(&candidate)
            .map_err(|error| format!("Cannot inspect asset file: {error}"))?;
        if linked(&directory_metadata)
            || !directory_metadata.is_dir()
            || linked(&metadata)
            || !metadata.is_file()
        {
            return Err("External assets require a regular file and directory without symlinks or reparse points".into());
        }
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            // FILE_FLAG_OPEN_REPARSE_POINT: never follow a replaced file link.
            options.custom_flags(0x0020_0000);
        }
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::fs::OpenOptionsExt;
            // O_NOFOLLOW | O_NONBLOCK: reject links and avoid blocking if a
            // malicious replacement changes a regular file into a FIFO.
            options.custom_flags(0x20000 | 0x800);
        }
        #[cfg(not(any(windows, target_os = "linux")))]
        return Err("External asset files require a confined provider for this platform".into());
        #[cfg(any(windows, target_os = "linux"))]
        {
            let file = options
                .open(&candidate)
                .map_err(|error| format!("Cannot open asset file: {error}"))?;
            let metadata = file.metadata().map_err(|error| error.to_string())?;
            if !metadata.is_file() || linked(&metadata) {
                return Err("External asset is not a regular file".into());
            }
            let expected = fs::canonicalize(&candidate).map_err(|error| error.to_string())?;
            let resolved_directory =
                fs::canonicalize(&directory).map_err(|error| error.to_string())?;
            let actual = opened_path(&file)?;
            if actual != expected
                || !actual.starts_with(&self.root)
                || actual.parent() != Some(resolved_directory.as_path())
                || resolved_directory.parent() != Some(self.root.as_path())
            {
                return Err("External asset resolves outside its package asset directory".into());
            }
            // Recheck directory links after open as well. Handle-path checking
            // above protects against a swapped directory during the open.
            if linked(&fs::symlink_metadata(&directory).map_err(|error| error.to_string())?) {
                return Err("External asset directory is a symlink or reparse point".into());
            }
            Ok(file)
        }
    }
}

impl ExternalAssetSource for AssetFiles {
    fn open(&self, path: &str) -> Result<Box<dyn Read>, String> {
        Ok(Box::new(self.open_file(path)?))
    }
    fn open_at(&self, path: &str, offset: u64) -> Result<Box<dyn Read>, String> {
        let mut file = self.open_file(path)?;
        file.seek(SeekFrom::Start(offset))
            .map_err(|error| format!("Cannot seek resource file: {error}"))?;
        Ok(Box::new(file))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    struct Scratch(PathBuf);
    impl Scratch {
        fn new() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let root = std::env::temp_dir().join(format!(
                "uvm-asset-files-{}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos(),
                NEXT.fetch_add(1, Ordering::Relaxed),
            ));
            // Create exclusively so cleanup never owns an existing directory.
            fs::create_dir(&root).unwrap();
            Self(root)
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn name() -> String {
        format!("assets/{}.rgba8", "a".repeat(64))
    }

    #[test]
    fn raw_resource_paths_are_confined_and_seekable() {
        let scratch = Scratch::new();
        fs::create_dir(scratch.0.join("assets")).unwrap();
        let raw = format!("assets/{}.bin", "b".repeat(64));
        fs::write(scratch.0.join(&raw), b"original bytes").unwrap();
        let provider = AssetFiles::new(&scratch.0.join("app.uvm")).unwrap();
        let mut content = Vec::new();
        provider
            .open_at(&raw, 9)
            .unwrap()
            .read_to_end(&mut content)
            .unwrap();
        assert_eq!(content, b"bytes");
        assert!(provider.open("../outside.bin").is_err());
        let uppercase_path = format!("assets/{}.bin", "B".repeat(64));
        assert!(provider.open(&uppercase_path).is_err());
    }

    #[test]
    fn generated_paths_name_every_sidecar_kind() {
        let digest = "0123456789abcdef".repeat(4);
        for kind in ["rgba8", "rgb565", "rgb565a8", "bin", "ttf"] {
            assert!(generated_path(&format!("assets/{digest}.{kind}")), "{kind}");
        }
        for path in [
            format!("assets/{digest}.rgb888"),
            format!("assets/{digest}.rgb565."),
            format!("assets/{digest}rgb565"),
            format!("assets/{}.rgb565", &digest[1..]),
            format!("assets/{}g.rgb565", &digest[1..]),
            format!("assets/{}.rgb565", digest.to_uppercase()),
            format!("assets\\{digest}.rgb565"),
            format!("assets/é{}.rgb565", &digest[2..]),
        ] {
            assert!(!generated_path(&path), "{path}");
        }
    }

    #[test]
    fn provider_is_lazy_confined_and_works_after_package_directory_relocation() {
        let scratch = Scratch::new();
        let first = scratch.0.join("first");
        fs::create_dir(&first).unwrap();
        let initial = AssetFiles::new(&first.join("app.uvm")).unwrap();
        assert!(initial.open(&name()).is_err());
        fs::create_dir(first.join("assets")).unwrap();
        fs::write(first.join(name()), [0, 255, 128, 64]).unwrap();
        let mut bytes = Vec::new();
        initial
            .open(&name())
            .unwrap()
            .read_to_end(&mut bytes)
            .unwrap();
        assert_eq!(bytes, [0, 255, 128, 64]);
        for path in [
            "../secret",
            "assets/../secret",
            "C:/secret",
            "assets/file.rgba8",
        ] {
            assert!(initial.open(path).is_err());
        }
        let relocated = scratch.0.join("relocated");
        fs::rename(&first, &relocated).unwrap();
        let provider = AssetFiles::new(&relocated.join("app.uvm")).unwrap();
        let mut bytes = Vec::new();
        provider
            .open(&name())
            .unwrap()
            .read_to_end(&mut bytes)
            .unwrap();
        assert_eq!(bytes, [0, 255, 128, 64]);
        fs::remove_file(relocated.join(name())).unwrap();
        fs::create_dir(relocated.join(name())).unwrap();
        assert!(provider.open(&name()).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn provider_accepts_existing_asset_directory_with_different_case() {
        let scratch = Scratch::new();
        fs::create_dir(scratch.0.join("ASSETS")).unwrap();
        fs::write(scratch.0.join(name()), [1, 2, 3, 4]).unwrap();
        let provider = AssetFiles::new(&scratch.0.join("app.uvm")).unwrap();
        assert!(provider.open(&name()).is_ok());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn provider_rejects_symlinked_asset_directories_and_files() {
        use std::os::unix::fs::symlink;
        let scratch = Scratch::new();
        let outside = scratch.0.join("outside");
        let package = scratch.0.join("package");
        fs::create_dir(&outside).unwrap();
        fs::create_dir(&package).unwrap();
        let leaf = format!("{}.rgba8", "a".repeat(64));
        fs::write(outside.join(&leaf), [1, 2, 3, 4]).unwrap();
        symlink(&outside, package.join("assets")).unwrap();
        let provider = AssetFiles::new(&package.join("app.uvm")).unwrap();
        assert!(provider.open(&name()).is_err());
        fs::remove_file(package.join("assets")).unwrap();
        fs::create_dir(package.join("assets")).unwrap();
        symlink(outside.join(leaf), package.join(name())).unwrap();
        assert!(provider.open(&name()).is_err());
    }
}
