// SilicTS firmware capability selection. Project license not yet selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { firmwareFeatures, firmwareComponents, firmwareUsesScalarPages, firmwareUsesFlashLists, flashListsEnabled, firmwareBlockReuse, firmwareFixedObjectFeatures, firmwareFixedValueFeatures, firmwareOwnerJobs, validateFirmwareOwnerJobs, validateFirmwareEntryScratch, firmwareOwnerTurn, firmwareOwnerTurnFeatures, validateFirmwareOwnerTurn, firmwareInstructionCountArgs, validateFirmwareInstructionCount, validateFirmwareFixedValueSymbols, firmwareFixedMath, MATH_GROUPS, firmwareCycleCollector, validateFirmwareCycleCollector, validateFirmwareNativeData, validateFirmwareFeatures, firmwareNetworkSelection, firmwareNetworkSdkconfigOverlays, firmwareDriverPackages, firmwareTouchProfileSources, platformNeededBy, validateFirmwareNativeLibraryNeeds } from '../tools/firmware-features.mjs';
import { mergeFirmwareSdkconfig, validateFirmwareMemoryConfig, validateFirmwareProtocolConfig } from '../tools/firmware-config.mjs';
import { firmwareBoard } from '../tools/firmware-boards.mjs';
import { parseFirmware } from '../tools/firmware.mjs';

test('scalar pages require an emitted grouped store, not an IR declaration or a string', () => {
	const call = '%page_74 = call ptr @uvm_aot_try_emplace_run(ptr %ctx, i32 5, i32 0, i32 1, i32 0, i32 16)';
	assert.equal(firmwareUsesScalarPages('declare ptr @uvm_aot_try_emplace_run(ptr, i32, i32, i32, i32, i32)'), false);
	assert.equal(firmwareUsesScalarPages('; ' + call), false);
	assert.equal(firmwareUsesScalarPages('  ' + call.replace('_run(', '_scalar(')), false);
	assert.equal(firmwareUsesScalarPages('entry:\n  ' + call + ', !dbg !522'), true);
});

test('constant lists in flash are an explicit AOT option', () => {
	assert.equal(parseFirmware(['a.uvm']).flashLists, undefined);
	assert.equal(parseFirmware(['a.uvm', '--flash-lists', 'on']).flashLists, 'on');
	assert.throws(() => parseFirmware(['a.uvm', '--flash-lists', 'auto']), /must be on or off/);
	assert.throws(() => parseFirmware(['a.uvm', '--flash-lists', 'on', '--mode', 'vm']), /requires --mode aot/);
	assert.deepEqual([undefined, 'off', 'on'].map(value => flashListsEnabled(value, 'aot')), [false, false, true]);
});

test('flash lists follow the declaration that the registration also checks', () => {
	const declaration = 'declare i32 @uvm_aot_list_table(ptr, ptr, i32, i32, i32)';
	assert.equal(firmwareUsesFlashLists('target triple = "xtensa-esp-elf"\n' + declaration), true);
	assert.equal(firmwareUsesFlashLists('; ' + declaration), false);
	assert.equal(firmwareUsesFlashLists(declaration.replace('list_table', 'list_pair_room2')), false);
});

test('every profile keeps one released JSON record, and only speed caches other blocks', () => {
	const all = ['packed-records', 'number-lists', 'json-stringify', 'json-decode'];
	assert.deepEqual(firmwareBlockReuse('speed', all), ['reuse-scalar-block', 'reuse-list-block', 'reuse-json-block']);
	assert.deepEqual(firmwareBlockReuse('default', all), ['reuse-json-block']);
	assert.deepEqual(firmwareBlockReuse('default', ['json-parse']), ['reuse-json-block']);
	assert.deepEqual(firmwareBlockReuse('default', ['packed-records', 'json-stringify']), []);
	assert.deepEqual(firmwareBlockReuse('speed', ['json-stringify']), []);
});

test('wide mixed storage is optional and requires a verified packed layout', () => {
	const headless = firmwareFeatures({ application: { display: null, touch: null } });
	const selected = (...languageFeatures) => firmwareComponents(headless, { languageFeatures }).cargoFeatures;
	assert.ok(!selected().includes('wide-records'));
	assert.ok(!selected('packed-records').includes('wide-records'));
	assert.deepEqual(selected('packed-records', 'wide-records'), ['packed-records', 'wide-records']);
	assert.throws(() => selected('wide-records'), /verified packed layout/);
	assert.ok(!selected('packed-records', 'wide-records').includes('rooted-fields'));
	assert.deepEqual(selected('packed-records', 'rooted-fields'), ['packed-records', 'rooted-fields']);
	assert.throws(() => selected('rooted-fields'), /verified packed layout/);
});

test('fixed owners select timers and explicit reactions independently of awaits', () => {
	const mode = { mode: 'aot', aotAbiVersion: 10, legacyLowering: false };
	for (const timers of [false, true]) for (const reactions of [false, true]) {
		const ownerJobs = { timers, reactions };
		const pkg = { asyncCheckpoints: true, ownerJobs };
		const manifest = { ...mode, ownerJobs };
		assert.deepEqual(firmwareOwnerJobs(mode, pkg), ownerJobs);
		validateFirmwareOwnerJobs(manifest, pkg, '40370010 T uvm_aot_await');
		for (const [keep, symbol] of [[timers,'uvm_aot_set_timer'],[reactions,'uvm_aot_promise_op'],
			[timers,'<uvm_runtime::execution::Machine>::enter_timer_root'],
			[reactions,'<uvm_runtime::async_state::Scheduler>::reaction_job']]) {
			const check = () => validateFirmwareOwnerJobs(manifest, pkg, '40370240 t ' + symbol);
			if (keep) check();
			else assert.throws(check, /Unused .* jobs linked/);
		}
		assert.throws(() => validateFirmwareOwnerJobs({ ...mode, ownerJobs: { timers: !timers, reactions } }, pkg, ''), /selection/);
		assert.equal(firmwareOwnerJobs(undefined, pkg), undefined);
		assert.equal(firmwareOwnerJobs({ ...mode, legacyLowering: true }, pkg), undefined);
	}
	assert.equal(firmwareOwnerJobs(mode, {}), undefined);
	assert.equal(firmwareOwnerJobs(mode, { ownerJobs: { timers: false } }), undefined);
});

test('fixed builds keep synchronous entry storage only with a possible event or binding', () => {
	const manifest = { mode: 'aot', aotAbiVersion: 10, legacyLowering: false, nativeLibraries: [], entryScratch: false };
	const serial = { onReadable: null, onData: null };
	const source = {
		application: { boardPolicy: {}, display: null, gpios: [], buses: [] },
		nativeImports: [], widgets: [], asyncCheckpoints: true,
	};
	const board = props => ({ ...source, application: { ...source.application, ...props } });
	const linked = '42000258 t <uvm_runtime::execution::EntryScratch>::save';
	for (const info of [source, board({ interrupts: [], uarts: [serial] })]) {
		validateFirmwareEntryScratch(manifest, info, '42000090 T uvm_runtime::execution::poll');
		assert.throws(() => validateFirmwareEntryScratch(manifest, info, linked), /Unused synchronous callback/);
		assert.throws(() => validateFirmwareEntryScratch({ ...manifest, entryScratch: true }, info, ''), /selection/);
	}
	for (const info of [
		{ ...source, widgets: [{}] }, { ...source, widgets: undefined }, board({ display: {} }),
		board({ interrupts: [{ function: 0 }] }), board({ interrupts: {} }),
		board({ uarts: [{ ...serial, onReadable: 0 }] }), board({ uarts: [{ ...serial, onData: 0 }] }),
		board({ uarts: [null] }), board({ uarts: [{}] }), board({ boardPolicy: null }),
	]) {
		validateFirmwareEntryScratch({ ...manifest, entryScratch: true }, info, linked);
		assert.throws(() => validateFirmwareEntryScratch(manifest, info, ''), /selection/);
	}
	for (const config of [{ mode: 'vm' }, { aotAbiVersion: 8 }, { legacyLowering: true }, { nativeLibraries: ['custom'] }])
		assert.throws(() => validateFirmwareEntryScratch({ ...manifest, ...config }, source, ''), /selection/);
});

test('owner-turn paths follow verified counts, native libraries and console readers', () => {
	const lowering = { aotAbiVersion: 10, legacyLowering: false };
	const counts = (bindings, events, asyncImports) => ({ ownerTurn: { version: 1, bindings, events, asyncImports } });
	const all = { version: 1, nativeAsync: true, bindings: true, events: true, instructionCount: true };
	assert.deepEqual(firmwareOwnerTurn(lowering, counts(0, 0, 0), [], false),
		{ version: 1, nativeAsync: false, bindings: false, events: false, instructionCount: false });
	assert.deepEqual(firmwareOwnerTurnFeatures(firmwareOwnerTurn(lowering, counts(0, 0, 0), [], false)),
		['fixed-no-native-async', 'fixed-no-bindings', 'fixed-no-events', 'fixed-no-instruction-count']);
	assert.deepEqual(firmwareOwnerTurn(lowering, counts(3, 0, 0), [], false),
		{ version: 1, nativeAsync: false, bindings: true, events: false, instructionCount: false });
	assert.deepEqual(firmwareOwnerTurn(lowering, counts(0, 2, 0), [], false),
		{ version: 1, nativeAsync: false, bindings: false, events: true, instructionCount: false });
	assert.deepEqual(firmwareOwnerTurn(lowering, counts(0, 0, 1), [], false),
		{ version: 1, nativeAsync: true, bindings: false, events: false, instructionCount: false });
	// Libraries may register asynchronous bindings; console readers count.
	assert.equal(firmwareOwnerTurn(lowering, counts(0, 0, 0), [{ id: 'custom' }], false).nativeAsync, true);
	assert.equal(firmwareOwnerTurn(lowering, counts(0, 0, 0), [], true).instructionCount, true);
	// Missing or malformed counts, VM builds and legacy lowering keep everything.
	for (const [mode, info] of [
		[lowering, {}], [lowering, { ownerTurn: { version: 2, bindings: 0, events: 0, asyncImports: 0 } }],
		[lowering, counts(0, -1, 0)], [lowering, counts(0, 0, 0.5)], [lowering, counts('0', 0, 0)],
		[undefined, counts(0, 0, 0)], [{ ...lowering, legacyLowering: true }, counts(0, 0, 0)], [{ aotAbiVersion: 8, legacyLowering: false }, counts(0, 0, 0)],
	]) {
		const turn = firmwareOwnerTurn(mode, info, [], false);
		assert.deepEqual({ ...turn, instructionCount: true }, all);
		assert.equal(turn.instructionCount, mode !== lowering);
	}
	assert.deepEqual(firmwareOwnerTurnFeatures(all), []);
});

