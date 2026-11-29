// uVM ESP32-S3 firmware build inputs. Project license not selected.
use std::{env, fs, path::PathBuf};
fn main() {
    for key in [
        "UVM_FIRMWARE_APP",
        "UVM_FIRMWARE_ASSETS",
        "UVM_FIRMWARE_MODE",
        "UVM_FIRMWARE_NETWORK",
        "UVM_FIRMWARE_FILESYSTEM",
        "UVM_FIRMWARE_TOUCH_DRIVER",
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
    println!("cargo:rustc-check-cfg=cfg(uvm_network)");
    println!("cargo:rustc-check-cfg=cfg(uvm_filesystem)");
    println!("cargo:rustc-check-cfg=cfg(uvm_touch_ft6336g)");
    match env::var("UVM_FIRMWARE_TOUCH_DRIVER").as_deref() {
        Ok("ft6336g") => println!("cargo:rustc-cfg=uvm_touch_ft6336g"),
        Ok("none" | "") | Err(_) => {}
        Ok(driver) => panic!("unsupported firmware touch driver: {driver}"),
    }
    if env::var("UVM_FIRMWARE_FILESYSTEM").as_deref() == Ok("1") {
        println!("cargo:rustc-cfg=uvm_filesystem");
    }
    if env::var("UVM_FIRMWARE_NETWORK").as_deref() == Ok("1") {
        println!("cargo:rustc-cfg=uvm_network");
    }
    if env::var("UVM_FIRMWARE_MODE").as_deref() == Ok("aot") {
        println!("cargo:rustc-cfg=uvm_aot");
    }
}
