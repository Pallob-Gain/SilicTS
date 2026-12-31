// SilicTS firmware LVGL provisioning. Project license not selected.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { toolchainPaths } from './toolchain-paths.mjs';

const root = resolve(import.meta.dirname, '..');

export function ensureLvgl({ python, setup = false, environment = process.env } = {}) {
	const { managed, vendorRoot } = toolchainPaths({ root, environment });
	const directory = join(vendorRoot, 'vendor', 'lvgl');
	const args = [join(root, 'platforms/lvgl/setup.py')];
	if (managed) {
		// Verify the actual compiler inputs, even when the source stamp exists.
		args.push('--managed-destination', directory);
		if (!setup) args.push('--offline');
	} else {
		if (existsSync(join(directory, 'lvgl.h'))) return directory;
		if (!setup) throw new Error('LVGL source is not cached. Run python platforms/lvgl/setup.py or pass --setup.');
	}
	const result = spawnSync(python ?? environment.UVM_ESP_PYTHON ?? environment.UVM_PYTHON ?? 'python', args, { env: environment, encoding: 'utf8', windowsHide: true, timeout: 240000 });
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error('LVGL provisioning failed: ' + result.stderr.trim() + (setup ? '' : ' Run node tools/setup-lvgl.mjs.'));
	return directory;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		console.log('LVGL ready:', ensureLvgl({ setup: true }));
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
