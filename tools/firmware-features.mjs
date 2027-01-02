// SilicTS firmware dependency selection. Project license not yet selected.
// Consume verified package metadata.
import { firmwareNativeCallbacks } from './firmware-native-callbacks.mjs';
import { TYPED_AOT_ABI_VERSION } from './aot-lowering.mjs';
import { resolveHardwareBoard, usesOnboardDisplay } from '../hardware/catalog.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nativeDriver } from '../hardware/drivers.mjs';
import { defaultFirmwareCore, firmwareCore } from '../hardware/cores.mjs';
import { validateAudioDecoderSelection } from './firmware-audio-decoders.mjs';
import { validateVideoDecoderSelection } from './firmware-video.mjs';
import { ARDUINO_NEEDS, PLATFORM_NEEDS, SDK_LIBRARY_PREFIX, canPruneBridge, libraryPlatformNeeds, sdkLibraries } from '../compiler/libraries.mjs';

export function firmwareDriverPackages(features, { project, policies = [], chip } = {}) {
	return ['display', 'touch', 'audio'].flatMap(kind => {
		const id = features[kind + 'Driver'];
		if (!(kind === 'audio' ? features.audio : features.gui) || id == null) return [];
		const selected = nativeDriver(kind, id, { project, chip });
		const locked = policies.find(policy => policy.kind === kind);
		if (locked && (locked.id !== selected.driver.id || locked.version !== selected.driver.version || locked.sha256 !== selected.driver.sha256))
			throw new Error(`Selected ${kind} driver package differs from compiled configuration; rebuild the .uvm package`);
		return [selected];
	});
}

// Reuse the driver's existing profiling ABI only on its own C sources. This
// leaves function instrumentation and unrelated native sources disabled.
export function firmwareTouchProfileSources(selectedTouch, environment = process.env) {
	const value = environment.UVM_TOUCH_PROFILE;
	if (![undefined, '', '0', '1'].includes(value)) throw new Error('UVM_TOUCH_PROFILE must be 0 or 1');
	if (value !== '1') return [];
	if (!selectedTouch?.native.profiling || !selectedTouch.native.sources.length)
		throw new Error('UVM_TOUCH_PROFILE requires a selected touch driver with profiling support');
	return selectedTouch.native.sources.map(file => path.resolve(selectedTouch.driver.baseDirectory, file));
}

/**
 * The diagnostic Cargo features a firmware build selects, and whether it reads
 * console commands. Each of these features selects the firmware's
 * console-input feature, and the builder passes the matching UVM_CONSOLE_INPUT
 * C define only then. Console snapshot/click/change/input/touch/serial
 * injection exists only with test-mode. Production firmware selects none and
 * reads no console input.
 */
export function firmwareConsoleFeatures({ profile = false, testMode = false } = {}, touchProfileSources = []) {
	const features = [];
	if (profile) features.push('profiling');
	if (testMode) features.push('test-mode', 'test-control');
	if (touchProfileSources.length) features.push('touch-profiling');
	return { features, consoleInput: features.length > 0 };
}

const peripheralComponents = Object.freeze({
	adc: 'esp_adc',
	'gpio-interrupt': 'esp_driver_gpio',
	ledc: 'esp_driver_ledc',
	mcpwm: 'esp_driver_mcpwm',
	pcnt: 'esp_driver_pcnt',
	rmt: 'esp_driver_rmt',
});
const resourceDrivers = Object.freeze({ adc: 'adc', ledc: 'ledc', mcpwm: 'mcpwm', pcnt: 'pcnt', rmt: 'rmt', encoder: 'pcnt', 'encoder-generator': 'rmt' });

export function validatePeripheralDrivers(drivers) {
	if (!Array.isArray(drivers) || drivers.some((driver, index) => typeof driver !== 'string' || !Object.hasOwn(peripheralComponents, driver)
		|| (index > 0 && drivers[index - 1] >= driver))) throw new Error('Invalid firmware peripheral driver selection');
	return drivers;
}

export function firmwareFeatures(description) {
	const hardware = description.application;
	const required = new Set();
	const peripheralDrivers = new Set();
	for (const peripheral of hardware?.peripherals ?? []) {
		if (!Object.hasOwn(resourceDrivers, peripheral.kind)) throw new Error(`Unsupported ESP32 peripheral kind: ${peripheral.kind}`);
		peripheralDrivers.add(resourceDrivers[peripheral.kind]);
	}
	if (hardware?.interrupts?.length) peripheralDrivers.add('gpio-interrupt');
	// Full-brightness startup only uses GPIO. Include PWM for an actual linked
	// brightness call on the onboard panel, never merely because a board has one.
	if (hardware?.display && hardware.target && (description.nativeImports ?? []).some(binding => binding.name === 'uvm.display.brightness.set')) {
		const board = resolveHardwareBoard(hardware);
		if (board.defaultDisplay?.backlightPin !== undefined && usesOnboardDisplay(board, hardware.display, hardware.buses ?? [])) peripheralDrivers.add('ledc');
	}
	for (const binding of description.nativeImports ?? []) {
		const match = /^silicts\.(wifi|net|tcp|http|udp|tls|ws)\./.exec(binding.name);
		if (match) required.add(match[1]);
	}
	return {
		gui: Boolean(hardware?.display),
		audio: (description.nativeImports ?? []).some(binding => binding.name.startsWith('silicts.audio.')),
		audioDriver: hardware?.audio?.driver ?? null,
		displayDriver: hardware?.display?.driver ?? null,
		touchDriver: hardware?.display ? hardware.touch?.driver ?? null : null,
		network: required.size > 0,
		networkApis: [...required].sort(),
		filesystem: (description.nativeImports ?? []).some(binding => binding.name.startsWith('silicts.fs.')),
		filesystemDrivers: (description.nativeImports ?? []).some(binding => binding.name.startsWith('silicts.fs.'))
			? [...new Set((description.application?.drives ?? []).map(drive => drive.type === 'sdcard' || drive.type === 'emmc' ? drive.connection?.kind === 'spi' ? 'sdspi' : 'sdmmc' : drive.type))].sort() : [],
		peripheralDrivers: [...peripheralDrivers].sort(),
		threading: (description.nativeImports ?? []).some(binding => binding.name.startsWith('silicts.thread.')),
	};
}

export function validateFirmwareFeatures(features, description) {
	const expected = firmwareFeatures(description);
	const keys = features && typeof features === 'object' ? Object.keys(features) : [];
	if (!features || Array.isArray(features) || keys.length !== Object.keys(expected).length
		|| Object.entries(expected).some(([key, value]) => JSON.stringify(features[key]) !== JSON.stringify(value))) {
		throw new Error('Firmware features disagree with the verified package');
	}
	return expected;
}

// Native network pruning policy, kept apart from the feature record because the
// linked native libraries also decide it. `httpServer`: linked HTTP server
// operations (`http`), WebSocket upgrades of their requests (`ws`) or an HTTPS
// listener (`tls.httpListen`) select the esp_http_server group. TLS streams
// alone do not. `tlsServer` (tls.listen, tls.accept or tls.httpListen) selects
// mbedTLS's server role, `httpsServer` (tls.httpListen) esp_https_server. The
// SDK network API is IPv4-only, so lwIP omits IPv6 unless a linked native
// library needs it; `ipv6NeededBy` names those libraries (`libraryNeeds` from
// platformNeededBy's input), which is the reason `ipv6` is true. A linked
// access point import or a library in `softApNeededBy` keeps the driver's SoftAP.
const ACCESS_POINT = 'silicts.wifi.startAccessPoint';
export function firmwareNetworkSelection(features, nativeImports = [], libraryNeeds = []) {
	const apis = features.networkApis ?? [];
	const imported = name => nativeImports.some(binding => binding.name === name);
	const httpsServer = imported('silicts.tls.httpListen');
	const ipv6NeededBy = platformNeededBy(libraryNeeds, 'lwip-ipv6');
	const softApNeededBy = platformNeededBy(libraryNeeds, 'wifi-softap');
	return {
		version: 4,
		tcp: apis.includes('tcp'),
		httpServer: apis.includes('http') || apis.includes('ws') || httpsServer,
		tlsServer: httpsServer || imported('silicts.tls.listen') || imported('silicts.tls.accept'),
		httpsServer,
		// Only the default-trust client imports this native operation. Never infer
		// trust from Wi-Fi, a TLS listener, or a caller's PEM at link time.
		...(imported('silicts.tls.connectDefault') ? { tlsBundle: true } : {}),
		ipv6: ipv6NeededBy.length > 0,
		ipv6NeededBy,
		softAp: imported(ACCESS_POINT) || softApNeededBy.length > 0,
		softApNeededBy,
	};
}

