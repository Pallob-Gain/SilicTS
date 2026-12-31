// SilicTS target stack metadata and automatic allocation checks. No project license selected.
import { toolchainPaths } from '../tools/toolchain-paths.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { elfStackFrames, archiveStackFrames, firmwareThreadStacks, firmwareThreadStackHeader } from '../tools/firmware-thread-stacks.mjs';
import { firmwareFeatures, firmwareComponents, validateFirmwareFeatures } from '../tools/firmware-features.mjs';

// [name, frame, section, offset]: the frame record of a function with a section
// names that section and the offset, like the records of LLVM. Any other record
// names the function. A function without a frame has no record.
function elf(functions) {
	const placed = [...new Set(functions.map(([, , section]) => section).filter(Boolean))];
	const sections = ['', '.strtab', '.symtab', '.stack_sizes', '.rela.stack_sizes', ...placed];
	// A leading NUL and each subsequent string's NUL belong to the table.
	const offsets = new Map([['', 0]]); let stringBytes = Buffer.from([0]);
	for (const name of [...sections, ...functions.map(([name]) => name)]) {
		if (offsets.has(name)) continue;
		offsets.set(name, stringBytes.length); stringBytes = Buffer.concat([stringBytes, Buffer.from(name + '\0')]);
	}
	const sectionIndex = section => placed.indexOf(section) + 5;
	const table = [{}, ...functions.map(([name, frame, section, offset = 0]) => ({ name, type: 0x12, value: offset, section: section ? sectionIndex(section) : Number(frame === undefined) })),
		...placed.map(section => ({ type: 3, section: sectionIndex(section) }))];
	const symbols = Buffer.concat(table.map(({ name = '', type = 0, value = 0, section = 0 }) => {
		const record = Buffer.alloc(16);
		record.writeUInt32LE(offsets.get(name), 0); record.writeUInt32LE(value, 4); record[12] = type; record.writeUInt16LE(section, 14);
		return record;
	}));
	const sizes = [], relocationRecords = [], recorded = new Set();
	for (const [index, [, frame, section, offset = 0]] of functions.entries()) {
		// Two functions with one body have one record.
		if (frame === undefined || section && recorded.has(`${section}+${offset}`)) continue;
		recorded.add(`${section}+${offset}`);
		const record = Buffer.alloc(12), symbol = section ? 1 + functions.length + placed.indexOf(section) : index + 1;
		record.writeUInt32LE(sizes.length, 0); record.writeUInt32LE((symbol << 8) | 1, 4); record.writeUInt32LE(section ? offset : 0, 8); relocationRecords.push(record);
		sizes.push(0, 0, 0, 0); let value = frame;
		do { const byte = value & 127; value = Math.floor(value / 128); sizes.push(byte | (value ? 128 : 0)); } while (value);
	}
	const parts = [Buffer.alloc(0), stringBytes, symbols, Buffer.from(sizes), Buffer.concat(relocationRecords), ...placed.map(() => Buffer.alloc(0))];
	const header = Buffer.alloc(52); header.writeUInt32LE(0x464c457f); header[4] = 1; header[5] = 1; header[6] = 1;
	header.writeUInt16LE(1, 16); header.writeUInt16LE(94, 18); header.writeUInt32LE(1, 20);
	const sectionTable = Buffer.alloc(sections.length * 40); let cursor = 52;
	for (let index = 1; index < parts.length; index++) {
		const base = index * 40;
		sectionTable.writeUInt32LE(offsets.get(sections[index]), base);
		sectionTable.writeUInt32LE([0, 3, 2, 1, 4][index] ?? 1, base + 4);
		sectionTable.writeUInt32LE(cursor, base + 16); sectionTable.writeUInt32LE(parts[index].length, base + 20);
		sectionTable.writeUInt32LE(index === 2 ? 1 : index === 4 ? 2 : 0, base + 24);
		sectionTable.writeUInt32LE(index === 4 ? 3 : 0, base + 28);
		sectionTable.writeUInt32LE(index === 2 ? 16 : index === 4 ? 12 : 0, base + 36);
		cursor += parts[index].length;
	}
	header.writeUInt32LE(cursor, 32); header.writeUInt16LE(52, 40); header.writeUInt16LE(40, 46); header.writeUInt16LE(sections.length, 48); header.writeUInt16LE(1, 50);
	return Buffer.concat([header, ...parts, sectionTable]);
}
function archive(object) {
	const header = Buffer.from('fixture.o/      ' + '0           ' + '0     ' + '0     ' + '644     ' + String(object.length).padEnd(10) + '`\n');
	assert.equal(header.length, 60);
	return Buffer.concat([Buffer.from('!<arch>\n'), header, object, ...(object.length % 2 ? [Buffer.from('\n')] : [])]);
}
// Every runtime has this function. A frame of 0 keeps the other figures simple.
const releases = (frames, bytes = 0) => archive(elf([...frames, ['_RNvMNtCs1_11uvm_runtime7releaseNtB2_7Release17release_container', bytes]]));
// A worker never runs the startup function, so the functions of these programs
// are not startup. It follows them with the next number and a small frame.
function program(functions, llvm) {
	const startup = 1 + Math.max(...[...llvm.matchAll(/^define .*@uvm_aot_fn_(\d+)/gm)].map(match => Number(match[1])));
	const name = 'uvm_aot_fn_' + startup;
	return { startup, llvm: llvm + `define i32 @${name}(ptr %ctx) {\n ret i32 0\n}\n`, object: elf([...functions, [name, 16]]) };
}

function plan(functions, llvm) {
	return firmwareThreadStacks({ ...program(functions, llvm), runtimeArchive: releases([['runtime_fixture', 384]]) });
}

function runtimePlan(calls, frames, mode = 'aot') {
	const llvm = `define i32 @uvm_aot_fn_0(ptr %ctx) strictfp {
${calls.map(name => ` call ${name === 'release' ? 'void' : 'i32'} @uvm_aot_${name}(ptr %ctx)`).join('\n')}
 ret i32 0
}
`;
	return firmwareThreadStacks({ ...program([['uvm_aot_fn_0', 32]], llvm), mode, runtimeArchive: releases(frames) });
}

function machine(name, size) {
	return [`_ZN11uvm_runtime9execution7Machine${name.length}${name}17hdeadbeefE`, size];
}
function arena(name, size) {
	return [`_ZN11uvm_runtime9execution11frame_arena9Registers${name.length}${name}17hdeadbeefE`, size];
}

test('a native call charges its entry, its end and the frame of the private body once', () => {
	const frames = [
		['uvm_aot_open_call', 80], machine('reserve_frame', 48), arena('reserve', 64), arena('grow', 96), machine('admit_strings', 112),
		['uvm_aot_own_arguments', 32], arena('own_argument', 40), ['uvm_aot_close_call', 80],
		['uvm_aot_close_value', 144], machine('assign', 160), machine('assignment_slot', 80), machine('publish_argument', 288),
	];
	const { callPaths } = runtimePlan(['open_call', 'own_arguments', 'close_call', 'close_value'], frames);
	// A stop request at the entry ends the frame like a failed call.
	assert.deepEqual(callPaths, { open_call: 80 + 528, own_arguments: 72, close_call: 80, close_value: 672 });
	// Function 0 enters function 1 through its body, which calls itself. LLVM can
	// name a specialized copy after the body or inline it into its callers.
	const llvm = `define i32 @uvm_aot_fn_0(ptr %ctx) {
 %a = call i32 @uvm_aot_fn_1_body(ptr %ctx, ptr %position, i32 1)
 ret i32 %a
}
define internal i32 @uvm_aot_fn_1_body(ptr %ctx, ptr %position, i32 %input_0) {
 ret i32 0
}
define i32 @uvm_aot_fn_1(ptr %ctx) {
 %a = call i32 @uvm_aot_fn_1_body(ptr %ctx, ptr %position, i32 1)
 ret i32 %a
}
`;
	const depth = (body, text = llvm) => plan([['uvm_aot_fn_0', 32], ['uvm_aot_fn_1', 48], ...body], text).maximumPathBytes;
	const direct = depth([['uvm_aot_fn_1_body', 200]]);
	assert.equal(direct, 48 + 200, 'the host can enter the wrapper of function 1');
	assert.equal(depth([['uvm_aot_fn_1_body.1', 200]]), direct);
	assert.equal(direct - depth([]), 200);
	const recursive = llvm.replace(' ret i32 0\n', ' %b = call i32 @uvm_aot_fn_1_body(ptr %ctx, ptr %position, i32 1)\n ret i32 %b\n');
	assert.equal(depth([['uvm_aot_fn_1_body', 200]], recursive), 48 + 32 * 200, 'recursion fills the call depth without the entry');
	for (const copies of [['uvm_aot_fn_1_body.specialized.1', 200], ['uvm_aot_fn_1_body.1.specialized.12', 200]])
		assert.equal(depth([['uvm_aot_fn_1_body.specialized.2', 96], copies], recursive), 48 + 32 * 200, 'the largest copy counts');
	assert.equal(depth([['uvm_aot_fn_1_body', 200], ['uvm_aot_fn_1_body.specialized.1', 96]], recursive), 48 + 32 * 200);
});

