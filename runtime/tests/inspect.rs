// uVM prototype. Project license has not yet been selected.
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

#[path = "../../tests/fixtures/compile-package.rs"]
mod fixture;

#[test]
fn inspect_cli_validates_metadata_without_startup_gpio_writes_or_logs() {
    let bytes = fixture::compile(
        r#"
            import { gpio } from '@silicts/hardware';
            const led = gpio.output({ pin: 2, initial: false });
            led.write(true);
            console.log('startup executed');
            while (true) {}
        "#,
    );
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
