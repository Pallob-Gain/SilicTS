// SilicTS installer archive validation. MIT.
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    error::Error,
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom},
    path::Path,
};
use zip::ZipArchive;

// Match the preview installer naming rules on every test host. This also
// excludes ADS, drive prefixes, alternate separators, 8.3 aliases and NUL.
fn valid_component(part: &str) -> bool {
    if part.is_empty()
        || part.ends_with('.')
        || !part
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._+@-".contains(&b))
    {
        return false;
    }
    let stem = part.split('.').next().unwrap().to_ascii_uppercase();
    !matches!(stem.as_str(), "CON" | "NUL" | "PRN" | "AUX")
        && !matches!(
            stem.as_bytes(),
            [b'C', b'O', b'M', b'1'..=b'9'] | [b'L', b'P', b'T', b'1'..=b'9']
        )
}

// ZIP 0.6's unix_mode loses the Windows reparse bit. Check the original
// external attributes in the central directory, as archive-preview.py does.
fn regular_entry(mut file: &File, header: u64) -> io::Result<bool> {
    file.seek(SeekFrom::Start(header + 38))?;
    let mut buf = [0; 4];
    file.read_exact(&mut buf)?;
    let attr = u32::from_le_bytes(buf);
    Ok(attr & 0x410 == 0 && matches!((attr >> 16) & 0o170000, 0 | 0o100000))
}

fn verified_archive(input: &Path, sha256: &str, bytes: u64) -> Result<File, Box<dyn Error>> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(1); // FILE_SHARE_READ only while verifying and unpacking.
    }
    let file = options.open(input)?;
    let mut hash = Sha256::new();
    if file.metadata()?.len() != bytes
        || io::copy(&mut (&file).take(bytes), &mut hash)? != bytes
        || format!("{:x}", hash.finalize()) != sha256
    {
        return Err("archive size or SHA-256 mismatch".into());
    }
    Ok(file)
}

/// The caller owns a private, fresh temporary directory and discards it on error.
pub(crate) fn extract(
    input: &Path,
    empty_dir: &Path,
    sha256: &str,
    bytes: u64,
    expanded: u64,
    entries: usize,
) -> Result<(), String> {
    unpack(input, empty_dir, sha256, bytes, expanded, entries)
        .map_err(|e| format!("Cannot install SilicTS archive: {e}"))
}

fn unpack(
    input: &Path,
    dir: &Path,
    sha256: &str,
    bytes: u64,
    expanded: u64,
    entries: usize,
) -> Result<(), Box<dyn Error>> {
    let meta = dir.symlink_metadata()?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Err("staging directory is a reparse point".into());
        }
    }
    if !meta.is_dir() || dir.read_dir()?.next().is_some() {
        return Err("expected an empty staging directory".into());
    }
    let file = verified_archive(input, sha256, bytes)?;
    let mut zip = ZipArchive::new(&file)?;
    if zip.len() != entries {
        return Err("archive entry count mismatch".into());
    }
    // Check all metadata before writing anything. Keys are case-insensitive,
    // values preserve original spelling and a trailing slash for directories.
    let mut names = HashMap::new();
    let mut remaining = expanded;
    for i in 0..entries {
        let item = zip.by_index_raw(i)?;
        let name = item.name();
        if !matches!(
            name.split_once('/'),
            Some(("bin" | "engine" | "notices", _))
        ) || !name.split('/').all(valid_component)
            || item.name_raw() != name.as_bytes()
            || !regular_entry(&file, item.central_header_start())?
            || names
                .insert(name.to_ascii_lowercase(), name.to_owned())
                .is_some()
        {
            return Err(format!("invalid or duplicate archive entry {name}").into());
        }
        for (end, _) in name.match_indices('/') {
            let parent = &name[..=end];
            let original = names
                .entry(name[..end].to_ascii_lowercase())
                .or_insert_with(|| parent.to_owned());
            if original.as_str() != parent {
                return Err(format!("conflicting archive directory {parent}").into());
            }
        }
        remaining = remaining
            .checked_sub(item.size())
            .ok_or("archive expands beyond expected size")?;
    }
    for required in ["bin/silicts.exe", "engine/preview.json"] {
        if names.get(required).map(String::as_str) != Some(required) {
            return Err(format!("missing {required}").into());
        }
    }
    if remaining != 0 {
        return Err("archive expanded size mismatch".into());
    }
    for i in 0..entries {
        let mut item = zip.by_index(i)?;
        let path = dir.join(item.name());
        fs::create_dir_all(path.parent().ok_or("missing entry parent")?)?;
        let mut output = File::create_new(&path)?;
        let size = item.size();
        // Force the decoder's EOF/CRC check without writing any excess bytes.
        if io::copy(&mut item.by_ref().take(size), &mut output)? != size
            || item.read(&mut [0])? != 0
        {
            return Err(format!("wrong expanded size for {}", item.name()).into());
        }
    }
    Ok(())
}