test('direct calls enter bodies and every other call enters an entry', () => {
	const entry = (id, code) => `define i32 @uvm_aot_fn_${id}(ptr %ctx) {
${code.map(line => ' ' + line).join('\n')}
 ret i32 0
}
`;
	const body = (id, code) => entry(id, code).replace(`define i32 @uvm_aot_fn_${id}(ptr %ctx)`, `define internal i32 @uvm_aot_fn_${id}_body(ptr %ctx, ptr %position, ptr %returned)`);
	const enter = id => `%s${id} = call i32 @uvm_aot_fn_${id}_body(ptr %ctx, ptr %position, ptr %value)`;
	const general = id => `%g${id} = call i32 @uvm_aot_fn_${id}(ptr %ctx)`;
	const invoke = '%i = call i32 @uvm_aot_invoke(ptr %ctx, i32 1, i32 0, i32 0)';
	const frames = { uvm_aot_fn_0: 32, uvm_aot_fn_1: 64, uvm_aot_fn_1_body: 128, uvm_aot_fn_2_body: 512, uvm_aot_fn_3: 48 };
	const measure = (...code) => plan(Object.entries(frames).filter(([name]) => new RegExp(`^define .*@${name}\\(`, 'm').test(code.join(''))), code.join(''));

	// Two functions without an entry call each other. The deepest path starts
	// with the smaller one, because only function 0 can reach them.
	const pair = measure(entry(0, [enter(1)]), body(1, [enter(2)]), body(2, [enter(1)]));
	assert.equal(pair.maximumPathBytes, 32 + 16 * 128 + 15 * 512);
	assert.deepEqual(pair.functions.map(fn => fn.frameBytes), [32, 128, 512, 16]);
	// A general call of the same function keeps its entry on each level.
	assert.equal(measure(entry(0, [general(1)]), entry(1, [enter(1)]), body(1, [general(1)])).maximumPathBytes, 32 * (64 + 128));

	// A callback reaches entries only. The large body without one still counts
	// where a direct call reaches it below the last callback.
	const callbacks = (...code) => {
		const result = measure(...code), step = result.transitionReserveBytes;
		return { ...result, path: result.maximumPathBytes, step };
	};
	const away = callbacks(entry(0, [enter(2)]), entry(1, [enter(1)]), body(1, [invoke]), body(2, []));
	assert.equal(away.path, 32 * (64 + 128) + 31 * away.step, 'nothing calls back into the body of function 2');
	assert.deepEqual(away.functions.map(fn => fn.indirect), [false, true, false, false]);
	frames.uvm_aot_fn_2_body = 4096;
	const below = callbacks(entry(0, []), entry(1, [enter(1)]), body(1, [invoke, enter(2)]), body(2, []));
	assert.equal(below.path, 31 * (64 + 128) + 30 * below.step + 4096, 'the last level can be a direct call');
	frames.uvm_aot_fn_2_body = 512;
	const nested = callbacks(entry(0, []), entry(1, [enter(1)]), body(1, [enter(2)]), body(2, [invoke]));
	assert.equal(nested.path, 16 * (64 + 128 + 512) + 15 * nested.step, 'a body without an entry can call back');

	// A call without a frame record still takes one level.
	const bare = (id, code) => entry(id, code).replace(`define i32 @uvm_aot_fn_${id}(ptr %ctx)`, `define internal { i32, i64 } @uvm_aot_fn_${id}_bare(ptr %ctx, ptr %control, i32 %depth)`);
	const light = id => `%b${id} = call { i32, i64 } @uvm_aot_fn_${id}_bare(ptr %ctx, ptr %control, i32 %depth)`;
	Object.assign(frames, { uvm_aot_fn_1_bare: 40, uvm_aot_fn_2_bare: 56 });
	const alone = measure(entry(0, [light(1)]), bare(1, [light(1)]));
	assert.equal(alone.maximumPathBytes, 32 + 31 * 40);
	assert.deepEqual(alone.functions.map(fn => fn.frameBytes), [32, 40, 16]);
	assert.equal(measure(entry(0, [light(1)]), bare(1, [light(2)]), bare(2, [light(1)])).maximumPathBytes, 32 + 16 * 40 + 15 * 56);
	assert.equal(measure(entry(0, [enter(1), light(1)]), body(1, [enter(1)]), bare(1, [light(1)])).maximumPathBytes, 32 + 31 * 128,
		'both forms of one function count');

	// Whatever the graph cannot place stops the build.
	const start = entry(0, [enter(1)]);
	assert.throws(() => measure(start), /Missing native implementation uvm_aot_fn_1_body for uvm_aot_fn_0/);
	assert.throws(() => measure(start, entry(1, [])), /Missing native implementation uvm_aot_fn_1_body/);
	assert.throws(() => measure(start, body(1, ['%s = call i32 @uvm_aot_fn_0_fast(ptr %ctx)'])), /Missing native implementation uvm_aot_fn_0_fast/);
	assert.throws(() => measure(start, body(1, ['store ptr @uvm_aot_fn_1_body, ptr %callback, align 8'])), /Unsupported use of uvm_aot_fn_1_body/);
	assert.throws(() => measure(start, body(1, []), 'define internal i64 @uvm_aot_intloop_1_4(ptr %ctx) {\n ret i64 0\n}\n'), /Unsupported generated application definition uvm_aot_intloop_1_4/);
	assert.throws(() => firmwareThreadStacks({ llvm: body(0, []) + body(1, [enter(0)]), startup: 0, object: elf([['uvm_aot_fn_0_body', 32], ['uvm_aot_fn_1_body', 32]]),
		runtimeArchive: releases([['runtime_fixture', 384]]) }), /Invalid generated application call graph/);
	assert.throws(() => plan([['uvm_aot_fn_0', 32], ['uvm_aot_fn_1_body.cold', 16]], start + body(1, [])), /Unknown generated application function uvm_aot_fn_1_body.cold/);
	// A comment and a debug name are no calls.
	assert.equal(measure(entry(0, ['; @uvm_aot_fn_7 is gone'])).maximumPathBytes, 32);
});

test('a surviving function without a frame size stops the build', () => {
	const llvm = `define i32 @uvm_aot_fn_0(ptr %ctx) {
 %a = call i32 @uvm_aot_fn_1_body(ptr %ctx, ptr %position)
 ret i32 %a
}
define internal i32 @uvm_aot_fn_1_body(ptr %ctx, ptr %position) {
 ret i32 0
}
`;
	assert.equal(plan([['uvm_aot_fn_0', 32]], llvm).maximumPathBytes, 32, 'an inlined body has no symbol');
	for (const name of ['uvm_aot_fn_1_body', 'uvm_aot_fn_1_body.specialized.1', 'uvm_aot_scalar_kernel_1'])
		assert.throws(() => plan([['uvm_aot_fn_0', 32], [name]], llvm), new RegExp('Missing target stack frame for ' + name));
	assert.equal(plan([['uvm_aot_fn_0', 32], ['uvm_aot_open_call_slow']], llvm).maximumPathBytes, 32);
});

