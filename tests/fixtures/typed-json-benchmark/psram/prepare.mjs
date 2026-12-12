// SilicTS offline benchmark provisioning. Project license not selected.
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { bindLibrary } from '../../../../tools/libraries.mjs';

const fixture = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(fixture, '../../../..');
const project = join(root, 'out/typed-json-psram');
mkdirSync(project, { recursive: true });
for (const file of ['main.ts', 'probe.cpp', 'probe.h']) copyFileSync(join(fixture, file), join(project, file));
const library = await bindLibrary(project, {
	header: 'probe.h', sources: ['probe.cpp'], name: 'json-probe', targets: ['esp32s3'], abiVersion: 1,
});
if (library.exports.length !== 3) throw new Error('Expected exactly three benchmark imports');
// bindLibrary generates the types, lock and registry symbols. probe.cpp
// implements those ABI slots directly, preserving the original text pointer.
writeFileSync(join(library.directory, 'wrapper.cpp'), '// ABI entries provided directly by probe.cpp.\n');
const built = spawnSync(process.execPath, [join(root, 'tools/silicts.mjs'), 'build', 'main.ts',
	'--target', 'ES3C28P', '-o', 'telemetry.uvm'], { cwd: project, stdio: 'inherit', windowsHide: true });
if (built.error) throw built.error;
if (built.status !== 0) process.exitCode = 1;
