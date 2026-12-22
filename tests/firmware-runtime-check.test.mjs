// SilicTS runtime feature selections on the ESP32-S3 target. Project license not yet selected.
// Host builds take the not(espidf) side of every feature gate, so an item that
// a selection forgets only fails to resolve in a firmware build.
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ensureEspTools } from '../tools/setup-esp.mjs';
import { firmwareRustEnvironment } from '../tools/firmware.mjs';
import { firmwareBlockReuse, firmwareComponents, firmwareFeatures } from '../tools/firmware-features.mjs';

const root = resolve(import.meta.dirname, '..');
const headless = firmwareFeatures({ application: { display: null, touch: null } });

// The features the builder derives from a verified headless package.
function selection(valueOperations, languageFeatures = []) {
	const features = firmwareComponents(headless, { valueOperations, languageFeatures }).cargoFeatures;
	return ['fixed-aot', ...features, ...firmwareBlockReuse('default', features)];
}

test('the runtime compiles for the chip with each JSON operation alone', { timeout: 20 * 60 * 1000 }, async context => {
	let tools;
	try { tools = await ensureEspTools(); } catch (error) {
		if (process.env.UVM_REQUIRE_ESP === '1') throw error;
		context.skip(error.message); return;
	}
	// A type check needs no ESP-IDF build. The separate directory leaves the
	// firmware artifacts alone and keeps the checked standard library.
	const target = join(resolve(root, process.env.UVM_FIRMWARE_CARGO_TARGET_DIR ?? '.cache/esp/target'), 'check');
	const env = firmwareRustEnvironment({ ...tools.env, RUSTC: tools.rustc, CARGO_TARGET_DIR: target });
	const output = join(root, 'out');
	mkdirSync(output, { recursive: true });
	const directory = mkdtempSync(join(output, 'runtime-check-'));
	try {
		mkdirSync(join(directory, 'src'));
		writeFileSync(join(directory, 'src/lib.rs'), '#![no_std]\n');
		copyFileSync(join(root, 'platforms/esp32s3/Cargo.lock'), join(directory, 'Cargo.lock'));
		for (const [name, features] of Object.entries({
			stringify: selection([128]),
			'stringify of records': selection([128], ['packed-records']),
			parse: selection([129]),
			'typed parse': selection([209]),
			'typed parse of records': selection([209], ['packed-records', 'json-decode', 'json-record']),
		})) await context.test(name, () => {
			writeFileSync(join(directory, 'Cargo.toml'), [
				'[package]', 'name = "runtime-check"', 'version = "0.0.0"', 'edition = "2021"', '[workspace]', '[dependencies.uvm-runtime]',
				`path = ${JSON.stringify(join(root, 'runtime').replaceAll('\\', '/'))}`,
				'default-features = false', `features = ${JSON.stringify(features)}`, '',
			].join('\n'));
			const result = spawnSync(tools.cargo, ['check', '--quiet', '--target', 'xtensa-esp32s3-espidf', '-Z', 'build-std=std,panic_abort', '--offline'],
				{ cwd: directory, env, encoding: 'utf8', windowsHide: true, timeout: 10 * 60 * 1000, maxBuffer: 16 * 1024 * 1024 });
			assert.equal(result.error, undefined, result.error?.message);
			assert.equal(result.status, 0, features.join(',') + '\n' + result.stderr);
		});
	} finally { assert.equal(dirname(directory), output); rmSync(directory, { recursive: true, force: true }); }
});