test('a call of a function value charges its frame once and never less than the general call', () => {
	const frames = [
		['uvm_aot_open_closure', 144], arena('share_callback', 32), machine('reserve_frame', 48), arena('reserve', 64), arena('grow', 96),
		['uvm_aot_close_closure', 112], machine('end_closure', 48), machine('finish_call', 160), machine('leave_call', 64),
		machine('assign', 160), machine('assignment_slot', 80), machine('publish_argument', 288), ['uvm_aot_invoke', 32],
	];
	const calls = `define i32 @uvm_aot_fn_0(ptr %ctx) {
 %open = call ptr @uvm_aot_open_closure(ptr %ctx, i32 2, i32 0, i32 1)
 %end = call i32 %open(ptr %ctx, ptr %position, ptr %bits)
 %status = call i32 @uvm_aot_close_closure(ptr %ctx, i32 %end, ptr %bits, i32 7)
 %other = call i32 @uvm_aot_invoke(ptr %ctx, i32 1, i32 2, i32 0)
 ret i32 %status
}
define internal i32 @uvm_aot_fn_1_body(ptr %ctx, ptr %position, i32 %input_0) {
 ret i32 0
}
define i32 @uvm_aot_fn_1(ptr %ctx) {
 %a = call i32 @uvm_aot_fn_1_body(ptr %ctx, ptr %position, i32 1)
 ret i32 %a
}
define internal i32 @uvm_aot_fn_1_closure(ptr %ctx, ptr %position, ptr %returned) {
 %status = call i32 @uvm_aot_fn_1_body(ptr %ctx, ptr %position, i32 1)
 ret i32 %status
}
`;
	const make = adapter => firmwareThreadStacks({ llvm: calls, startup: 0, runtimeArchive: releases(frames),
		object: elf([['uvm_aot_fn_0', 32], ['uvm_aot_fn_1', 48], ['uvm_aot_fn_1_body', 200], ...adapter]) });
	const small = make([['uvm_aot_fn_1_closure', 32]]);
	assert.deepEqual(small.functions.map(({ frameBytes, indirect }) => [frameBytes, indirect]), [[32, true], [248, false]]);
	assert.equal(small.callPaths.open_closure, 144 + 48 + 64 + 96);
	assert.equal(small.callPaths.close_closure, 112 + 48 + 160 + 288 + 160 + 80);
	assert.equal(small.transitionReserveBytes, 1024);
	assert.equal(make([['uvm_aot_fn_1_closure', 1040]]).transitionReserveBytes, 1040);
	assert.throws(() => make([]), /Missing target stack frame for uvm_aot_fn_1_closure/);
});

test('borrowed call preparation, unwind and returned owner publication charge only the largest live helper chain', () => {
	const frames = [
		['uvm_aot_prepare_call', 64], machine('prepare_call', 96), machine('push_frame', 128),
		machine('checked_arguments', 80), machine('checked_roots', 80), arena('enter_window', 272),
		['uvm_aot_finish_call', 32], ['uvm_aot_finish_call_scalar', 48],
		machine('finish_call', 160), machine('finish_call_scalar', 64), arena('leave', 112),
		machine('publish_argument', 288), machine('assign', 160), machine('transfer_value', 304),
		machine('assignment_slot', 80), ['uvm_aot_release', 48], machine('release_slots', 272),
	];
	const calls = ['prepare_call', 'fn_0', 'finish_call', 'finish_call_scalar', 'release', 'release'];
	const result = runtimePlan(calls, frames);
	assert.deepEqual(result.callPaths, { prepare_call: 560, finish_call: 864, finish_call_scalar: 944, release: 320 });
	const extended = runtimePlan(calls, [...frames, arena('grow', 144), machine('admit_strings', 112)]);
	assert.equal(extended.callPaths.prepare_call, 64 + 96 + 128 + 272 + 144, 'a deeper window can need longer storage');
	const texts = runtimePlan(calls, [...frames, machine('admit_strings', 400)]);
	assert.equal(texts.callPaths.prepare_call, 64 + 96 + 128 + 80 + 80 + 400, 'the text quota is checked below the roots');
	assert.equal(result.runtimeFrameMaximum, 304);
	assert.equal(result.runtimeReserveBytes, 24576 + 1024);
	assert.equal(result.maximumPathBytes, 32 * 32, 'no borrowing helper stays on the stack during direct recursion');
	const inlined = runtimePlan(calls, [['uvm_aot_finish_call_scalar', 944]]);
	assert.equal(inlined.allocationBytes, result.allocationBytes);
	assert.equal(runtimePlan([], frames).runtimeReserveBytes, 24576 + 512, 'unused helper chains are not called');
});

test('every thread has room for the bounded release of nested values', () => {
	// The runtime follows this many containers and keeps the others in a list.
	const levels = Number(/^const LEVELS: usize = (\d+);/m.exec(readFileSync(resolve('runtime/src/release.rs'), 'utf8'))[1]);
	const measure = frames => firmwareThreadStacks({ ...program([['uvm_aot_fn_0', 32]], 'define i32 @uvm_aot_fn_0(ptr %ctx) {\n ret i32 0\n}\n'),
		runtimeArchive: releases(frames, 64) });
	const v0 = (module, owner, bytes) => [`_RNvMs0_NtCs1_11uvm_runtime${module}NtB5_${owner.length}${owner}9hand_over`, bytes];
	const alone = measure([]);
	assert.equal(alone.releasePathBytes, (levels + 1) * 64);
	// An object holds properties, which can be a mixed record. An array is an alternative.
	const all = measure([v0('6values', 'Object', 112), v0('6values', 'Array', 96), v0('13object_shapes', 'Properties', 48), v0('13record_layout', 'Mixed', 32),
		['_ZN11uvm_runtime11collections5Table9hand_over17hdeadbeefE', 80], machine('release_slots', 2048)]);
	assert.equal(all.releasePathBytes, (levels + 1) * (64 + 112 + 48 + 32));
	assert.equal(all.runtimeReserveBytes, 24576 + Math.ceil(((levels + 1) * 256 + 2048) / 256) * 256, 'the release can happen below the largest frame');
	assert.deepEqual(all.callPaths, {});
	assert.throws(() => firmwareThreadStacks({ ...program([['uvm_aot_fn_0', 32]], 'define i32 @uvm_aot_fn_0(ptr %ctx) {\n ret i32 0\n}\n'),
		runtimeArchive: archive(elf([['runtime_fixture', 384]])) }), /no frame of release_container/);
});

test('forwarded references and selected field reads use a temporary stack path without entering a child', () => {
	const frames = [
		['uvm_aot_forward_ref', 64], machine('forward_ref', 144), machine('checked_roots', 256),
		machine('publish_argument', 80), machine('transfer_value', 64),
		['uvm_aot_try_field_call', 32], machine('try_field_call', 96),
		machine('try_selected_read', 400), machine('checked_field', 512),
		['uvm_aot_try_length_call', 48], ['_ZN11uvm_runtime6values8sequence6length17hdeadbeefE', 304],
	];
	const result = runtimePlan(['forward_ref', 'forward_ref', 'try_field_call', 'try_length_call'], frames);
	assert.deepEqual(result.callPaths, { forward_ref: 464, try_field_call: 1040, try_length_call: 752 });
	assert.equal(runtimePlan(['forward_ref'], [...frames, machine('admit_strings', 112)]).callPaths.forward_ref, 464 + 112);
	assert.equal(result.runtimeReserveBytes, 24576 + 1280);
	assert.equal(result.maximumPathBytes, 32);
});

