// uVM ESP32-S3 firmware build inputs. Project license not selected.
use std::{env, fs, path::PathBuf};
fn main() {
    for key in [
        "UVM_FIRMWARE_APP",
        "UVM_FIRMWARE_ASSETS",
        "UVM_FIRMWARE_MODE",
    ] {
        println!("cargo:rerun-if-env-changed={key}");
    }
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    for (key, name) in [
        ("UVM_FIRMWARE_APP", "app.rs"),
        ("UVM_FIRMWARE_ASSETS", "assets.rs"),
    ] {
        let input = env::var_os(key).expect("build with node tools/silicts.mjs firmware");
        println!("cargo:rerun-if-changed={}", PathBuf::from(&input).display());
        fs::copy(input, out.join(name)).expect("copy generated firmware source");
    }
    println!("cargo:rustc-check-cfg=cfg(uvm_aot)");
    if env::var("UVM_FIRMWARE_MODE").as_deref() == Ok("aot") {
        println!("cargo:rustc-cfg=uvm_aot");
    }
}
