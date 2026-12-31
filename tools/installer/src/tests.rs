// SilicTS bootstrap tests. MIT.
use super::*;
use serde_json::json;

fn manifest() -> Value {
    json!({"schemaVersion":1,"host":"win32-x64","version":"1.2.3","archive":"SilicTS-1.2.3-win32-x64.zip",
        "bytes":12345,"entries":100,"unpackedBytes":40000,"sha256":"a".repeat(64),"inventorySha256":"b".repeat(64),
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
    let bin = r
        .install(&dir.path().join(&r.version), false, |url, p, n| {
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
}
