// SilicTS release bootstrap. The signed executable covers its exact release manifest.
// Project license not selected.
use std::{env, fs, path::PathBuf};

fn main() {
    println!("cargo:rerun-if-env-changed=SILICTS_RELEASE_MANIFEST");
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("release.json");
    if let Some(path) = env::var_os("SILICTS_RELEASE_MANIFEST") {
        let path = PathBuf::from(path)
            .canonicalize()
            .expect("missing release manifest");
        println!("cargo:rerun-if-changed={}", path.display());
        fs::copy(path, out).unwrap();
    } else {
        // Development builds may run tests, but cannot install an unpinned package.
        fs::write(out, "").unwrap();
    }
}
