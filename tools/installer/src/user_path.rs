// SilicTS per-user terminal activation. Project license not selected.
use std::path::Path;

#[cfg(any(windows, test))]
fn edit_path(old: &str, bin: &str, add: bool) -> Result<String, String> {
    if bin.is_empty() || bin.contains([';', '"', '\0', '%']) || old.contains('\0') {
        return Err("Cannot safely edit this PATH entry. Use --no-modify-path.".into());
    }
    let key = |s: &str| {
        s.trim()
            .trim_matches('"')
            .trim_end_matches(['/', '\\'])
            .replace('/', "\\")
            .to_lowercase()
    };
    let wanted = key(bin);
    let mut parts = Vec::new();
    if add {
        parts.push(bin);
    }
    // Keep unrelated entries (including quotes, empty entries and %variables%) verbatim.
    if !old.is_empty() {
        let mut quoted = false;
        for part in old.split(|c| {
            if c == '"' {
                quoted = !quoted;
            }
            c == ';' && !quoted
        }) {
            if key(part) != wanted {
                parts.push(part);
            }
        }
    }
    let result = parts.join(";");
    if result.encode_utf16().count() >= 32_767 {
        return Err("User PATH is too long. Use --no-modify-path.".into());
    }
    Ok(result)
}

pub(crate) fn activate(bin: &Path) -> Result<(), String> {
    update(bin, true)
}

pub(crate) fn deactivate(bin: &Path) -> Result<(), String> {
    update(bin, false)
}

#[cfg(windows)]
fn update(bin: &Path, add: bool) -> Result<(), String> {
    use std::{ffi::OsString, io::ErrorKind};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        HWND_BROADCAST, SMTO_ABORTIFHUNG, SendMessageTimeoutW, WM_SETTINGCHANGE,
    };
    use winreg::{
        RegKey,
        enums::*,
        types::{FromRegValue, ToRegValue},
    };

    let bin = bin
        .to_str()
        .filter(|_| bin.is_absolute())
        .ok_or("Expected an absolute SilicTS bin path")?;
    let error = |e: std::io::Error| format!("Cannot update user PATH: {e}");
    let root = RegKey::predef(HKEY_CURRENT_USER);
    let access = KEY_QUERY_VALUE | KEY_SET_VALUE;
    let env = if add {
        root.create_subkey_with_flags("Environment", access)
            .map_err(error)?
            .0
    } else {
        match root.open_subkey_with_flags("Environment", access) {
            Ok(env) => env,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(error(e)),
        }
    };
    // The process PATH also includes machine entries. Read only HKCU, without expansion.
    let (old, kind) = match env.get_raw_value("Path") {
        Ok(raw) => {
            if !matches!(raw.vtype, REG_SZ | REG_EXPAND_SZ) || raw.bytes.len() % 2 != 0 {
                return Err("Unexpected user PATH format. Use --no-modify-path.".into());
            }
            let path = OsString::from_reg_value(&raw)
                .map_err(error)?
                .into_string()
                .map_err(|_| "Cannot decode user PATH. Use --no-modify-path.")?;
            (path, raw.vtype)
        }
        Err(e) if e.kind() == ErrorKind::NotFound => (String::new(), REG_EXPAND_SZ),
        Err(e) => return Err(error(e)),
    };
    let new = edit_path(&old, bin, add)?;
    if new != old {
        let mut value = new.to_reg_value();
        value.vtype = kind;
        env.set_raw_value("Path", &value).map_err(error)?;
        // Best-effort notification for Explorer. The string has static lifetime.
        unsafe {
            SendMessageTimeoutW(
                HWND_BROADCAST,
                WM_SETTINGCHANGE,
                0,
                windows_sys::core::w!("Environment") as isize,
                SMTO_ABORTIFHUNG,
                1000,
                std::ptr::null_mut(),
            );
        }
    }
    Ok(())
}

#[cfg(not(windows))]
fn update(_: &Path, _: bool) -> Result<(), String> {
    Err("User PATH activation requires Windows.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn prepend(old: &str, bin: &str) -> Result<String, String> {
        edit_path(old, bin, true)
    }

    #[test]
    fn prepend_is_idempotent_and_preserves_other_entries() {
        let bin = r"C:\My Tools\bin";
        let old = r#"%APPDATA%\tools;"c:/my tools/BIN/";;"D:\a;b";C:\My Tools\bin;E:\工具;"#;
        let expected = r#"C:\My Tools\bin;%APPDATA%\tools;;"D:\a;b";E:\工具;"#;
        assert_eq!(prepend("", bin).unwrap(), bin);
        assert_eq!(prepend(old, bin).unwrap(), expected);
        assert_eq!(prepend(expected, bin).unwrap(), expected);
    }

    #[test]
    fn removal_edits_only_the_selected_user_bin() {
        let bin = r"C:\My Tools\1.2.3\bin";
        let old = r#"%APPDATA%\tools;"c:/my tools/1.2.3/BIN/";;"D:\a;b";C:\My Tools\1.2.3\bin;C:\My Tools\1.2.4\bin;C:\My Tools\1.2.3\bin-tools;"#;
        let expected =
            r#"%APPDATA%\tools;;"D:\a;b";C:\My Tools\1.2.4\bin;C:\My Tools\1.2.3\bin-tools;"#;
        assert_eq!(edit_path(old, bin, false).unwrap(), expected);
        assert_eq!(edit_path(expected, bin, false).unwrap(), expected);
        assert_eq!(edit_path(bin, bin, false).unwrap(), "");
        assert_eq!(edit_path("", bin, false).unwrap(), "");
    }

    #[test]
    fn invalid_values_do_not_silently_change_path() {
        assert!(prepend("", r"C:\A;B").is_err());
        assert!(prepend("a\0b", r"C:\bin").is_err());
        assert!(prepend(&"a".repeat(32_766), r"C:\bin").is_err());
    }
}