test('firmware emission and fixed registration omit the count only for typed code without readers', () => {
	const typed = { aotAbiVersion: 10, legacyLowering: false };
	const marker = '; SilicTS checkpoint cadence: countdown\n';
	const account = 'declare i32 @uvm_aot_account(ptr, i32)\n';
	const registration = count => 'const _: () = assert!(uvm_runtime::aot::INSTRUCTION_COUNT == ' + count + ', "AOT instruction count mismatch");';
	for (const [mode, consoleInput, counted] of [
		[typed, false, false], [typed, true, true], [typed, undefined, true], [undefined, false, true],
		[{ aotAbiVersion: 8, legacyLowering: false }, false, true], [{ ...typed, legacyLowering: true }, false, true],
	]) {
		const turn = firmwareOwnerTurn(mode, {}, [], consoleInput);
		assert.deepEqual(firmwareInstructionCountArgs(turn), counted ? [] : ['--no-instruction-count']);
		const llvm = counted ? account : marker;
		validateFirmwareInstructionCount(turn, llvm, registration(counted));
		assert.throws(() => validateFirmwareInstructionCount(turn, llvm, registration(!counted)), /registration/);
		assert.throws(() => validateFirmwareInstructionCount(turn, counted ? marker : account, registration(counted)), /cadence/);
		assert.throws(() => validateFirmwareInstructionCount(turn, marker + account, registration(counted)), /cadence/);
	}
});

test('owner-turn verification re-derives gates and checks linked code', () => {
	const fixed = { mode: 'aot', aotAbiVersion: 10, legacyLowering: false, nativeLibraries: [], consoleInput: false };
	const description = { ownerTurn: { version: 1, bindings: 0, events: 0, asyncImports: 0 } };
	const omitted = { version: 1, nativeAsync: false, bindings: false, events: false, instructionCount: false };
	const manifest = { ...fixed, ownerTurn: omitted };
	const bridge = '42019688 T <std::sync::poison::mutex::Mutex<uvm_runtime::native_async::Queue>>::lock';
	const binding = '42015acc t <uvm_runtime::Runtime>::evaluate_bindings';
	const event = '42015b00 t <uvm_runtime::Runtime>::event_arguments';
	// Mount identities of owner-local capabilities remain without the bridge.
	const base = '42000090 T uvm_runtime::execution::poll\n3fc93408 d uvm_runtime::native_async::NEXT_MOUNT\n' +
		'420137d4 T <alloc::rc::Rc<uvm_runtime::native_async::ManagedHandle>>::drop_slow\n' +
		'4201b44c t core::ptr::drop_glue::<core::option::Option<(uvm_runtime::native_async::NativeHandle, uvm_runtime::video::framing::Framer)>>';
	const code = { uvm_aot_account: ' entry\ta1, 32\n retw.n', uvm_firmware_main: ' call8\t42000000 <uvm_owner_sleep>',
		uvm_aot_checkpoint: ' l32i\ta8, a8, 0\n memw', '<uvm_runtime::Runtime>::poll_system': ' memw' };
	const disassemble = (overrides = {}) => name => ({ ...code, ...overrides })[name];
	validateFirmwareOwnerTurn(manifest, description, base, disassemble());
	validateFirmwareOwnerTurn(manifest, description, base, disassemble({ uvm_aot_account: undefined }));
	// Identical-code folding may name a shared helper after a gated type.
	validateFirmwareOwnerTurn(manifest, description, base +
		'\n42015f8c T <alloc::raw_vec::RawVec<uvm_runtime::fonts::Face>>::grow_one' +
		'\n42015f8c T <alloc::raw_vec::RawVec<(uvm_runtime::native_async::OperationId, uvm_runtime::native_async::Outcome)>>::grow_one', disassemble());
	// Gated code must be absent, including the provider methods, completion
	// data and async binding lookup the platform vtable and loader once kept.
	for (const symbol of [bridge, binding, event, '42010000 T <uvm_runtime::Runtime>::poll_native_async',
		'42010000 T uvm_runtime::native_async::start', '42010000 t <uvm_runtime::widgets::Control>::value',
		'42041258 t <uvm_esp32s3::Hardware as uvm_runtime::platform::PlatformHardware>::native_async_poll',
		'4200d168 t <uvm_esp32s3::Hardware as uvm_runtime::platform::PlatformHardware>::native_async_start',
		'4200c5e0 t core::ptr::drop_glue::<uvm_runtime::native_async::data::OwnedData>',
		'42010ed0 t <core::iter::adapters::chain::Chain<core::slice::iter::Iter<uvm_runtime::native_async::Binding>, core::slice::iter::Iter<uvm_runtime::native_async::Binding>> as core::iter::traits::iterator::Iterator>::find::<uvm_runtime::native::read_imports::{closure#10}>'])
		assert.throws(() => validateFirmwareOwnerTurn(manifest, description, `${base}\n${symbol}`, disassemble()), /Unused .* linked/);
	// A synchronous call can return owned data without the bridge.
	const data = '\n4202b2ec t <uvm_runtime::native_async::data::OwnedData>::measure' +
		'\n42040890 T <alloc::raw_vec::RawVec<uvm_runtime::native_async::data::OwnedData>>::grow_one';
	const reading = { ...manifest, nativeData: true };
	validateFirmwareOwnerTurn(reading, description, base + data, disassemble());
	for (const symbols of [base + data + '\n' + bridge,
		base + '\n42040890 T <alloc::raw_vec::RawVec<(uvm_runtime::native_async::OperationId, uvm_runtime::native_async::data::OwnedData)>>::grow_one'])
		assert.throws(() => validateFirmwareOwnerTurn(reading, description, symbols, disassemble()), /Unused .* linked/);
	assert.throws(() => validateFirmwareOwnerTurn({ ...manifest, nativeData: false }, description, base + data, disassemble()), /Unused .* linked/);
	assert.throws(() => validateFirmwareOwnerTurn(manifest, description, base,
		disassemble({ uvm_aot_account: ' s32i\ta8, a2, 0' })), /must not count instructions/);
	// Hot paths read control words inline and the owner loop needs no u128 division.
	for (const name of ['uvm_aot_enter', 'uvm_aot_checkpoint', 'uvm_aot_await', '<uvm_runtime::execution::Machine>::checkpoint', '<uvm_runtime::Runtime>::poll_system'])
		assert.throws(() => validateFirmwareOwnerTurn(manifest, description, base,
			disassemble({ [name]: ' call8\t42000000 <__atomic_load_4>' })), /inline load/);
	assert.throws(() => validateFirmwareOwnerTurn(manifest, description, base,
		disassemble({ uvm_firmware_main: ' call8\t42000000 <__udivti3>' })), /128-bit division/);
	assert.throws(() => validateFirmwareOwnerTurn(manifest, description, base, disassemble({ uvm_firmware_main: undefined })), /128-bit/);
	// The positive control: every path linked and the count stored.
	const linked = { ...fixed, consoleInput: true, ownerTurn: { version: 1, nativeAsync: true, bindings: true, events: true, instructionCount: true } };
	const used = { ownerTurn: { version: 1, bindings: 1, events: 1, asyncImports: 1 } };
	const all = [base, bridge, binding, event].join('\n');
	const counted = disassemble({ uvm_aot_account: ' s32i.n\ta8, a2, 0' });
	validateFirmwareOwnerTurn(linked, used, all, counted);
	assert.throws(() => validateFirmwareOwnerTurn(linked, used, all, disassemble({ uvm_aot_account: undefined })), /must count instructions/);
	for (const symbol of [bridge, binding, event])
		assert.throws(() => validateFirmwareOwnerTurn(linked, used, all.replace(symbol, ''), counted), /Missing/);
	assert.throws(() => validateFirmwareOwnerTurn(linked, used, all, disassemble()), /must count instructions/);
	// The manifest must match the selection derived from the verified package.
	for (const [config, info] of [[{}, used], [{ consoleInput: true }, description], [{ nativeLibraries: ['custom'] }, description], [{ mode: 'vm' }, description]])
		assert.throws(() => validateFirmwareOwnerTurn({ ...manifest, ...config }, info, base, disassemble()), /selection/);
	assert.throws(() => validateFirmwareOwnerTurn({ ...manifest, ownerTurn: { ...omitted, events: true } }, description, base, disassemble()), /selection/);
	assert.throws(() => validateFirmwareOwnerTurn(manifest, description, undefined, disassemble()), /linked symbols/);
});