// Platform features that native libraries may use directly (lwIP IPv6, SoftAP,
// LVGL grid layout, L8/AL88/I1 blending; compiler/libraries.mjs). `libraryNeeds`
// holds one { id, declared, needs } record per linked library, project or SDK;
// this returns the ids of the libraries that keep `need`.
export function platformNeededBy(libraryNeeds, need) {
	if (!PLATFORM_NEEDS.includes(need) || !Array.isArray(libraryNeeds)) throw new Error('Invalid native library platform needs');
	return libraryNeeds.filter(library => library.needs.includes(need)).map(library => library.id).sort();
}

// Check the manifest's per-library platform needs (`nativeLibraryNeeds`)
// against the linked libraries. An undeclared library must keep everything.
// SDK libraries are compared with the repository catalog; a project library's
// declaration is recorded from its binding manifest, like driver snapshots.
export function validateFirmwareNativeLibraryNeeds(records, nativeLibraries, { sdk, arduino = false } = {}) {
	if (!Array.isArray(nativeLibraries) || nativeLibraries.some(id => typeof id !== 'string')) throw new Error('Invalid linked native libraries');
	const ids = [...new Set(nativeLibraries)].sort();
	if (!Array.isArray(records) || records.length !== ids.length || records.some((record, index) => record?.id !== ids[index]
		|| Object.keys(record).length !== 3 || typeof record.declared !== 'boolean' || !Array.isArray(record.needs)
		|| record.needs.some(need => !PLATFORM_NEEDS.includes(need)) || new Set(record.needs).size !== record.needs.length
		|| JSON.stringify(record.needs) !== JSON.stringify([...record.needs].sort())
		|| (!record.declared && record.needs.length !== PLATFORM_NEEDS.length)))
		throw new Error('Native library platform needs disagree with the linked libraries');
	// The library that links the Arduino core keeps what that core may use.
	if (arduino && !records.some(record => ARDUINO_NEEDS.every(need => record.needs.includes(need))))
		throw new Error('Firmware links the Arduino core but no native library keeps ' + ARDUINO_NEEDS.join(' and '));
	const catalog = records.some(record => record.id.startsWith(SDK_LIBRARY_PREFIX)) ? sdk ?? sdkLibraries() : [];
	for (const record of records.filter(record => record.id.startsWith(SDK_LIBRARY_PREFIX))) {
		const library = catalog.find(library => library.id === record.id);
		if (!library || JSON.stringify(libraryPlatformNeeds(library)) !== JSON.stringify(record))
			throw new Error(`SDK native library ${record.id} platform needs disagree with the repository catalog`);
	}
	return records;
}

// Protocol sdkconfig overlays (platforms/esp32s3), merged in this order after
// sdkconfig.network.defaults. The IPv4-only overlay omits lwIP's IPv6 unless a
// linked native library needs it, and the station-only overlay omits SoftAP
// without an access point import. HTTP server limits configure esp_http_server
// and the HTTPS overlay esp_https_server; neither component exists in the
// minimal IDF build unless the HTTP server group is selected. The TLS overlay
// selects a client-only mbedTLS; the TLS server overlay restores both roles.
export function firmwareNetworkSdkconfigOverlays(features, nativeImports = [], libraryNeeds = []) {
	if (!features.network) return [];
	const apis = features.networkApis, { httpServer, tlsServer, tlsBundle, httpsServer, ipv6, softAp } = firmwareNetworkSelection(features, nativeImports, libraryNeeds);
	return [
		...(ipv6 ? [] : ['sdkconfig.ipv4-only.defaults']),
		...(softAp ? [] : ['sdkconfig.station-only.defaults']),
		...(httpServer ? ['sdkconfig.http-server.defaults'] : []),
		...(apis.includes('tls') ? ['sdkconfig.tls.defaults'] : []),
		...(tlsBundle ? ['sdkconfig.tls-bundle.defaults'] : []),
		...(tlsServer ? ['sdkconfig.tls-server.defaults'] : []),
		...(httpsServer ? ['sdkconfig.https-server.defaults'] : []),
		...(apis.includes('udp') ? ['sdkconfig.udp.defaults'] : []),
		...(apis.includes('ws') ? ['sdkconfig.websocket.defaults'] : []),
	];
}

function validSelectors(operations) {
	if (!Array.isArray(operations)) return false;
	let previous = -1;
	for (const op of operations) {
		if (!Number.isInteger(op) || op <= previous || op > 65535) return false;
		previous = op;
	}
	return true;
}

// The host proves over every reachable instruction and resolved import that no
// reference cycle can be created repeatedly. Its absence is never evidence.
// The typed ABI is verified against the packaged UVM40 before this policy is
// consulted, and VM builds have no lowering metadata. External code and
// worker threads keep the collector, whatever a description claims.
export function firmwareCycleCollector(lowering, description, nativeLibraries) {
	const proof = description?.collectorProof, imports = description?.nativeImports;
	if (lowering?.aotAbiVersion !== TYPED_AOT_ABI_VERSION ||
		proof?.kind !== 'points-to-v1' || typeof proof.promises !== 'boolean' ||
		!Array.isArray(nativeLibraries) || nativeLibraries.length ||
		!Array.isArray(imports) || imports.length !== proof.nativeImportCount ||
		imports.some(i => typeof i?.name !== 'string' || i.name.startsWith('silicts.thread.')) ||
		!validSelectors(description.valueOperations)) return 'retained';
	return proof.promises ? 'omitted-acyclic-promises-v1' : 'omitted-acyclic-v1';
}

// Without a collector, storage pressure still has to release the settled
// promises that only their registry owns.
export function firmwareCycleCollectorFeatures(policy) {
	if (policy === 'omitted-acyclic-v1') return ['fixed-no-cycle-collector'];
	if (policy === 'omitted-acyclic-promises-v1') return ['fixed-no-cycle-collector', 'fixed-promise-pressure'];
	return [];
}

// Scalar-only classes remain safe even when unrelated objects can cycle.
// Unknown packages, shared thread snapshots and external code keep tracing.
export function firmwareCollectorLeaves(lowering, description, libraries) {
    const proof = description?.collectorLeaves;
    if (lowering?.aotAbiVersion !== TYPED_AOT_ABI_VERSION ||
        !Array.isArray(libraries) || libraries.length || !Array.isArray(description?.nativeImports) ||
        description.nativeImports.some(i => typeof i?.name !== 'string' || i.name.startsWith('silicts.thread.')) ||
        proof?.version !== 1 || typeof proof.cells !== 'boolean' || typeof proof.tables !== 'boolean' ||
        firmwareCycleCollector(lowering, description, libraries) !== 'retained') return [];
    return ['cells', 'tables'].filter(group => proof[group]);
}

// Use the freshly verified package, never the manifest as evidence of safety.
export function validateFirmwareCycleCollector(manifest, description, symbols) {
	const expected = firmwareCycleCollector(manifest.mode === 'aot' ? manifest : undefined, description, manifest.nativeLibraries);
	const leaves = firmwareCollectorLeaves(manifest.mode === 'aot' ? manifest : undefined, description, manifest.nativeLibraries);
	if (JSON.stringify(manifest.collectorLeaves ?? []) !== JSON.stringify(leaves))
		throw new Error('Firmware cycle collector leaf types disagree with the verified package');
	if (manifest.cycleCollector !== expected) throw new Error('Firmware cycle collector policy disagrees with the verified package');
	if (expected !== 'retained' && (typeof symbols !== 'string' ||
		/^\s*[0-9a-fA-F]+\s+[TtWw]\s+.*\buvm_runtime::(?:gc::(?:Graph|Node|Record)\b|(?:NativeState|Runtime)>?::collect_cycles(?:_if_needed|_when_due)?\b)/m.test(symbols)))
		throw new Error('Acyclic fixed firmware must omit cycle collector symbols');
}

