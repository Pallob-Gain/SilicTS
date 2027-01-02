// uVM identity-bound desktop preview settings. Project license not yet selected.
use serde_json::{Value, json};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

const MAX_SETTINGS_BYTES: usize = 4096;
static TEMPORARY_ID: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Preview {
    pub hardware: String,
    pub width: u32,
    pub height: u32,
    pub source: String,
}

impl Default for Preview {
    fn default() -> Self {
        Self {
            hardware: "esp32s3".into(),
            width: 480,
            height: 480,
            source: "legacy default".into(),
        }
    }
}

pub fn validate_preview(preview: &Preview) -> Result<(), String> {
    if !matches!(preview.hardware.as_str(), "esp32s3" | "desktop") {
        return Err("Hardware must be esp32s3 or desktop".into());
    }
    if !(1..=4096).contains(&preview.width) || !(1..=4096).contains(&preview.height) {
        return Err("Display dimensions must be integers from 1 to 4096".into());
    }
    Ok(())
}

fn identity(application: &Value) -> Result<Value, String> {
    for key in ["target", "chip", "revision"] {
        if !application[key]
            .as_str()
            .is_some_and(|value| !value.is_empty() && value.chars().count() <= 256)
        {
            return Err(format!("Compiled application requires a valid {key}"));
        }
    }
    if !matches!(application["chip"].as_str(), Some("esp32s3" | "desktop")) {
        return Err("Unsupported compiled chip".into());
    }
    Ok(
        json!({"target":application["target"], "chip":application["chip"], "revision":application["revision"]}),
    )
}

fn dimensions(value: &Value) -> Result<(u32, u32), String> {
    let dimension = |key: &str| {
        value[key]
            .as_u64()
            .filter(|value| (1..=4096).contains(value))
            .map(|value| value as u32)
            .ok_or_else(|| "Display dimensions must be integers from 1 to 4096".to_owned())
    };
    Ok((dimension("width")?, dimension("height")?))
}

fn compiled(application: &Value) -> Result<Option<Preview>, String> {
    if application.is_null() {
        return Ok(None);
    }
    identity(application)?;
    let display = application
        .get("display")
        .ok_or("Compiled application requires display metadata")?;
    if display.is_null() {
        return Ok(None);
    }
    if !display["driver"]
        .as_str()
        .is_some_and(|value| !value.is_empty())
    {
        return Err("Compiled display requires a driver".into());
    }
    let (width, height) = dimensions(display)?;
    Ok(Some(Preview {
        hardware: application["chip"].as_str().unwrap().into(),
        width,
        height,
        source: "package default".into(),
    }))
}

pub fn resolve(
    application: &Value,
    saved: Option<&Preview>,
    hardware: Option<&str>,
    display: Option<(u32, u32)>,
) -> Result<Option<Preview>, String> {
    let base = compiled(application)?;
    if !application.is_null() {
        if hardware.is_some_and(|value| Some(value) != application["chip"].as_str()) {
            return Err("Hardware preview cannot change the compiled target".into());
        }
        if base.is_none() {
            if display.is_some() {
                return Err("This application has no display; a preview cannot add one".into());
            }
            return Ok(None);
        }
    }
    let mut preview = base.unwrap_or_default();
    if let Some(saved) = saved {
        validate_preview(saved)?;
        preview.width = saved.width;
        preview.height = saved.height;
        if application.is_null() {
            preview.hardware.clone_from(&saved.hardware);
        }
        preview.source = "saved preview".into();
    }
    if let Some(hardware) = hardware {
        preview.hardware = hardware.into();
    }
    if let Some((width, height)) = display {
        preview.width = width;
        preview.height = height;
        preview.source = "CLI preview".into();
    }
    validate_preview(&preview)?;
    Ok(Some(preview))
}

pub fn path_for(package: &Path) -> PathBuf {
    package.with_extension("simulator.json")
}

fn exact_keys(value: &Value, keys: &[&str]) -> bool {
    value.as_object().is_some_and(|object| {
        object.len() == keys.len() && keys.iter().all(|key| object.contains_key(*key))
    })
}

