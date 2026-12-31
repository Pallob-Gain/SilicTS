// SilicTS installer archive validation. Project license not selected.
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
