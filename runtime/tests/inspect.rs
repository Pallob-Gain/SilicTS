// uVM prototype. Project license has not yet been selected.
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

fn u16_value(bytes: &mut Vec<u8>, value: u16) {
    bytes.extend_from_slice(&value.to_le_bytes());
}
fn u32_value(bytes: &mut Vec<u8>, value: u32) {
    bytes.extend_from_slice(&value.to_le_bytes());
}
fn string(bytes: &mut Vec<u8>, value: &str) {
    u32_value(bytes, value.len() as u32);
    bytes.extend_from_slice(value.as_bytes());
}

#[test]
fn inspect_cli_validates_metadata_without_startup_gpio_writes_or_logs() {
    let mut payload = Vec::new();
    u16_value(&mut payload, 3);
    payload.push(3);
    string(&mut payload, "main");
    payload.push(3);
    string(&mut payload, "startup executed");
    payload.extend_from_slice(&[2, 1]); // boolean true
    u16_value(&mut payload, 0); // states
    u16_value(&mut payload, 1); // functions
    u16_value(&mut payload, 0); // name
    u16_value(&mut payload, 1); // registers
    u32_value(&mut payload, 5); // instructions
    for (opcode, a, b, c) in [
        (0u8, 0u8, 2u16, 0u32),
        (19, 0, 0, 0),
        (0, 0, 1, 0),
        (18, 0, 0, 0),
        (14, 0, 0, 4),
    ] {
        payload.extend_from_slice(&[opcode, a]);
        u16_value(&mut payload, b);
        u32_value(&mut payload, c);
    }
    for _ in 0..3 {
        u16_value(&mut payload, 0);
    } // widgets, bindings, events
    u16_value(&mut payload, 0); // startup
    for value in ["desktop", "desktop", "1"] {
        string(&mut payload, value);
    }
    u16_value(&mut payload, 0); // buses
    u16_value(&mut payload, 1); // gpios
    u16_value(&mut payload, 2); // pin
    payload.extend_from_slice(&[1, 0, 0]); // output, initial false, no pull
    payload.push(0); // no display
    let mut crc = u32::MAX;
    for byte in &payload {
        crc ^= u32::from(*byte);
        for _ in 0..8 {
            crc = (crc >> 1) ^ (0xedb88320 & 0u32.wrapping_sub(crc & 1));
        }
    }
    let mut bytes = b"UVM2".to_vec();
    u16_value(&mut bytes, 2);
    u16_value(&mut bytes, 2);
    u32_value(&mut bytes, payload.len() as u32);
    u32_value(&mut bytes, !crc);
    bytes.extend_from_slice(&payload);
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let path =
        std::env::temp_dir().join(format!("uvm-inspect-{}-{unique}.uvm", std::process::id()));
    struct Cleanup(std::path::PathBuf);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }
    let _cleanup = Cleanup(path.clone());
    std::fs::write(&path, bytes).unwrap();
    let inspect = Command::new(env!("CARGO_BIN_EXE_uvm-runtime"))
        .arg(&path)
        .arg("--inspect")
        .output()
        .unwrap();
    assert!(
        inspect.status.success(),
        "{}",
        String::from_utf8_lossy(&inspect.stderr)
    );
    let output = String::from_utf8(inspect.stdout).unwrap();
    assert_eq!(output.lines().count(), 1);
    assert!(output.starts_with("{\"type\":\"package\",\"application\":"));
    assert!(output.contains("\"initial\":false"));
    assert!(!output.contains("startup executed"));
    assert!(!output.contains("\"logs\""));
    let execute = Command::new(env!("CARGO_BIN_EXE_uvm-runtime"))
        .arg(&path)
        .args(["--budget", "10"])
        .output()
        .unwrap();
    assert!(!execute.status.success());
    assert!(execute.stderr.is_empty());
    // One binary SNAPSHOT frame: magic, type, length, payload, CRC.
    let frame = execute.stdout;
    assert_eq!(&frame[..3], &[0x00, 0x55, uvm_runtime::protocol::SNAPSHOT]);
    let length = u32::from_le_bytes(frame[3..7].try_into().unwrap()) as usize;
    assert_eq!(frame.len(), 11 + length);
    let snapshot = uvm_runtime::protocol::Snapshot::decode(&frame[7..7 + length]).unwrap();
    assert!(snapshot.faulted);
    let failure = snapshot.failure.unwrap();
    assert!(failure.message.contains("budget exhausted"), "{failure}");
    assert_eq!(snapshot.logs.len(), 1);
    assert_eq!(snapshot.logs[0].text, "startup executed");
}