test('scalar record storage counts each target frame once and keeps the temporary allocation path outside call depth', () => {
	const llvm = `define i32 @uvm_aot_fn_0(ptr %ctx) {
 %body = alloca [32 x i8], align 8
 %first = call ptr @uvm_aot_alloc_scalar(ptr %ctx, i32 4, i32 0)
 %second = call ptr @uvm_aot_alloc_scalar(ptr %ctx, i32 65541, i32 0)
 %child = call i32 @uvm_aot_fn_1(ptr %ctx)
 ret i32 %child
}
define i32 @uvm_aot_fn_1(ptr %ctx) {
 ret i32 0
}
`;
	const frames = [
		['uvm_aot_alloc_scalar', 64], machine('alloc_scalar', 112),
		machine('assign', 96), machine('assignment_slot', 128),
		['_ZN11uvm_runtime6values8Registry26try_reserve_bounded_struct17hdeadbeefE', 160],
		['_ZN11uvm_runtime6values8Registry21reserve_native_struct17hdeadbeefE', 128],
		['_RNvMs2_NtCs34o7mpix9yt_11uvm_runtime6valuesNtB5_8Registry20reserve_struct_quota', 144],
		['_RNvMs2_NtCs34o7mpix9yt_11uvm_runtime6valuesNtB5_8Registry4room', 80],
		['_ZN11uvm_runtime6values8Registry12check_growth17hdeadbeefE', 128],
		['_ZN11uvm_runtime6values8Registry13storage_bytes17hdeadbeefE', 64],
		['_ZN11uvm_runtime6values8Registry18scan_storage_bytes17hdeadbeefE', 48],
		['_RNvMs1_NtNtCs34o7mpix9yt_11uvm_runtime5typed4heapNtB5_4Heap11reserve_for', 144],
		['_RNvMNtNtCs34o7mpix9yt_11uvm_runtime5typed4heapNtB2_6Totals5block', 96],
		['_ZN11uvm_runtime5typed4heap6Totals5block17hfaceE', 80],
		['_ZN11uvm_runtime5typed4heap5Batch4take17hfeedE', 48],
		['_ZN11uvm_runtime5typed4heap5Batch4page17hfeedE', 64],
		['_ZN11uvm_runtime5typed4heap3Raw3new17hfeedE', 48],
		['_ZN11uvm_runtime5typed4heap3Raw7publish17hfeedE', 112],
		['_ZN11uvm_runtime5typed4heap5Batch4slot17hfeedE', 176],
		['_ZN11uvm_runtime5typed4list6Totals5words17hdeadbeefE', 512],
		['_ZN11uvm_runtime6values8Registry10room_extra17hdeadbeefE', 512],
	];
	const measure = (ir, entries) => firmwareThreadStacks({ ...program([['uvm_aot_fn_0', 64], ['uvm_aot_fn_1', 96]], ir), runtimeArchive: releases(entries) });
	const measured = measure(llvm, frames);
	assert.deepEqual(measured.callPaths, { alloc_scalar: 64 + 112 + 128 + 144 + 80 + 128 + 64 + 48 });
	assert.equal(measured.maximumPathBytes, 160, 'the emitted frame already includes surviving addressable locals');
	assert.equal(measured.runtimeReserveBytes, 24576 + 768);
	const fast = measure(llvm, frames.filter(([symbol]) => !symbol.includes('reserve_struct_quota')));
	assert.deepEqual(fast.callPaths, { alloc_scalar: 64 + 112 + 160 + 144 + 48 + 64 + 144 });
	assert.deepEqual(measure(llvm, [['uvm_aot_alloc_scalar', 256]]).callPaths, { alloc_scalar: 256 });
	const placed = measure(llvm.replace('%second =', '%placed = call ptr @uvm_aot_try_emplace_scalar(ptr %ctx, i32 5, i32 0, i32 1, i32 0)\n %second ='),
		[...frames, ['uvm_aot_try_emplace_scalar', 96], machine('try_emplace_scalar', 192)]);
	assert.equal(placed.callPaths.try_emplace_scalar, 96 + 192 + 160 + 144 + 48 + 64 + 144);
	assert.equal(placed.runtimeReserveBytes, 24576 + 1024); // Rounded up to the next 256-byte boundary.
	const stored = measure(llvm.replace('%second =', '%stored = call ptr @uvm_aot_place_scalar(ptr %ctx, i32 5, i32 0, i32 1, i32 -1)\n %second ='),
		[...frames, ['uvm_aot_place_scalar', 96], machine('place_scalar', 192),
			['_ZN11uvm_runtime6values8Registry12known_charge17hdeadbeefE', 32],
			['_ZN11uvm_runtime6values8Registry10take_known17hdeadbeefE', 32],
			['_ZN11uvm_runtime5typed4heap4Heap6single17hdeadbeefE', 64]]);
	assert.equal(stored.callPaths.place_scalar, 96 + 192 + 32 + 64 + 144);
	const grouped = measure(llvm.replace('%second =', '%run = call ptr @uvm_aot_try_emplace_run(ptr %ctx, i32 5, i32 0, i32 1, i32 0, i32 16)\n %second ='),
		[...frames, ['uvm_aot_try_emplace_run', 96], machine('try_emplace_run', 192),
			['_ZN11uvm_runtime6values8Registry15try_emplace_run17hdeadbeefE', 64],
			['_ZN11uvm_runtime5typed4heap4Heap15try_emplace_run17hdeadbeefE', 160],
			['_ZN11uvm_runtime5typed4heap5Batch4slot17hdeafE', 256]]);
	assert.equal(grouped.callPaths.try_emplace_run, 96 + 192 + 64 + 160 + 256);
	const unused = 'declare ptr @uvm_aot_alloc_scalar(ptr, i32, i32)\n' + llvm.replaceAll('alloc_scalar(', 'alloc_scalar_extra(');
	assert.deepEqual(measure(unused, frames).callPaths, {});
});

test('callback input and generator frames stay live while temporary argument windows are reused', () => {
	const result = runtimePlan(['invoke_method', 'generator_resume'], [
		['uvm_aot_invoke_method', 64], machine('invoke_inputs', 160), machine('call_values', 96),
		machine('call_inputs', 640), machine('generator_step', 192), machine('run_current', 112),
		arena('enter_callback', 256), arena('enter', 128), arena('enter_window', 512),
		machine('call_registers', 272), machine('fill_call_registers', 272),
	]);
	assert.equal(result.transitionReserveBytes, 1392);
	assert.equal(result.maximumPathBytes, 32 * 32 + 31 * 1392);
	assert.equal(result.callPaths.callback, 896, 'borrowed window and separate register allocation are alternatives');
	assert.equal(runtimePlan(['invoke'], [arena('enter_callback', 256), arena('enter', 128), arena('enter_window', 512), arena('grow', 96)]).callPaths.callback, 992);
	assert.equal(result.runtimeReserveBytes, 24576 + 1024);
	assert.equal(runtimePlan(['invoke'], [machine('call_inputs', 128)]).transitionReserveBytes, 2048,
		'unknown trampoline shapes retain the conservative fallback');
	assert.throws(() => runtimePlan(['invoke'], [machine('call_inputs', 3072)]), /per-thread limit/);
});

test('optimized ELF frame records resolve function relocations and static archives', () => {
	const input = elf([['uvm_aot_fn_0', 32], ['uvm_aot_fn_1', 400]]);
	assert.deepEqual([...elfStackFrames(input)], [['uvm_aot_fn_0', 32], ['uvm_aot_fn_1', 400]]);
	assert.deepEqual([...archiveStackFrames(archive(input))], [...elfStackFrames(input)]);
	assert.throws(() => elfStackFrames(input.subarray(0, input.length - 1)), /section table/);
	const bad = Buffer.from(input); bad[5] = 2;
	assert.throws(() => elfStackFrames(bad), /little-endian/);
	assert.throws(() => archiveStackFrames(archive(input).subarray(0, 20)), /archive header/);
});

test('a frame record finds its function in any section', () => {
	const frames = elfStackFrames(elf([
		['uvm_aot_fn_0', 32, '.text.uvm_aot_fn_0'], ['uvm_aot_fn_1_body', 208, '.text.unlikely.uvm_aot_fn_1_body'],
		['first', 48, '.text'], ['second', 64, '.text', 24], ['uvm_aot_await', 80, '.uvm_async_hot.await'],
		['equal', 96, '.text..Lanon.1'], ['same', 96, '.text..Lanon.1'], ['placed_by_name', 112],
	]));
	assert.deepEqual(Object.fromEntries(frames), { uvm_aot_fn_0: 32, uvm_aot_fn_1_body: 208, first: 48, second: 64, uvm_aot_await: 80, equal: 96, same: 96, placed_by_name: 112 });
	assert.throws(() => elfStackFrames(elf([['uvm_aot_fn_0', 32, '.text'], ['uvm_aot_fn_1', undefined, '.text', 24]])), /Missing target stack frame for uvm_aot_fn_1/);

	// Every path of this body ends in a panic, so LLVM treats it as cold.
	const llvm = `define i32 @uvm_aot_fn_0(ptr %ctx) {
 %a = call i32 @uvm_aot_fn_1_body(ptr %ctx, ptr %position)
 ret i32 %a
}
define internal i32 @uvm_aot_fn_1_body(ptr %ctx, ptr %position) {
 %s = call double @uvm_aot_scale_slow_mul(double 0.0, double 2.0)
 ret i32 0
}
`;
	const cold = name => ['.text.uvm_', '.text.unlikely.uvm_', '.text.hot.uvm_', '.elsewhere.uvm_'].map(prefix => [name, prefix + name.slice(4)]);
	for (const [index, [body, section]] of cold('uvm_aot_fn_1_body').entries()) {
		const [scale, where] = cold('uvm_aot_scale_slow_mul')[index];
		const result = plan([['uvm_aot_fn_0', 32, '.text.uvm_aot_fn_0'], [body, 208, section], [scale, 48, where]], llvm);
		assert.equal(result.maximumPathBytes, 32 + 208 + 48, section);
		assert.equal(result.scalarPathBytes, 48, where);
	}
	// The runtime chooses the sections of its await path. Its cold functions and
	// those that share one body with others do not have sections of their name.
	const runtime = [['uvm_aot_await', 48, '.uvm_async_hot.await'], ['uvm_aot_invoke', 304, '.text.another_function'], ['another_function', 304, '.text.another_function'],
		['uvm_aot_alloc_scalar', 64, '.text.unlikely.uvm_aot_alloc_scalar'], [...machine('alloc_scalar', 112), '.text.unlikely.' + machine('alloc_scalar')[0]], [...machine('assign', 96), '.text..Lanon.7']];
	const calls = 'define i32 @uvm_aot_fn_0(ptr %ctx) {\n %p = call ptr @uvm_aot_alloc_scalar(ptr %ctx, i32 4, i32 0)\n %a = call i32 @uvm_aot_await(ptr %ctx)\n %b = call i32 @uvm_aot_invoke(ptr %ctx)\n ret i32 0\n}\n';
	const measure = frames => firmwareThreadStacks({ ...program([['uvm_aot_fn_0', 32]], calls), runtimeArchive: releases(frames) });
	const result = measure(runtime);
	assert.deepEqual(result.callPaths, { alloc_scalar: 64 + 112 + 96, await: 48, callback: 0 });
	assert.equal(result.abiFrame, 304);
	assert.deepEqual(result, measure(runtime.map(([name, bytes]) => [name, bytes])));
});