test('only verified acyclic fixed packages can omit cycle collection', () => {
	const fixed = { mode: 'aot', aotAbiVersion: 10, legacyLowering: false, nativeLibraries: [], cycleCollector: 'omitted-acyclic-v1' };
	const scalar = {
		collectorProof: { kind: 'acyclic-v1', nativeImportCount: 1 },
		nativeImports: [{ name: 'uvm.clock.microseconds', version: 1 }],
		application: {}, widgets: [], languageFeatures: [], valueOperations: [32, 44, 96, 115],
	};
	const choose = (description, lowering = fixed) => firmwareCycleCollector(lowering, description, lowering.nativeLibraries);
	assert.equal(choose(scalar), fixed.cycleCollector);
	assert.equal(choose({ ...scalar, valueOperations: [6, 7, 211, 212, 213],
		languageFeatures: ['packed-records'] }), fixed.cycleCollector);
	assert.equal(choose({ ...scalar, languageFeatures: ['packed-records', 'wide-records'] }), fixed.cycleCollector);
	const data = {
		...scalar, collectorProof: { ...scalar.collectorProof, kind: 'acyclic-data-v1' },
		languageFeatures: ['json-decode', 'json-projection'], valueOperations: [1, 5, 160, 162, 209],
	};
	assert.equal(choose(data), fixed.cycleCollector);
	assert.equal(choose({ ...data, collectorProof: scalar.collectorProof }), 'retained');
	assert.equal(choose({ ...data, languageFeatures: ['json-projection'] }), 'retained');
	const screen = {
		...data, collectorProof: { ...data.collectorProof, screen: true },
		nativeImports: [{ name: 'uvm.display.brightness.set', version: 1 }],
		application: { display: {}, touch: {} }, widgets: [{}],
	};
	assert.equal(choose(screen), fixed.cycleCollector);
	assert.equal(choose({ ...screen, collectorProof: data.collectorProof }), 'retained');
	assert.equal(choose({ ...data, collectorProof: screen.collectorProof }), 'retained');
	for (const application of [{ audio: {} }, { interrupts: [{}] }, { peripherals: [{}] }, { uarts: [{ onData: 0 }] }])
		assert.equal(choose({ ...screen, application: { ...screen.application, ...application } }), 'retained');
	// The verified proof must name the timer table exactly when jobs exist.
	const timers = { ...data, collectorProof: { ...data.collectorProof, timers: true }, ownerJobs: { timers: true, reactions: false } };
	assert.equal(choose(timers), fixed.cycleCollector);
	assert.equal(choose({ ...timers, collectorProof: data.collectorProof }), 'retained');
	for (const ownerJobs of [undefined, { timers: false, reactions: false }, { timers: 1, reactions: false }])
		assert.equal(choose({ ...timers, ownerJobs }), 'retained');
	const records = {
		...data, collectorProof: { ...scalar.collectorProof, kind: 'acyclic-records-v1' },
		languageFeatures: [...data.languageFeatures, 'packed-records', 'rooted-fields'],
	};
	assert.equal(choose(records), fixed.cycleCollector);
	assert.equal(choose({ ...records, languageFeatures: ['packed-records'] }), 'retained');
	assert.equal(choose({ ...records, languageFeatures: ['rooted-fields'] }), 'retained');
	assert.equal(choose({ ...records, valueOperations: [22] }), 'retained');
	const storage = {
		...records, collectorProof: { ...scalar.collectorProof, kind: 'acyclic-storage-v1' },
		languageFeatures: ['packed-records'], valueOperations: [5, 6, 9, 11, 162, 168],
	};
	assert.equal(choose(storage), fixed.cycleCollector);
	assert.equal(choose({ ...storage, languageFeatures: [] }), 'retained');
	assert.equal(choose({ ...storage, valueOperations: [22] }), 'retained');
	for (const candidate of [scalar, data, records, storage]) {
		assert.equal(choose({ ...candidate, valueOperations: [12, 13, 219, 225, 226, 235] }), fixed.cycleCollector);
		for (const op of [220, 224, 236]) assert.equal(choose({ ...candidate, valueOperations: [op] }), 'retained');
	}
	for (const op of [17, 20, 22, 24, 26, 30, 45, 139, 218])
		assert.equal(choose({ ...data, valueOperations: [op] }), 'retained');
	const descriptors = {
		...data, collectorProof: { ...scalar.collectorProof, kind: 'acyclic-descriptors-v1' },
		valueOperations: [0, 1, 20, 24, 26, 27, 28, 29, 218],
	};
	assert.equal(choose(descriptors), fixed.cycleCollector);
	assert.equal(choose({ ...descriptors, collectorProof: data.collectorProof }), 'retained');
	assert.equal(choose({ ...descriptors, valueOperations: [0, 1] }), 'retained');
	assert.equal(choose({ ...descriptors, valueOperations: [20, 22] }), 'retained');
	assert.equal(choose({ ...descriptors, valueOperations: [24, 26, 30] }), 'retained');
	assert.doesNotThrow(() => validateFirmwareCycleCollector(fixed, data, ''));
	assert.throws(() => validateFirmwareCycleCollector(fixed, data, '42000100 T uvm_runtime::gc::Graph::trace'), /collector symbols/);
	for (const change of [
		{ collectorProof: undefined }, { collectorProof: { kind: 'scalar-v2', nativeImportCount: 1 } },
		{ nativeImports: [] }, { widgets: [{}] }, { languageFeatures: ['packed-records', 'generators'] },
		{ application: { interrupts: [{}] } }, { application: { uarts: [{ onData: 0 }] } },
		{ valueOperations: undefined }, { valueOperations: [32, 32] }, { valueOperations: [0] },
		{ valueOperations: [76] }, { valueOperations: [129] }, { valueOperations: [5, 6, 212] },
	]) assert.equal(choose({ ...scalar, ...change }), 'retained');
	for (const change of [{ aotAbiVersion: 8 }, { legacyLowering: true }, { nativeLibraries: ['external'] }])
		assert.equal(choose(scalar, { ...fixed, ...change }), 'retained');
	assert.equal(firmwareCycleCollector(undefined, scalar, []), 'retained');
	const clean = '42000100 T uvm_runtime::NativeState::release_managed_values';
	assert.doesNotThrow(() => validateFirmwareCycleCollector(fixed, scalar, clean));
	assert.throws(() => validateFirmwareCycleCollector({ ...fixed, mode: 'vm' }, scalar, clean), /policy disagrees/);
	assert.throws(() => validateFirmwareCycleCollector(fixed, { ...scalar, collectorProof: undefined }, clean), /policy disagrees/);
	for (const name of ['uvm_runtime::gc::Graph::trace', '<uvm_runtime::gc::Node>::clear',
		'uvm_runtime::NativeState::collect_cycles_when_due::h123', '<uvm_runtime::Runtime>::collect_cycles'])
		assert.throws(() => validateFirmwareCycleCollector(fixed, scalar, clean + '\n42000200 t ' + name), /collector symbols/);
});

test('resolved firmware configuration must preserve PSRAM even without display components', () => {
	const valid = { SPIRAM: true, SPIRAM_MODE_OCT: true, SPIRAM_USE_MALLOC: true, STDATOMIC_S32C1I_SPIRAM_WORKAROUND: true };
	assert.doesNotThrow(() => validateFirmwareMemoryConfig(valid));
	for (const key of ['SPIRAM', 'SPIRAM_MODE_OCT', 'SPIRAM_USE_MALLOC']) {
		for (const value of [false, undefined]) {
			assert.throws(() => validateFirmwareMemoryConfig({ ...valid, [key]: value }), /omitted board PSRAM/);
		}
	}
});

test('PSRAM firmware rejects missing or disabled atomic helpers even without application threads', () => {
	const psram = { SPIRAM: true, SPIRAM_MODE_OCT: true, SPIRAM_USE_MALLOC: true };
	for (const value of [undefined, false, 0, 1, 'y']) {
		assert.throws(() => validateFirmwareMemoryConfig({ ...psram, STDATOMIC_S32C1I_SPIRAM_WORKAROUND: value }), /STDATOMIC_S32C1I_SPIRAM_WORKAROUND/);
	}
	assert.doesNotThrow(() => validateFirmwareMemoryConfig({ ...psram, STDATOMIC_S32C1I_SPIRAM_WORKAROUND: true }));
});

test('TLS, UDP and WebSocket resolved settings retain certificate checks, datagrams and upgrade admission', () => {
	const valid = { MBEDTLS_HAVE_TIME_DATE: true, MBEDTLS_EXTERNAL_MEM_ALLOC: true,
		MBEDTLS_TLS_SERVER: true, LWIP_IP4_FRAG: true, LWIP_IP4_REASSEMBLY: true, LWIP_IP_REASS_MAX_PBUFS: 10,
		HTTPD_WS_SUPPORT: true, MBEDTLS_TLS_CLIENT: true, HTTPD_MAX_REQ_HDR_LEN: 4096, HTTPD_MAX_URI_LEN: 1024, LWIP_IPV6: false };
	const protocols = { network: true, networkApis: ['tls', 'udp', 'ws'] };
	const listener = firmwareNetworkSelection(protocols, [{ name: 'silicts.tls.listen' }]);
	assert.doesNotThrow(() => validateFirmwareProtocolConfig(valid, protocols, listener));
	assert.doesNotThrow(() => validateFirmwareProtocolConfig({}, { networkApis: [] }));
	for (const key of Object.keys(valid)) {
		assert.throws(() => validateFirmwareProtocolConfig({ ...valid, [key]: undefined }, protocols, listener), /Generated (TLS|UDP|WebSocket|HTTP server|network) configuration/);
	}
	// The HTTP server overlay is required only when the selection links the server.
	const server = { HTTPD_MAX_REQ_HDR_LEN: 4096, HTTPD_MAX_URI_LEN: 1024, HTTPD_QUEUE_WORK_BLOCKING: false };
	const http = { networkApis: ['http'] }, selected = firmwareNetworkSelection(http);
	assert.doesNotThrow(() => validateFirmwareProtocolConfig(server, http, selected));
	for (const changed of [{ HTTPD_MAX_REQ_HDR_LEN: 512 }, { HTTPD_MAX_URI_LEN: undefined }, { HTTPD_QUEUE_WORK_BLOCKING: true }])
		assert.throws(() => validateFirmwareProtocolConfig({ ...server, ...changed }, http, selected), /Generated HTTP server configuration/);
	assert.doesNotThrow(() => validateFirmwareProtocolConfig({}, { networkApis: ['tcp', 'wifi'] }, firmwareNetworkSelection({ networkApis: ['tcp', 'wifi'] })));
});

test('resolved settings and defines keep SoftAP exactly for an access point import or a library that needs it', () => {
	const features = { network: true, networkApis: ['wifi'] }, imports = [{ name: 'silicts.wifi.startAccessPoint' }];
	const library = [{ id: 'mesh-tool', declared: true, needs: ['wifi-softap'] }];
	const station = firmwareNetworkSelection(features, [{ name: 'silicts.wifi.start' }]);
	assert.deepEqual([station.softAp, station.softApNeededBy], [false, []]);
	for (const value of [false, undefined])
		assert.doesNotThrow(() => validateFirmwareProtocolConfig({ LWIP_IPV6: false, ESP_WIFI_SOFTAP_SUPPORT: value, LWIP_DHCPS: value }, features, station));
	assert.throws(() => validateFirmwareProtocolConfig({ LWIP_IPV6: false, ESP_WIFI_SOFTAP_SUPPORT: true, LWIP_DHCPS: true }, features, station), /omit SoftAP/);
	for (const [selection, needed] of [[firmwareNetworkSelection(features, imports), []], [firmwareNetworkSelection(features, [], library), ['mesh-tool']]]) {
		assert.deepEqual([selection.softAp, selection.softApNeededBy], [true, needed]);
		assert.doesNotThrow(() => validateFirmwareProtocolConfig({ LWIP_IPV6: false, ESP_WIFI_SOFTAP_SUPPORT: true, LWIP_DHCPS: true }, features, selection));
		assert.throws(() => validateFirmwareProtocolConfig({ LWIP_IPV6: false }, features, selection), /keep SoftAP/);
	}
	// The adapter's own access point code follows only its import.
	const linked = nativeImports => firmwareComponents(firmwareFeatures({ nativeImports }), { nativeImports }).defines.includes('UVM_WITH_ACCESS_POINT');
	assert.deepEqual([linked(imports), linked([{ name: 'silicts.wifi.start' }])], [true, false]);
});

