// SilicTS bootstrap tests. MIT.
use super::*;
use serde_json::json;

fn manifest() -> Value {
    json!({"schemaVersion":1,"host":"win32-x64","version":"1.2.3","archive":"SilicTS-1.2.3-win32-x64.zip",
        "bytes":12345,"entries":100,"unpackedBytes":40000,"sha256":"a".repeat(64),"inventorySha256":"b".repeat(64),"previewSha256":"c".repeat(64),
        "packageVersion":40,"aotAbiVersion":10,"protocolVersion":1})
}

#[test]
fn only_pinned_release_assets_can_be_selected() {
    let r = Release::parse(&manifest().to_string()).unwrap();
    assert_eq!(
        r.url(),
        "https://github.com/Pallob-Gain/SilicTS/releases/download/v1.2.3/SilicTS-1.2.3-win32-x64.zip"
    );
    for (name, value) in [
        ("archive", "../file"),
        ("version", "latest"),
        ("host", "linux-x64"),
        ("sha256", "bad"),
        ("previewSha256", "bad"),
        ("url", "other"),
    ] {
        let mut m = manifest();
        m[name] = json!(value);
        assert!(Release::parse(&m.to_string()).is_err());
    }
    assert!(Release::parse("").is_err());
}

#[test]
fn failed_download_and_bad_bytes_leave_other_versions_alone() {
    let root = tempfile::tempdir().unwrap();
    let old = root.path().join("1.2.2");
    fs::create_dir(&old).unwrap();
    fs::write(old.join("marker"), b"preserve").unwrap();
    let r = Release::parse(&manifest().to_string()).unwrap();
    assert!(
        r.install(&root.path().join(&r.version), false, |_, _, _| Err(
            "offline".into()
        ))
        .is_err()
    );
    assert!(
        r.install(&root.path().join(&r.version), false, |_, p, _| fs::write(
            p, b"damaged"
        )
        .map_err(io_error))
            .is_err()
    );
    assert!(!root.path().join("1.2.3").exists());
    assert_eq!(root.path().read_dir().unwrap().count(), 2); // The lock and the old version.
    fs::create_dir(root.path().join("1.2.3")).unwrap();
    assert!(
        r.install(&root.path().join(&r.version), false, |_, _, _| panic!(
            "must not replace an existing version"
        ))
        .is_err()
    );
    assert_eq!(fs::read(old.join("marker")).unwrap(), b"preserve");
}

#[test]
fn gtk_manifest_accepts_only_the_expected_kit_and_safe_paths() {
    let mut m = manifest();
    let entry = json!({"path":"engine/bin/gtk-4-1.dll", "bytes":2, "sha256":"a".repeat(64)});
    m["gtk"] = json!({"bytes":archive::Gtk::BYTES,"sha256":archive::Gtk::SHA256,"files":[entry]});
    assert!(Release::parse(&m.to_string()).is_ok());
    for (name, value) in [
        ("url", json!("https://other.invalid")),
        ("bytes", json!(1)),
        ("sha256", json!("0".repeat(64))),
        ("files", json!([])),
        ("files", json!([entry, entry])),
    ] {
        let mut bad = m.clone();
        bad["gtk"][name] = value;
        assert!(Release::parse(&bad.to_string()).is_err());
    }
    for path in [
        "bin/silicts.exe",
        "engine/../bad",
        "engine/x:y",
        "engine/nul.txt",
        r"engine/a\b",
    ] {
        m["gtk"]["files"][0]["path"] = json!(path);
        assert!(Release::parse(&m.to_string()).is_err());
    }
}

#[test]
fn portable_install_leaves_no_lock_and_refuses_existing_directories() {
    let root = tempfile::tempdir().unwrap();
    let dest = root.path().join("New folder");
    let r = Release::parse(&manifest().to_string()).unwrap();
    assert!(
        r.install(&dest, true, |_, _, _| Err("offline".into()))
            .is_err()
    );
    assert_eq!(root.path().read_dir().unwrap().count(), 0);
    fs::create_dir(&dest).unwrap();
    assert!(
        r.install(&dest, true, |_, _, _| panic!("download started"))
            .is_err()
    );
    assert_eq!(root.path().read_dir().unwrap().count(), 1);
}

