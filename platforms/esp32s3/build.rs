// uVM ESP32-S3 firmware build inputs. Project license not selected.
use std::{env, fs, path::PathBuf};
fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    for key in [
        "UVM_FIRMWARE_APP",
        "UVM_FIRMWARE_ASSETS",
        "UVM_FIRMWARE_MODE",
        "UVM_FIRMWARE_NETWORK",
        "UVM_FIRMWARE_FILESYSTEM",
        "UVM_FIRMWARE_AUDIO",
        "UVM_FIRMWARE_VIDEO",
        "UVM_FIRMWARE_TOUCH_DRIVER",
        "UVM_FIRMWARE_DISPLAY_DRIVER",
        "UVM_FIRMWARE_DISPLAY_SELECTOR",
        "UVM_FIRMWARE_TOUCH_PROFILE",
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
    println!("cargo:rustc-check-cfg=cfg(uvm_audio)");
    println!("cargo:rustc-check-cfg=cfg(uvm_video)");
    if env::var("UVM_FIRMWARE_VIDEO").as_deref()==Ok("1"){println!("cargo:rustc-cfg=uvm_video");}
    println!("cargo:rustc-check-cfg=cfg(uvm_touch)");
    println!("cargo:rustc-check-cfg=cfg(uvm_touch_profile)");
    for key in ["UVM_FIRMWARE_DISPLAY_DRIVER", "UVM_FIRMWARE_TOUCH_DRIVER", "UVM_FIRMWARE_DISPLAY_SELECTOR"] {
        let value = env::var(key).unwrap_or_else(|_| if key.ends_with("SELECTOR") { "0" } else { "none" }.into());
        assert!(!value.contains(['\n', '\r']), "invalid selected driver identity");
        println!("cargo:rustc-env={key}={value}");
    }
    let selector: u32 = env::var("UVM_FIRMWARE_DISPLAY_SELECTOR").unwrap_or_else(|_| "0".into()).parse().expect("invalid native display selector");
    fs::write(out.join("selected_driver.rs"), format!("pub const DISPLAY_SELECTOR: u32 = {selector};\n")).expect("write selected native driver");
    if env::var("UVM_FIRMWARE_TOUCH_DRIVER").is_ok_and(|id| !id.is_empty() && id != "none") {
        println!("cargo:rustc-cfg=uvm_touch");
        if env::var("UVM_FIRMWARE_TOUCH_PROFILE").as_deref() == Ok("1") {
            println!("cargo:rustc-cfg=uvm_touch_profile");
        }
    }
    if env::var("UVM_FIRMWARE_AUDIO").as_deref() == Ok("1") {
        println!("cargo:rustc-cfg=uvm_audio");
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