// The release carries only the exact subset required by its simulator. The
// extractor never uses a name from the third-party archive as a disk path.
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Gtk {
    pub bytes: u64,
    sha256: String,
    pub files: Vec<GtkFile>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct GtkFile {
    path: String,
    pub bytes: u64,
    sha256: String,
}

impl Gtk {
    pub const URL: &'static str = "https://github.com/wingtk/gvsbuild/releases/download/2024.12.0/GTK4_Gvsbuild_2024.12.0_x64.zip";
    pub const SHA256: &'static str =
        "d70b905047a590fa69b7c292c2cfa2281071a39a46a8e8e522cce8756b5370ef";
    pub const BYTES: u64 = 193_112_032;

    pub fn validate(&self) -> Result<(), String> {
        if self.bytes != Self::BYTES || self.sha256 != Self::SHA256 || self.files.is_empty() {
            return Err("Unrecognized GTK kit".into());
        }
        let mut paths = std::collections::HashSet::new();
        for file in &self.files {
            if !file.path.starts_with("engine/")
                || !file.path.split('/').all(valid_component)
                || !paths.insert(file.path.to_ascii_lowercase())
                || !super::valid_hash(&file.sha256)
            {
                return Err(format!("Invalid GTK file {}", file.path));
            }
        }
        Ok(())
    }

    pub fn extract(&self, input: &Path, dir: &Path) -> Result<(), String> {
        self.unpack_files(input, dir)
            .map_err(|e| format!("Cannot install the GTK simulator files: {e}"))
    }

    fn unpack_files(&self, input: &Path, dir: &Path) -> Result<(), Box<dyn Error>> {
        let file = verified_archive(input, &self.sha256, self.bytes)?;
        let mut zip = ZipArchive::new(&file)?;
        let mut wanted = HashMap::new();
        for entry in &self.files {
            wanted.insert(
                entry
                    .path
                    .strip_prefix("engine/")
                    .ok_or("invalid GTK path")?
                    .to_ascii_lowercase(),
                (entry, None),
            );
        }
        for i in 0..zip.len() {
            let item = zip.by_index_raw(i)?;
            let key = item.name().replace('\\', "/").to_ascii_lowercase();
            if let Some((entry, slot)) = wanted.get_mut(&key) {
                if slot.replace(i).is_some()
                    || item.size() != entry.bytes
                    || !regular_entry(&file, item.central_header_start())?
                {
                    return Err(format!("Duplicate or invalid GTK member {key}").into());
                }
            }
        }
        let mut buffer = vec![0u8; 64 * 1024];
        for (key, (entry, index)) in wanted {
            let mut item =
                zip.by_index(index.ok_or_else(|| format!("Missing GTK member {key}"))?)?;
            let path = dir.join(&entry.path);
            fs::create_dir_all(path.parent().ok_or("missing GTK entry parent")?)?;
            let mut output = File::create_new(path)?;
            let mut hash = Sha256::new();
            let mut left = entry.bytes;
            while left != 0 {
                let length = left.min(buffer.len() as u64) as usize;
                let chunk = &mut buffer[..length];
                item.read_exact(chunk)?;
                std::io::Write::write_all(&mut output, chunk)?;
                hash.update(chunk);
                left -= length as u64;
            }
            if item.read(&mut [0])? != 0 || format!("{:x}", hash.finalize()) != entry.sha256 {
                return Err(format!("GTK content mismatch for {key}").into());
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Cursor, Write};
    use zip::{ZipWriter, write::FileOptions};

    const REQUIRED: [&str; 2] = ["bin/silicts.exe", "engine/preview.json"];

    fn archive(names: &[&str]) -> Vec<u8> {
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        for &name in names {
            zip.start_file(name, FileOptions::default()).unwrap();
            zip.write_all(b"ok").unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    fn install(data: &[u8], entries: usize, expanded: u64, expected: &str) -> Result<(), String> {
        let root = tempfile::tempdir().unwrap();
        let input = root.path().join("release.zip");
        let dir = root.path().join("stage");
        fs::create_dir(&dir).unwrap();
        fs::write(&input, data).unwrap();
        let digest = format!("{:x}", Sha256::digest(data));
        let result = extract(
            &input,
            &dir,
            if expected.is_empty() {
                &digest
            } else {
                expected
            },
            data.len() as u64,
            expanded,
            entries,
        );
        if result.is_ok() {
            for name in REQUIRED {
                assert_eq!(fs::read(dir.join(name)).unwrap(), b"ok");
            }
        } else {
            assert_eq!(dir.read_dir().unwrap().count(), 0);
        }
        result
    }

    fn fixture(data: &[u8]) -> Gtk {
        Gtk {
            bytes: data.len() as u64,
            sha256: format!("{:x}", Sha256::digest(data)),
            files: vec![GtkFile {
                path: "engine/bin/gtk.dll".into(),
                bytes: 2,
                sha256: format!("{:x}", Sha256::digest(b"ok")),
            }],
        }
    }

    #[test]
    fn gtk_extracts_only_pinned_paths_and_never_replaces_an_existing_file() {
        let root = tempfile::tempdir().unwrap();
        let input = root.path().join("kit.zip");
        let data = archive(&[r"BIN\GTK.DLL", "share/unused.png", "engine/preview.json"]);
        fs::write(&input, &data).unwrap();
        let kit = fixture(&data);
        kit.extract(&input, root.path()).unwrap();
        let target = root.path().join("engine/bin/gtk.dll");
        assert_eq!(fs::read(&target).unwrap(), b"ok");
        assert!(!root.path().join("engine/share").exists());
        assert!(!root.path().join("engine/engine").exists());
        fs::write(&target, b"preserve").unwrap();
        assert!(kit.extract(&input, root.path()).is_err());
        assert_eq!(fs::read(target).unwrap(), b"preserve");
    }

    #[test]
    fn gtk_checks_both_digests_size_and_unambiguous_member_presence() {
        for names in [
            &["bin/missing.dll"][..],
            &["bin/gtk.dll", r"BIN\GTK.dll"][..],
            &["bin/gtk.dll"][..],
        ] {
            let data = archive(names);
            let root = tempfile::tempdir().unwrap();
            let input = root.path().join("kit.zip");
            fs::write(&input, &data).unwrap();
            let mut kit = fixture(&data);
            if names == ["bin/gtk.dll"] {
                kit.sha256 = "0".repeat(64);
                assert!(kit.extract(&input, root.path()).is_err());
                kit = fixture(&data);
                kit.files[0].bytes = 1;
                assert!(kit.extract(&input, root.path()).is_err());
                kit = fixture(&data);
                kit.files[0].sha256 = "0".repeat(64);
            }
            assert!(kit.extract(&input, root.path()).is_err());
        }
    }

    #[test]
    fn checks_release_and_required_files_before_writing() {
        let data = archive(&REQUIRED);
        install(&data, 2, 4, "").unwrap();
        assert!(install(&data, 2, 4, &"0".repeat(64)).is_err());
        assert!(install(&data, 1, 4, "").is_err());
        assert!(install(&data, 2, 3, "").is_err());
        assert!(install(&data, 2, 5, "").is_err());
        assert!(install(&archive(&REQUIRED[..1]), 1, 2, "").is_err());
    }

    #[test]
    fn rejects_ambiguous_and_non_regular_members() {
        for name in [
            "other/one",
            "engine/../bad",
            "engine/./x",
            "engine//x",
            "engine/a:b",
            "engine/end.",
            "engine/AuX.foo",
            "engine/COM9.txt",
            "engine/a\\b",
            "bin/silicts.exe",
            "bin/Silicts.EXE",
            "engine/preview.json/foo",
        ] {
            let data = archive(&[REQUIRED[0], REQUIRED[1], name]);
            assert!(install(&data, 3, 6, "").is_err(), "{name}");
        }
        for attr in [0x400u32, 0x10, 0o120777 << 16] {
            let mut data = archive(&REQUIRED);
            let offset = data.windows(4).position(|w| w == b"PK\x01\x02").unwrap() + 38;
            data[offset..offset + 4].copy_from_slice(&attr.to_le_bytes());
            assert!(install(&data, 2, 4, "").is_err());
        }
    }
}
