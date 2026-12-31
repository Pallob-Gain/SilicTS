// SilicTS device preview comparison. Project license not selected.
// Compare verified AOT output. Never edit a build or open a device.
import { deepStrictEqual, equal } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ensureEspTools } from './setup-esp.mjs';

const sha = data => createHash('sha256').update(data).digest('hex');

async function compare(left, right) {
	const { env, gcc } = await ensureEspTools();
	const objcopy = gcc.replace(/gcc(.exe)?$/, 'objcopy$1');
	const tmp = mkdtempSync(join(tmpdir(), 'silicts-compare-'));
	try {
		function image(dir, name) {
			const bytes = file => readFileSync(join(dir, file));
			const m = JSON.parse(bytes('firmware.json'));
			equal(m.format, 'uvm-firmware-v1');
			equal(m.mode, 'aot');
			equal(m.packageSha256, sha(bytes('application.uvm')));
			// Source locations depend on the directory containing the project.
			const file = join(tmp, name + '.o');
			execFileSync(objcopy, ['--strip-debug', join(dir, 'application.o'), file], { env, windowsHide: true });
			const inputs = {
				package: m.packageSha256, fixed: sha(bytes('application.fixed')), assets: sha(bytes('assets.bin')),
				drivers: sha(bytes('drivers.json')), sdkconfig: sha(bytes('project/sdkconfig')),
				partitions: sha(bytes('build/partition_table/partition-table.bin')),
				applicationObject: sha(readFileSync(file)), target: m.target, console: m.console,
				features: m.features, layout: m.nativeLayout, buildOptions: m.buildOptions,
				nativeLibraries: m.nativeLibraries, memory: m.memory, flashLayout: m.flashLayout,
				staticRam: m.sizeReport.ram.staticInternal.usedBytes,
			};
			return { inputs, flashBytes: m.applicationBytes, application: sha(bytes('firmware.bin')),
				merged: sha(bytes('firmware-merged.bin')) };
		}
		const source = image(left, 'source'), installed = image(right, 'installed');
		const { inputs, ...before } = source;
		const { inputs: other, ...after } = installed;
		console.log(JSON.stringify({ source: before, installed: after,
			byteIdentical: before.merged === after.merged, flashDeltaBytes: after.flashBytes - before.flashBytes }, null, 2));
		deepStrictEqual(other, inputs, 'Different native application code or target configuration');
		console.log('Matching native application object, package, assets, drivers, configuration and static RAM for', inputs.target);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}

if (process.argv.length !== 4) throw new Error('Usage: node tools/compare-device-builds.mjs SOURCE-DIRECTORY INSTALLED-DIRECTORY');
await compare(resolve(process.argv[2]), resolve(process.argv[3]));