const espClang = process.env.UVM_ESP_CLANG || resolve(toolchainPaths().llvm, 'esp-clang/bin/clang' + (process.platform === 'win32' ? '.exe' : ''));
test('the frames of an Xtensa object belong to its functions', {
	skip: !existsSync(espClang) && process.env.UVM_REQUIRE_ESP_CLANG !== '1' && 'Xtensa clang is not installed',
}, t => {
	mkdirSync(resolve('out'), { recursive: true });
	const directory = mkdtempSync(resolve('out', 'thread-stacks-')), ir = join(directory, 'app.ll'), object = join(directory, 'app.o');
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const { llvm, startup } = program([], `declare i32 @uvm_aot_panic(ptr, i32, i32, i32) cold
define internal i32 @uvm_aot_fn_1_body(ptr %ctx, ptr %position) noinline {
 %values = alloca [40 x i32]
 %status = call i32 @uvm_aot_panic(ptr %values, i32 0, i32 0, i32 0) cold
 ret i32 %status
}
define i32 @uvm_aot_fn_0(ptr %ctx) {
 %given = icmp eq ptr %ctx, null
 br i1 %given, label %call, label %done
call:
 %status = call i32 @uvm_aot_fn_1_body(ptr %ctx, ptr %ctx)
 ret i32 %status
done:
 ret i32 0
}
`);
	writeFileSync(ir, llvm);
	for (const sections of ['-ffunction-sections', '-fno-function-sections']) {
		const result = spawnSync(espClang, ['--target=xtensa-esp-elf', '-mcpu=esp32s3', '-O2', '-Wno-override-module', sections, '-fstack-size-section', '-c', ir, '-o', object], { encoding: 'utf8', windowsHide: true });
		assert.equal(result.status, 0, result.stderr || String(result.error));
		const input = readFileSync(object), frames = elfStackFrames(input);
		assert.ok(input.includes('.text.unlikely.'), 'LLVM treats the body as cold');
		assert.deepEqual([...frames.keys()].sort(), ['uvm_aot_fn_0', 'uvm_aot_fn_1_body', 'uvm_aot_fn_2']);
		assert.ok(frames.get('uvm_aot_fn_1_body') >= 160 && frames.get('uvm_aot_fn_0') < 160);
		const stack = firmwareThreadStacks({ llvm, startup, object: input, runtimeArchive: releases([['runtime_fixture', 384]]) });
		assert.equal(stack.maximumPathBytes, frames.get('uvm_aot_fn_0') + frames.get('uvm_aot_fn_1_body'));
	}
});

test('a worker never enters the startup function', () => {
	// Startup calls the large function 2 and makes the callbacks 1 and 3. Function
	// 1 is recursive through values.
	const entry = (id, ...code) => `define i32 @uvm_aot_fn_${id}(ptr %ctx) {\n${code.map(line => ` ${line}\n`).join('')} ret i32 0\n}\n`;
	const invoke = '%i = call i32 @uvm_aot_invoke(ptr %ctx, i32 1, i32 0, i32 0)';
	const names = (name, operand) => `%n = call i32 @uvm_aot_${name}(ptr %ctx, i32 3, i32 ${operand}, i32 0)`;
	const frames = [512, 64, 1024, 48], bodies = extra => [
		[names('closure', 1), '%d = call i32 @uvm_aot_fn_2_body(ptr %ctx, ptr %position)', invoke], [invoke], [], [names('closure', 1), ...extra]];
	const measure = (extra = [], { startup = 0, order = [0, 1, 2, 3], mode } = {}) => {
		const number = id => order.indexOf(id), rename = line => line.replace(/uvm_aot_fn_(\d)/g, (_, id) => 'uvm_aot_fn_' + number(Number(id)));
		const llvm = bodies(extra).map((code, id) => id === 2
			? `define internal i32 @uvm_aot_fn_${number(2)}_body(ptr %ctx, ptr %position) {\n ret i32 0\n}\n` : entry(number(id), ...code.map(rename))).join('');
		return firmwareThreadStacks({ llvm, startup, mode, runtimeArchive: releases([['runtime_fixture', 384]]),
			object: elf(frames.map((bytes, id) => [`uvm_aot_fn_${number(id)}${id === 2 ? '_body' : ''}`, bytes])) });
	};
	const worker = measure(), { transitionReserveBytes } = worker;
	assert.deepEqual([worker.startup, worker.startupCallable], [0, false]);
	assert.equal(worker.maximumPathBytes, 32 * 64 + 31 * transitionReserveBytes);
	// Any number can be that of startup.
	const moved = measure([], { startup: 3, order: [3, 1, 2, 0] });
	assert.deepEqual([moved.startup, moved.startupCallable, moved.maximumPathBytes], [3, false, worker.maximumPathBytes]);
	// Another name in the code makes startup a target like every other function.
	for (const extra of [names('closure', 0), names('generator_call', 0), names('async_call', 0), names('async_call', 2 ** 30), names('async_call', 2 ** 31),
		names('closure', '%value'), names('closure_of', 0), '%g = call i32 @uvm_aot_fn_0(ptr %ctx)']) {
		const { startupCallable, maxCallDepth, maximumPathBytes } = measure([extra]);
		assert.equal(startupCallable, true, extra);
		assert.equal(maximumPathBytes, maxCallDepth * 512 + (maxCallDepth - 1) * transitionReserveBytes, extra);
	}
	assert.equal(measure([names('async_call', 1), names('closure', 3)]).startupCallable, false);
	// The number comes from the verified package. No other source replaces it.
	for (const mode of ['aot', 'vm']) for (const startup of [undefined, null, '0', -1, 0.5, 4, 2])
		assert.throws(() => measure([], { startup: startup === undefined ? NaN : startup, mode }), /requires the startup function of the verified package/, String(startup));
	const { startup, ...unnamed } = program([['uvm_aot_fn_0', 32]], entry(0));
	assert.throws(() => firmwareThreadStacks({ ...unnamed, runtimeArchive: releases([['runtime_fixture', 384]]) }), /requires the startup function/);
});