test('resolved settings keep mbedTLS client-only without a TLS listener and omit IPv6 unless a library needs it', () => {
	const network = { network: true, networkApis: ['tls', 'wifi'] };
	const client = firmwareNetworkSelection(network);
	const config = { MBEDTLS_HAVE_TIME_DATE: true, MBEDTLS_EXTERNAL_MEM_ALLOC: true, MBEDTLS_TLS_CLIENT: true, MBEDTLS_TLS_SERVER: false, LWIP_IPV6: false };
	assert.doesNotThrow(() => validateFirmwareProtocolConfig(config, network, client));
	assert.throws(() => validateFirmwareProtocolConfig({ ...config, MBEDTLS_TLS_SERVER: true }, network, client), /server role exactly when a TLS listener/);
	assert.throws(() => validateFirmwareProtocolConfig({ ...config, MBEDTLS_TLS_CLIENT: false }, network, client), /client role/);
	for (const value of [true, undefined])
		assert.throws(() => validateFirmwareProtocolConfig({ ...config, LWIP_IPV6: value }, network, client), /omit IPv6/);
	const listen = [{ name: 'silicts.tls.listen' }], server = firmwareNetworkSelection(network, listen);
	assert.doesNotThrow(() => validateFirmwareProtocolConfig({ ...config, MBEDTLS_TLS_SERVER: true }, network, server));
	assert.throws(() => validateFirmwareProtocolConfig(config, network, server), /server role exactly when a TLS listener/);
	const https = firmwareNetworkSelection(network, [{ name: 'silicts.tls.httpListen' }]);
	const httpd = { HTTPD_MAX_REQ_HDR_LEN: 4096, HTTPD_MAX_URI_LEN: 1024, HTTPD_QUEUE_WORK_BLOCKING: false };
	assert.doesNotThrow(() => validateFirmwareProtocolConfig({ ...config, ...httpd, MBEDTLS_TLS_SERVER: true, ESP_HTTPS_SERVER_ENABLE: true }, network, https));
	assert.throws(() => validateFirmwareProtocolConfig({ ...config, ...httpd, MBEDTLS_TLS_SERVER: true }, network, https), /esp_https_server/);
	// The overlays produce exactly these settings when merged in builder order.
	const directory = new URL('../platforms/esp32s3/', import.meta.url);
	const merged = overlays => overlays.reduce((text, name) => mergeFirmwareSdkconfig(text, readFileSync(new URL(name, directory), 'utf8')), '');
	const value = (text, key) => new RegExp(`^CONFIG_${key}=(.*)$`, 'm').exec(text)?.[1];
	const clientText = merged(['sdkconfig.network.defaults', ...firmwareNetworkSdkconfigOverlays(network)]);
	assert.equal(value(clientText, 'LWIP_IPV6'), 'n');
	assert.equal(value(clientText, 'MBEDTLS_TLS_CLIENT_ONLY'), 'y');
	assert.equal(value(clientText, 'MBEDTLS_TLS_SERVER_AND_CLIENT'), 'n');
	const serverText = merged(['sdkconfig.network.defaults', ...firmwareNetworkSdkconfigOverlays(network, listen)]);
	assert.equal(value(serverText, 'MBEDTLS_TLS_CLIENT_ONLY'), 'n');
	assert.equal(value(serverText, 'MBEDTLS_TLS_SERVER_AND_CLIENT'), 'y');
	// A linked library that needs (or does not declare) IPv6 keeps lwIP's default.
	const declared = [{ id: 'mesh-tool', declared: true, needs: ['lwip-ipv6'] }], none = [{ id: 'silicts-websocket', declared: true, needs: [] }];
	const kept = firmwareNetworkSelection(network, [], declared);
	assert.deepEqual([kept.ipv6, kept.ipv6NeededBy], [true, ['mesh-tool']]);
	assert.deepEqual(firmwareNetworkSelection(network, [], none).ipv6NeededBy, []);
	assert.equal(firmwareNetworkSelection(network, [], [{ id: 'legacy', declared: false, needs: ['lvgl-draw-al88', 'lvgl-draw-i1', 'lvgl-draw-l8', 'lvgl-grid', 'lwip-ipv6', 'wifi-softap'] }]).ipv6, true);
	assert.doesNotThrow(() => validateFirmwareProtocolConfig({ ...config, LWIP_IPV6: true }, network, kept));
	assert.throws(() => validateFirmwareProtocolConfig(config, network, kept), /keep IPv6 for the native libraries/);
	const keptText = merged(['sdkconfig.network.defaults', ...firmwareNetworkSdkconfigOverlays(network, [], declared)]);
	assert.equal(value(keptText, 'LWIP_IPV6'), undefined);
	assert.ok(!firmwareNetworkSdkconfigOverlays(network, [], declared).includes('sdkconfig.ipv4-only.defaults'));
});

test('native library platform needs are recorded per library and SDK entries match the catalog', () => {
	const all = ['lvgl-draw-al88', 'lvgl-draw-i1', 'lvgl-draw-l8', 'lvgl-grid', 'lwip-ipv6', 'wifi-softap'];
	const undeclared = ['a', 'b'].map(id => ({ id, declared: false, needs: all }));
	assert.deepEqual(validateFirmwareNativeLibraryNeeds(undeclared, ['b', 'a']), undeclared);
	assert.deepEqual(validateFirmwareNativeLibraryNeeds([], []), []);
	const project = [{ id: 'mesh-tool', declared: true, needs: ['lwip-ipv6', 'wifi-softap'] }];
	assert.deepEqual(validateFirmwareNativeLibraryNeeds(project, ['mesh-tool']), project);
	for (const records of [undefined, [], [{ id: 'other', declared: true, needs: [] }], [{ id: 'mesh-tool', declared: false, needs: ['lwip-ipv6'] }],
		[{ id: 'mesh-tool', declared: true, needs: ['lwip-ipv6', 'lvgl-grid'] }], [{ id: 'mesh-tool', declared: true, needs: ['ipv6'] }], [{ ...project[0], extra: 1 }]])
		assert.throws(() => validateFirmwareNativeLibraryNeeds(records, ['mesh-tool']), /platform needs disagree/, JSON.stringify(records));
	// The repository's WebSocket framing library declares no platform needs.
	const sdk = [{ id: 'silicts-websocket', declared: true, needs: [] }];
	assert.deepEqual(validateFirmwareNativeLibraryNeeds(sdk, ['silicts-websocket']), sdk);
	assert.throws(() => validateFirmwareNativeLibraryNeeds([{ id: 'silicts-websocket', declared: false, needs: all }], ['silicts-websocket']), /disagree with the repository catalog/);
	assert.throws(() => validateFirmwareNativeLibraryNeeds([{ id: 'silicts-missing', declared: true, needs: [] }], ['silicts-missing']), /disagree with the repository catalog/);
	// The library that links the Arduino core keeps IPv6 and SoftAP.
	assert.deepEqual(validateFirmwareNativeLibraryNeeds(project, ['mesh-tool'], { arduino: true }), project);
	for (const needs of [[], ['lwip-ipv6'], ['wifi-softap']])
		assert.throws(() => validateFirmwareNativeLibraryNeeds([{ id: 'tft-espi', declared: true, needs }], ['tft-espi'], { arduino: true }), /Arduino core/);
	assert.deepEqual(platformNeededBy([...project, { id: 'a-lib', declared: false, needs: all }], 'lwip-ipv6'), ['a-lib', 'mesh-tool']);
	assert.deepEqual(platformNeededBy(project, 'lvgl-grid'), []);
	assert.throws(() => platformNeededBy(project, 'ipv6'), /Invalid native library platform needs/);
});

test('a board with a built-in display does not make a headless package link GUI', () => {
	const features = firmwareFeatures({ application: { target: 'hosyond-esp32s3-2.8cap', display: null }, nativeImports: [] });
	assert.deepEqual(features, { gui: false, displayDriver: null, touchDriver: null, network: false, networkApis: [], filesystem: false, filesystemDrivers: [], peripheralDrivers: [], threading: false, audio: false, audioDriver: null });
	const component = firmwareComponents(features);
	assert.equal(component.sources.some(name => /panel|touch|network/.test(name)), false);
	assert.equal(component.requires.some(name => /esp_lcd|esp_wifi|esp_http_server|lwip/.test(name)), false);
	assert.deepEqual(component.cargoFeatures, []);
	assert.ok(component.requires.includes('esp_psram'), 'headless programs still need the selected board PSRAM');
	assert.equal(component.defines.includes('UVM_WITH_GUI'), false);
});

test('GUI alone selects the renderer and physical display without networking', () => {
	const features = firmwareFeatures({ application: { display: { driver: 'ili9341' } } });
	const component = firmwareComponents(features);
	assert.equal(features.gui, true);
	assert.equal(features.network, false);
	assert.deepEqual(component.cargoFeatures, ['gui']);
	assert.ok(component.sources.includes('uvm_panel_ili9341.c'));
	// The display sender wakes the owner when the panel has caught up.
	assert.ok(component.sources.includes('uvm_owner.c'));
	assert.equal(features.displayDriver, 'ili9341');
	assert.equal(features.touchDriver, null);
	assert.equal(component.sources.includes('uvm_touch_ft6336.c'), false);
	assert.ok(component.defines.includes('UVM_DISPLAY_ILI9341'));
	assert.equal(component.defines.includes('UVM_DISPLAY_ST7789'), false);
	assert.ok(component.requires.includes('esp_lcd'));
	assert.equal(component.requires.includes('esp_wifi'), false);
});

test('SSR snapshot is omitted from unrelated firmware; every build has the event-driven owner wait', () => {
	const headless = firmwareFeatures({ application: { display: null }, nativeImports: [] });
	const plain = firmwareComponents(headless);
	// Console, UART and GPIO interrupts wake even a headless owner.
	assert.equal(plain.sources.includes('uvm_owner.c'), true);
	assert.equal(plain.cargoFeatures.includes('ssr'), false);
	assert.equal(plain.cargoFeatures.includes('native-data'), false);
	const ssr = firmwareComponents(headless, { nativeImports: [{ name: 'silicts.ssr.snapshot', version: 2 }] });
	assert.deepEqual(ssr.cargoFeatures, ['ssr']);
	assert.equal(ssr.requires.includes('esp_http_server'), false);
	assert.equal(ssr.sources.filter(source => source === 'uvm_owner.c').length, 1);
	const audio = firmwareComponents({ ...headless, audio: true });
	assert.equal(audio.cargoFeatures.includes('ssr'), false);
	assert.equal(audio.cargoFeatures.includes('native-data'), true);
});

