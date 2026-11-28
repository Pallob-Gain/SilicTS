// uVM CLI routing fixture. Project license not yet selected.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

export function nativeSimulatorStub(directory) {
	const source = join(directory, 'native-simulator.rs');
	const executable = join(directory, process.platform === 'win32' ? 'native-simulator.exe' : 'native-simulator');
	writeFileSync(source, `// uVM native CLI test fixture. No project license selected.
fn main() {
	println!("NATIVE_SIMULATOR");
	for argument in std::env::args().skip(1) { println!("{argument}"); }
}
`);
	const result = spawnSync('rustc', [source, '--crate-name', 'uvm_simulator_fixture', '-o', executable], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
	if (result.error || result.status !== 0) throw new Error(result.error?.message ?? result.stderr);
	return executable;
}
