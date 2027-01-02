// SilicTS desktop simulator storage selection. MIT.
use crate::session::Session;
use gtk::{glib, prelude::*};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use uvm_runtime::filesystem::DriveFolder;

pub(crate) type Folders = BTreeMap<String, DriveFolder>;
const MAX_SETTINGS_BYTES: u64 = 64 * 1024;

#[derive(Clone, Serialize, Deserialize)]
struct Mapping {
    path: PathBuf,
    writable: bool,
}

type Choices = BTreeMap<String, Mapping>;

// Never load host permissions from a package, a project file, or the
// shareable display settings beside a package.
#[derive(Clone, Default)]
pub(crate) struct Settings {
    file: Option<PathBuf>,
    private: PathBuf,
    choices: Rc<RefCell<Choices>>,
    warning: Option<String>,
}

impl Settings {
    pub(crate) fn load(package: &Path, app: &Value, interactive: bool) -> Self {
        if app["drives"].as_array().is_none_or(Vec::is_empty) {
            return Self::default();
        }
        let package = fs::canonicalize(package).unwrap_or_else(|_| package.to_owned());
        let mut root = package.as_os_str().to_owned();
        root.push(".storage");
        let mut settings = Self {
            private: root.into(),
            ..Self::default()
        };
        if !interactive {
            return settings;
        }
        let Some(package) = package.to_str() else {
            settings.warning = Some("Folder selections will last for this session only.".into());
            return settings;
        };
        let identity = serde_json::json!([package, app["target"], app["revision"], app["drives"]]);
        if let Some(key) =
            glib::compute_checksum_for_string(glib::ChecksumType::Sha256, identity.to_string())
        {
            let dir = glib::user_config_dir();
            let file = fs::canonicalize(&dir)
                .unwrap_or(dir)
                .join("SilicTS/simulator/storage")
                .join(format!("{key}.json"));
            settings.file = Some(file.clone());
            match settings.restore(&file, app) {
                Ok(choices) => *settings.choices.borrow_mut() = choices,
                Err(message) => {
                    settings.warning = Some(format!("Could not load drive folders. {message}"))
                }
            }
        }
        settings
    }

    fn restore(&self, file: &Path, app: &Value) -> Result<Choices, String> {
        let file = match fs::File::open(file) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Choices::new()),
            Err(error) => return Err(error.to_string()),
        };
        let mut bytes = Vec::new();
        file.take(MAX_SETTINGS_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| e.to_string())?;
        if bytes.len() as u64 > MAX_SETTINGS_BYTES {
            return Err("Drive settings are too large.".into());
        }
        let choices: Choices = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
        for (drive, choice) in &choices {
            if !app["drives"]
                .as_array()
                .is_some_and(|drives| drives.iter().any(|d| d["name"] == *drive))
            {
                return Err("Unrecognized drive.".into());
            }
            // A removable folder may be offline. Retain the selection and let
            // mount report the error instead of writing to the default drive.
            self.validate(&choices, drive, &choice.path)?;
        }
        Ok(choices)
    }

    fn validate(&self, choices: &Choices, drive: &str, path: &Path) -> Result<(), String> {
        if !path.is_absolute()
            || path.parent().is_none()
            || path
                .components()
                .any(|c| c == std::path::Component::ParentDir)
        {
            return Err("Choose a dedicated folder below the drive root.".into());
        }
        if self
            .file
            .as_deref()
            .and_then(Path::parent)
            .is_some_and(|config| path.starts_with(config) || config.starts_with(path))
        {
            return Err("Keep drive folders separate from simulator settings.".into());
        }
        if path.starts_with(&self.private)
            || self.private.starts_with(path)
            || choices.iter().any(|(name, m)| {
                name != drive && (path.starts_with(&m.path) || m.path.starts_with(path))
            })
        {
            return Err(
                "Choose separate folders outside the application and its private storage.".into(),
            );
        }
        Ok(())
    }

    fn set(&self, drive: &str, mapping: Option<Mapping>) -> Result<(), String> {
        let mut choices = self.choices.borrow().clone();
        if let Some(mapping) = mapping {
            self.validate(&choices, drive, &mapping.path)?;
            choices.insert(drive.to_owned(), mapping);
        } else {
            choices.remove(drive);
        }
        if let Some(file) = &self.file {
            let bytes = serde_json::to_vec(&choices).map_err(|e| e.to_string())?;
            if bytes.len() as u64 > MAX_SETTINGS_BYTES {
                return Err("Drive settings are too large.".into());
            }
            fs::create_dir_all(file.parent().unwrap()).map_err(|e| e.to_string())?;
            glib::file_set_contents(file, &bytes).map_err(|e| e.to_string())?;
        }
        *self.choices.borrow_mut() = choices;
        Ok(())
    }

    /// The worker receives a snapshot at startup and on each reset. Changing
    /// the selection never redirects an operation on an already open handle.
    pub(crate) fn folders(&self) -> Folders {
        self.choices
            .borrow()
            .iter()
            .map(|(name, mapping)| {
                (
                    name.clone(),
                    DriveFolder {
                        path: mapping.path.clone(),
                        writable: mapping.writable,
                    },
                )
            })
            .collect()
    }
}

