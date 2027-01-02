// SilicTS ESP32-S3 placement of the ready await path. Project license not selected.
// The path is one linked group. It goes to IRAM when the image leaves enough
// internal RAM and otherwise stays in flash.
import { defaultFirmwareCore } from '../hardware/cores.mjs';
import { createHash } from 'node:crypto';

const budget = 4096;
const placements = ['flash', 'iram'];
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// Section suffixes in runtime/src/aot.rs and async_execution.rs. A member can
// be absent when an image inlines or omits its function.
const members = ['await', 'general', 'advance', 'admit', 'finish', 'text', 'checkpoint'];
const sections = members.flatMap(name => ['.uvm_async_hot.' + name, '.uvm_async_hot.' + name + '.literal']);

// The linker ranges, Xtensa literal sections and relocation checks below
// describe one layout. Other cores use normal native function placement.
function supportsPlacement(core) {
	return core.architecture === 'xtensa' && core.build.asyncHotLayout === 'xtensa-s3-v1';
}

function checkPlacement(placement, core) {
	if (!placements.includes(placement)) throw new Error('--async-hot-path must be flash or iram');
	if (core && !supportsPlacement(core)) throw new Error('--async-hot-path is not supported by ' + core.name);
}

/**
 * Select the placement to link first. Only fixed native code that awaits has a
 * group. Read that from the emitted code, because a program can use promises
 * and callbacks without a single await. Networking and threads need the
 * internal RAM for their own buffers and stacks, so they start with flash.
 */
export function asyncHotPlacement({ asyncHotPath }, { fastOnly, llvm, features = {}, core = defaultFirmwareCore }) {
	if (asyncHotPath !== undefined) checkPlacement(asyncHotPath, core);
	if (!supportsPlacement(core)) return;
	if (fastOnly === true && /\bcall i32 @uvm_aot_await\(/.test(llvm))
		return asyncHotPath ?? (features.network || features.threading ? 'flash' : 'iram');
	if (asyncHotPath !== undefined) throw new Error('--async-hot-path needs an AOT application that awaits');
}

// Match the archive explicitly. The Xtensa backend puts each literal pool
// before its function in .uvm_async_hot.NAME.literal. Neither placement
// uses KEEP or changes retention of unreachable code.
export function asyncHotFragment(placement, core = defaultFirmwareCore) {
	checkPlacement(placement, core);
	const segment = placement === 'iram' ? 'iram0_text' : 'flash_text';
	return `[sections:uvm_async_hot]
entries:
    .uvm_async_hot+

[scheme:uvm_async_hot]
entries:
    uvm_async_hot -> ${segment}

[mapping:uvm_async_hot]
archive: ${core.build.rustLibrary}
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
function groupBytes(placement, symbols) {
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
	return end - start;
}

export function asyncHotRecord(placement, symbols, dump) {
	const bytes = groupBytes(placement, symbols);
	if (placement === 'iram' && bytes > budget) throw new Error('Await group exceeds the 4096-byte IRAM budget including literals');
	return { version: 2, placement, bytes, budget, fingerprint: fingerprint(dump) };
}

// Code in IRAM leaves less internal heap. Keep the configured internal pool,
// the owner stack and 32 KiB for driver and system tasks after static use.
function internalReserve(config, staticInternal) {
	const pool = config.SPIRAM_MALLOC_RESERVE_INTERNAL ?? 0, stack = config.ESP_MAIN_TASK_STACK_SIZE;
	const free = staticInternal?.capacityBytes - staticInternal?.usedBytes;
	if (![pool, stack, free].every(value => Number.isSafeInteger(value) && value >= 0) || !stack)
		throw new Error('The await group needs resolved internal RAM figures for IRAM');
	return { free, needed: pool + stack + 32768 };
}

export function checkAsyncHotReserve(placement, config, staticInternal) {
	if (placement !== 'iram') return;
	const { free, needed } = internalReserve(config, staticInternal);
	if (free < needed) throw new Error(`--async-hot-path iram needs ${needed} bytes of internal RAM after static data, found ${free}. Use flash.`);
}

// An image without room for the group fails in the linker. Static data starts
// after IRAM in the same memory, so either end can report it.
export function asyncHotOverflow(messages) {
	if (/region [`']?[id]ram0_0_seg'? overflowed|\b(?:IRAM0|DRAM) segment data does not fit/.test(messages))
		return 'the image does not fit in internal RAM with it';
}

/**
 * Link the image and return the placement of the group. A choice of the
 * builder moves to flash when the linker or `refusal` finds no room. Every
 * other error, and every error of a placement that the user chose, stays.
 */
export async function linkAsyncHot(placement, { chosen, link, messages, refusal, moveToFlash }) {
	const automatic = placement === 'iram' && !chosen;
	let reason;
	try { link(); }
	catch (error) {
		reason = automatic ? asyncHotOverflow(messages()) : undefined;
		if (!reason) throw error;
	}
	if (automatic) reason ??= refusal();
	if (!reason) return placement;
	console.log(`The ready await path stays in flash: ${reason}.`);
	await moveToFlash();
	link();
	return 'flash';
}

// An automatic choice links IRAM first. Return why that image must use flash.
export function asyncHotRefusal(symbols, config, staticInternal) {
	const bytes = groupBytes('iram', symbols), { free, needed } = internalReserve(config, staticInternal);
	if (bytes > budget) return `it needs ${bytes} bytes and the limit is ${budget}`;
	if (free < needed) return `${needed} bytes of internal RAM must stay free after static data and ${free} do`;
}