fn decode(value: &Value, application: &Value) -> Result<Option<Preview>, String> {
    let mut preview = Preview {
        source: "saved preview".into(),
        ..Preview::default()
    };
    if application.is_null() {
        if !exact_keys(value, &["version", "hardware", "width", "height"])
            || value["version"].as_u64() != Some(1)
        {
            return Err(
                "Legacy simulator settings require version 1, hardware, width and height".into(),
            );
        }
        preview.hardware = value["hardware"]
            .as_str()
            .ok_or("Saved hardware must be a string")?
            .into();
        (preview.width, preview.height) = dimensions(value)?;
    } else {
        let expected = identity(application)?;
        if value["version"].as_u64() == Some(1) {
            return Ok(None);
        }
        if !exact_keys(
            value,
            &["version", "application", "display", "previewOverride"],
        ) || value["version"].as_u64() != Some(2)
            || value["previewOverride"] != true
        {
            return Err(
                "Application preview settings require version 2 and previewOverride true".into(),
            );
        }
        let saved_identity = &value["application"];
        if !exact_keys(saved_identity, &["target", "chip", "revision"])
            || saved_identity
                .as_object()
                .unwrap()
                .values()
                .any(|value| !value.is_string())
        {
            return Err("Saved preview has an invalid application identity".into());
        }
        if saved_identity != &expected {
            return Ok(None);
        }
        if !exact_keys(&value["display"], &["width", "height"]) {
            return Err("Saved preview requires display width and height".into());
        }
        (preview.width, preview.height) = dimensions(&value["display"])?;
        preview.hardware = application["chip"].as_str().unwrap().into();
    }
    validate_preview(&preview)?;
    Ok(Some(preview))
}