fn text(value: &str, class: &str) -> gtk::Label {
    let label = gtk::Label::new(Some(value));
    label.set_xalign(0.0);
    label.set_wrap(true);
    label.set_wrap_mode(gtk::pango::WrapMode::WordChar);
    label.set_max_width_chars(40);
    label.add_css_class(class);
    label
}

fn display(path: &Path) -> String {
    let value = path.to_string_lossy();
    #[cfg(windows)]
    if let Some(drive) = value.strip_prefix(r"\\?\") {
        return drive.to_owned();
    }
    value.into_owned()
}

async fn choose(
    window: &gtk::ApplicationWindow,
    drive: &str,
    current: &Path,
) -> Result<Option<Mapping>, String> {
    let dialog = gtk::FileChooserNative::new(
        Some(&format!("Choose folder for /{drive}")),
        Some(window),
        gtk::FileChooserAction::SelectFolder,
        Some("Choose"),
        Some("Cancel"),
    );
    dialog.set_modal(true);
    if current.is_dir() {
        let _ = dialog.set_current_folder(Some(&gtk::gio::File::for_path(current)));
    }
    if dialog.run_future().await != gtk::ResponseType::Accept {
        return Ok(None);
    }
    let selected = dialog
        .file()
        .and_then(|file| file.path())
        .ok_or("Choose a local folder.")?;
    let path = fs::canonicalize(&selected).map_err(|e| e.to_string())?;
    let confirm = gtk::MessageDialog::builder()
        .transient_for(window)
        .modal(true)
        .destroy_with_parent(true)
        .text(format!("Allow this app to use /{drive}?"))
        .secondary_text(format!(
            "{}\n\nRead only lets the app see files in this folder and its subfolders. Allow changes also lets it create, overwrite and delete files. This choice applies on reset and future launches until you change it.",
            display(&path)
        ))
        .build();
    confirm.add_button("Cancel", gtk::ResponseType::Cancel);
    confirm.add_button("Allow changes", gtk::ResponseType::Accept);
    confirm.add_button("Read only", gtk::ResponseType::Yes);
    confirm.set_default_response(gtk::ResponseType::Yes);
    let answer = confirm.run_future().await;
    confirm.close();
    let writable = match answer {
        gtk::ResponseType::Yes => false,
        gtk::ResponseType::Accept => true,
        _ => return Ok(None),
    };
    Ok(Some(Mapping { path, writable }))
}