// The application I/O vtable is separate from buses and pins used inside a
// native display, touch or audio driver. A native callback can only re-enter
// code already covered by the fixed image's verified imports.
export function firmwareIoSelection(lowering, description, nativeLibraries, nativeLibraryNeeds, arduino = false) {
	const hardware = description?.application, imports = description?.nativeImports;
	if (lowering?.aotAbiVersion !== TYPED_AOT_ABI_VERSION ||
		!canPruneBridge('silicts-io', nativeLibraries, nativeLibraryNeeds, arduino) ||
		!hardware?.boardPolicy || !Array.isArray(hardware.gpios) || !Array.isArray(hardware.buses) ||
		(hardware.uarts !== undefined && !Array.isArray(hardware.uarts)) ||
		(hardware.interrupts !== undefined && !Array.isArray(hardware.interrupts)) ||
		!Array.isArray(imports) || imports.some(entry => typeof entry?.name !== 'string')) return;
	if (hardware.peripherals !== undefined && (!Array.isArray(hardware.peripherals) ||
		hardware.peripherals.some(resource => !Object.hasOwn(resourceDrivers, resource?.kind)))) return;
	// Backlight LEDC and application PWM share an IDF driver, not a host
	// resource. Keep the actual resource kinds for distinct encoder bridges.
	const peripherals = new Set((hardware.peripherals ?? []).map(resource => resource.kind));
	if (hardware.interrupts?.length) peripherals.add('gpio-interrupt');
	const uses = kind => imports.some(({ name }) => name.startsWith(`uvm.${kind}.`) && name !== `uvm.${kind}.handle`);
	// GPIO/UART are opened at startup even without a transfer. SPI/I2C
	// transactions are lazy, exclusively through runtime/src/io.rs imports.
	return {
		version: 1,
		gpio: !!(hardware.gpios.length || hardware.interrupts?.length || uses('gpio')),
		uart: !!(hardware.uarts?.length || uses('uart')),
		spi: uses('spi'),
		i2c: uses('i2c'),
		peripherals: [...peripherals].sort(),
		shared: !!(hardware.display || hardware.touch || hardware.audio),
	};
}

export function firmwareManifestIoSelection(manifest, description) {
	return firmwareIoSelection(manifest.mode === 'aot' ? manifest : undefined, description,
		manifest.nativeLibraries, manifest.nativeLibraryNeeds, manifest.arduino != null);
}

// A checked UVM40 description covers every code body, even callbacks
// retained only through a native registration. Await and adoption jobs
// still run when timer and explicit reaction producers are absent.
export function firmwareOwnerJobs(lowering, description) {
	const jobs = description?.ownerJobs;
	if (lowering?.aotAbiVersion !== TYPED_AOT_ABI_VERSION ||
		typeof jobs?.timers !== 'boolean' || typeof jobs?.reactions !== 'boolean') return;
	return { timers: jobs.timers, reactions: jobs.reactions };
}

export function validateFirmwareOwnerJobs(manifest, description, symbols) {
	const jobs = firmwareOwnerJobs(manifest.mode === 'aot' ? manifest : undefined, description);
	if (!jobs || manifest.ownerJobs?.timers !== jobs.timers || manifest.ownerJobs?.reactions !== jobs.reactions)
		throw new Error('Owner callback selection disagrees with the verified package');
	for (const [enabled, group, methods] of [
		[jobs.timers, 'timer', /\b(?:enter_timer_root|add_timer|uvm_aot_set_timer)\b/],
		[jobs.reactions, 'reaction', /\b(?:run_reaction|promise_operation|reaction_job|uvm_aot_promise_op)\b/],
	]) {
		if (enabled) continue;
		if (typeof symbols !== 'string' || symbols.split('\n').some(line =>
			/^\s*[0-9a-fA-F]+\s+[TtWw]\s+.*(?:uvm_runtime::(?:execution|async_state)::|uvm_aot_)/.test(line) &&
			methods.test(line))) throw new Error('Unused ' + group + ' jobs linked into fixed firmware');
	}
}

// Only widget events, bindings, GPIO interrupts and serial receive handlers
// can re-enter execute_bound with scratch storage. Startup runs once and
// timers and promise reactions use poll. Check both serial IDs, including 0.
export function firmwareEntryScratch(io, description) {
	const hardware = description?.application;
	return !(io?.version === 1 && hardware && hardware.display === null &&
		Array.isArray(description.widgets) && !description.widgets.length &&
		(hardware.interrupts === undefined || Array.isArray(hardware.interrupts) && !hardware.interrupts.length) &&
		(hardware.uarts === undefined || Array.isArray(hardware.uarts) &&
			hardware.uarts.every(port => port?.onData === null && port?.onReadable === null)));
}

export function validateFirmwareEntryScratch(manifest, description, symbols) {
	const io = firmwareManifestIoSelection(manifest, description);
	const keep = firmwareEntryScratch(io, description);
	if (manifest.entryScratch !== keep) throw new Error('Callback storage selection disagrees with the verified package');
	if (!keep && (typeof symbols !== 'string' ||
		/^\s*[0-9a-fA-F]+\s+[TtWw]\s+.*\buvm_runtime::execution::(?:EntryScratch|EntryBuffers)\b/m.test(symbols)))
		throw new Error('Unused synchronous callback storage linked into fixed firmware');
}

// Every owner turn polls native completions and flushes reactive bindings,
// and every external callback (widget event, GPIO interrupt, serial data)
// enters through one event path. The checked UVM40 description counts what
// can use each (ownerTurn: async and thread imports, bindings, callbacks).
// Native libraries may register asynchronous bindings, so any library keeps
// the completion bridge. Missing counts and VM builds keep
// everything. Fixed firmware charges instructions only for a reader: the
// test-mode snapshot and profiling, which both read console input.
export function firmwareOwnerTurn(lowering, description, nativeLibraries, consoleInput) {
	const turn = description?.ownerTurn;
	const fixed = lowering?.aotAbiVersion === TYPED_AOT_ABI_VERSION;
	const counted = fixed && turn?.version === 1 &&
		['bindings', 'events', 'asyncImports'].every(key => Number.isSafeInteger(turn[key]) && turn[key] >= 0);
	return {
		version: 1,
		nativeAsync: !counted || turn.asyncImports > 0 || !Array.isArray(nativeLibraries) || nativeLibraries.length > 0,
		bindings: !counted || turn.bindings > 0,
		events: !counted || turn.events > 0,
		instructionCount: !fixed || consoleInput !== false,
	};
}

export function firmwareManifestOwnerTurn(manifest, description) {
	return firmwareOwnerTurn(manifest.mode === 'aot' ? manifest : undefined, description, manifest.nativeLibraries, manifest.consoleInput);
}

// Only an explicit absence of readers allows the emitter and Cargo to
// omit the count. Profiling, test-mode and untyped packages keep it.
export function firmwareInstructionCountArgs(turn) {
	return turn.instructionCount === false ? ['--no-instruction-count'] : [];
}

export function validateFirmwareInstructionCount(turn, llvm, registration) {
	// The IR marks the countdown before the first definition. Confirm the
	// fixed registration expects the same runtime feature before checking ELF.
	const countdown = /^; SilicTS checkpoint cadence: countdown$/m.test(llvm);
	if (countdown !== !turn.instructionCount || (countdown && llvm.includes('@uvm_aot_account(')))
		throw new Error('Firmware checkpoint cadence disagrees with the instruction count policy');
	if (!registration.includes('const _: () = assert!(uvm_runtime::aot::INSTRUCTION_COUNT == ' + turn.instructionCount + ','))
		throw new Error('Firmware registration disagrees with the instruction count policy');
}

export function firmwareOwnerTurnFeatures(turn) {
	return [
		...(turn.nativeAsync ? [] : ['fixed-no-native-async']),
		...(turn.bindings ? [] : ['fixed-no-bindings']),
		...(turn.events ? [] : ['fixed-no-events']),
		...(turn.instructionCount ? [] : ['fixed-no-instruction-count']),
	];
}

// Identical-code folding can give an unrelated body (for example a generic
// vector helper) the name of a gated type, so a gated name counts only when
// every function name at its address belongs to the gated code.
function linkedSymbol(symbols, pattern) {
	const names = new Map();
	for (const line of symbols.split('\n')) {
		const match = /^\s*([0-9a-fA-F]+)\s+[TtWw]\s+(.*?)\r?$/.exec(line);
		if (match) names.set(match[1], [...(names.get(match[1]) ?? []), match[2]]);
	}
	return [...names.values()].some(list => list.every(name => pattern.test(name)));
}
// Any code of the completion bridge: its operation table, queue, requests,
// owned completion data, binding lookup, owner poll and the platform
// provider methods. Only the mount identities of owner-local capabilities
// (`ManagedHandle`, `NativeHandle`, the mount counter and its state) remain
// in a build without it.
// Synchronous calls such as uvm.resource.info also return owned data, so the
// data module counts only when the package proves no need for it (nativeData).
const nativeAsyncBridge = nativeData => new RegExp('\\buvm_runtime::native_async::(?!(?:' + (nativeData ? 'data|' : '') +
	'ManagedHandle|NativeHandle|State|next_mount|NEXT_MOUNT)\\b)\\w|' +
	'\\b(?:native_async_(?:start|poll|cancel)|poll_native_async|cancel_accepted_native_operation)\\b');
