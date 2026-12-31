// SilicTS N1 / NG5 slot layout gate. Project license not selected.
// Run after a local opt2 ESP build. No downloads or device access.
import { spawnSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

import { toolchainPaths } from './toolchain-paths.mjs';
const root = fileURLToPath(new URL('../', import.meta.url));
const paths = toolchainPaths({ root });
const target = 'xtensa-esp32s3-espidf';
const deps = path.resolve(process.argv[2] ?? path.join(process.env.UVM_FIRMWARE_CARGO_TARGET_DIR ?? paths.cargoTarget, 'opt2', target, 'release/deps'));
const rustc = process.argv[3] ?? process.env.UVM_ESP_RUSTC ?? path.join(paths.packages, 'rust/esp/bin', process.platform === 'win32' ? 'rustc.exe' : 'rustc');
function library(name) {
	const candidates = readdirSync(deps).filter(file => file.startsWith('lib' + name + '-') && file.endsWith('.rlib'))
		.map(file => path.join(deps, file)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
	assert.ok(candidates.length, 'Build ESP32-S3 opt2 firmware first, missing ' + name);
	return name + '=' + candidates[0];
}

function body(asm, symbol) {
	// rustc folds equivalent bodies into aliases.
	const alias = asm.match(new RegExp('^' + symbol + '\\s*=\\s*(\\w+)$', 'm'));
	const label = alias ? alias[1] : symbol;
	const match = asm.match(new RegExp('^' + label + ':\\s*([\\s\\S]*?)^\\.Lfunc_end', 'm'));
	assert.ok(match, 'Could not locate ' + symbol);
	return match[1];
}

for (const opt of ['2', 's']) {
	const result = spawnSync(rustc, ['--target', target, '--edition', '2021', '--crate-type', 'lib',
		'--crate-name', 'slot_probe', '-L', 'dependency=' + deps,
		'--extern', library('core'), '--extern', library('compiler_builtins'),
		'-Cpanic=abort', '-Copt-level=' + opt, '--emit', 'asm', '-o', '-', 'tests/fixtures/numeric-slot.rs'],
	{ cwd: root, encoding: 'utf8' });
	if (result.error) throw result.error;
	assert.equal(result.status, 0, result.stderr);
	const asm = result.stdout.replaceAll('\r', '');
	for (const stride of [16, 24]) {
		for (const variant of ['', '_fields']) {
			for (const [operation, op] of [['read', 'l32i'], ['write', 's32i']]) {
				const symbol = operation + stride + variant;
				const code = body(asm, symbol);
				assert.doesNotMatch(code, /\bcall\w*\b/, symbol);
				// The first argument (slot) arrives in a2. The prefix may be
				// written with s16i or s32i. Check only the payload at +4/+8.
				const offsets = [...code.matchAll(new RegExp('\\b' + op + '(?:\\.n)?\\s+a\\d+,\\s*a2,\\s*(\\d+)', 'g'))]
					.map(m => Number(m[1])).filter(n => n !== 0).sort((a, b) => a - b);
				assert.deepEqual(offsets, [4, 8], symbol + ' at opt-level=' + opt + '\n' + code);
			}
		}
		console.log(target + ' opt-level=' + opt + ' stride=' + stride + ' both payloads use word pairs at +4/+8');
	}
}
