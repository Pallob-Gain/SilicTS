// SilicTS ESP32-S3 placement of the ready await path. Project license not selected.
// The path is one linked group. It stays in flash unless the build asks for IRAM.
import { createHash } from 'node:crypto';

const budget = 4096;
const placements = ['flash', 'iram'];
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// Section suffixes in runtime/src/aot.rs and async_execution.rs. A member can
// be absent when an image inlines or omits its function.
const members = ['await', 'general', 'advance', 'admit', 'finish', 'checkpoint'];
const sections = members.flatMap(name => ['.uvm_async_hot.' + name, '.uvm_async_hot.' + name + '.literal']);

function checkPlacement(placement) {
	if (!placements.includes(placement)) throw new Error('--async-hot-path must be flash or iram');
}

/**
 * Select the placement for one image. Only fixed native code that awaits has a
 * group. Read that from the emitted code, because a program can use promises
 * and callbacks without a single await.
 */
export function asyncHotPlacement({ asyncHotPath }, { fastOnly, llvm }) {
	if (asyncHotPath !== undefined) checkPlacement(asyncHotPath);
	if (fastOnly === true && /\bcall i32 @uvm_aot_await\(/.test(llvm)) return asyncHotPath ?? 'flash';
	if (asyncHotPath !== undefined) throw new Error('--async-hot-path needs an AOT application that awaits');
}

// Match the archive explicitly. The Xtensa backend puts each literal pool
// before its function in .uvm_async_hot.NAME.literal. Neither placement
// uses KEEP or changes retention of unreachable code.
export function asyncHotFragment(placement) {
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
        uvm_async_hot -> ${segment} ALIGN(32) ALIGN(4, post) SURROUND(uvm_async_hot)
`;
}

// Code and relocation entries before final link. objdump skips absent sections.
export const asyncHotDumpArgs = Object.freeze(['-r', '-s', ...sections.flatMap(name => ['-j', name])]);

function fingerprint(dump) {
	// Discard only archive paths and member labels, never the target names,
	// addends, relocation offsets or actual section bytes.
	const lines = dump.split(/\r?\n/).map(line => line.trim()).filter(line =>
		line && !/^In archive .*:$/.test(line) && !/:\s+file format /.test(line));
	for (const section of sections) {
		const heading = 'Contents of section ' + section + ':';
		const index = lines.indexOf(heading);
		if (index < 0 && !section.startsWith('.uvm_async_hot.await')) continue;
		if (index < 0 || index !== lines.lastIndexOf(heading) || !/^0+\s+[a-f0-9]{8}/i.test(lines[index + 1]))
			throw new Error('Missing or ambiguous await object section ' + section);
	}
	if (!lines.some(line => /^\w+\s+R_XTENSA_/.test(line))) throw new Error('Missing Xtensa await relocations');
	return 'sha256:' + sha256(lines.join('\n'));
}

// XTENSA nm -S reports size on the function, but not on the absolute
// boundary symbols. Measure the complete range, including literals/padding.
export function asyncHotRecord(placement, symbols, dump) {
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
		throw new Error('Missing or misplaced await group in ' + placement);
	const bytes = end - start;
	if (placement === 'iram' && bytes > budget) throw new Error('Await group exceeds the 4096-byte IRAM budget including literals');
	return { version: 2, placement, bytes, budget, fingerprint: fingerprint(dump) };
}

// Code in IRAM leaves less internal heap. Keep the configured internal pool,
// the owner stack and 32 KiB for driver and system tasks after static use.
export function checkAsyncHotReserve(placement, config, staticInternal) {
	if (placement !== 'iram') return;
	const pool = config.SPIRAM_MALLOC_RESERVE_INTERNAL ?? 0, stack = config.ESP_MAIN_TASK_STACK_SIZE;
	const free = staticInternal?.capacityBytes - staticInternal?.usedBytes;
	if (![pool, stack, free].every(value => Number.isSafeInteger(value) && value >= 0) || !stack)
		throw new Error('The await group needs resolved internal RAM figures for IRAM');
	const needed = pool + stack + 32768;
	if (free < needed) throw new Error(`--async-hot-path iram needs ${needed} bytes of internal RAM after static data, found ${free}. Use flash.`);
}
