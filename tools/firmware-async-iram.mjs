// SilicTS ESP32-S3 await placement trials. Project license not selected.
// NG4.7a is an opt-in experiment. No automatic or public IRAM policy.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { relative } from 'node:path';

const budget = 4096;
const entries = ['async.ts', 'async-controls.ts'].map(name =>
	fileURLToPath(new URL('../examples/benchmark/' + name, import.meta.url)));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function checkPlacement(placement) {
	if (!['flash', 'iram'].includes(placement)) throw new Error('Await placement trial must be flash or iram');
}

// Called only by the board kit through buildFirmware. Require a verified,
// current source map and the same uninstrumented build in both arms.
export async function asyncTrialPlacement(options, { fastOnly, description, features, sourceMap }) {
	const placement = options.asyncHotPathTrial;
	if (placement === undefined) return;
	checkPlacement(placement);
	if (!fastOnly || options.profile || options.testMode || description.asyncCheckpoints !== true ||
		features.gui || features.network || features.audio || features.filesystem || features.threading)
		throw new Error('Await placement trials require a standalone, uninstrumented async AOT benchmark');
	const file = sourceMap?.files?.length === 1 && sourceMap.files[0];
	const entry = file && entries.find(path => relative(path, file.path) === '');
	if (!entry || file.generated || sha256(await readFile(entry)) !== file.sha256)
		throw new Error('Await placement trials require a current source map for examples/benchmark/async.ts or async-controls.ts');
	return placement;
}

// Match the archive explicitly. The Xtensa backend puts the literal pool
// before the function in .uvm_async_hot.await.literal. Neither the flash
// nor the IRAM group uses KEEP or changes retention of unreachable code.
export function asyncTrialFragment(placement) {
	checkPlacement(placement);
	const segment = placement === 'iram' ? 'iram0_text' : 'flash_text';
	return `[sections:uvm_async_hot]
entries:
    .uvm_async_hot+

[scheme:uvm_async_hot]
entries:
    uvm_async_hot -> ${segment}

[mapping:uvm_async_hot]
archive: libuvm_esp32s3.a
entries:
    * (uvm_async_hot);
        uvm_async_hot -> ${segment} ALIGN(4) ALIGN(4, post) SURROUND(uvm_async_hot)
`;
}

// Code and relocation entries before final link. The read-only jump table
// also affects identity, even though it stays in flash for both trials.
export const asyncTrialDumpArgs = Object.freeze([
	'-r', '-s', '-j', '.uvm_async_hot.await', '-j', '.uvm_async_hot.await.literal', '-j', '.rodata.uvm_aot_await',
]);

function fingerprint(dump) {
	// Discard only archive paths and member labels, never the target names,
	// addends, relocation offsets or actual section bytes.
	const lines = dump.split(/\r?\n/).map(line => line.trim()).filter(line =>
		line && !/^In archive .*:$/.test(line) && !/:\s+file format /.test(line));
	for (const section of ['.uvm_async_hot.await', '.uvm_async_hot.await.literal']) {
		const heading = 'Contents of section ' + section + ':';
		const index = lines.indexOf(heading);
		if (index < 0 || index !== lines.lastIndexOf(heading) || !/^0+\s+[a-f0-9]{8}/i.test(lines[index + 1]))
			throw new Error('Missing or ambiguous await object section ' + section);
	}
	if (!lines.some(line => /^\w+\s+R_XTENSA_/.test(line))) throw new Error('Missing Xtensa await relocations');
	return 'sha256:' + sha256(lines.join('\n'));
}

// XTENSA nm -S reports size on the function, but not on the absolute
// boundary symbols. Measure the complete range, including literals/padding.
export function asyncTrialRecord(placement, symbols, dump) {
	checkPlacement(placement);
	const found = new Map();
	for (const line of symbols.split(/\r?\n/)) {
		const match = /^([\da-f]+)\s+(?:([\da-f]+)\s+)?([AT])\s+(_uvm_async_hot_start|_uvm_async_hot_end|uvm_aot_await)$/i.exec(line.trim());
		if (!match) continue;
		const [, address, size, type, name] = match;
		if (found.has(name) || type !== (name === 'uvm_aot_await' ? 'T' : 'A'))
			throw new Error('Ambiguous await placement symbol ' + name);
		found.set(name, { address: parseInt(address, 16), size: parseInt(size, 16) });
	}
	const start = found.get('_uvm_async_hot_start')?.address, end = found.get('_uvm_async_hot_end')?.address;
	const entry = found.get('uvm_aot_await');
	const [low, high] = placement === 'iram' ? [0x40370000, 0x403e0000] : [0x42000000, 0x44000000];
	if (!(start >= low && end <= high && start % 4 === 0 && end % 4 === 0 &&
		entry?.address >= start && entry.size > 0 && entry.address + entry.size <= end))
		throw new Error('Missing or misplaced await section in ' + placement + ' trial');
	const bytes = end - start;
	if (bytes > budget) throw new Error('Await group exceeds the 4096-byte trial budget including literals');
	return { version: 1, placement, bytes, budget, fingerprint: fingerprint(dump) };
}