pub(crate) fn panel(window: &gtk::ApplicationWindow, session: &Session) -> gtk::Box {
    let panel = gtk::Box::new(gtk::Orientation::Vertical, 10);
    panel.set_margin_start(14);
    panel.set_margin_end(14);
    panel.set_margin_top(14);
    panel.set_margin_bottom(14);
    let Some(drives) = session.application["drives"]
        .as_array()
        .filter(|drives| !drives.is_empty())
    else {
        panel.append(&text("No storage drives in this app", "section-title"));
        panel.append(&text(
            "Use @silicts/fs to access your board’s storage.",
            "muted",
        ));
        return panel;
    };
    let Some(settings) = session.storage() else {
        return panel;
    };
    panel.append(&text("Drive folders", "section-title"));
    panel.append(&text("Choose a folder for each drive, then reset the app to apply. Selected folders cannot be formatted.", "muted"));
    if let Some(message) = &settings.warning {
        panel.append(&text(message, "accent"));
    }
    for drive in drives {
        let Some(name) = drive["name"].as_str() else {
            continue;
        };
        let kind = match drive["type"].as_str() {
            Some("sdcard") => "SD card",
            Some("flash") => "Flash",
            Some("emmc") => "eMMC",
            _ => "Directory",
        };
        panel.append(&gtk::Separator::new(gtk::Orientation::Horizontal));
        panel.append(&text(&format!("/{name}    ·    {kind}"), "section-title"));
        let status = text("", "accent");
        let path = text("", "muted");
        path.set_selectable(true);
        path.set_ellipsize(gtk::pango::EllipsizeMode::Middle);
        path.set_wrap(false);
        panel.append(&path);
        let row = gtk::Box::new(gtk::Orientation::Horizontal, 8);
        let browse = gtk::Button::with_label("Choose folder…");
        let clear = gtk::Button::with_label("Use default");
        row.append(&browse);
        row.append(&clear);
        panel.append(&row);
        panel.append(&status);

        let settings = settings.clone();
        let name = name.to_owned();
        let initial = settings.private.join(&name);
        let default_folder = gtk::gio::File::for_path(&initial);
        let current = Rc::new(RefCell::new(initial.clone()));
        let refresh = {
            let settings = settings.clone();
            let name = name.clone();
            let current = current.clone();
            let clear = clear.downgrade();
            move |error: Option<String>| {
                let Some(clear) = clear.upgrade() else { return };
                let choices = settings.choices.borrow();
                let mapping = choices.get(&name);
                let folder = mapping.map_or(&initial, |choice| &choice.path);
                let mode = match mapping {
                    None if !folder.is_dir() => "No default folder yet. Choose an existing folder.",
                    None => "Default folder",
                    Some(mapping) if mapping.writable => "Read and write",
                    Some(_) => "Read only",
                };
                *current.borrow_mut() = folder.clone();
                clear.set_sensitive(mapping.is_some());
                let location = display(folder);
                path.set_text(&location);
                path.set_tooltip_text(Some(&location));
                status.set_text(error.as_deref().unwrap_or(mode));
            }
        };
        // A formatter or the user can create the private drive while the
        // simulator is open. Refresh on events, never on every frame.
        let update = refresh.clone();
        panel.connect_map(move |_| update(None));
        if let Ok(monitor) = default_folder.monitor_file(
            gtk::gio::FileMonitorFlags::NONE,
            gtk::gio::Cancellable::NONE,
        ) {
            let update = refresh.clone();
            monitor.connect_changed(move |_, _, _, _| update(None));
            panel.connect_destroy(move |_| {
                monitor.cancel();
            });
        }
        let window = window.downgrade();
        let update = refresh.clone();
        let store = settings.clone();
        let drive = name.clone();
        clear.connect_clicked(move |_| update(store.set(&drive, None).err()));
        browse.connect_clicked(move |_| {
            let Some(window) = window.upgrade() else {
                return;
            };
            let settings = settings.clone();
            let name = name.clone();
            let current = current.borrow().clone();
            let refresh = refresh.clone();
            glib::spawn_future_local(async move {
                match choose(&window, &name, &current).await {
                    Ok(Some(mapping)) => refresh(settings.set(&name, Some(mapping)).err()),
                    Ok(None) => (),
                    Err(error) => refresh(Some(error)),
                }
            });
        });
    }
    panel
}

