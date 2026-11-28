// uVM LVGL native build. Project license not yet selected.
use std::{
    env, fs,
    path::{Path, PathBuf},
};

fn sources(path: &Path, files: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(path).expect("LVGL source directory").flatten() {
        let path = entry.path();
        if path.is_dir() {
            sources(&path, files);
        } else if path.extension().is_some_and(|ext| ext == "c") {
            files.push(path);
        }
    }
}

fn main() {
    let root = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").unwrap());
    let source = env::var_os("UVM_LVGL_SOURCE")
        .map(PathBuf::from)
        .unwrap_or_else(|| root.join("../../.cache/vendor/lvgl"));
    println!("cargo:rerun-if-env-changed=UVM_LVGL_SOURCE");
    if !source.join("src/lvgl.h").exists() && !source.join("lvgl.h").exists() {
        panic!("Pinned LVGL dependency missing. Run: python platforms/lvgl/setup.py");
    }
    println!(
        "cargo:rustc-env=UVM_LVGL_SOURCE={}",
        source.canonicalize().unwrap().display()
    );
    println!("cargo:rerun-if-changed=native");
    if env::var_os("CARGO_FEATURE_EXTERNAL_NATIVE").is_some() {
        return;
    }
    let mut files = Vec::new();
    sources(&source.join("src"), &mut files);
    files.sort();
    let mut build = cc::Build::new();
    build
        .files(files)
        .file(root.join("native/uvm_lvgl.c"))
        .include(&source)
        .include(root.join("native"))
        .define("LV_CONF_INCLUDE_SIMPLE", None)
        .define("LV_KCONFIG_IGNORE", None)
        .warnings(false)
        .flag_if_supported("-std=c11")
        .flag_if_supported("/std:c11")
        .compile("uvm_lvgl");
    if env::var("CARGO_CFG_TARGET_FAMILY").as_deref() == Ok("unix") {
        println!("cargo:rustc-link-lib=m");
    }
}