// Opt-in check of an actual local bundle. Never calls the network or writes PATH.
#[test]
#[ignore = "requires a release build manifest and an independently prepared local ZIP"]
fn staged_release_smoke() {
    let r = Release::parse(MANIFEST).unwrap();
    let dir = tempfile::Builder::new()
        .prefix("SilicTS release check ")
        .tempdir()
        .unwrap();
    let source = PathBuf::from(env::var_os("SILICTS_TEST_ZIP").expect("test ZIP"));
    let dest = r.destination(dir.path()).unwrap();
    let bin = r
        .install(&dest, false, |url, p, n| {
            let input = if url == archive::Gtk::URL {
                PathBuf::from(env::var_os("SILICTS_TEST_GTK_ZIP").expect("test GTK ZIP"))
            } else {
                assert_eq!(url, r.url());
                source.clone()
            };
            assert_eq!(fs::copy(input, p).unwrap(), n);
            Ok(())
        })
        .unwrap();
    r.check(bin.parent().unwrap()).unwrap();
    let cli = bin.join("silicts.exe");
    let app = dir.path().join("my-counter");
    for (cwd, args) in [
        (dir.path(), &["new", "my-counter"][..]),
        (app.as_path(), &["check"][..]),
        (app.as_path(), &["sim", "--smoke"][..]),
    ] {
        let status = Command::new(&cli)
            .current_dir(cwd)
            .args(args)
            .status()
            .unwrap();
        assert!(status.success(), "{args:?}");
    }
    // Verify the matching inventory again after real launches, and keep the app.
    r.uninstall(dir.path(), true, false, |_| panic!("PATH changed"))
        .unwrap();
    assert!(!dest.exists());
    assert!(app.join("silicts.json").is_file());
}

// A fake per-user root and an injected PATH callback keep the real install
// and HKCU out of every removal test.
fn installed_fixture() -> (tempfile::TempDir, Release, PathBuf) {
    use sha2::{Digest, Sha256};
    let root = tempfile::tempdir().unwrap();
    let dest = root.path().join("Programs/SilicTS/releases/1.2.3");
    let mut files = vec![];
    let mut payload = 0;
    for name in [
        "bin/silicts.exe",
        "engine/node.exe",
        "notices/LICENSE",
        "engine/bin/gtk.dll",
    ] {
        let file = dest.join(name);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(&file, name).unwrap();
        files.push(json!({"path": name, "bytes": name.len(), "sha256": format!("{:x}", Sha256::digest(name.as_bytes()))}));
        payload += name.len();
    }
    let preview = json!({
        "host": "win32-x64", "version": "1.2.3", "protocolVersion":1, "packageVersion":40,
        "aotAbiVersion":10, "files":files, "digest":"b".repeat(64)
    })
    .to_string();
    fs::write(dest.join("engine/preview.json"), &preview).unwrap();
    let mut pinned = manifest();
    let gtk = files.last().unwrap();
    pinned["gtk"] =
        json!({"bytes":archive::Gtk::BYTES, "sha256":archive::Gtk::SHA256, "files":[gtk]});
    pinned["entries"] = json!(files.len());
    pinned["previewSha256"] = json!(format!("{:x}", Sha256::digest(preview.as_bytes())));
    pinned["unpackedBytes"] =
        json!(payload + preview.len() - gtk["bytes"].as_u64().unwrap() as usize);
    (root, Release::parse(&pinned.to_string()).unwrap(), dest)
}