pub fn load(path: &Path, application: &Value) -> Result<Option<Preview>, String> {
    let metadata = match fs::metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("Cannot inspect simulator settings: {error}")),
    };
    if !metadata.is_file() || metadata.len() > MAX_SETTINGS_BYTES as u64 {
        return Err("Simulator settings must be a regular file no larger than 4096 bytes".into());
    }
    let file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("Cannot read simulator settings: {error}")),
    };
    let mut bytes = Vec::new();
    file.take((MAX_SETTINGS_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    if bytes.len() > MAX_SETTINGS_BYTES {
        return Err("Simulator settings exceed 4096 bytes".into());
    }
    let value = serde_json::from_slice(&bytes)
        .map_err(|error| format!("Invalid simulator settings JSON: {error}"))?;
    decode(&value, application)
}

pub fn save(path: &Path, preview: &Preview, application: &Value) -> Result<(), String> {
    validate_preview(preview)?;
    let value = if application.is_null() {
        json!({"version":1,"hardware":preview.hardware,"width":preview.width,"height":preview.height})
    } else {
        let application_identity = identity(application)?;
        if compiled(application)?.is_none() {
            return Err(
                "A display preview cannot be saved for an application without a display".into(),
            );
        }
        if application["chip"].as_str() != Some(preview.hardware.as_str()) {
            return Err("Preview cannot change compiled hardware".into());
        }
        json!({"version":2,"application":application_identity,"display":{"width":preview.width,"height":preview.height},"previewOverride":true})
    };
    let bytes = serde_json::to_vec_pretty(&value).map_err(|error| error.to_string())?;
    let name = path
        .file_name()
        .ok_or("Settings path needs a filename")?
        .to_string_lossy();
    let temporary = path.with_file_name(format!(
        ".{name}.{}.{}.tmp",
        std::process::id(),
        TEMPORARY_ID.fetch_add(1, Ordering::Relaxed)
    ));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .map_err(|error| format!("Cannot create simulator settings: {error}"))?;
    let result = (|| -> Result<(), String> {
        file.write_all(&bytes).map_err(|error| error.to_string())?;
        file.write_all(b"\n").map_err(|error| error.to_string())?;
        file.sync_all().map_err(|error| error.to_string())?;
        drop(file);
        fs::rename(&temporary, path)
            .map_err(|error| format!("Cannot save simulator settings: {error}"))
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Directory(PathBuf);
    impl Directory {
        fn new() -> Self {
            let root = Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../..")
                .canonicalize()
                .unwrap();
            let path = root.join(".cache/native-settings-tests").join(format!(
                "{}-{}",
                std::process::id(),
                TEMPORARY_ID.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for Directory {
        fn drop(&mut self) {
            if let Ok(entries) = fs::read_dir(&self.0) {
                for entry in entries.flatten() {
                    let _ = fs::remove_file(entry.path());
                }
            }
            let _ = fs::remove_dir(&self.0);
        }
    }
    #[test]
    fn simulator_panel_uses_only_matching_package_metadata() {
        use crate::panel::{self, Edge};
        use gtk::glib;
        let directory = Directory::new();
        let package = directory.0.join("test.uvm");
        let map = package.with_added_extension("map.json");
        fs::write(&package, b"first").unwrap();
        assert_eq!(panel::load(&package), None);
        let digest = glib::compute_checksum_for_data(glib::ChecksumType::Sha256, b"first").unwrap();
        let metadata = |panel| {
            json!({
                "format": "silicts-source-map-v1", "packageSha256": digest.as_str(),
                "simulator": panel, "files": [], "functions": []
            })
            .to_string()
        };
        fs::write(&map, metadata(json!({"edge":"fillet", "cornerRadius":-2}))).unwrap();
        assert_eq!(panel::load(&package), None);
        fs::write(
            &map,
            metadata(json!({"edge":"fillet", "cornerRadius":15.5})),
        )
        .unwrap();
        assert_eq!(panel::load(&package), Some(Edge::Fillet { radius: 15.5 }));
        fs::write(&map, metadata(json!({"edge":"rounded"}))).unwrap();
        assert_eq!(panel::load(&package), Some(Edge::Rounded));
        fs::write(&package, b"second").unwrap();
        assert_eq!(panel::load(&package), None);
    }

    fn application() -> Value {
        json!({"target":"desktop","chip":"desktop","revision":"1","display":{"driver":"virtual","width":320,"height":240}})
    }
    #[test]
    fn package_cli_and_identity_bound_sidecars_have_explicit_precedence() {
        let app = application();
        assert_eq!(resolve(&app, None, None, None).unwrap().unwrap().width, 320);
        let mut saved = json!({"version":2,"application":{"target":"desktop","chip":"desktop","revision":"1"},"display":{"width":800,"height":480},"previewOverride":true});
        let preview = decode(&saved, &app).unwrap().unwrap();
        assert_eq!(
            resolve(&app, Some(&preview), None, None)
                .unwrap()
                .unwrap()
                .width,
            800
        );
        assert_eq!(
            resolve(&app, Some(&preview), None, Some((240, 240)))
                .unwrap()
                .unwrap()
                .width,
            240
        );
        saved["application"]["revision"] = json!("2");
        assert!(decode(&saved, &app).unwrap().is_none());
        assert!(
            decode(
                &json!({"version":1,"hardware":"esp32s3","width":480,"height":480}),
                &app
            )
            .unwrap()
            .is_none()
        );
        assert!(resolve(&app, None, Some("esp32s3"), None).is_err());
    }
    #[test]
    fn no_display_and_invalid_saved_dimensions_are_rejected() {
        let mut app = application();
        app["display"] = Value::Null;
        assert!(resolve(&app, None, None, None).unwrap().is_none());
        assert!(resolve(&app, None, None, Some((100, 100))).is_err());
        for width in [json!(true), json!(0), json!(4097), json!(1.5), json!("480")] {
            assert!(
                decode(
                    &json!({"version":1,"hardware":"esp32s3","width":width,"height":480}),
                    &Value::Null
                )
                .is_err()
            );
        }
    }

    #[test]
    fn sidecars_replace_atomically_and_invalid_saves_preserve_previous_settings() {
        let directory = Directory::new();
        let package = directory.0.join("program.demo.uvm");
        let path = path_for(&package);
        assert_eq!(path.file_name().unwrap(), "program.demo.simulator.json");
        let app = application();
        assert!(load(&path, &app).unwrap().is_none());
        let mut preview = resolve(&app, None, None, Some((800, 480)))
            .unwrap()
            .unwrap();
        save(&path, &preview, &app).unwrap();
        assert_eq!(load(&path, &app).unwrap().unwrap().width, 800);
        preview.width = 240;
        preview.height = 320;
        save(&path, &preview, &app).unwrap();
        assert_eq!(load(&path, &app).unwrap().unwrap().height, 320);
        assert_eq!(
            fs::read_dir(&directory.0).unwrap().count(),
            1,
            "No partial files remain"
        );
        let valid_bytes = fs::read(&path).unwrap();
        preview.width = 0;
        assert!(save(&path, &preview, &app).is_err());
        assert_eq!(fs::read(&path).unwrap(), valid_bytes);
        preview.width = 240;
        preview.hardware = "esp32s3".into();
        assert!(save(&path, &preview, &app).is_err());
        assert_eq!(fs::read(&path).unwrap(), valid_bytes);
        let mut different = app.clone();
        different["revision"] = json!("different");
        assert!(load(&path, &different).unwrap().is_none());
        assert!(load(&directory.0, &app).is_err());
    }

    #[test]
    fn malformed_oversized_and_mismatched_settings_never_override_the_package() {
        let directory = Directory::new();
        let path = directory.0.join("invalid.simulator.json");
        for bytes in [
            b"{".to_vec(),
            vec![b' '; MAX_SETTINGS_BYTES + 1],
            b"\xff".to_vec(),
        ] {
            fs::write(&path, bytes).unwrap();
            assert!(load(&path, &application()).is_err());
        }
        let mut value = json!({"version":2,"application":{"target":"desktop","chip":"desktop","revision":"1"},"display":{"width":800,"height":480},"previewOverride":true});
        for malformed in [json!(null), json!({"target":"desktop"}), json!(true)] {
            value["application"] = malformed;
            assert!(decode(&value, &application()).is_err());
        }
        assert!(decode(&json!({"version":2,"application":{"target":"desktop","chip":"desktop","revision":"1"},"display":{"width":800,"height":480},"previewOverride":false}), &application()).is_err());
    }
}
