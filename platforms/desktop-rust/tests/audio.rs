// Simulator integration through unchanged compiled audio bindings.
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};
use uvm_simulator::{audio::Settings, session::Session};

static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
struct Fixture(PathBuf);
impl Fixture {
    fn new(source: &str) -> Self {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let directory = root.join(".cache/rust-simulator-audio-tests").join(format!(
            "{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&directory).unwrap();
        let input = directory.join("main.ts");
        let output = directory.join("app.uvm");
        std::fs::write(&input, source).unwrap();
        let mut command = Command::new("node");
        command
            .current_dir(&root)
            .args(["tools/silicts.mjs", "build"])
            .arg(&input)
            .args(["--target", "ES3C28P", "-o"])
            .arg(&output);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        let result = command.output().unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        Self(output)
    }
    fn run(&self, settings: Settings) -> Vec<String> {
        let mut session =
            Session::load_async_with_audio(&self.0, uvm_runtime::DEFAULT_BUDGET, settings).unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            session.poll().unwrap();
            if session.logs.iter().any(|log| log.text == "DONE") {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "audio session timed out: {:?}",
                session.logs
            );
            std::thread::sleep(Duration::from_millis(5));
        }
        session.logs.iter().map(|log| log.text.clone()).collect()
    }
}

#[test]
fn compiled_audio_uses_selected_endpoint_and_silent_mode_keeps_same_package() {
    let fixture = Fixture::new(
        r#"import {open} from '@silicts/audio';
const device=await open(); console.log('MODE',device.simulated);
try {const bytes=await device.read(32,500);console.log('READ',bytes.length);} catch(error) {if (error instanceof Error) console.log('READ ERROR',error.message);}
await device.close(); console.log('DONE');"#,
    );
    let bytes = std::fs::read(&fixture.0).unwrap();
    let real = fixture.run(Settings {
        enabled: true,
        input: Some("__silicts_missing_input__".into()),
        output: Some("__silicts_missing_output__".into()),
    });
    assert_eq!(real.first().unwrap(), "MODE false");
    assert!(
        real.iter()
            .any(|line| line.starts_with("READ ERROR ENODEV:")),
        "{real:?}"
    );
    let silent = fixture.run(Settings::silent());
    assert_eq!(silent, vec!["MODE true", "READ 32", "DONE"]);
    assert_eq!(bytes, std::fs::read(&fixture.0).unwrap());
}

#[test]
#[ignore = "Explicit brief OS microphone/speaker check; captured samples are discarded"]
fn compiled_sdk_plays_and_captures_through_selected_system_endpoints() {
    let fixture = Fixture::new(
        r#"import {open} from '@silicts/audio';
const device=await open({sampleRate:16000,volume:10});
console.log('MODE',device.simulated);
const tone=Buffer.alloc(2048);
for (let sample=0;sample<1024;sample++) tone.writeInt16LE(Math.round(Math.sin(2*Math.PI*440*sample/16000)*2000),sample*2);
console.log('WROTE',await device.write(tone));
await device.drain();
console.log('DRAINED');
const captured=await device.read(1024,2000);
console.log('CAPTURED',captured.length);
await device.close();
console.log('DONE');"#,
    );
    let logs = fixture.run(Settings {
        enabled: true,
        input: Some("input:0".into()),
        output: Some("output:0".into()),
    });
    assert_eq!(
        logs,
        vec![
            "MODE false",
            "WROTE 2048",
            "DRAINED",
            "CAPTURED 1024",
            "DONE"
        ]
    );
    eprintln!("{logs:?}; capture bytes discarded with the runtime");
}
