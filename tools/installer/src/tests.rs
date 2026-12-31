// SilicTS bootstrap tests. Project license not selected.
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
        r.install(root.path(), |_, _, _| Err("offline".into()))
            .is_err()
    );
    assert!(
        r.install(root.path(), |_, p, _| fs::write(p, b"damaged")
            .map_err(io_error))
            .is_err()
    );
    assert!(!root.path().join("1.2.3").exists());
    assert_eq!(root.path().read_dir().unwrap().count(), 2); // The lock and the old version.
    fs::create_dir(root.path().join("1.2.3")).unwrap();
    assert!(
        r.install(root.path(), |_, _, _| panic!(
            "must not replace an existing version"
        ))
        .is_err()
    );
    assert_eq!(fs::read(old.join("marker")).unwrap(), b"preserve");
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
        .install(dir.path(), |url, p, n| {
            assert_eq!(url, r.url());
            assert_eq!(fs::copy(&source, p).unwrap(), n);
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