test('fixed object dispatch is reduced only for verified typed packages with complete selectors', () => {
	const typed = { aotAbiVersion: 10, legacyLowering: false };
	const reduced = ['fixed-data-properties'];
	assert.deepEqual(firmwareFixedObjectFeatures(typed, []), reduced);
	// Ordinary objects, getter probes, is-object, packed records and lists do
	// not create descriptors, classes, prototypes or private slots.
	assert.deepEqual(firmwareFixedObjectFeatures(typed, [0, 1, 2, 18, 19, 29, 32, 44, 47, 128, 208, 212]), reduced);
	const groups = [
		['accessor-definition', 20], ['prototype-get', 21], ['prototype-set', 22], ['prototype-test', 23],
		['property-define', 24], ['property-delete', 25], ['class-ops', 26, 27, 28], ['class-id', 218],
		['private-slots', 30, 31, 45, 46], ['object-create', 132],
	];
	const all = groups.map(([name]) => 'fixed-no-' + name);
	for (const [name, ...ops] of groups) for (const op of ops) {
		assert.deepEqual(firmwareFixedObjectFeatures(typed, [0, op, 208].sort((a, b) => a - b)),
			all.filter(flag => flag !== 'fixed-no-' + name), 'retain selector ' + op);
	}
	// A normal class uses data-property definition and the class selectors.
	// Neither prototype mutation nor private storage is implied by a class.
	assert.deepEqual(firmwareFixedObjectFeatures(typed, [24, 26, 27, 28]),
		all.filter(flag => flag !== 'fixed-no-property-define' && flag !== 'fixed-no-class-ops'));
	assert.deepEqual(firmwareFixedObjectFeatures(typed, groups.map(([, op]) => op).sort((a, b) => a - b)), []);
	for (const metadata of [undefined, null, '0', [-1], [65536], [2, 1], [1, 1], new Array(1)]) {
		assert.deepEqual(firmwareFixedObjectFeatures(typed, metadata), []);
	}
	for (const lowering of [undefined, {}, { aotAbiVersion: 8, legacyLowering: false },
		{ aotAbiVersion: 8, legacyLowering: true }, { aotAbiVersion: 10, legacyLowering: true }]) {
		assert.deepEqual(firmwareFixedObjectFeatures(lowering, []), []);
	}
});

test('loose equality firmware selects only the required numeric or coercion helpers', () => {
	const headless = firmwareFeatures({ application: { display: null }, nativeImports: [] });
	const plain = firmwareComponents(headless);
	const objectCreateOnly = firmwareComponents(headless, { valueOperations: [0, 1, 2, 132] });
	assert.deepEqual(objectCreateOnly.cargoFeatures, []);
	const scalar = firmwareComponents(headless, { valueOperations: [35, 130] });
	assert.deepEqual(scalar.cargoFeatures, ['loose-equality']);
	const coercion = firmwareComponents(headless, { valueOperations: [0, 130, 131, 133] });
	assert.deepEqual(coercion.cargoFeatures, ['loose-equality', 'loose-coercion']);
	for (const valueOperations of [[131], [133]]) {
		assert.deepEqual(firmwareComponents(headless, { valueOperations }).cargoFeatures, ['loose-equality', 'loose-coercion']);
	}
	for (const selected of [objectCreateOnly, scalar, coercion]) {
		assert.deepEqual(selected.sources, plain.sources);
		assert.deepEqual(selected.requires, plain.requires);
		assert.deepEqual(selected.defines, plain.defines);
	}
	assert.deepEqual(validateFirmwareFeatures(headless, { valueOperations: [130, 131, 133] }), headless);
	for (const valueOperations of [null, '130', [130, 130], [131, 130], [-1], [1.5], [65536], [NaN]]) {
		assert.throws(() => firmwareComponents(headless, { valueOperations }), /Invalid firmware value operation selection/);
	}
});

test('physical drivers follow the selected display and explicit touch independently', () => {
	for (const displayDriver of ['st7789', 'ili9341']) {
		for (const touchDriver of [null, 'ft6336g']) {
			const features = firmwareFeatures({ application: {
				target: 'hosyond-esp32s3-2.8cap', display: { driver: displayDriver }, touch: touchDriver ? { driver: touchDriver } : null,
			} });
			const component = firmwareComponents(features);
			assert.equal(features.displayDriver, displayDriver);
			assert.equal(features.touchDriver, touchDriver);
			assert.equal(component.sources.includes('uvm_panel_ili9341.c'), displayDriver === 'ili9341');
			assert.equal(component.sources.includes('uvm_touch_ft6336.c'), touchDriver === 'ft6336g');
			assert.equal(component.defines.includes('UVM_DISPLAY_ILI9341'), displayDriver === 'ili9341');
			assert.equal(component.defines.includes('UVM_DISPLAY_ST7789'), displayDriver === 'st7789');
			assert.equal(component.defines.includes('UVM_TOUCH_FT6336G'), touchDriver === 'ft6336g');
		}
	}
	assert.throws(() => firmwareComponents(firmwareFeatures({ application: { display: { driver: 'virtual' } } })), /Unsupported ESP32 display driver/);
	assert.throws(() => firmwareComponents(firmwareFeatures({ application: { display: { driver: 'ili9341' }, touch: { driver: 'virtual' } } })), /Unsupported ESP32 touch driver/);
});

test('touch support follows only explicit touch metadata', () => {
	const board = firmwareBoard('hosyond-esp32s3-2.8cap');
	const application = { target: board.id, buses: [structuredClone(board.defaultDisplay.bus)],
		display: { driver: board.defaultDisplay.driver, connection: { ...board.defaultDisplay.connection, bus: 0 } } };
	assert.equal(firmwareFeatures({ application }).touchDriver, null);
	assert.equal(firmwareFeatures({ application: { ...application, touch: null } }).touchDriver, null);
	assert.equal(firmwareFeatures({ application: { ...application, touch: { driver: 'ft6336g' } } }).touchDriver, 'ft6336g');
	assert.equal(firmwareFeatures({ application: { ...application, display: null, touch: { driver: 'ft6336g' } } }).touchDriver, null);
});

test('linked network bindings select the network group independently of GUI', () => {
	for (const name of ['wifi', 'net', 'tcp', 'http', 'udp', 'tls', 'ws']) {
		const features = firmwareFeatures({ nativeImports: [{ name: `silicts.${name}.operation` }] });
		assert.deepEqual(features, { gui: false, displayDriver: null, touchDriver: null, network: true, networkApis: [name], filesystem: false, filesystemDrivers: [], peripheralDrivers: [], threading: false, audio: false, audioDriver: null });
		const component = firmwareComponents(features);
		assert.ok(component.sources.includes('uvm_network.c'));
		// HTTP server operations and WebSocket upgrades of their requests link the server.
		const server = name === 'http' || name === 'ws';
		assert.deepEqual(firmwareNetworkSelection(features), { version: 4, tcp: name === 'tcp', httpServer: server, tlsServer: false, httpsServer: false, ipv6: false, ipv6NeededBy: [], softAp: false, softApNeededBy: [] });
		assert.equal(component.defines.includes('UVM_WITH_TCP'), name === 'tcp');
		assert.equal(component.defines.includes('UVM_WITH_HTTP_SERVER'), server);
		assert.equal(component.requires.includes('esp_http_server'), server);
		assert.equal(component.requires.includes('http_parser'), server);
		assert.equal(component.sources.includes('uvm_network_http.c'), server);
		assert.equal(component.sources.includes('uvm_network_request.c'), server);
		assert.equal(component.requires.includes('esp_lcd'), false);
	}
	assert.deepEqual(firmwareFeatures({ nativeImports: [{ name: 'silicts.http.request' }, { name: 'silicts.wifi.connect' }, { name: 'silicts.http.respond' }] }).networkApis, ['http', 'wifi']);
});

test('TLS and WebSocket dependencies follow only the linked protocol imports', () => {
	const component = (...names) => firmwareComponents(firmwareFeatures({
		nativeImports: names.map(name => ({ name: `silicts.${name}.operation` })),
	}));
	for (const name of ['wifi', 'tcp', 'http', 'udp']) {
		const plain = component(name);
		assert.equal(plain.requires.includes('esp-tls'), false);
		assert.equal(plain.requires.includes('esp_https_server'), false);
		assert.equal(plain.defines.includes('UVM_WITH_UDP'), name === 'udp');
		assert.equal(plain.defines.includes('UVM_WITH_TLS'), false);
		assert.equal(plain.defines.includes('UVM_WITH_WEBSOCKET'), false);
	}
	// TLS streams alone (clients and raw TLS listeners) link no HTTP server.
	const secure = component('tls');
	assert.ok(secure.requires.includes('esp-tls'));
	assert.equal(secure.requires.includes('esp_https_server'), false);
	assert.equal(secure.requires.includes('esp_http_server'), false);
	assert.ok(secure.defines.includes('UVM_WITH_TLS'));
	assert.equal(secure.defines.includes('UVM_WITH_HTTP_SERVER'), false);
	// TLS clients link no server role; a raw TLS listener does.
	assert.equal(secure.defines.includes('UVM_WITH_TLS_SERVER'), false);
	assert.equal(secure.defines.includes('UVM_WITH_HTTPS_SERVER'), false);
	const rawImports = [{ name: 'silicts.tls.listen' }, { name: 'silicts.tls.accept' }];
	const raw = firmwareComponents(firmwareFeatures({ nativeImports: rawImports }), { nativeImports: rawImports });
	assert.ok(raw.defines.includes('UVM_WITH_TLS_SERVER'));
	assert.equal(raw.defines.includes('UVM_WITH_HTTPS_SERVER'), false);
	assert.equal(raw.requires.includes('esp_https_server'), false);
	// An HTTPS listener is the HTTP server over TLS, even before any request
	// operation is linked.
	const listenImports = [{ name: 'silicts.tls.httpListen' }];
	const https = firmwareComponents(firmwareFeatures({ nativeImports: listenImports }), { nativeImports: listenImports });
	assert.ok(https.requires.includes('esp_https_server'));
	assert.ok(https.requires.includes('esp_http_server'));
	assert.ok(https.defines.includes('UVM_WITH_HTTP_SERVER'));
	assert.ok(https.defines.includes('UVM_WITH_TLS_SERVER'));
	assert.ok(https.defines.includes('UVM_WITH_HTTPS_SERVER'));
	assert.deepEqual(firmwareNetworkSelection(firmwareFeatures({ nativeImports: listenImports }), listenImports), { version: 4, tcp: false, httpServer: true, tlsServer: true, httpsServer: true, ipv6: false, ipv6NeededBy: [], softAp: false, softApNeededBy: [] });
	const websocket = component('http', 'ws');
	assert.ok(websocket.requires.includes('mbedtls'));
	assert.ok(websocket.defines.includes('UVM_WITH_WEBSOCKET'));
	assert.ok(websocket.defines.includes('UVM_WITH_HTTP_SERVER'));
	assert.equal(websocket.requires.includes('esp_https_server'), false);
	// A WebSocket server with TLS clients has no HTTPS listener.
	const wss = component('tls', 'ws');
	assert.ok(wss.defines.includes('UVM_WITH_TLS'));
	assert.ok(wss.defines.includes('UVM_WITH_WEBSOCKET'));
	assert.equal(wss.requires.includes('esp_https_server'), false);
	assert.equal(wss.defines.includes('UVM_WITH_TLS_SERVER'), false);
	assert.equal(new Set(wss.requires).size, wss.requires.length);
});