// Both are kept out of line so their names show whether they were linked.
const bindingFlush = /<uvm_runtime::Runtime>::evaluate_bindings\b/;
const eventDelivery = /<uvm_runtime::Runtime>::event_arguments\b/;
// Only bindings and native widget input convert widget values.
const widgetValue = /<uvm_runtime::widgets::Control>::value\b/;
// Hot owner and checkpoint paths read control/counter words with one
// inline load; RMW writers keep ESP-IDF's PSRAM-safe atomic helpers.
const inlineLoadFunctions = ['uvm_aot_enter', 'uvm_aot_checkpoint', 'uvm_aot_await', '<uvm_runtime::execution::Machine>::checkpoint', '<uvm_runtime::Runtime>::poll_system'];

// RISC-V objdump prints compressed word loads/stores as lw/sw by default.
// A saved return address on the stack is not evidence of an instruction count.
const riscvCounterStore = /\b(?:c\.)?sw\s+\w+,\s*-?\d+\((?!sp\)|x2\))\w+\)/;
const riscvAcquire = /\b(?:c\.)?lw[ \t]+\w+,[ \t]*0\(\w+\)[^\n]*\n\s*(?:[\da-f]+:\s*)?fence\s+r,\s*rw\b/i;

// `disassemble(name)` returns objdump text for a defined function, or
// undefined when the linker kept no such symbol (it was inlined).
export function validateFirmwareOwnerTurn(manifest, description, symbols, disassemble) {
	const turn = manifest.ownerTurn;
	const expected = firmwareManifestOwnerTurn(manifest, description);
	if (JSON.stringify(turn) !== JSON.stringify(expected))
		throw new Error('Owner-turn selection disagrees with the verified package');
	if (typeof symbols !== 'string' || typeof disassemble !== 'function') throw new Error('Owner-turn validation requires linked symbols');
	for (const [linked, pattern, name] of [
		[turn.nativeAsync, nativeAsyncBridge(manifest.nativeData === true), 'asynchronous native completion bridge'],
		[turn.bindings, bindingFlush, 'reactive binding evaluation'],
		[turn.events, eventDelivery, 'event callback delivery'],
	]) {
		// A disabled gate (the positive control) keeps the code linked.
		if (linkedSymbol(symbols, pattern) !== linked)
			throw new Error(linked ? `Missing ${name} in firmware` : `Unused ${name} linked into fixed firmware`);
	}
	if (!turn.bindings && !turn.events && linkedSymbol(symbols, widgetValue))
		throw new Error('Unused widget value conversion linked into fixed firmware');
	if (manifest.mode !== 'aot') return;
	// Countdown IR never calls the accounting helper, so it can be dropped.
	// A reader still requires the linked 64-bit store.
	const account = disassemble('uvm_aot_account');
	const chip = description.application?.chip;
	const riscv = (chip === undefined ? defaultFirmwareCore : firmwareCore(chip)).architecture === 'riscv32';
	const counterStore = riscv ? riscvCounterStore : /\bs32i(?:\.n)?\b/;
	if (counterStore.test(account ?? '') !== turn.instructionCount)
		throw new Error(turn.instructionCount ? 'Firmware with a console reader must count instructions' : 'Fixed firmware without a reader must not count instructions');
	for (const name of inlineLoadFunctions) {
		const code = disassemble(name);
		if (/<__atomic_load(?:_\d+)?(?:[+@>])/.test(code ?? ''))
			throw new Error(`${name} must read control words with an inline load`);
		// The exported AOT wrappers may delegate. The two actual observed
		// control readers must retain the inline LW + acquire fence pair.
		if (riscv && code !== undefined && name.startsWith('<uvm_runtime::') && !riscvAcquire.test(code))
			throw new Error(`${name} must use an inline RISC-V acquire load`);
	}
	// The owner loop converts sleep timeouts with 64-bit arithmetic.
	const owner = disassemble('uvm_firmware_main');
	if (owner === undefined || /<__udivti3>/.test(owner)) throw new Error('Firmware owner sleep must not use 128-bit division');
}

// Keep the aggregate Cargo feature for images using none of a family. A
// single retained operation must not pull in every sibling dispatch arm.
function exclusions(operations, aggregate, groups) {
	const absent = groups.filter(([, ...selectors]) => !selectors.some(op => operations.includes(op)));
	return absent.length === groups.length ? [aggregate] : absent.map(([name]) => 'fixed-no-' + name);
}

