// SilicTS runtime feature selections on the ESP32-S3 target. Project license not yet selected.
// Host builds take the not(espidf) side of every feature gate, so an item that
// a selection forgets only fails to resolve in a firmware build.
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ensureEspTools } from '../tools/setup-esp.mjs';
import { firmwareRustEnvironment } from '../tools/firmware.mjs';
import { firmwareBlockReuse, firmwareCargoSelection, firmwareComponents, firmwareFeatures, firmwareOwnerTurn } from '../tools/firmware-features.mjs';
import { TYPED_AOT_ABI_VERSION } from '../tools/aot-lowering.mjs';

const root = resolve(import.meta.dirname, '..');
const headless = firmwareFeatures({ application: { display: null, touch: null } });

// The features the builder derives from a verified headless package.
function selection(valueOperations, languageFeatures = []) {
	const features = firmwareComponents(headless, { valueOperations, languageFeatures }).cargoFeatures;
	return ['fixed-aot', ...features, ...firmwareBlockReuse('default', features)];
}

// The runtime's part of the list of a fixed image, from the facts that the
// emitter reports. The platform crate has a few features of its own.
const runtimeFeatures = new Set([...readFileSync(join(root, 'runtime/Cargo.toml'), 'utf8').matchAll(/^([\w-]+)\s*=\s*\[/gm)].map(match => match[1]));
function fixedSelection(facts) {
	const description = { application: { display: null, touch: null }, nativeImports: [], languageFeatures: [], ...facts };
	const lowering = { aotAbiVersion: TYPED_AOT_ABI_VERSION };
	return firmwareCargoSelection({ description, lowering, ownerTurn: firmwareOwnerTurn(lowering, description, [], false) }).cargoFeatures
		.filter(name => runtimeFeatures.has(name));
}

const selections = {
	stringify: selection([128]),
	'stringify of records': selection([128], ['packed-records']),
	parse: selection([129]),
	'typed parse': selection([209]),
	'typed parse of records': selection([209], ['packed-records', 'json-decode', 'json-record']),
	'no operation': fixedSelection({ valueOperations: [] }),
	// for (const row of rows) row.name = row.name + row.value;
	'property writes without class IDs': fixedSelection({ valueOperations: [1, 2, 5, 6, 47, 173, 174], languageFeatures: ['packed-records'] }),
	// await Thread.spawn(() => 4 + 5).join();
	threads: fixedSelection({ valueOperations: [0, 1, 24, 26], languageFeatures: ['packed-records'],
		nativeImports: [{ name: 'silicts.thread.join' }, { name: 'silicts.thread.spawn' }], asyncCheckpoints: true }),
	// silicts flash --profile measures the parts of an await.
	'profiling of awaits': ['profiling', ...fixedSelection({ valueOperations: [1, 47], languageFeatures: ['packed-records'], asyncCheckpoints: true })],
};

/**
 * The errors of the host compiler for the chip's side of every gate. It finds
 * missing items and wrong types, not problems of the target library. A failed
 * constant (E0080) is a layout assertion that holds only for 32-bit pointers.
 */
function hostCheck(features) {
	const result = spawnSync('cargo', ['rustc', '--quiet', '--offline', '-p', 'uvm-runtime', '--lib', '--profile', 'check', '--no-default-features',
		'--features', features.join(','), '--', '--cfg', 'target_os="espidf"', '-A', 'explicit_builtin_cfgs_in_flags', '-A', 'warnings'],
	{ cwd: root, encoding: 'utf8', windowsHide: true, timeout: 10 * 60 * 1000, maxBuffer: 16 * 1024 * 1024 });
	assert.equal(result.error, undefined, result.error?.message);
	const errors = result.stderr.match(/^error.*(?:\s+--> .*)?/gm) ?? [];
	assert.ok(result.status === 0 || errors.some(line => line.startsWith('error[')), result.stderr);
	return errors.filter(line => !/^error(?:\[E0080\]|: could not compile)/.test(line)).map(line => line.replace(/\s+/g, ' '));
}

test('the runtime compiles for the chip with small feature lists', { timeout: 20 * 60 * 1000 }, async context => {
	let tools;
	try { if (process.env.UVM_RUNTIME_CHECK !== 'host') tools = await ensureEspTools(); } catch (error) {
		if (process.env.UVM_REQUIRE_ESP === '1') throw error;
		context.diagnostic('The host compiler replaces the ESP tools: ' + error.message);
	}
	if (!tools) {
		for (const [name, features] of Object.entries(selections)) await context.test(name, () => {
			assert.deepEqual(hostCheck(features), [], features.join(','));
		});
		return;
	}
	// A type check needs no ESP-IDF build. The separate directory leaves the
	// firmware artifacts alone and keeps the checked standard library.
	const target = join(resolve(root, process.env.UVM_FIRMWARE_CARGO_TARGET_DIR ?? tools.paths.cargoTarget), 'check');
	const env = firmwareRustEnvironment({ ...tools.env, RUSTC: tools.rustc, CARGO_TARGET_DIR: target });
	const output = join(root, 'out');
	mkdirSync(output, { recursive: true });
	const directory = mkdtempSync(join(output, 'runtime-check-'));
	try {
		mkdirSync(join(directory, 'src'));
		writeFileSync(join(directory, 'src/lib.rs'), '#![no_std]\n');
		copyFileSync(join(root, 'platforms/esp32s3/Cargo.lock'), join(directory, 'Cargo.lock'));
		for (const [name, features] of Object.entries(selections)) await context.test(name, () => {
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