test('protocol sdkconfig overlays follow the selected groups, with server limits only for the HTTP server', () => {
	const overlays = (...names) => firmwareNetworkSdkconfigOverlays(firmwareFeatures({ nativeImports: names.map(name => ({ name: `silicts.${name}.operation` })) }));
	// Without a library that needs IPv6, every network image is IPv4-only.
	// Without an access point import, the driver omits SoftAP too.
	const ipv4 = 'sdkconfig.ipv4-only.defaults', plain = [ipv4, 'sdkconfig.station-only.defaults'];
	assert.deepEqual(overlays(), []);
	assert.deepEqual(overlays('wifi', 'net', 'tcp'), plain);
	assert.deepEqual(overlays('wifi', 'net', 'tls', 'udp'), [...plain, 'sdkconfig.tls.defaults', 'sdkconfig.udp.defaults']);
	assert.deepEqual(overlays('http', 'wifi'), [...plain, 'sdkconfig.http-server.defaults']);
	assert.deepEqual(overlays('http', 'ws'), [...plain, 'sdkconfig.http-server.defaults', 'sdkconfig.websocket.defaults']);
	// TLS clients beside an HTTP server need neither the server role nor esp_https_server.
	assert.deepEqual(overlays('http', 'tls', 'ws'), [...plain, 'sdkconfig.http-server.defaults', 'sdkconfig.tls.defaults', 'sdkconfig.websocket.defaults']);
	const listenImports = [{ name: 'silicts.tls.httpListen' }];
	assert.deepEqual(firmwareNetworkSdkconfigOverlays(firmwareFeatures({ nativeImports: listenImports }), listenImports),
		[...plain, 'sdkconfig.http-server.defaults', 'sdkconfig.tls.defaults', 'sdkconfig.tls-server.defaults', 'sdkconfig.https-server.defaults']);
	const rawImports = [{ name: 'silicts.tls.listen' }];
	assert.deepEqual(firmwareNetworkSdkconfigOverlays(firmwareFeatures({ nativeImports: rawImports }), rawImports),
		[...plain, 'sdkconfig.tls.defaults', 'sdkconfig.tls-server.defaults']);
	// An access point import and a library that needs SoftAP both keep it.
	const accessPoint = [{ name: 'silicts.wifi.startAccessPoint' }], wifi = [{ name: 'silicts.wifi.start' }];
	assert.deepEqual(firmwareNetworkSdkconfigOverlays(firmwareFeatures({ nativeImports: accessPoint }), accessPoint), [ipv4]);
	assert.deepEqual(firmwareNetworkSdkconfigOverlays(firmwareFeatures({ nativeImports: wifi }), wifi, [{ id: 'mesh-tool', declared: true, needs: ['wifi-softap'] }]), [ipv4]);
	// A library that needs IPv6 keeps lwIP's default instead.
	assert.deepEqual(firmwareNetworkSdkconfigOverlays(firmwareFeatures({ nativeImports: rawImports }), rawImports, [{ id: 'mesh-tool', declared: true, needs: ['lwip-ipv6'] }]),
		['sdkconfig.station-only.defaults', 'sdkconfig.tls.defaults', 'sdkconfig.tls-server.defaults']);
	const directory = new URL('../platforms/esp32s3/', import.meta.url);
	const settings = name => new Set([...readFileSync(new URL(name, directory), 'utf8').matchAll(/^CONFIG_([A-Z0-9_]+)=/gm)].map(match => match[1]));
	// Each overlay configures only components its group adds to the minimal build.
	assert.ok([...settings('sdkconfig.http-server.defaults')].every(key => key.startsWith('HTTPD_')));
	assert.deepEqual([...settings('sdkconfig.https-server.defaults')], ['ESP_HTTPS_SERVER_ENABLE']);
	assert.deepEqual([...settings('sdkconfig.tls-server.defaults')], ['MBEDTLS_TLS_CLIENT_ONLY', 'MBEDTLS_TLS_SERVER_AND_CLIENT']);
	assert.deepEqual([...settings('sdkconfig.ipv4-only.defaults')], ['LWIP_IPV6']);
	assert.deepEqual([...settings('sdkconfig.station-only.defaults')], ['ESP_WIFI_SOFTAP_SUPPORT', 'LWIP_DHCPS']);
	assert.equal(settings('sdkconfig.network.defaults').has('LWIP_IPV6'), false);
	for (const name of ['sdkconfig.network.defaults', 'sdkconfig.ipv4-only.defaults', 'sdkconfig.tls.defaults', 'sdkconfig.tls-server.defaults', 'sdkconfig.udp.defaults'])
		assert.ok([...settings(name)].every(key => !key.startsWith('HTTPD_') && !key.startsWith('ESP_HTTPS_SERVER')), name);
});

test('unrelated native operations do not infer GUI or networking; Arduino and DFU retain their dependencies', () => {
	const features = firmwareFeatures({ nativeImports: [{ name: 'tft-espi.fillScreen' }, { name: 'silicts.display.brightness' }, { name: 'example.wifi.operation' }] });
	assert.equal(features.gui, false);
	assert.equal(features.network, false);
	const component = firmwareComponents(features, { arduino: true, usbDfu: true });
	assert.ok(component.sources.includes('arduino_init.cpp'));
	assert.ok(component.requires.includes('arduino-esp32'));
	assert.ok(component.requires.includes('esp_netif'));
	assert.ok(component.requires.includes('tinyusb'));
	assert.equal(component.requires.includes('esp_lcd'), false);
	assert.equal(component.sources.includes('uvm_network.c'), false);
	assert.equal(new Set(component.requires).size, component.requires.length);
});

test('manifest feature reports cannot disable dependencies required by the package', () => {
	const description = { application: { display: { driver: 'ili9341' } }, nativeImports: [{ name: 'silicts.http.listen' }] };
	const expected = firmwareFeatures(description);
	assert.deepEqual(validateFirmwareFeatures(expected, description), expected);
	for (const declared of [
		{ ...expected, gui: false }, { ...expected, network: false },
		{ ...expected, networkApis: [] }, { ...expected, networkApis: ['wifi'] },
		{ ...expected, displayDriver: 'st7789' }, { ...expected, touchDriver: 'ft6336g' },
		{ ...expected, extra: true }, null, [],
	]) assert.throws(() => validateFirmwareFeatures(declared, description), /disagree/);
	assert.throws(() => validateFirmwareFeatures(expected, { application: { display: null } }), /disagree/);
});

test('feature manifests must declare every selection', () => {
	for (const description of [{ application: { display: { driver: 'st7789' }, touch: null } }, { nativeImports: [{ name: 'silicts.fs.readFile' }] }]) {
		const expected = firmwareFeatures(description);
		assert.deepEqual(validateFirmwareFeatures(expected, description), expected);
		for (const name of Object.keys(expected)) {
			const { [name]: removed, ...partial } = expected;
			assert.throws(() => validateFirmwareFeatures(partial, description), /disagree/, name);
			assert.throws(() => validateFirmwareFeatures({ ...expected, [name]: undefined }, description), /disagree/, name);
		}
	}
});

test('direct TCP and HTTP server selection follow imports independently', () => {
	const feature = names => firmwareFeatures({ nativeImports: names.map(name => ({ name: `silicts.${name}.operation` })) });
	for (const names of [[], ['wifi'], ['wifi', 'http', 'ws'], ['udp'], ['tls']]) {
		const selected = feature(names), component = firmwareComponents(selected);
		const server = names.includes('http');
		assert.deepEqual(firmwareNetworkSelection(selected), { version: 4, tcp: false, httpServer: server, tlsServer: false, httpsServer: false, ipv6: false, ipv6NeededBy: [], softAp: false, softApNeededBy: [] });
		assert.equal(component.defines.includes('UVM_WITH_TCP'), false);
		assert.equal(component.requires.includes('esp_http_server'), server);
		if (names.length) assert.ok(component.requires.includes('lwip'));
	}
	for (const names of [['tcp'], ['wifi', 'tcp'], ['wifi', 'http', 'ws', 'tcp']]) {
		const selected = feature(names), component = firmwareComponents(selected);
		const server = names.includes('http');
		assert.deepEqual(firmwareNetworkSelection(selected), { version: 4, tcp: true, httpServer: server, tlsServer: false, httpsServer: false, ipv6: false, ipv6NeededBy: [], softAp: false, softApNeededBy: [] });
		assert.ok(component.defines.includes('UVM_WITH_TCP'));
		assert.ok(component.requires.includes('lwip'));
		// A TCP client or server never needs the IDF HTTP server.
		assert.equal(component.requires.includes('esp_http_server'), server);
		assert.equal(component.defines.includes('UVM_WITH_HTTP_SERVER'), server);
	}
});