// Every IR module declares this helper. Select page support only for a
// real emitted call. A missed optimization still has the scalar fallback.
export function firmwareUsesScalarPages(llvm) {
	return /^\s*%[\w.-]+\s*=\s*call ptr @uvm_aot_try_emplace_run\(/m.test(llvm);
}

// Constant numeric lists stay in the image only on request. Reading them from
// flash has not been measured on a board yet.
export function flashListsEnabled(value, mode) {
	if (value === undefined) return false;
	if (!['on', 'off'].includes(value)) throw new Error('--flash-lists must be on or off');
	if (mode !== 'aot') throw new Error('--flash-lists requires --mode aot');
	return value === 'on';
}

// The emitter declares this helper, and the registration checks its signature,
// only if the program has a constant list that nothing can change.
export function firmwareUsesFlashLists(llvm) {
	return /^declare i32 @uvm_aot_list_table\(/m.test(llvm);
}

// Released blocks that the next allocation of the same kind may take over.
// Scalar records and dense lists keep theirs on the speed profile only. One
// JSON record is bounded in values.rs and serves every native build.
export function firmwareBlockReuse(profile, selected) {
	const speed = profile === 'speed';
	const blocks = [];
	if (speed && selected.includes('packed-records')) blocks.push('reuse-scalar-block');
	if (speed && selected.includes('number-lists')) blocks.push('reuse-list-block');
	if (selected.includes('json-parse') || selected.includes('json-decode')) blocks.push('reuse-json-block');
	return blocks;
}

// readAotLowering verifies the typed ABI against the exact fixed UVM40 package. Its
// description covers every function, including callbacks and cold branches.
// Only explicit VALUE_OPs use these descriptor, class and private-slot paths.
// Missing metadata and VM builds retain the full dispatcher.
export function firmwareFixedObjectFeatures(lowering, valueOperations) {
	if (lowering?.aotAbiVersion !== TYPED_AOT_ABI_VERSION || !validSelectors(valueOperations)) return [];
	return exclusions(valueOperations, 'fixed-data-properties', [
		['accessor-definition', 20], ['prototype-get', 21], ['prototype-set', 22], ['prototype-test', 23],
		['property-define', 24], ['property-delete', 25], ['class-ops', 26, 27, 28], ['class-id', 218],
		['private-slots', 30, 31, 45, 46], ['object-create', 132],
	]);
}

// Math selector groups with their own out-of-line runtime function
// (`uvm_runtime::values::math_<name>`) and `fixed-no-math-<name>` feature.
// Abs, min/max, sign, imul, clz32, isFinite and isNaN stay in `math` itself.
export const MATH_GROUPS = Object.freeze([
	['rounding', 97, 98, 99, 100], ['sqrt', 103], ['trig', 105, 106], ['tan', 107],
	['log', 108], ['exp', 109], ['parse-int', 114], ['parse-float', 115],
]);

// The math selection of the verified fixed dispatcher: `core` keeps `math`,
// `groups` the out-of-line groups its package selects. Missing metadata and
// VM builds keep every group.
export function firmwareFixedMath(lowering, operations) {
	if (lowering?.aotAbiVersion !== TYPED_AOT_ABI_VERSION || !validSelectors(operations))
		return { core: true, groups: MATH_GROUPS.map(([name]) => name) };
	return {
		core: operations.some(op => op >= 96 && op <= 115),
		groups: MATH_GROUPS.filter(([, ...selectors]) => selectors.some(op => operations.includes(op))).map(([name]) => name),
	};
}

// UVM40 PRIMITIVE encodes selectors in bits 8..15 of c and the operand
// width in the low byte. The host verifier reports bit (selector - 31)
// for each surviving instruction, independently of the VALUE_OP table.
// Trigonometric functions share argument reduction. Keep intrinsic sqrt
// (bit 3), rounding and sign outside this policy.
const machineLibmGroups = { trig: 0x07, exp: 0x10, log: 0x20, pow: 0x40 };
export function firmwareMachineLibm(lowering, proof) {
	const valid = mask => Number.isInteger(mask) && mask >= 0 && mask <= 0x77 && (mask & 8) === 0;
	if (lowering?.aotAbiVersion !== TYPED_AOT_ABI_VERSION ||
		proof?.version !== 1 || !valid(proof.f32) || !valid(proof.f64)) return undefined;
	const omitted = [];
	for (const width of ['f32', 'f64']) {
		for (const [group, mask] of Object.entries(machineLibmGroups)) {
			if (!(proof[width] & mask)) omitted.push('fixed-no-machine-' + group + '-' + width);
		}
	}
	return { version: 1, f32: proof.f32, f64: proof.f64, omitted };
}

export function validateFirmwareMachineLibm(manifest, description, symbols) {
	const fixed = manifest.mode === 'aot' && manifest.nativeDispatch === 'fast-only';
	const expected = fixed ? firmwareMachineLibm(manifest, description?.machineLibm) : undefined;
	if (JSON.stringify(manifest.machineLibm) !== JSON.stringify(expected))
		throw new Error('Machine libm selection disagrees with the verified package');
	if (!expected) return;
	if (typeof symbols !== 'string') throw new Error('Machine libm validation requires linked symbols');
	// Only SilicTS owns these named ABI entries. System/native libraries may
	// need libm independently. Selected entries may be inlined or GC'd.
	const definitions = /^\s*[\da-fA-F]+\s+[TtWw]\s+(uvm_machine_(sin|cos|tan|exp|log|pow)_(f32|f64))\s*$/gm;
	for (const [, symbol, op, width] of symbols.matchAll(definitions)) {
		const group = ['sin', 'cos', 'tan'].includes(op) ? 'trig' : op;
		if (expected.omitted.includes('fixed-no-machine-' + group + '-' + width))
			throw new Error('Excluded machine math helper linked into firmware: ' + symbol);
	}
}

// Package sections a fixed image can prove absent, each with the full reader
// it omits (runtime/src/fixed_sections.rs) and the test of the verified
// host description's `fixedSections` counts.
const FIXED_SECTIONS = Object.freeze([
	['assets', /^<uvm_runtime::assets::Assets>::read::<false>$/, s => s.assets === 0 && s.imageReferences === 0],
	['resources', /^<uvm_runtime::resources::Resource>::read_table::<false>$/, s => s.resources === 0],
	['storage', /^uvm_runtime::storage_config::read$/, s => s.drives === 0],
	['fonts', /^<uvm_runtime::fonts::Fonts>::read::<false>$/, s => s.fontFaces === 0 && s.widgets === 0],
	['audio-config', /^<uvm_runtime::audio::Config>::read$/, s => s.audio === false],
	['peripherals', /^uvm_runtime::peripherals::read$/, s => s.peripherals === 0 && s.interrupts === 0],
	['widget-records', /^(?:<uvm_runtime::widget_records::StyleRecord>::new|uvm_runtime::widgets::validate_tree)$/, s => s.widgets === 0],
	['touch', /^<uvm_runtime::hardware::Hardware>::read_touch(?:_orientation)?$/, s => s.touch === false],
	['display-orientation', /^<uvm_runtime::hardware::Hardware>::read_display_orientation$/, s => s.display === false],
]);
const SECTION_COUNTS = ['assets', 'imageReferences', 'resources', 'drives', 'fontFaces', 'peripherals', 'interrupts', 'widgets'];

function verifiedSectionCounts(lowering, counts) {
	return lowering?.aotAbiVersion === TYPED_AOT_ABI_VERSION && counts?.version === 1 &&
		SECTION_COUNTS.every(key => Number.isSafeInteger(counts[key]) && counts[key] >= 0) &&
		['audio', 'touch', 'display'].every(key => typeof counts[key] === 'boolean');
}

// The sections the verified fixed image omits, in FIXED_SECTIONS order.
// Missing or malformed counts and VM builds keep every reader.
export function firmwareFixedSections(lowering, description) {
	const counts = description?.fixedSections;
	if (!verifiedSectionCounts(lowering, counts)) return { version: 1, omitted: [] };
	return { version: 1, omitted: FIXED_SECTIONS.filter(([, , absent]) => absent(counts)).map(([name]) => name) };
}

export function firmwareFixedSectionFeatures(sections) {
	return sections.omitted.map(name => 'fixed-no-' + name);
}

// FixedMetadata registers resource rows at build time. The target must use
// those rows and skip the serialized span, never decode a second table.
// ESP-IDF labels data in .flash.rodata as "d" in nm, so establish placement
// by matching its address to the object in the linked section table.
function validateLinkedResources(symbols, readFlashSymbols) {
	if (!/^[\da-fA-F]+[ \t]+[Tt][ \t]+<uvm_runtime::fixed_metadata::Linked>::resources\r?$/m.test(symbols))
		throw new Error('Missing linked resources section reader in firmware');
	const marker = /^([\da-fA-F]+)[ \t]+[dDrR][ \t]+uvm_esp32s3::application::FIXED_METADATA\r?$/m.exec(symbols);
	const flash = /^([\da-fA-F]+)[ \t]+[lg][ \t]+O[ \t]+\.flash\.rodata[ \t]+([\da-fA-F]+)[ \t]+uvm_esp32s3::application::FIXED_METADATA\r?$/m.exec(readFlashSymbols?.() ?? '');
	if (!marker || !flash || parseInt(marker[1], 16) !== parseInt(flash[1], 16) || !parseInt(flash[2], 16))
		throw new Error('Missing FIXED_METADATA in firmware flash rodata');
}

// Each omitted reader must be gone, and each retained one linked: the
// readers stay out of line, so the retained ones are the positive control.
export function validateFirmwareFixedSections(manifest, description, symbols, readFlashSymbols) {
	const expected = firmwareFixedSections(manifest.mode === 'aot' ? manifest : undefined, description);
	if (JSON.stringify(manifest.fixedSections) !== JSON.stringify(expected))
		throw new Error('Fixed section readers disagree with the verified package');
	if (manifest.mode !== 'aot') return expected;
	if (typeof symbols !== 'string') throw new Error('Fixed section validation requires linked symbols');
	const names = symbols.split('\n').map(line => /^\s*[0-9a-fA-F]+\s+[TtWw]\s+(.*?)\r?$/.exec(line)?.[1]).filter(Boolean);
	for (const [name, reader] of FIXED_SECTIONS) {
		const omitted = expected.omitted.includes(name);
		const present = names.some(symbol => reader.test(symbol));
		if (name === 'resources' && !omitted && manifest.nativeDispatch === 'fast-only' &&
			manifest.packageValidation?.version === 3 && verifiedSectionCounts(manifest, description?.fixedSections) &&
			description.fixedSections.resources > 0) {
			if (present) throw new Error('Unexpected dynamic resources section reader in fixed firmware');
			validateLinkedResources(symbols, readFlashSymbols);
			continue;
		}
		if (present === omitted)
			throw new Error(omitted ? `Omitted ${name} section reader linked into fixed firmware` : `Missing ${name} section reader in firmware`);
	}
	return expected;
}

// Each method uses an explicit selector. In particular, reading a length
// or taking a slice must not retain either of the Unicode case tables.
const STRING_GROUPS = [
	['string-length', 64], ['string-index', 65, 66], ['string-slice', 67, 68],
	['string-search', 69, 70, 71, 72], ['string-trim', 73],
	['string-lowercase', 74], ['string-uppercase', 75], ['string-split', 76],
	['string-replace', 77], ['string-repeat', 78], ['string-from-char-code', 79],
];

// Separate Map and Set storage from iteration over buffers, strings and
// ordinary arrays. The implicit iterator protocol uses both creation and
// result projection, even when neither selector occurs in the package.
const COLLECTION_GROUPS = [
	['table-create', 160, 167],
	['table-lookup', 161, 163, 169],
	['table-insert', 162, 168],
	['table-delete', 164, 170],
	['table-clear', 165, 171],
	['table-size', 166, 172],
	['iterator-create', 173],
	['iterator-result', 174],
	['collection-checks', 175, 176, 177, 178, 179],
	['collection-cursors', 214, 215, 216, 217],
];

// Restrict only the verified fixed dispatcher. Iterator builtins may enter
// selectors 173/174 implicitly even without an explicit collection opcode.
export function firmwareFixedValueFeatures(lowering, operations, languageFeatures) {
	if (lowering?.aotAbiVersion !== TYPED_AOT_ABI_VERSION ||
		!validSelectors(operations) || !Array.isArray(languageFeatures)) return [];
	const disabled = [];
	const uses = (first, last) => operations.some(op => op >= first && op <= last);
	// Rest arguments enter selector 5 implicitly. Generator results use
	// new_object/put_data directly, independent of the generic 0 and 2 arms.
	if (!operations.includes(0)) disabled.push('fixed-no-object-new');
	if (!operations.includes(1)) disabled.push('fixed-no-property-get');
	if (!operations.includes(2)) disabled.push('fixed-no-property-set');
	if (!uses(18, 19)) disabled.push('fixed-no-accessor-probes');
	disabled.push(...exclusions(operations, 'fixed-no-conversions', [
		['typeof', 34], ['to-number', 35], ['to-string', 36],
	]));
	if (!uses(37, 43) || lowering.nativeBitwise === true) disabled.push('fixed-no-bitwise');
	disabled.push(...exclusions(operations, 'fixed-no-array-ends', [
		['array-push', 6],
		['array-pop', 7],
		['array-shift', 8],
		['array-unshift', 9],
	]));
	disabled.push(...exclusions(operations, 'fixed-no-array-transforms', [
		['array-slice', 10],
		['array-splice', 11],
		['array-search', 12, 13],
		['array-join', 14],
		['array-reverse', 15],
		['array-concat', 16],
	]));
	disabled.push(...exclusions(operations, 'fixed-no-property-reflection', [
		['property-has', 3], ['property-keys', 4], ['property-assign', 17], ['property-has-own', 48],
	]));
	if (!operations.includes(44)) disabled.push('fixed-no-pow');
	disabled.push(...exclusions(operations, 'fixed-no-string-methods', STRING_GROUPS));
	const math = firmwareFixedMath(lowering, operations);
	if (!math.core) disabled.push('fixed-no-math');
	else disabled.push(...MATH_GROUPS.filter(([name]) => !math.groups.includes(name)).map(([name]) => 'fixed-no-math-' + name));
	const implicitIterator = uses(220, 224) || languageFeatures.includes('iterator-protocols');
	disabled.push(...exclusions(implicitIterator ? [...operations, 173, 174] : operations,
		'fixed-no-collections', COLLECTION_GROUPS));
	return disabled;
}

// Only check definitions with no remaining callers. Object.hasOwn uses has
// for arrays, Object.assign and JSON.stringify enumerate keys, and array
// join shares the recursive String conversion with selector 36.
export function validateFirmwareFixedValueSymbols(manifest, description, symbols) {
	const ops = description.valueOperations;
	if (manifest.mode !== 'aot' || manifest.aotAbiVersion !== TYPED_AOT_ABI_VERSION ||
		!validSelectors(ops) || !Array.isArray(description.languageFeatures)) return;
	if (typeof symbols !== 'string') throw new Error('Invalid firmware value symbols');
	const unused = new Set();
	if (!ops.includes(48)) {
		unused.add('has_own');
		if (!ops.includes(3)) unused.add('has');
	}
	if (![4, 17, 128].some(op => ops.includes(op))) unused.add('keys');
	if (!ops.includes(36) && !ops.includes(14)) {
		unused.add('join');
		unused.add('to_string');
	}
	// Each math group is one out-of-line function, linked exactly when the
	// package selects one of its selectors (the used groups are the control).
	const math = firmwareFixedMath(manifest, ops);
	const linked = new Set();
	const definitions = /^\s*[0-9a-fA-F]+\s+[TtWw]\s+uvm_runtime::values::(\w+)(?:::h[\da-f]+)?\s*$/gm;
	for (const [, name] of symbols.matchAll(definitions)) {
		if (unused.has(name)) throw new Error('Unused fixed value helper linked into firmware: ' + name);
		linked.add(name);
	}
	// The four allocation-heavy arms stay out of line in fixed firmware.
	// Check SilicTS-owned entry points, never shared Rust Unicode symbols.
	for (const [name, op] of STRING_GROUPS) {
		if (op < 74 || op > 77) continue;
		const symbol = name.replace('-', '_');
		if (linked.has(symbol) !== ops.includes(op))
			throw new Error(ops.includes(op) ? 'Missing string helper in firmware: ' + symbol : 'Unused fixed value helper linked into firmware: ' + symbol);
	}
	if (!math.core && linked.has('math')) throw new Error('Unused fixed value helper linked into firmware: math');
	for (const [name] of MATH_GROUPS) {
		const symbol = 'math_' + name.replaceAll('-', '_');
		if (linked.has(symbol) !== math.groups.includes(name))
			throw new Error(math.groups.includes(name) ? 'Missing math helper in firmware: ' + symbol : 'Unused fixed value helper linked into firmware: ' + symbol);
	}
}

// Scalar, handle and buffer replies need no owned metadata tree. The proof
// comes from resolved signatures in the verified package. Older emitters and
// non-fixed builds keep the earlier whole-subsystem selection.
function firmwareNativeData(features, nativeImports, lowering, proof) {
	if (nativeImports.some(binding => binding.name === 'uvm.resource.info')) return true;
	if (lowering?.aotAbiVersion === TYPED_AOT_ABI_VERSION &&
		proof?.version === 1 && proof.importCount === nativeImports.length && nativeImports.length > 0 &&
		typeof proof.required === 'boolean') return proof.required;
	return Boolean(features.audio || features.network || features.filesystem);
}

export function validateFirmwareNativeData(manifest, description, symbols) {
	const required = firmwareNativeData(firmwareFeatures(description), description.nativeImports ?? [],
		manifest.mode === 'aot' ? manifest : undefined, description.nativeDataProof);
	if (required !== manifest.nativeData) throw new Error('Native metadata selection disagrees with the verified package');
	if (!required && (typeof symbols !== 'string' ||
		/^\s*[0-9a-fA-F]+\s+[TtWw]\s+.*\b(?:uvm_runtime::native_data::(?:Reader\b|OwnedData>?::(?:materialize|measure)\b)|uvm_esp32s3::audio::decode_status\b)/m.test(symbols)))
		throw new Error('Unused native metadata decoder was linked');
}

// Records the current builder writes into every firmware.json. Each is the
// input of a check in verify-firmware.
const CURRENT_FIRMWARE_RECORDS = Object.freeze([
	'flashLayout', 'console', 'driverPackages', 'packageValidation', 'cxxRuntime', 'runtimeExecution', 'buildOptions',
	'testMode', 'consoleInput', 'features', 'cycleCollector', 'entryScratch', 'ownerTurn', 'fixedSections',
	'nativeLibraryNeeds', 'nativeData', 'audioDecoders', 'videoDecoder', 'guiWidgets', 'fonts', 'fontValidation',
	'fontCacheBytesPerInstance', 'storage', 'memory', 'ramPlan', 'flashSizeMiB', 'hardware',
]);

function requireRecords(missing) {
	if (missing.length)
		throw new Error(`Firmware manifest lacks current selection records (${missing.join(', ')}); rebuild the firmware`);
}

/**
 * Require every record the builder writes for any package, at its current
 * version. verify-firmware runs this before it reads any other field, so a
 * missing or downgraded record is rejected instead of skipping the proof that
 * the linked image matches the verified package.
 */
export function validateFirmwareBaseRecords(manifest) {
	if (!manifest || typeof manifest !== 'object') throw new Error('Invalid firmware manifest');
	const aot = manifest.mode === 'aot', required = [...CURRENT_FIRMWARE_RECORDS];
	if (aot) required.push('nativeDispatch', 'aotAbiVersion');
	const missing = required.filter(name => manifest[name] === undefined);
	if (manifest.debug?.pathPrefixes === undefined) missing.push('debug.pathPrefixes');
	const policy = aot ? 3 : 2;
	if (manifest.packageValidation !== undefined && manifest.packageValidation?.version !== policy) missing.push('packageValidation version ' + policy);
	if (manifest.networkSelection !== undefined && manifest.networkSelection?.version !== 4) missing.push('networkSelection version 4');
	if (manifest.guiWidgets !== undefined && manifest.guiWidgets !== null && manifest.guiWidgets?.version !== 2) missing.push('guiWidgets version 2');
	requireRecords(missing);
}

/** Also require the records that only some packages select. */
export function validateFirmwareManifestRecords(manifest, description) {
	if (!description || typeof description !== 'object')
		throw new Error('Firmware verification requires the verified package description');
	validateFirmwareBaseRecords(manifest);
	const lowering = manifest.mode === 'aot' ? manifest : undefined, required = [];
	if (firmwareOwnerJobs(lowering, description)) required.push('ownerJobs');
	if (firmwareManifestIoSelection(manifest, description)) required.push('ioSelection');
	if (firmwareFeatures(description).network) required.push('networkSelection');
	if (description.fonts?.length) required.push('fontSelection');
	requireRecords(required.filter(name => manifest[name] === undefined));
}

/**
 * Every Cargo feature of platforms/esp32s3 for one build, with the verified
 * selections that the manifest records. `llvm` is the emitted IR of a fixed
 * image. A VM build has neither IR nor lowering metadata and omits nothing.
 */
export function firmwareCargoSelection({ mode = 'aot', profile = 'default', panicSites = 'device', diagnosticFeatures = [],
	description, features = firmwareFeatures(description), guiWidgets = null, lowering, llvm = '', ownerTurn, asyncHot,
	nativeLibraries = [], nativeLibraryNeeds, arduino = false, nativeRegistry = '', project, policies = [], audioDecoders, videoDecoder }) {
	const fixed = mode === 'aot';
	const nativeImports = description.nativeImports ?? [];
	const nativeCallbacks = firmwareNativeCallbacks(nativeImports, nativeRegistry);
	const cargoFeatures = [...diagnosticFeatures];
	if (nativeCallbacks) cargoFeatures.push('native-callbacks');
	if (fixed) cargoFeatures.push('fixed-aot');
	if (panicSites === 'host') cargoFeatures.push('host-panic-sites');
	if (fixed && description.asyncCheckpoints === true) cargoFeatures.push('async-idle-ack');
	if (guiWidgets?.canvas2d) cargoFeatures.push('canvas2d');
	// Native control configuration is decoded only for packages that have one.
	if (guiWidgets?.nativeControls) cargoFeatures.push('native-controls');
	cargoFeatures.push(...firmwareComponents(features, { chip: description.application?.chip, nativeImports, lowering, nativeDataProof: description.nativeDataProof,
		valueOperations: description.valueOperations ?? [], languageFeatures: description.languageFeatures ?? [],
		project, policies, audioDecoders, videoDecoder }).cargoFeatures);
	if (fixed) cargoFeatures.push(...firmwareBlockReuse(profile, cargoFeatures));
	if (fixed && profile !== 'speed' && cargoFeatures.includes('packed-records') && firmwareUsesScalarPages(llvm)) cargoFeatures.push('scalar-pages');
	const keepsLists = fixed && firmwareUsesFlashLists(llvm);
	if (keepsLists) cargoFeatures.push('flash-lists');
	if (asyncHot) cargoFeatures.push('async-hot-path');
	cargoFeatures.push(...firmwareFixedObjectFeatures(lowering, description.valueOperations));
	cargoFeatures.push(...firmwareFixedValueFeatures(lowering, description.valueOperations, description.languageFeatures));
	const machineLibm = fixed ? firmwareMachineLibm(lowering, description.machineLibm) : undefined;
	if (machineLibm) cargoFeatures.push(...machineLibm.omitted);
	const cycleCollector = firmwareCycleCollector(lowering, description, nativeLibraries);
	cargoFeatures.push(...firmwareCycleCollectorFeatures(cycleCollector));
	const collectorLeaves = firmwareCollectorLeaves(lowering, description, nativeLibraries);
	for (const group of collectorLeaves) cargoFeatures.push('fixed-leaf-' + group);
	// Readers of package sections the verified image proves absent accept only
	// that absence (runtime/src/fixed_sections.rs).
	const fixedSections = firmwareFixedSections(lowering, description);
	cargoFeatures.push(...firmwareFixedSectionFeatures(fixedSections));
	const ioSelection = firmwareIoSelection(fixed ? lowering : undefined, description, nativeLibraries, nativeLibraryNeeds, arduino);
	const ownerJobs = firmwareOwnerJobs(lowering, description);
	if (ownerJobs?.timers === false) cargoFeatures.push('fixed-no-timer-jobs');
	if (ownerJobs?.reactions === false) cargoFeatures.push('fixed-no-reactions');
	const entryScratch = firmwareEntryScratch(ioSelection, description);
	if (!entryScratch) cargoFeatures.push('fixed-no-entry-scratch');
	// Owner-turn paths (native completions, bindings, event callbacks and
	// instruction counting) are linked only when the verified package or a
	// console reader can use them.
	cargoFeatures.push(...firmwareOwnerTurnFeatures(ownerTurn));
	return { cargoFeatures, nativeCallbacks, keepsLists, machineLibm, cycleCollector, collectorLeaves, fixedSections, ioSelection, ownerJobs, entryScratch };
}

/** The selections that platforms/esp32s3/build.rs turns into cfg values. Paths of generated sources are separate. */
export function firmwareRustSelection({ mode = 'aot', features, videoDecoder, selectedDrivers = [], ioSelection }) {
	const native = kind => selectedDrivers.find(({ driver }) => driver.kind === kind)?.native;
	const env = {
		UVM_FIRMWARE_MODE: mode,
		UVM_FIRMWARE_NETWORK: features.network ? '1' : '0',
		UVM_FIRMWARE_FILESYSTEM: features.filesystem ? '1' : '0',
		UVM_FIRMWARE_AUDIO: features.audio ? '1' : '0',
		UVM_FIRMWARE_VIDEO: videoDecoder?.h264 ? 'h264' : videoDecoder?.jpeg ? '1' : '0',
		UVM_FIRMWARE_TOUCH_DRIVER: features.touchDriver ?? 'none',
		UVM_FIRMWARE_DISPLAY_DRIVER: features.displayDriver ?? 'none',
		UVM_FIRMWARE_DISPLAY_SELECTOR: String(native('display')?.selector ?? 0),
		UVM_FIRMWARE_TOUCH_PROFILE: native('touch')?.profiling ? '1' : '0',
		UVM_FIRMWARE_APP_PERIPHERALS: ioSelection ? ioSelection.peripherals.join(',') || 'none' : 'all',
	};
	for (const kind of ['gpio', 'uart', 'spi', 'i2c']) env['UVM_FIRMWARE_APP_' + kind.toUpperCase()] = ioSelection?.[kind] === false ? '0' : '1';
	return env;
}

export function firmwareComponents(features, { chip = defaultFirmwareCore.id, psram = firmwareCore(chip).memory.supportsPsram, arduino = false, usbDfu = false, nativeLibraries = [], nativeImports = [], lowering, nativeDataProof, valueOperations = [], languageFeatures = [], project, policies = [], audioDecoders, videoDecoder } = {}) {
	// The execution owner sleeps until woken: console, UART and GPIO interrupts,
	// display transfers, touch, native completions and worker threads all wake it.
	const sources = ['uvm_platform.c', 'uvm_peripherals.c', 'uvm_watchdog.c', 'uvm_console.c', 'uvm_usb_dfu.c', 'uvm_owner.c'];
	// ESP-IDF only reads SPIRAM settings when the component is present.
	// Keep its original link order for boards that actually use PSRAM.
	const requires = ['esp_driver_gpio', 'esp_driver_i2c', 'esp_driver_spi', 'esp_driver_uart', 'esp_driver_usb_serial_jtag', 'esp_partition', ...(psram ? ['esp_psram'] : []), 'esp_timer', 'pthread', 'vfs'];
	const selectedPeripherals = new Set(validatePeripheralDrivers(features.peripheralDrivers));
	const defines = Object.keys(peripheralComponents).map(driver => `UVM_PERIPHERAL_${driver.toUpperCase().replaceAll('-', '_')}=${selectedPeripherals.has(driver) ? 1 : 0}`);
	for (const driver of selectedPeripherals) requires.push(peripheralComponents[driver]);
	// Existing native manifests do not declare IDF components. Preserve their
	// previous header access; their actual references still control final linkage.
	if (!Array.isArray(nativeLibraries)) throw new Error('Invalid firmware native library selection');
	if (arduino || nativeLibraries.length) requires.push('driver', 'esp_adc');
	const cargoFeatures = [];
	// Keep language runtime selection separate from the legacy hardware manifest.
	// These selectors come from the verified package, not source text or imports.
	if (!validSelectors(valueOperations)) throw new Error('Invalid firmware value operation selection');
	if (!Array.isArray(languageFeatures) || languageFeatures.some((feature, index) => !['bigint', 'regexp', 'packed-records', 'rooted-fields', 'wide-records', 'json-decode', 'json-base64', 'json-projection', 'json-record', 'iterator-protocols', 'generators'].includes(feature)
		|| languageFeatures.indexOf(feature) !== index)) throw new Error('Invalid firmware language feature selection');
	if (languageFeatures.includes('bigint') || valueOperations.some(operation => operation >= 134 && operation <= 138)) cargoFeatures.push('bigint');
	if (languageFeatures.includes('regexp') || valueOperations.some(operation => operation >= 192 && operation <= 199)) cargoFeatures.push('regexp');
	if (valueOperations.includes(139)) cargoFeatures.push('numeric-updates');
	if (valueOperations.some(operation => operation >= 200 && operation <= 207)) cargoFeatures.push('regexp-strings');
	if (languageFeatures.includes('packed-records') || valueOperations.includes(208)) cargoFeatures.push('packed-records');
	if (languageFeatures.includes('rooted-fields')) {
		if (!languageFeatures.includes('packed-records')) throw new Error('Rooted fields require a verified packed layout');
		cargoFeatures.push('rooted-fields');
	}
	if (languageFeatures.includes('wide-records')) {
		if (!languageFeatures.includes('packed-records')) throw new Error('Wide records require a verified packed layout');
		cargoFeatures.push('wide-records');
	}
	if (languageFeatures.includes('json-decode') || valueOperations.includes(209) || valueOperations.includes(210)) cargoFeatures.push('json-decode');
	if (languageFeatures.includes('json-base64')) cargoFeatures.push('json-base64');
	if (languageFeatures.includes('json-projection')) cargoFeatures.push('json-projection');
	if (languageFeatures.includes('json-record')) {
		if (!languageFeatures.includes('json-decode')) throw new Error('Record storage requires a verified JSON schema');
		cargoFeatures.push('json-record');
	}
	if (valueOperations.includes(128)) cargoFeatures.push('json-stringify');
	if (valueOperations.includes(129)) cargoFeatures.push('json-parse');
	if (valueOperations.includes(211)) cargoFeatures.push('string-switch');
	if (valueOperations.includes(212) || valueOperations.includes(213) || valueOperations.includes(219)) cargoFeatures.push('number-lists');
	if (valueOperations.some(op => op >= 226 && op <= 235)) cargoFeatures.push('numeric-parse');
	if (valueOperations.some(op => op === 236 || op === 237)) cargoFeatures.push('text-cursor');
	// Selector 225 is lastIndexOf, independent of the iterator protocol.
	if (languageFeatures.includes('iterator-protocols') || valueOperations.some(operation => operation >= 220 && operation <= 224)) cargoFeatures.push('iterator-protocols');
	if (languageFeatures.includes('generators')) cargoFeatures.push('generators');
	const looseCoercion = valueOperations.includes(131) || valueOperations.includes(133);
	if (valueOperations.includes(130) || looseCoercion) cargoFeatures.push('loose-equality');
	if (looseCoercion) cargoFeatures.push('loose-coercion');
	// Typed native metadata: async device replies and synchronous resource info.
	if (firmwareNativeData(features, nativeImports, lowering, nativeDataProof)) cargoFeatures.push('native-data');
	// SSR does not require a network or display. Select its native snapshot engine
	// from verified reachable imports.
	if (nativeImports.some(binding => binding.name === 'silicts.ssr.snapshot')) cargoFeatures.push('ssr');
	if (features.threading) {
		sources.push('uvm_thread.c');
		defines.push('UVM_WITH_THREADING');
		cargoFeatures.push('threading');
	}
	if (features.gui || features.audio) {
		const core = firmwareCore(chip);
		const platformSources = fileURLToPath(new URL(`../${core.platformSources}/main/`, import.meta.url));
		for (const { driver, native } of firmwareDriverPackages(features, { project, policies, chip })) {
			for (const file of native.sources) {
				const source = path.resolve(driver.baseDirectory, file);
				sources.push(path.dirname(source) === path.resolve(platformSources) ? path.basename(source) : source);
			}
			requires.push(...native.requires);
			defines.push(...native.defines);
		}
	}
	if (features.audio) {
		sources.push('uvm_audio.c');
		defines.push('UVM_WITH_AUDIO');
		if (nativeImports.some(binding => binding.name === 'silicts.audio.stream.open')) defines.push('UVM_AUDIO_STREAM=1');
	}
	if (audioDecoders) {
		const { codecs } = validateAudioDecoderSelection(audioDecoders);
		if (codecs.length && !features.audio) throw new Error('Audio decoders require selected audio hardware');
		if (codecs.length) {
			sources.push('uvm_audio_decode.c');
			defines.push('UVM_AUDIO_DECODE=1', ...codecs.map(codec => `UVM_AUDIO_${codec.toUpperCase()}=1`));
		}
	}
	if (videoDecoder) validateVideoDecoderSelection(videoDecoder, chip);
	if (videoDecoder?.jpeg || videoDecoder?.h264) {
		if (!features.gui) throw new Error('Native video presentation requires a display');
		if (videoDecoder.backend === 'esp_driver_jpeg-hardware') {
			sources.push(fileURLToPath(new URL('../platforms/esp-idf/media/uvm_video_p4.c', import.meta.url)));
			requires.push('esp_driver_jpeg');
		} else sources.push('uvm_video.c');
		defines.push('UVM_WITH_VIDEO=1');
		if (videoDecoder.jpeg) defines.push('UVM_VIDEO_JPEG=1');
		if (videoDecoder.h264) {
			if (videoDecoder.openh264) {
				sources.push('uvm_openh264.cpp');
				defines.push('UVM_VIDEO_OPENH264=1');
			} else sources.push('uvm_h264.c');
			defines.push('UVM_VIDEO_H264=1');
			requires.push('esp_mm');
		}
	}
	if (features.gui) {
		defines.push('UVM_WITH_GUI', 'UVM_LVGL_FIRMWARE_WIDGETS', 'LV_CONF_INCLUDE_SIMPLE', 'LV_KCONFIG_IGNORE');
		cargoFeatures.push('gui');
	}
	const network = features.network ? firmwareNetworkSelection(features, nativeImports) : { tcp: false, httpServer: false, tlsServer: false, httpsServer: false };
	if (features.network) {
		sources.push('uvm_network.c');
		requires.push('esp_wifi', 'esp_netif', 'esp_event', 'nvs_flash', 'lwip');
	}
	if (nativeImports.some(binding => binding.name === ACCESS_POINT)) defines.push('UVM_WITH_ACCESS_POINT');
	if (network.tcp) defines.push('UVM_WITH_TCP');
	// Request header blocks, async request ownership and the IDF HTTP server
	// exist only for linked server operations; clients use TCP/TLS streams.
	if (network.httpServer) {
		sources.push('uvm_network_http.c', 'uvm_network_request.c');
		requires.push('esp_http_server', 'http_parser');
		defines.push('UVM_WITH_HTTP_SERVER');
	}
	if (features.networkApis?.includes('udp')) defines.push('UVM_WITH_UDP');
	if (features.filesystem) {
		sources.push('uvm_filesystem.c');
		requires.push('fatfs');
		for (const driver of features.filesystemDrivers ?? []) {
			if (!['flash', 'sdmmc', 'sdspi'].includes(driver)) throw new Error(`Unsupported ESP32 filesystem backend: ${driver}`);
			defines.push(`UVM_FS_${driver.toUpperCase()}`);
		}
	}
	if (features.networkApis?.includes('tls')) {
		// An HTTPS listener is the HTTP server group over TLS server sessions;
		// TLS clients link neither server sessions nor esp_https_server.
		requires.push('esp-tls', ...(network.httpsServer ? ['esp_https_server'] : []), 'mbedtls');
		defines.push('UVM_WITH_TLS', ...(network.tlsBundle ? ['UVM_WITH_TLS_BUNDLE'] : []),
			...(network.tlsServer ? ['UVM_WITH_TLS_SERVER'] : []), ...(network.httpsServer ? ['UVM_WITH_HTTPS_SERVER'] : []));
	}
	if (features.networkApis?.includes('ws')) {
		requires.push('mbedtls');
		defines.push('UVM_WITH_WEBSOCKET');
	}
	if (arduino) {
		sources.push('arduino_init.cpp');
		requires.push('arduino-esp32', 'esp_netif');
		defines.push('UVM_WITH_ARDUINO');
	}
	if (usbDfu) requires.push('tinyusb', 'usb');
	return { sources, requires: [...new Set(requires)], defines, cargoFeatures };
}