test('the startup function of a compiled program is known and no callback', { timeout: 240000 }, t => {
	const emitter = resolve(process.env.CARGO_TARGET_DIR || 'target', 'release', 'uvm-aot' + (process.platform === 'win32' ? '.exe' : ''));
	if (!existsSync(emitter)) {
		assert.notEqual(process.env.UVM_REQUIRE_LLVM, '1', `missing ${emitter}`);
		return t.skip('uvm-aot is not built');
	}
	mkdirSync(resolve('out'), { recursive: true });
	const directory = mkdtempSync(resolve('out', 'thread-stacks-')), file = name => join(directory, name);
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const run = args => {
		const result = spawnSync(emitter, [file('app.uvm'), ...args], { encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 26 });
		assert.equal(result.status, 0, result.stderr || String(result.error));
		return result.stdout;
	};
	// Closures with and without captures, async calls in both forms, a generator
	// and callbacks that a worker runs.
	const { binary, sourceMap } = compileSourceArtifact(`import { Thread } from '@silicts/thread';
const steps = [1, 2, 3];
function* count(limit: i32): Generator<i32, void, undefined> { for (let i: i32 = 0; i < limit; i++) yield i; }
async function later(value: i32): Promise<i32> { await new Promise<void>(resolve => setTimeout(resolve, 1)); return value + 1; }
async function plain(value: i32): Promise<i32> { return value * 2; }
function visit(depth: i32, each: (value: i32) => i32): i32 { return depth === 0 ? each(0) : each(depth) + visit(depth - 1, value => each(value) + 1); }
const worker = Thread.spawn(async () => {
	let sum: i32 = 0;
	const values = count(3);
	values.next();
	for (const value of values) sum += value;
	const waiting = later(sum);
	return visit(4, value => value + sum) + await waiting + await later(1) + await plain(sum);
});
console.log(steps.length, await worker.join(), await plain(3));
`, { fileName: file('app.ts'), target: 'uvm-esp32s3-reference' });
	writeFileSync(file('app.uvm'), binary);
	const { startup } = JSON.parse(run(['--describe']));
	assert.equal(sourceMap.functions[startup].name, 'startup');
	run(['--emit-llvm', file('app.ll'), '--emit-registration', file('app.rs'), '--emit-layout', file('app.h'), '--fixed-firmware', '--target-triple', 'xtensa-esp-elf']);
	const llvm = readFileSync(file('app.ll'), 'utf8'), defined = [...llvm.matchAll(/^define .*@(uvm_aot_(?:fn|scalar)_\w+)\(/gm)].map(match => match[1]);
	for (const operation of ['closure', 'async_call', 'generator_call']) assert.match(llvm, new RegExp(`call i32 @uvm_aot_${operation}\\(`));
	const measure = (code, bytes) => firmwareThreadStacks({ llvm: code, startup, runtimeArchive: releases([['runtime_fixture', 384]]),
		object: elf(defined.map(name => [name, name === 'uvm_aot_fn_' + startup ? bytes : 64])) });
	const small = measure(llvm, 64), large = measure(llvm, 512);
	assert.equal(large.startupCallable, false);
	assert.ok(large.functions.some(fn => fn.id !== startup && fn.indirect), 'the worker calls values');
	assert.equal(large.maximumPathBytes, small.maximumPathBytes);
	// A closure of startup makes it a callback.
	const named = llvm.replace(/(call i32 @uvm_aot_closure\(ptr %ctx, i32 \d+, i32 )\d+/, `$1${startup}`);
	assert.equal(measure(named, 512).startupCallable, true);
	assert.ok(measure(named, 512).maximumPathBytes > small.maximumPathBytes + 512);
});

test('automatic stack allocation covers bounded recursion and deferred indirect calls', () => {
	const leaf = plan([['uvm_aot_fn_0', 32]], 'define i32 @uvm_aot_fn_0(ptr %ctx) {\n ret i32 0\n}\n');
	const recursive = plan([['uvm_aot_fn_0', 32]], 'define i32 @uvm_aot_fn_0(ptr %ctx) {\n %x = call i32 @uvm_aot_fn_0(ptr %ctx)\n ret i32 %x\n}\n');
	assert.equal(recursive.maxCallDepth, 32);
	assert.equal(recursive.maximumPathBytes, 32 * 32, 'direct AOT calls retain native AOT frames without an indirect runtime trampoline');
	assert.ok(recursive.allocationBytes > leaf.allocationBytes);
	const indirect = plan([['uvm_aot_fn_0', 32], ['uvm_aot_fn_1', 128]], 'define i32 @uvm_aot_fn_0(ptr %ctx) {\n %x = call i32 @uvm_aot_invoke(ptr %ctx)\n ret i32 %x\n}\ndefine i32 @uvm_aot_fn_1(ptr %ctx) {\n ret i32 0\n}\n');
	assert.ok(indirect.functions[0].indirect);
	assert.equal(indirect.functions[0].stackBytes, indirect.functions[1].stackBytes, 'future timer/Promise callbacks must fit on the same owner stack');
	assert.match(firmwareThreadStackHeader(indirect), /UVM_THREAD_FUNCTION_COUNT 3U/);
	assert.equal(indirect.allocationBytes % 256, 0);
});

test('a joined async child adds its caller frame below the bounded depth', () => {
	const calls = operand => plan([['uvm_aot_fn_0', 32]], `define i32 @uvm_aot_fn_0(ptr %ctx) {\n %x = call i32 @uvm_aot_async_call(ptr %ctx, i32 4, i32 ${operand}, i32 0)\n ret i32 %x\n}\n`);
	const ordinary = calls(0), joined = calls(2147483648), placed = calls(2147483648 + 1073741824);
	assert.equal(ordinary.maxCallDepth, 32);
	for (const stack of [joined, placed]) {
		assert.equal(stack.maxCallDepth, 33);
		assert.equal(stack.maximumPathBytes - ordinary.maximumPathBytes, 32 + ordinary.transitionReserveBytes);
	}
});

test('an async callee without an await uses the frame of a direct call', () => {
	const frames = [machine('prepare_call', 4096), machine('push_frame', 8192), machine('async_call', 160)];
	const calls = operand => firmwareThreadStacks({ runtimeArchive: releases(frames), ...program([['uvm_aot_fn_0', 32]],
		`define i32 @uvm_aot_fn_0(ptr %ctx) {\n %x = call i32 @uvm_aot_async_call(ptr %ctx, i32 4, i32 ${operand}, i32 0)\n ret i32 %x\n}\n`) });
	const general = calls(0), plain = calls(1073741824);
	assert.equal(general.callPaths.async_call, undefined);
	assert.equal(plain.callPaths.async_call, 4096 + 8192);
	assert.equal(plain.transitionFrames.async_call, 160);
	assert.equal(plain.maxCallDepth, 32);
	assert.ok(plain.runtimeReserveBytes > general.runtimeReserveBytes);
});

test('missing target metadata and excessive calculated allocations fail instead of guessing', () => {
	const llvm = 'define i32 @uvm_aot_fn_0(ptr %ctx) {\n %x = call i32 @uvm_aot_fn_0(ptr %ctx)\n ret i32 %x\n}\n';
	assert.throws(() => plan([['other', 32]], llvm), /Missing.*target stack frame/);
	assert.throws(() => plan([['uvm_aot_fn_0', 4096]], llvm), /per-thread limit/);
	assert.throws(() => firmwareThreadStacks({ ...program([['uvm_aot_fn_0', 32]], llvm), runtimeArchive: archive(elf([])) }), /Rust target stack metadata is missing/);
	assert.throws(() => firmwareThreadStackHeader({ format: 'silicts-thread-stacks-v1', functions: [{ id: 0, stackBytes: 1 }] }), /allocation/);
});

test('native scalar wrappers include implementation frames and retain inlined call edges', () => {
	const llvm = `define i32 @uvm_aot_fn_0(ptr %ctx) {
 %fast = call i32 @uvm_aot_fn_0_fast(ptr %ctx)
 %strict = call i32 @uvm_aot_fn_0_strict(ptr %ctx)
 ret i32 %fast
}
define internal i32 @uvm_aot_fn_0_fast(ptr %ctx) {
 %x = call i32 @uvm_aot_fn_1(ptr %ctx)
 ret i32 %x
}
define internal i32 @uvm_aot_fn_0_strict(ptr %ctx) {
 ret i32 0
}
define i32 @uvm_aot_fn_1(ptr %ctx) {
 ret i32 0
}
`;
	const separate = plan([['uvm_aot_fn_0', 32], ['uvm_aot_fn_0_fast', 128], ['uvm_aot_fn_0_strict', 64], ['uvm_aot_fn_1', 48]], llvm);
	assert.equal(separate.functions[0].frameBytes, 160, 'count wrapper plus maximum selected implementation');
	assert.equal(separate.maximumPathBytes, 208, 'retain calls inside the selected implementation');
	const inlined = plan([['uvm_aot_fn_0', 160], ['uvm_aot_fn_1', 48]], llvm);
	assert.equal(inlined.maximumPathBytes, 208, 'inlined implementation frame is already charged to wrapper');
	const indirect = plan([['uvm_aot_fn_0', 160], ['uvm_aot_fn_1', 48]], llvm.replace('call i32 @uvm_aot_fn_1(ptr %ctx)', 'call i32 @uvm_aot_invoke(ptr %ctx)'));
	assert.equal(indirect.functions[0].indirect, true, 'retain indirect calls after helper inlining');
});

test('native scalar guard fallback includes nested strict frames and indirect call edges', () => {
	const llvm = `define i32 @uvm_aot_fn_0(ptr %ctx) {
 %fast = call i32 @uvm_aot_fn_0_fast(ptr %ctx)
 %strict = call i32 @uvm_aot_fn_0_strict(ptr %ctx)
 ret i32 %fast
}
define internal i32 @uvm_aot_fn_0_fast(ptr %ctx) {
 %fallback = call i32 @uvm_aot_fn_0_strict(ptr %ctx)
 ret i32 %fallback
}
define internal i32 @uvm_aot_fn_0_strict(ptr %ctx) {
 %result = call i32 @uvm_aot_invoke(ptr %ctx)
 ret i32 %result
}
`;
	const separate = plan([['uvm_aot_fn_0', 32], ['uvm_aot_fn_0_fast', 128], ['uvm_aot_fn_0_strict', 64]], llvm);
	assert.equal(separate.functions[0].frameBytes, 224, 'the failing fast guard retains its frame while strict execution runs');
	assert.equal(separate.functions[0].indirect, true, 'strict fallback can enter any verified function');
	assert.equal(separate.maximumPathBytes, 224 * 32 + 31 * separate.transitionReserveBytes);
	const partiallyInlined = plan([['uvm_aot_fn_0', 160], ['uvm_aot_fn_0_strict', 64]], llvm);
	assert.equal(partiallyInlined.functions[0].frameBytes, 224, 'fast frame is already in the wrapper while strict retains its own frame');
	assert.equal(partiallyInlined.maximumPathBytes, separate.maximumPathBytes);
	const fullyInlined = plan([['uvm_aot_fn_0', 224]], llvm);
	assert.equal(fullyInlined.maximumPathBytes, separate.maximumPathBytes, 'inlined fallback still retains indirect call edges');
});

test('managed transitions use target runtime frames while audited native calls stay leaves', () => {
	const runtimeArchive = releases([
		['uvm_aot_invoke', 32],
		['_ZN11uvm_runtime9execution7Machine7perform17one', 304],
		['_ZN11uvm_runtime9execution7Machine7perform17two', 256],
		['_ZN11uvm_runtime9execution7Machine11call_values17one', 544],
		['_ZN11uvm_runtime9execution7Machine15invoke_receiver17one', 160],
	]);
	const make = call => firmwareThreadStacks({ runtimeArchive, ...program([['uvm_aot_fn_0', 32]],
		`define i32 @uvm_aot_fn_0(ptr %ctx) {\n %x = call i32 @uvm_aot_${call}(ptr %ctx)\n ret i32 %x\n}\n`) });
	const native = make('native_call');
	assert.equal(native.maximumPathBytes, 32, 'worker native bindings do not synchronously reenter managed callbacks');
	assert.equal(make('value_op').maximumPathBytes, 32, 'opcode 55 cannot enter user code');
	for (const call of ['invoke', 'async_call', 'promise_new', 'promise_op', 'generator_call', 'generator_resume']) {
		const managed = make(call);
		assert.equal(managed.transitionFrames.perform, 304, 'take maximum monomorphization, not sum of alternatives');
		assert.equal(managed.transitionReserveBytes, 1168);
		assert.equal(managed.maximumPathBytes, 32 * 32 + 31 * 1168);
	}
});

test('suspended children charge only the larger live await path, independent of loop length', () => {
	const frames = [
		['uvm_aot_await', 48], ['_ZN11uvm_runtime3aot13await_general17hdeadbeefE', 96],
		machine('perform', 64), machine('await_with_payload', 160),
		machine('async_operation', 112), machine('async_value', 256),
		machine('resume_discard_await', 208), arena('detach_await', 80),
	];
	const plan = runtimePlan(['await', 'await'], frames);
	assert.deepEqual(plan.callPaths, { await: 48 + 96 + 64 + 160 + 112 + 256 + 80 });
	assert.equal(plan.maximumPathBytes, 32);
	assert.equal(plan.functions[0].indirect, false);
	const packed = runtimePlan(['await'], [...frames,
		['_ZN11uvm_runtime11async_state14SavedRegisters7suspend17hdeadbeefE', 64],
		['_ZN11uvm_runtime11async_state14SavedRegisters8try_pack17hdeadbeefE', 80],
		['_ZN11uvm_runtime11async_state14SavedRegisters9try_words17hdeadbeefE', 48],
	]);
	assert.deepEqual(packed.callPaths, { await: plan.callPaths.await - 80 + 64 + 80 + 48 });
	const immediate = runtimePlan(['await'], [...frames, machine('finish_ready_await', 672),
		machine('resume_ready_await', 128)]);
	assert.deepEqual(immediate.callPaths, { await: 48 + 96 + 64 + 160 + 112 + 128 + 672 });
	const discard = runtimePlan(['await'], [...frames, machine('finish_ready_await', 672),
		machine('resume_discard_await', 320)]);
	assert.deepEqual(discard.callPaths, { await: 48 + 96 + 64 + 320 + 672 });
	assert.equal(discard.maximumPathBytes, 32);
});

test('outlined await continuations charge the largest live branch and the resumed owner check once', () => {
	const entry = [['uvm_aot_await', 48], ['_ZN11uvm_runtime3aot13await_general17hdeadbeefE', 96]];
	const frames = [...entry, machine('perform', 64), machine('advance_await', 32), machine('check_resumed_owner', 80)];
	const cost = extra => runtimePlan(['await'], [...frames, ...extra]).callPaths.await;
	const base = 48 + 96 + 64 + 32 + 80;
	const discard = [machine('resume_discard_await', 128)];
	assert.equal(cost(discard), base + 128);
	const repeated = [...discard, machine('continue_await', 64), machine('continue_repeated_discard', 144)];
	assert.equal(cost(repeated), base + 128 + 144 + 64);
	const masked = [...repeated, machine('resume_shared_or_masked_discard', 80), machine('finish_ready_await', 128)];
	assert.equal(cost(masked), base + 128 + 80 + 128 + 64);
	assert.equal(cost([...masked, machine('await_with_payload', 240), machine('resume_ready_await', 96)]),
		base + 240 + 96 + 128 + 64);
	assert.equal(cost([machine('await_repeat_fast', 320), machine('refresh_repeat_window', 80)]), 48 + 320 + 80);
	assert.equal(cost([machine('decline_before_turn', 320)]), 48 + 96 + 320);
	// Taking a turn returns first. Leaving it replaces the owner check.
	const taken = [...discard, machine('take_parent_turn', 304), machine('leave_first_turn', 64)];
	assert.equal(cost(taken), 48 + 96 + 64 + 128 + 304);
	assert.equal(cost([...taken, ['_ZN11uvm_runtime8Function17release_suspended17hdeadbeefE', 256]]),
		48 + 96 + 64 + 128 + 32 + 64 + 256);
	const pair = [machine('await_with_payload', 48), machine('async_operation', 80),
		machine('async_value', 128), machine('park_dense_pair', 192),
		['_ZN11uvm_runtime11async_state9Scheduler19register_dense_pair17hdeadbeefE', 96],
		['_ZN11uvm_runtime11async_state9Scheduler23register_private_parent17hdeadbeefE', 48]];
	assert.equal(cost(pair), 48 + 96 + 64 + 48 + 80 + 192 + 96 + 48);
	assert.equal(cost([...pair, ['_ZN11uvm_runtime8Function17release_suspended17hdeadbeefE', 256]]),
		48 + 96 + 64 + 48 + 80 + 192 + 256);
});

test('value work uses a single temporary chain even alongside recursive callbacks', () => {
	const frames = [
		['uvm_aot_invoke', 128], ['uvm_aot_value_op', 416],
		machine('perform', 64), machine('value_operation', 672), machine('json_schema', 512),
		machine('async_value', 112), machine('run_current', 48),
		machine('invoke_inputs', 272), machine('call_inputs', 624),
	];
	const leaves = runtimePlan(['value_op', 'value_op'], frames);
	assert.equal(leaves.maximumPathBytes, 32);
	assert.equal(leaves.functions[0].indirect, false);
	assert.deepEqual(leaves.callPaths, { value_op: 1152 });
	assert.equal(leaves.runtimeReserveBytes, 24576 + 1280);
	const callbacks = runtimePlan(['invoke', 'value_op'], frames);
	assert.equal(callbacks.transitionReserveBytes, 1376);
	assert.equal(callbacks.maximumPathBytes, 32 * 32 + 31 * 1376);
	assert.equal(callbacks.callPaths.value_op, 1152);
	assert.equal(callbacks.functions[0].indirect, true);
	assert.equal(runtimePlan(['value_op'], frames, 'vm').functions[0].indirect, true);
});

test('thread implementation is selected only by linked thread imports and verified in manifests', () => {
	const omitted = firmwareFeatures({ nativeImports: [{ name: 'uvm.scheduler.yield' }] });
	assert.equal(omitted.threading, false);
	assert.equal(firmwareComponents(omitted).sources.includes('uvm_thread.c'), false);
	assert.equal(firmwareComponents(omitted).cargoFeatures.includes('threading'), false);
	const description = { nativeImports: [{ name: 'silicts.thread.spawn' }] };
	const enabled = firmwareFeatures(description), components = firmwareComponents(enabled);
	assert.equal(enabled.threading, true);
	assert.ok(components.sources.includes('uvm_thread.c'));
	assert.ok(components.cargoFeatures.includes('threading'));
	assert.equal(enabled.gui || enabled.network || enabled.filesystem, false);
	assert.throws(() => validateFirmwareFeatures({ ...enabled, threading: false }, description), /disagree/);
	const { threading, ...missing } = omitted;
	assert.throws(() => validateFirmwareFeatures(missing, {}), /disagree/);
});


test('source mappings and strictfp attributes retain all application and helper stack edges', () => {
	const definitions = [
		['uvm_aot_fn_0', '%x = call i32 @uvm_aot_fn_0_fast(ptr %ctx)\n ret i32 %x'],
		['uvm_aot_fn_0_fast', '%x = call i32 @uvm_aot_fn_0_strict(ptr %ctx)\n ret i32 %x'],
		['uvm_aot_fn_0_strict', '%x = call i32 @uvm_aot_fn_1(ptr %ctx)\n ret i32 %x'],
		['uvm_aot_fn_1', 'ret i32 0'],
	];
	const frames = [['uvm_aot_fn_0', 32], ['uvm_aot_fn_0_fast', 128], ['uvm_aot_fn_0_strict', 64], ['uvm_aot_fn_1', 48]];
	for (const attributes of ['!dbg !16', 'strictfp', 'strictfp !dbg !55', '#0 !dbg !3']) {
		const llvm = definitions.map(([name, body]) => `define ${name.endsWith('fast') || name.endsWith('strict') ? 'internal ' : ''}i32 @${name}(ptr %ctx) ${attributes} {\n ${body}\n}\n`).join('');
		const measured = plan(frames, llvm);
		assert.equal(measured.functions.length, 3);
		assert.equal(measured.functions[0].frameBytes, 224, attributes);
		assert.equal(measured.maximumPathBytes, 272, attributes);
		assert.throws(() => plan(frames.filter(([name]) => name !== 'uvm_aot_fn_0'), llvm), /Missing.*target stack frame/, attributes);
		const inlined = plan([['uvm_aot_fn_0', 224], ['uvm_aot_fn_1', 48]], llvm);
		assert.equal(inlined.maximumPathBytes, 272, 'inlined helper bodies still carry their call edges');
	}
});

test('stack graph accepts reordered definitions but rejects gaps, duplicate and unparsed signatures', () => {
	const zero = 'define i32 @uvm_aot_fn_0(ptr %ctx) !dbg !3 {\n ret i32 0\n}\n';
	const one = 'define i32 @uvm_aot_fn_1(ptr %ctx) strictfp {\n %r = call i32 @uvm_aot_fn_0(ptr %ctx)\n ret i32 %r\n}\n';
	const frames = [['uvm_aot_fn_0', 32], ['uvm_aot_fn_1', 64]];
	assert.deepEqual(plan(frames, one + zero), plan(frames, zero + one));
	assert.throws(() => plan(frames, one), /Missing or unordered/);
	assert.throws(() => plan(frames, zero + zero), /Duplicate generated application function/);
	assert.throws(() => plan(frames, zero.replace('define i32', 'define i64')), /Unsupported generated application definition/);
});

test('VM interpreter depth includes direct calls even when native projection removed their IR edges', () => {
	const frames = [machine('interpret', 288), machine('perform', 576), machine('call_inputs', 512)];
	const recursive = runtimePlan(['prepare_call', 'fn_0', 'finish_call'], frames, 'vm');
	assert.equal(recursive.maximumPathBytes, 32 * 288);
	assert.equal(runtimePlan(['forward_ref'], frames, 'vm').maximumPathBytes, recursive.maximumPathBytes);
	const callback = runtimePlan(['invoke'], frames, 'vm');
	assert.equal(callback.transitionReserveBytes, 1504);
	assert.equal(callback.maximumPathBytes, 288 + 31 * 1504, 'one interpreter frame per level including the root');
	assert.equal(runtimePlan([], [['unknown', 32]], 'vm').maximumPathBytes, 32 * 2048);
});

test('an exported scalar adapter keeps its own frame even when every private kernel is inlined', () => {
	const llvm = `define i32 @uvm_aot_fn_0(ptr %ctx) {
 ret i32 0
}
define i32 @uvm_aot_scalar_adapter_0(ptr %args, ptr %out) strictfp {
 %result = call double @uvm_aot_scalar_kernel_0()
 ret i32 0
}
define internal double @uvm_aot_scalar_kernel_0() alwaysinline strictfp {
 ret double 1.0
}
`;
	const result = plan([['uvm_aot_fn_0', 64], ['uvm_aot_scalar_adapter_0', 288]], llvm);
	assert.equal(result.scalarPathBytes, 288);
	assert.equal(result.maximumPathBytes, 64 + 288);
});

test('cold binary64 scaling counts its largest surviving leaf frame once', () => {
	const llvm = 'define i32 @uvm_aot_fn_0(ptr %ctx) {\n %s = call double @uvm_aot_scale_slow_mul(double 0.0, double 2.0)\n ret i32 0\n}\n';
	const frames = [['uvm_aot_fn_0', 64], ['uvm_aot_scale_slow_mul', 32], ['uvm_aot_scale_slow_div.1', 48]];
	assert.equal(plan(frames, llvm).maximumPathBytes, 64 + 48);
	assert.equal(plan(frames.slice(0, 1), llvm).maximumPathBytes, 64);
	const withKernel = llvm + 'define internal double @uvm_aot_scalar_kernel_0() {\n ret double 1.0\n}\n';
	assert.equal(plan([...frames, ['uvm_aot_scalar_kernel_0', 96]], withKernel).maximumPathBytes, 64 + 96);
});

test('private scalar DAG uses actual outlined frames once including inlined intermediates', () => {
	const llvm = `define i32 @uvm_aot_fn_0(ptr %ctx) {
 ret i32 0
}
define i32 @uvm_aot_scalar_adapter_1(ptr %a, ptr %b) strictfp {
 %value = call fastcc double @uvm_aot_scalar_kernel_1()
 ret i32 0
}
define internal fastcc double @uvm_aot_scalar_kernel_1() strictfp {
 %mid = call double @uvm_aot_scalar_kernel_2()
 ret double %mid
}
define internal double @uvm_aot_scalar_kernel_2() alwaysinline strictfp {
 %leaf = call fastcc double @uvm_aot_scalar_kernel_3()
 ret double %leaf
}
define internal fastcc double @uvm_aot_scalar_kernel_3() strictfp {
 ret double 0.0
}
`;
	const frames = [['uvm_aot_fn_0', 32], ['uvm_aot_scalar_adapter_1', 48], ['uvm_aot_scalar_kernel_1', 64], ['uvm_aot_scalar_kernel_3', 96]];
	assert.equal(plan(frames, llvm).maximumPathBytes, 32 + 48 + 64 + 96);
	assert.equal(plan(frames.slice(0, 2), llvm).maximumPathBytes, 32 + 48);
	const copied = frames.map(([name, bytes]) => [name.replace('kernel_3', 'kernel_3.specialized.1'), bytes]);
	assert.equal(plan([...copied, ['uvm_aot_scalar_kernel_3', 16]], llvm).maximumPathBytes, 32 + 48 + 64 + 96, 'a copy counts like its kernel');
	assert.throws(() => plan([...frames, ['uvm_aot_scalar_kernel_4', 16]], llvm), /Unknown generated scalar function uvm_aot_scalar_kernel_4/);
	assert.throws(() => plan(frames, llvm.replace('%leaf = call fastcc double @uvm_aot_scalar_kernel_3', '%leaf = call fastcc double @uvm_aot_scalar_kernel_1')), /Invalid generated scalar stack path/);
});