test('touch-only diagnostics select only supported driver sources without global profiling', () => {
	const features = firmwareFeatures({ application: { target: 'hosyond-esp32s3-2.8cap', display: { driver: 'ili9341', width: 320, height: 240 }, touch: { driver: 'ft6336g' } } });
	const selected = firmwareDriverPackages(features).find(item => item.driver.kind === 'touch');
	assert.ok(selected?.native.profiling);
	const originalHash = selected.driver.sha256;
	for (const UVM_TOUCH_PROFILE of [undefined, '', '0']) {
		assert.deepEqual(firmwareTouchProfileSources(selected, { UVM_TOUCH_PROFILE }), []);
		assert.deepEqual(firmwareTouchProfileSources(undefined, { UVM_TOUCH_PROFILE }), []);
	}
	const sources = firmwareTouchProfileSources(selected, { UVM_TOUCH_PROFILE: '1' });
	assert.equal(sources.length, 1);
	assert.match(sources[0], /[\\/]uvm_touch_ft6336\.c$/);
	assert.equal(selected.driver.sha256, originalHash, 'diagnostics must not rewrite the locked driver');
	assert.equal(firmwareComponents(features).defines.includes('UVM_PROFILE'), false);
	assert.equal(firmwareComponents(features).cargoFeatures.includes('profiling'), false);
	for (const UVM_TOUCH_PROFILE of ['true', 'yes', '2', 1, null])
		assert.throws(() => firmwareTouchProfileSources(selected, { UVM_TOUCH_PROFILE }), /must be 0 or 1/);
	for (const driver of [undefined, { native: { profiling: false, sources: ['touch.c'] } }, { native: { profiling: true, sources: [] } }])
		assert.throws(() => firmwareTouchProfileSources(driver, { UVM_TOUCH_PROFILE: '1' }), /selected touch driver with profiling support/);
});


test('BigInt and RegExp native support follows verified constants and selectors independently', () => {
	const headless = firmwareFeatures({ application: { display: null, touch: null } });
	assert.deepEqual(firmwareComponents(headless).cargoFeatures, []);
	for (const operation of [134, 135, 136, 137, 138]) assert.deepEqual(firmwareComponents(headless, {valueOperations:[operation]}).cargoFeatures, ['bigint']);
	for (const operation of [192, 193, 194, 195, 196]) assert.deepEqual(firmwareComponents(headless, {valueOperations:[operation]}).cargoFeatures, ['regexp']);
	assert.deepEqual(firmwareComponents(headless, {languageFeatures:['bigint']}).cargoFeatures, ['bigint']);
	assert.deepEqual(firmwareComponents(headless, {languageFeatures:['regexp']}).cargoFeatures, ['regexp']);
	assert.deepEqual(firmwareComponents(headless, {languageFeatures:['bigint','regexp'],valueOperations:[134,192]}).cargoFeatures, ['bigint','regexp']);
	for (const languageFeatures of [null,'bigint',['unknown'],['bigint','bigint']]) assert.throws(()=>firmwareComponents(headless,{languageFeatures}),/Invalid firmware language feature selection/);
});


test('dynamic numeric updates select scalar conversion without unrelated language engines', () => {
	const headless = firmwareFeatures({ application: { display: null, touch: null } });
	const plain = firmwareComponents(headless);
	const dynamic = firmwareComponents(headless, { valueOperations: [139] });
	assert.deepEqual(dynamic.cargoFeatures, ['numeric-updates']);
	assert.deepEqual(dynamic.sources, plain.sources);
	assert.deepEqual(dynamic.requires, plain.requires);
	assert.deepEqual(dynamic.defines, plain.defines);
	assert.deepEqual(firmwareComponents(headless, { languageFeatures: ['bigint'], valueOperations: [139] }).cargoFeatures, ['bigint', 'numeric-updates']);
	assert.deepEqual(firmwareComponents(headless, { languageFeatures: ['regexp'], valueOperations: [139] }).cargoFeatures, ['regexp', 'numeric-updates']);
	assert.deepEqual(firmwareComponents(headless, { valueOperations: [130, 139] }).cargoFeatures, ['numeric-updates', 'loose-equality']);
	assert.deepEqual(firmwareComponents(headless, { valueOperations: [131, 139] }).cargoFeatures, ['numeric-updates', 'loose-equality', 'loose-coercion']);
	assert.throws(() => firmwareComponents(headless, { languageFeatures: ['numeric-updates'] }), /Invalid firmware language feature selection/);
});

test('firmware never selects runtime simulation inputs, in ordinary or test-mode builds', () => {
	const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
	const firmware = read('platforms/esp32s3/Cargo.toml');
	// Simulated GPIO/ADC/PCNT inputs, encoder edges, generators and loopback
	// wires belong to desktop hosts; the board's peripherals are real.
	assert.match(read('runtime/Cargo.toml'), /^default = \[[^\]]*"simulation"[^\]]*\]\r?$/m);
	assert.match(firmware, /^uvm-runtime = \{[^}\n]*default-features = false[^}\n]*\}\r?$/m);
	assert.doesNotMatch(firmware, /simulation/);
	// The renderer links the runtime only for its own unit tests, so feature
	// unification cannot restore the runtime defaults in firmware.
	const renderer = read('platforms/lvgl/Cargo.toml');
	assert.match(renderer.slice(renderer.indexOf('[dev-dependencies]')), /^uvm-runtime = /m);
	assert.doesNotMatch(renderer.slice(0, renderer.indexOf('[dev-dependencies]')), /uvm-runtime/);
});

test('fixed native metadata follows verified reply types and retains legacy fallbacks', () => {
	const fixed = { mode: 'aot', aotAbiVersion: 10, legacyLowering: false };
	const withoutData = { version: 1, importCount: 1, required: false };
	const withData = { ...withoutData, required: true };
	const selected = (description, lowering) => firmwareComponents(firmwareFeatures(description),
		{ ...description, lowering }).cargoFeatures.includes('native-data');
	for (const name of ['silicts.fs.read', 'silicts.audio.write', 'silicts.tcp.connect']) {
		const app = { nativeImports: [{ name, version: 1 }], nativeDataProof: withoutData };
		assert.equal(selected(app, fixed), false);
		for (const proof of [undefined, { ...withoutData, importCount: 2 }, { ...withoutData, version: 2 },
			{ ...withoutData, required: 0 }, withData])
			assert.equal(selected({ ...app, nativeDataProof: proof }, fixed), true);
		assert.equal(selected(app), true);
		assert.equal(selected(app, { aotAbiVersion: 8, legacyLowering: true }), true);
		const manifest = { ...fixed, nativeData: false };
		assert.doesNotThrow(() => validateFirmwareNativeData(manifest, app, '42000000 t uvm_runtime::native_data::OwnedData::into_managed'));
		assert.throws(() => validateFirmwareNativeData(manifest, { ...app, nativeDataProof: withData }, ''), /disagrees/);
		for (const symbol of ['uvm_runtime::native_data::Reader::value',
			'<uvm_runtime::native_data::OwnedData>::materialize', 'uvm_esp32s3::audio::decode_status'])
			assert.throws(() => validateFirmwareNativeData(manifest, app, '42000000 T ' + symbol), /decoder was linked/);
	}
	for (const name of ['silicts.fs.stat', 'silicts.audio.encoded.info', 'silicts.http.info', 'uvm.resource.info'])
		assert.equal(selected({ nativeImports: [{ name, version: 2 }], nativeDataProof: withData }, fixed), true);
});

test('JSON readers and writer are independent firmware dependencies', () => {
	const app = firmwareFeatures({ application: { display: null }, nativeImports: [] });
	const select = (...valueOperations) => firmwareComponents(app, { valueOperations }).cargoFeatures;
	assert.deepEqual(select(), []);
	assert.deepEqual(select(128), ['json-stringify']);
	assert.deepEqual(select(129), ['json-parse']);
	assert.deepEqual(select(209, 210), ['json-decode']);
	assert.deepEqual(firmwareComponents(app, {
		valueOperations: [209], languageFeatures: ['json-decode', 'json-projection'],
	}).cargoFeatures, ['json-decode', 'json-projection']);
	assert.deepEqual(select(128, 129, 209), ['json-decode', 'json-stringify', 'json-parse']);
	assert.deepEqual(firmwareComponents(app, {
		valueOperations: [209], languageFeatures: ['json-decode', 'json-record'],
	}).cargoFeatures, ['json-decode', 'json-record']);
	assert.throws(() => firmwareComponents(app, { languageFeatures: ['json-record'] }), /verified JSON schema/);
});

test('fallible machine parsing links only the numeric parser', () => {
	const app = firmwareFeatures({ application: { display: null }, nativeImports: [] });
	for (let op = 226; op <= 235; ++op)
		assert.deepEqual(firmwareComponents(app, { valueOperations: [op] }).cargoFeatures, ['numeric-parse']);
	assert.deepEqual(firmwareComponents(app, { valueOperations: [225] }).cargoFeatures, []);
});

test('compact arrays and typed pop keep native number list storage', () => {
	const app = firmwareFeatures({ application: { display: null }, nativeImports: [] });
	assert.deepEqual(firmwareComponents(app, {valueOperations: [5, 6, 7]}).cargoFeatures, []);
	assert.deepEqual(firmwareComponents(app, {valueOperations: [6, 7, 212]}).cargoFeatures, ['number-lists']);
	assert.deepEqual(firmwareComponents(app, {valueOperations: [213]}).cargoFeatures, ['number-lists']);
	assert.deepEqual(firmwareComponents(app, {valueOperations: [219]}).cargoFeatures, ['number-lists']);
	assert.deepEqual(firmwareComponents(app, {valueOperations: [224]}).cargoFeatures, ['iterator-protocols']);
	assert.deepEqual(firmwareComponents(app, {valueOperations: [225]}).cargoFeatures, []);
	assert.ok(firmwareFixedValueFeatures({ aotAbiVersion: 10, legacyLowering: false }, [225], []).includes('fixed-no-collections'));
});