#[cfg(test)]
#[path = "../../../tests/fixtures/compile-package.rs"]
mod fixture;

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[test]
    fn storage_selections_stay_outside_projects_and_apply_on_reset() {
        let root = std::env::temp_dir().join(format!("silicts-storage-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let root = fs::canonicalize(root).unwrap();
        let package = root.join("sample.uvm");
        let app = fixture::compile(
            r#"
            import * as fs from '@silicts/fs/promises';
            try {
                await fs.mount('flash');
                console.log(String(await fs.readFile('/flash/info.txt', 'utf8')));
                await fs.unmount('flash');
            } catch (error) {
                console.log('no storage');
            }
        "#,
        );
        fs::write(&package, app).unwrap();
        let folder = root.join("data");
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join("info.txt"), "selected folder").unwrap();
        let mut session = Session::load_async(&package, 0).unwrap();
        let settings = session.storage().unwrap().clone();
        let wait = |session: &mut Session, expected: &str| {
            let deadline = Instant::now() + Duration::from_secs(5);
            while session.is_busy() || !session.logs.iter().any(|log| log.text.contains(expected)) {
                session.poll().unwrap();
                assert!(
                    Instant::now() < deadline,
                    "Expected {expected}: {:?}",
                    session.logs
                );
                std::thread::sleep(Duration::from_millis(2));
            }
        };
        wait(&mut session, "no storage");
        let choice = Mapping {
            path: folder.clone(),
            writable: false,
        };
        settings.set("flash", Some(choice.clone())).unwrap();
        assert!(settings.set("sd", Some(choice)).is_err());
        assert!(
            settings
                .set(
                    "sd",
                    Some(Mapping {
                        path: settings.private.join("sd"),
                        writable: false
                    })
                )
                .is_err()
        );
        assert!(
            session
                .logs
                .iter()
                .all(|log| !log.text.contains("selected folder"))
        );
        session.command("reset").unwrap();
        wait(&mut session, "selected folder");
        settings.set("flash", None).unwrap();
        session.command("reset").unwrap();
        wait(&mut session, "no storage");
        session.close();
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn storage_restores_only_declared_folders_and_rejects_relative_paths() {
        let root =
            std::env::temp_dir().join(format!("silicts-storage-config-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let root = fs::canonicalize(root).unwrap();
        let file = root.join("settings/folders.json");
        let settings = Settings {
            file: Some(file.clone()),
            private: root.join("app.uvm.storage"),
            ..Default::default()
        };
        let app = serde_json::json!({"drives": [{"name":"sd"}]});
        let path = root.join("card");
        settings
            .set(
                "sd",
                Some(Mapping {
                    path: path.clone(),
                    writable: false,
                }),
            )
            .unwrap();
        let restored = settings.restore(&file, &app).unwrap();
        assert_eq!(restored["sd"].path, path);
        assert!(!restored["sd"].writable);
        assert!(
            settings
                .restore(&file, &serde_json::json!({"drives":[]}))
                .is_err()
        );
        assert!(
            settings
                .set(
                    "sd",
                    Some(Mapping {
                        path: "relative".into(),
                        writable: true
                    })
                )
                .is_err()
        );
        assert!(
            settings
                .set(
                    "sd",
                    Some(Mapping {
                        path: root.join("settings"),
                        writable: true
                    })
                )
                .is_err()
        );
        settings.set("sd", None).unwrap();
        assert!(settings.restore(&file, &app).unwrap().is_empty());
        fs::remove_dir_all(root).unwrap();
    }
}
