// Compile behavioral fixtures through the current SilicTS package writer.
use std::path::Path;
use std::process::Command;

pub fn compile(source: &str) -> Vec<u8> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .find(|dir| dir.join("compiler/index.mjs").is_file())
        .expect("SilicTS compiler directory");
    let mut command = Command::new("node");
    command.current_dir(root).args([
        "--input-type=module",
        "-e",
        r#"
            import { compileSource } from './compiler/index.mjs';
            process.stdout.write(compileSource(process.argv[1], {
                target: 'desktop', fileName: 'fixture.ts'
            }));
        "#,
        "--",
        source,
    ]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let output = command.output().expect("Node.js for package fixture");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    output.stdout
}