#[test]
fn uninstall_is_preview_first_and_scoped_to_the_matching_default_release() {
    let (root, release, dest) = installed_fixture();
    assert!(release.destination(Path::new("relative")).is_err());
    assert!(
        release
            .destination(&root.path().join("elsewhere/.."))
            .is_err()
    );
    let sibling = dest.with_file_name("1.2.4");
    fs::create_dir(&sibling).unwrap();
    fs::write(sibling.join("other"), b"untouched").unwrap();
    fs::write(root.path().join("project"), b"source").unwrap();
    release
        .uninstall(root.path(), false, true, |_| panic!("dry-run changed PATH"))
        .unwrap();
    assert!(dest.join("bin/silicts.exe").is_file());
    assert!(!dest.with_file_name("install.lock").exists());
    let mut edited = None;
    release
        .uninstall(root.path(), true, true, |bin| {
            edited = Some(bin.to_owned());
            Ok(())
        })
        .unwrap();
    assert_eq!(edited.unwrap(), dest.join("bin"));
    assert!(!dest.exists());
    assert_eq!(fs::read(sibling.join("other")).unwrap(), b"untouched");
    assert_eq!(fs::read(root.path().join("project")).unwrap(), b"source");
}

#[test]
fn uninstall_refuses_changed_inventory_files_and_extras_including_empty_folders() {
    let (root, release, dest) = installed_fixture();
    let refuse = || {
        assert!(
            release
                .uninstall(root.path(), true, true, |_| panic!("PATH changed"))
                .is_err()
        );
        assert!(dest.is_dir());
    };
    for name in [
        "engine/preview.json",
        "bin/silicts.exe",
        "engine/bin/gtk.dll",
    ] {
        let path = dest.join(name);
        let original = fs::read(&path).unwrap();
        fs::write(&path, vec![b'X'; original.len()]).unwrap();
        refuse();
        fs::remove_file(&path).unwrap();
        refuse();
        fs::write(&path, original).unwrap();
    }
    let extra = dest.join("engine/my-app");
    fs::create_dir(&extra).unwrap();
    refuse();
    fs::write(extra.join("main.ts"), b"source").unwrap();
    refuse();
    assert_eq!(fs::read(extra.join("main.ts")).unwrap(), b"source");
    let another = installed_fixture();
    fs::write(another.2.join("engine/unlisted.txt"), b"data").unwrap();
    assert!(
        another
            .1
            .uninstall(another.0.path(), true, true, |_| panic!("PATH changed"))
            .is_err()
    );
}

#[test]
fn uninstall_rejects_shared_files_and_busy_installs_and_rolls_back_path_failure() {
    let (root, release, dest) = installed_fixture();
    let shared = root.path().join("shared");
    fs::hard_link(dest.join("engine/node.exe"), &shared).unwrap();
    let refuse = || {
        release
            .uninstall(root.path(), true, true, |_| panic!("PATH changed"))
            .unwrap_err()
    };
    assert!(refuse().contains("linked"));
    fs::remove_file(shared).unwrap();
    let guard = install_lock(dest.parent().unwrap()).unwrap();
    assert!(refuse().contains("in progress"));
    drop(guard);
    let error = release
        .uninstall(root.path(), true, true, |_| Err("PATH failure".into()))
        .unwrap_err();
    assert_eq!(error, "PATH failure");
    assert!(dest.join("bin/silicts.exe").is_file());
    release
        .uninstall(root.path(), true, false, |_| {
            panic!("--no-modify-path ignored")
        })
        .unwrap();
    assert!(!dest.exists());
}

#[cfg(windows)]
#[test]
fn uninstall_tolerates_a_brief_directory_lock_after_exit() {
    use std::os::windows::fs::OpenOptionsExt;
    let (root, release, dest) = installed_fixture();
    let busy = fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .custom_flags(0x02000000) // FILE_FLAG_BACKUP_SEMANTICS opens the directory.
        .open(&dest)
        .unwrap();
    assert!(fs::rename(&dest, dest.with_file_name("blocked")).is_err());
    let unlock = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(100));
        drop(busy);
    });
    release
        .uninstall(root.path(), true, false, |_| panic!("PATH changed"))
        .unwrap();
    unlock.join().unwrap();
    assert!(!dest.exists());
}

#[cfg(windows)]
#[test]
fn uninstall_does_not_remove_a_busy_release() {
    use std::os::windows::fs::OpenOptionsExt;
    let (root, release, dest) = installed_fixture();
    let _busy = fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(dest.join("engine/node.exe"))
        .unwrap();
    assert!(
        release
            .uninstall(root.path(), true, true, |_| panic!("PATH changed"))
            .is_err()
    );
    assert!(dest.join("bin/silicts.exe").is_file());
}