test('verified value families are independently removed, preserving implicit iterator calls', () => {
	const fixed = { aotAbiVersion: 10, legacyLowering: false };
	const families = [["object-new",0,0],["property-get",1,1],["property-set",2,2],["accessor-probes",18,19],["conversions",34,36],["bitwise",37,43],
		["array-ends",6,9],["array-transforms",10,16],["property-reflection",3,4],["pow",44,44],["string-methods",64,79],["math",96,115],["collections",160,179]];
	const all = families.map(([key]) => 'fixed-no-' + key);
	assert.deepEqual(firmwareFixedValueFeatures(fixed, [], []), all);
	const divided = {
		'array-ends': [
			[6, 'array-push'],
			[7, 'array-pop'],
			[8, 'array-shift'],
			[9, 'array-unshift'],
		],
		'array-transforms': [
			[10, 'array-slice'],
			[11, 'array-splice'],
			[12, 'array-search'],
			[13, 'array-search'],
			[14, 'array-join'],
			[15, 'array-reverse'],
			[16, 'array-concat'],
		],
		conversions: [[34, 'typeof'], [35, 'to-number'], [36, 'to-string']],
		'property-reflection': [[3, 'property-has'], [4, 'property-keys'], [17, 'property-assign'], [48, 'property-has-own']],
		'string-methods': [
			[64, 'string-length'], [65, 'string-index'], [66, 'string-index'],
			[67, 'string-slice'], [68, 'string-slice'], [69, 'string-search'], [70, 'string-search'],
			[71, 'string-search'], [72, 'string-search'], [73, 'string-trim'],
			[74, 'string-lowercase'], [75, 'string-uppercase'], [76, 'string-split'],
			[77, 'string-replace'], [78, 'string-repeat'], [79, 'string-from-char-code'],
		],
		collections: [
			[160, 'table-create'], [167, 'table-create'],
			[161, 'table-lookup'], [163, 'table-lookup'], [169, 'table-lookup'],
			[162, 'table-insert'], [168, 'table-insert'],
			[164, 'table-delete'], [170, 'table-delete'],
			[165, 'table-clear'], [171, 'table-clear'],
			[166, 'table-size'], [172, 'table-size'],
			[173, 'iterator-create'],
			[174, 'iterator-result'],
			[175, 'collection-checks'], [176, 'collection-checks'], [177, 'collection-checks'], [178, 'collection-checks'], [179, 'collection-checks'],
			[214, 'collection-cursors'], [215, 'collection-cursors'], [216, 'collection-cursors'], [217, 'collection-cursors'],
		],
		// Abs, min/max, sign, imul, clz32, isFinite and isNaN keep only `math`.
		math: Array.from({ length: 20 }, (_, i) => [96 + i, MATH_GROUPS.find(([, ...ops]) => ops.includes(96 + i))?.[0] ?? null]),
	};
	for (const [key, first, last] of families) {
		const group = divided[key];
		const selectors = group?.map(([op]) => op).sort((a, b) => a - b) ?? Array.from({ length: last - first + 1 }, (_, i) => first + i);
		for (const op of selectors) {
			const own = group?.find(([id]) => id === op)[1];
			const omitted = [...new Set(group?.map(([, name]) => name).filter(name => name !== null && name !== own))].map(name => 'fixed-no-' + (key === 'math' ? 'math-' : '') + name);
			assert.deepEqual(firmwareFixedValueFeatures(fixed, [op], []),
				all.flatMap(name => name === 'fixed-no-' + key ? omitted : [name]), 'retain selector ' + op);
		}
		assert.deepEqual(firmwareFixedValueFeatures(fixed, selectors, []), all.filter(name => name !== 'fixed-no-' + key));
	}
	assert.deepEqual(firmwareFixedValueFeatures(fixed, [5, 128], ['generators']), all);
	assert.deepEqual(firmwareFixedValueFeatures({ ...fixed, nativeBitwise: true }, [37, 43], []), all);
	assert.ok(!firmwareFixedValueFeatures({ ...fixed, nativeBitwise: 1 }, [37], []).includes('fixed-no-bitwise'));
	for (const [ops, features] of [[[220], []], [[], ['iterator-protocols']]]) {
		const flags = firmwareFixedValueFeatures(fixed, ops, features);
		assert.ok(!flags.includes('fixed-no-iterator-create') && !flags.includes('fixed-no-iterator-result'));
		assert.ok(flags.includes('fixed-no-table-insert') && flags.includes('fixed-no-table-delete'));
	}
	for (const [ops, features] of [[[214], []], [[215], []], [[216], []], [[217], []], [[222], []], [[], ['iterator-protocols']]])
		assert.ok(!firmwareFixedValueFeatures(fixed, ops, features).includes('fixed-no-collections'));
	for (const metadata of [[undefined, [], []], [fixed, [2, 1], []], [fixed, [], undefined],
		[{ ...fixed, legacyLowering: true }, [], []], [{ ...fixed, aotAbiVersion: 8 }, [], []]])
		assert.deepEqual(firmwareFixedValueFeatures(...metadata), []);
});

test('field-only images exclude generic access and reflection, dynamic reads retain only the selected operations', () => {
	const fixed = { mode: 'aot', aotAbiVersion: 10, legacyLowering: false };
	const flags = ops => firmwareFixedValueFeatures(fixed, ops, ['packed-records']);
	const fields = flags([208]);
	for (const flag of ['property-get', 'property-set', 'accessor-probes', 'conversions', 'property-reflection'])
		assert.ok(fields.includes('fixed-no-' + flag));
	const dynamic = flags([1, 18, 35, 48, 208]);
	for (const flag of ['property-get', 'accessor-probes', 'to-number', 'property-has-own'])
		assert.ok(!dynamic.includes('fixed-no-' + flag));
	for (const flag of ['property-set', 'to-string', 'typeof', 'property-keys', 'property-has', 'property-assign'])
		assert.ok(dynamic.includes('fixed-no-' + flag));
});

test('fixed value verification rejects unused symbols but preserves indirect array and JSON dependencies', () => {
	const fixed = { mode: 'aot', aotAbiVersion: 10, legacyLowering: false };
	const verify = (name, valueOperations, manifest = fixed) => validateFirmwareFixedValueSymbols(manifest,
		{ languageFeatures: ['packed-records'], valueOperations }, '42000111 t uvm_runtime::values::' + name + '\r\n');
	for (const [name, callers] of [
		['keys', [4, 17, 128]], ['has', [3, 48]], ['has_own', [48]],
		['join', [14, 36]], ['to_string', [14, 36]],
	]) {
		assert.throws(() => verify(name, [208]), /Unused fixed value helper/);
		assert.throws(() => verify(name + '::h112233abcd', [208]), /Unused fixed value helper/);
		for (const op of callers) assert.doesNotThrow(() => verify(name, [op, 208]));
		assert.doesNotThrow(() => verify(name, [208], { ...fixed, legacyLowering: true }));
		assert.doesNotThrow(() => verify(name, [208], { ...fixed, mode: 'vm' }));
		assert.doesNotThrow(() => verify(name + '_other', [208]));
	}
	assert.throws(() => verify('has_own', [3]), /Unused fixed value helper/);
	assert.throws(() => verify('keys', [48]), /Unused fixed value helper/);
	for (const name of ['join', 'to_string']) {
		assert.throws(() => verify(name, [10, 11, 12, 13, 15, 16]), /Unused fixed value helper/);
		assert.doesNotThrow(() => verify(name, [10, 14]));
	}
});

test('fixed string methods gate Unicode tables and allocation-heavy helpers independently', () => {
	const fixed = { mode: 'aot', aotAbiVersion: 10, legacyLowering: false };
	const verify = (valueOperations, names, manifest = fixed) => validateFirmwareFixedValueSymbols(manifest,
		{ valueOperations, languageFeatures: [] }, names.map(name => '42000111 t uvm_runtime::values::string_' + name + '::h1234').join('\r\n'));
	const heavy = ['lowercase', 'uppercase', 'split', 'replace'];
	const light = [64, 65, 67, 70, 73, 78, 79];
	const flags = firmwareFixedValueFeatures(fixed, light, []);
	assert.deepEqual(flags.filter(name => name.startsWith('fixed-no-string-')), heavy.map(name => 'fixed-no-string-' + name));
	assert.doesNotThrow(() => verify(light, []));
	for (const [i, name] of heavy.entries()) {
		assert.doesNotThrow(() => verify([74 + i], [name]));
		assert.throws(() => verify(light, [name]), /Unused fixed value helper/);
		assert.throws(() => verify([74 + i], []), /Missing string helper/);
		assert.doesNotThrow(() => verify(light, [name], { ...fixed, mode: 'vm' }));
		assert.doesNotThrow(() => verify(light, [name], { ...fixed, legacyLowering: true }));
	}
	assert.doesNotThrow(() => verify([74, 75, 76, 77], heavy));
});

test('fixed math groups are separate features checked by their out-of-line Rust names', () => {
	const fixed = { mode: 'aot', aotAbiVersion: 10, legacyLowering: false };
	const math = ops => firmwareFixedValueFeatures(fixed, ops, []).filter(name => name.startsWith('fixed-no-math'));
	const groups = MATH_GROUPS.map(([name]) => 'fixed-no-math-' + name);
	assert.deepEqual(math([]), ['fixed-no-math']);
	assert.deepEqual(math([96, 101, 102, 104, 110, 111, 112, 113]), groups);
	// The audit images: benchmark Math.round, wifi-server, music, voice assistant.
	assert.deepEqual(math([99]), groups.filter(name => name !== 'fixed-no-math-rounding'));
	assert.deepEqual(math([97, 98, 101, 112]), groups.filter(name => name !== 'fixed-no-math-rounding'));
	assert.deepEqual(math([97, 98, 99, 101, 105, 106, 112, 114]),
		['fixed-no-math-sqrt', 'fixed-no-math-tan', 'fixed-no-math-log', 'fixed-no-math-exp', 'fixed-no-math-parse-float']);
	assert.deepEqual(math([96, 97, 98, 99, 101, 102, 112, 114, 115]),
		['fixed-no-math-sqrt', 'fixed-no-math-trig', 'fixed-no-math-tan', 'fixed-no-math-log', 'fixed-no-math-exp']);
	assert.deepEqual(firmwareFixedMath({ ...fixed, legacyLowering: true }, []), { core: true, groups: MATH_GROUPS.map(([name]) => name) });
	const symbols = names => names.map((name, index) => (0x42000100 + index * 16).toString(16) + ' t uvm_runtime::values::' + name).join('\n');
	const verify = (ops, names, manifest = fixed) => validateFirmwareFixedValueSymbols(manifest, { languageFeatures: [], valueOperations: ops }, symbols(names));
	assert.doesNotThrow(() => verify([], []));
	assert.throws(() => verify([], ['math']), /Unused fixed value helper linked into firmware: math$/);
	assert.doesNotThrow(() => verify([99], ['math', 'math_rounding']));
	// A used group is the positive control; a sibling group must be absent.
	assert.throws(() => verify([99], ['math']), /Missing math helper in firmware: math_rounding/);
	assert.throws(() => verify([99], ['math', 'math_rounding', 'math_tan']), /Unused fixed value helper linked into firmware: math_tan/);
	assert.doesNotThrow(() => verify([103, 105, 107, 108, 109, 114, 115], ['math', 'math_sqrt', 'math_trig', 'math_tan', 'math_log', 'math_exp', 'math_parse_int', 'math_parse_float']));
	assert.throws(() => verify([114], ['math', 'math_parse_int', 'math_parse_float']), /math_parse_float/);
	// VM and legacy builds keep the whole dispatcher and are not checked.
	assert.doesNotThrow(() => verify([], ['math', 'math_tan'], { ...fixed, legacyLowering: true }));
	assert.doesNotThrow(() => verify([], ['math', 'math_tan'], { ...fixed, mode: 'vm' }));
});
