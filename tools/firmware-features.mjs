// SilicTS firmware dependency selection. Project license not yet selected.
// Consume verified package metadata, preserving implicit touch in older packages.
import { firmwareLegacyTouch } from './firmware-boards.mjs';
import { resolveHardwareBoard, usesOnboardDisplay } from '../hardware/catalog.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nativeDriver } from '../hardware/drivers.mjs';
import { validateAudioDecoderSelection } from './firmware-audio-decoders.mjs';
import { validateVideoDecoderSelection } from './firmware-video.mjs';
const platformSources = fileURLToPath(new URL('../platforms/esp32s3/main/', import.meta.url));

export function firmwareDriverPackages(features, { project, policies = [] } = {}) {
	return ['display', 'touch', 'audio'].flatMap(kind => {
		const id = features[kind + 'Driver'];
		if (!(kind === 'audio' ? features.audio : features.gui) || id == null) return [];
		const selected = nativeDriver(kind, id, { project });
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
	if (testMode) features.push('test-mode');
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
		touchDriver: hardware?.display ? (hardware.touch ?? firmwareLegacyTouch(hardware))?.driver ?? null : null,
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
	const legacyKeys = ['gui', 'network', 'networkApis'];
	const filesystemKeys = [...legacyKeys, 'filesystem', 'filesystemDrivers'];
	const driverKeys = [...filesystemKeys, 'displayDriver', 'touchDriver'];
	const peripheralKeys = [...driverKeys, 'peripheralDrivers'];
	const threadKeys = [...peripheralKeys, 'threading'];
	const keys = features && typeof features === 'object' ? Object.keys(features) : [];
	const schema = keys.length === 3 ? legacyKeys : keys.length === 5 ? filesystemKeys : keys.length === 7 ? driverKeys : keys.length === 8 ? peripheralKeys : keys.length === 9 ? threadKeys : Object.keys(expected);
	if (!features || typeof features !== 'object' || Array.isArray(features)
		|| keys.length !== schema.length || schema.some(key => !Object.hasOwn(features, key))
		|| features.gui !== expected.gui || features.network !== expected.network
		|| JSON.stringify(features.networkApis) !== JSON.stringify(expected.networkApis)
		|| (features.filesystem ?? false) !== expected.filesystem
		|| JSON.stringify(features.filesystemDrivers ?? []) !== JSON.stringify(expected.filesystemDrivers)
		|| (keys.length >= 7 && (features.displayDriver !== expected.displayDriver || features.touchDriver !== expected.touchDriver))
		|| (keys.length >= 8 && JSON.stringify(features.peripheralDrivers) !== JSON.stringify(expected.peripheralDrivers))
		|| (features.threading ?? false) !== expected.threading
		|| (features.audio ?? false) !== expected.audio || (features.audioDriver ?? null) !== expected.audioDriver) {
		throw new Error('Firmware features disagree with the verified package');
	}
	return expected;
}

// Versioned native network pruning policy; retained separately from the legacy
// feature schema so previously built firmware manifests remain uploadable.
// Version 2 adds `httpServer`: linked HTTP server operations (`http`), WebSocket
// upgrades of their requests (`ws`) or an HTTPS listener (`tls.httpListen`)
// select the esp_http_server group. TLS streams alone do not. Version 1
// manifests predate the choice; their firmware always linked the server.
export function firmwareNetworkSelection(features, nativeImports = []) {
	const apis = features.networkApis ?? [];
	return {
		version: 2,
		tcp: apis.includes('tcp'),
		httpServer: apis.includes('http') || apis.includes('ws')
			|| nativeImports.some(binding => binding.name === 'silicts.tls.httpListen'),
	};
}

// Protocol sdkconfig overlays (platforms/esp32s3), merged in this order after
// sdkconfig.network.defaults. HTTP server limits configure esp_http_server and
// the HTTPS overlay esp_https_server; neither component exists in the minimal
// IDF build unless the HTTP server group is selected.
export function firmwareNetworkSdkconfigOverlays(features, nativeImports = []) {
	if (!features.network) return [];
	const apis = features.networkApis, { httpServer } = firmwareNetworkSelection(features, nativeImports);
	return [
		...(httpServer ? ['sdkconfig.http-server.defaults'] : []),
		...(apis.includes('tls') ? ['sdkconfig.tls.defaults'] : []),
		...(apis.includes('tls') && httpServer ? ['sdkconfig.https-server.defaults'] : []),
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

// Mirror the host's closed data-operation set. The verified host is also
// responsible for proving the representation of each stored operand.
function acyclicDataOperation(op) {
	return op <= 16 || op === 18 || op === 19 || op === 21 || op === 23 || op === 25 ||
		op >= 32 && op <= 44 || op === 47 || op === 48 || op >= 64 && op <= 79 ||
		op >= 96 && op <= 115 || op === 128 || op === 129 || op === 132 ||
		op >= 160 && op <= 179 || op >= 208 && op <= 217;
}

// Host proof covers every retained instruction, including cold branches,
// implicit rest arrays, callback tables and the actual resolved import variants.
// Its absence is never evidence. ABI 9 is verified against the packaged UVM38
// before this policy is consulted, and VM builds have no lowering metadata.
export function firmwareCycleCollector(lowering, description, nativeLibraries) {
	const proof = description?.collectorProof, hardware = description?.application;
	const data = proof?.kind === 'acyclic-data-v1';
	if (lowering?.aotAbiVersion !== 9 || lowering.legacyLowering !== false ||
		(!data && proof?.kind !== 'acyclic-v1') || !Array.isArray(nativeLibraries) || nativeLibraries.length ||
		!Array.isArray(description.nativeImports) || description.nativeImports.length !== proof.nativeImportCount ||
		!validSelectors(description.valueOperations) || description.valueOperations.some(op => data
			? !acyclicDataOperation(op)
			: !(op === 6 || op === 7 || op >= 32 && op <= 44 || op >= 96 && op <= 115 || op >= 211 && op <= 213)) ||
		!Array.isArray(description.languageFeatures) ||
		description.languageFeatures.some(feature => feature !== 'packed-records' && feature !== 'rooted-fields' && feature !== 'wide-records' &&
			!(data && ['json-decode', 'json-projection', 'json-base64', 'json-record'].includes(feature))) ||
		!description.languageFeatures.includes('json-decode') &&
			(description.languageFeatures.some(feature => feature.startsWith('json-')) ||
				description.valueOperations.some(op => op === 209 || op === 210)) ||
		description.languageFeatures.some(f => f === 'wide-records' || f === 'rooted-fields') && !description.languageFeatures.includes('packed-records') ||
		!Array.isArray(description.widgets) || description.widgets.length ||
		!hardware || hardware.display || hardware.touch || hardware.audio ||
		hardware.interrupts?.length || hardware.peripherals?.length ||
		hardware.uarts?.some(uart => uart.onReadable != null || uart.onData != null)) return 'retained';
	return 'omitted-acyclic-v1';
}

// Use the freshly verified package, never the manifest as evidence of safety.
export function validateFirmwareCycleCollector(manifest, description, symbols) {
	const expected = firmwareCycleCollector(manifest.mode === 'aot' ? manifest : undefined, description, manifest.nativeLibraries);
	if (manifest.cycleCollector !== expected) throw new Error('Firmware cycle collector policy disagrees with the verified package');
	if (expected === 'omitted-acyclic-v1' && (typeof symbols !== 'string' ||
		/^\s*[0-9a-fA-F]+\s+[TtWw]\s+.*\buvm_runtime::(?:gc::(?:Graph|Node|Record)\b|(?:NativeState|Runtime)>?::collect_cycles(?:_if_needed|_when_due)?\b)/m.test(symbols)))
		throw new Error('Acyclic fixed firmware must omit cycle collector symbols');
}

// The application I/O vtable is separate from buses and pins used inside a
// native display, touch or audio driver. Only the verified fixed image has a
// closed set of imports. Unknown metadata and external libraries keep all I/O.
export function firmwareIoSelection(lowering, description, nativeLibraries) {
	const hardware = description?.application, imports = description?.nativeImports;
	if (lowering?.aotAbiVersion !== 9 || lowering.legacyLowering !== false ||
		!Array.isArray(nativeLibraries) || nativeLibraries.length ||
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

// A checked UVM38 description covers every code body, even callbacks
// retained only through a native registration. Await and adoption jobs
// still run when timer and explicit reaction producers are absent.
export function firmwareOwnerJobs(lowering, description) {
	const jobs = description?.ownerJobs;
	if (lowering?.aotAbiVersion !== 9 || lowering.legacyLowering !== false ||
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
	const io = firmwareIoSelection(manifest.mode === 'aot' ? manifest : undefined, description, manifest.nativeLibraries);
	const keep = firmwareEntryScratch(io, description);
	if (manifest.entryScratch !== keep) throw new Error('Callback storage selection disagrees with the verified package');
	if (!keep && (typeof symbols !== 'string' ||
		/^\s*[0-9a-fA-F]+\s+[TtWw]\s+.*\buvm_runtime::execution::(?:EntryScratch|EntryBuffers)\b/m.test(symbols)))
		throw new Error('Unused synchronous callback storage linked into fixed firmware');
}

// Keep the aggregate Cargo feature for images using none of a family. A
// single retained operation must not pull in every sibling dispatch arm.
function exclusions(operations, aggregate, groups) {
	const absent = groups.filter(([, ...selectors]) => !selectors.some(op => operations.includes(op)));
	return absent.length === groups.length ? [aggregate] : absent.map(([name]) => 'fixed-no-' + name);
}

// readAotLowering verifies ABI 9 against the exact fixed UVM38 package. Its
// description covers every function, including callbacks and cold branches.
// Only explicit VALUE_OPs use these descriptor, class and private-slot paths.
// Missing metadata, VM builds and legacy lowering retain the full dispatcher.
export function firmwareFixedObjectFeatures(lowering, valueOperations) {
	if (lowering?.aotAbiVersion !== 9 || lowering.legacyLowering !== false || !validSelectors(valueOperations)) return [];
	return exclusions(valueOperations, 'fixed-data-properties', [
		['accessor-definition', 20], ['prototype-get', 21], ['prototype-set', 22], ['prototype-test', 23],
		['property-define', 24], ['property-delete', 25], ['class-ops', 26, 27, 28], ['class-id', 218],
		['private-slots', 30, 31, 45, 46], ['object-create', 132],
	]);
}

// All platform sources/dependencies added to the generated IDF component live
// here. Native-library recipe sources remain independent and are appended by
// the builder, including direct display libraries that do not need LVGL.
// Restrict only the verified fixed dispatcher. Iterator builtins may enter
// selectors 173/174 implicitly even without an explicit collection opcode.
export function firmwareFixedValueFeatures(lowering, operations, languageFeatures) {
	if (lowering?.aotAbiVersion !== 9 || lowering.legacyLowering !== false ||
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
	if (!uses(6, 9)) disabled.push('fixed-no-array-ends');
	if (!uses(10, 16)) disabled.push('fixed-no-array-transforms');
	disabled.push(...exclusions(operations, 'fixed-no-property-reflection', [
		['property-has', 3], ['property-keys', 4], ['property-assign', 17], ['property-has-own', 48],
	]));
	if (!operations.includes(44)) disabled.push('fixed-no-pow');
	if (!uses(64, 79)) disabled.push('fixed-no-string-methods');
	if (!uses(96, 115)) disabled.push('fixed-no-math');
	if (!uses(160, 179) && !uses(214, 217) && !uses(220, 229) && !languageFeatures.includes('iterator-protocols'))
		disabled.push('fixed-no-collections');
	return disabled;
}

// Only check definitions with no remaining callers. Object.hasOwn uses has
// for arrays, Object.assign and JSON.stringify enumerate keys, and array
// transforms include join, which shares the recursive String conversion.
export function validateFirmwareFixedValueSymbols(manifest, description, symbols) {
	const ops = description.valueOperations;
	if (manifest.mode !== 'aot' || manifest.aotAbiVersion !== 9 || manifest.legacyLowering !== false ||
		!validSelectors(ops) || !Array.isArray(description.languageFeatures)) return;
	if (typeof symbols !== 'string') throw new Error('Invalid firmware value symbols');
	const unused = new Set();
	if (!ops.includes(48)) {
		unused.add('has_own');
		if (!ops.includes(3)) unused.add('has');
	}
	if (![4, 17, 128].some(op => ops.includes(op))) unused.add('keys');
	if (!ops.includes(36) && !ops.some(op => op >= 10 && op <= 16)) {
		unused.add('join');
		unused.add('to_string');
	}
	const definitions = /^\s*[0-9a-fA-F]+\s+[TtWw]\s+uvm_runtime::values::(\w+)(?:::h[\da-f]+)?\s*$/gm;
	for (const [, name] of symbols.matchAll(definitions))
		if (unused.has(name)) throw new Error('Unused fixed value helper linked into firmware: ' + name);
}

// Scalar, handle and buffer replies need no owned metadata tree. The proof
// comes from resolved signatures in the verified package. Older emitters and
// non-fixed builds keep the earlier whole-subsystem selection.
function firmwareNativeData(features, nativeImports, lowering, proof) {
	if (nativeImports.some(binding => binding.name === 'uvm.resource.info')) return true;
	if (lowering?.aotAbiVersion === 9 && lowering.legacyLowering === false &&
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

export function firmwareComponents(features, { arduino = false, usbDfu = false, nativeLibraries = [], nativeImports = [], lowering, nativeDataProof, valueOperations = [], languageFeatures = [], project, policies = [], audioDecoders, videoDecoder } = {}) {
	// The execution owner sleeps until woken: console, UART and GPIO interrupts,
	// display transfers, touch, native completions and worker threads all wake it.
	const sources = ['uvm_platform.c', 'uvm_peripherals.c', 'uvm_watchdog.c', 'uvm_console.c', 'uvm_usb_dfu.c', 'uvm_owner.c'];
	// Both supported boards require PSRAM even for headless applications. Without
	// this component, IDF silently drops the SPIRAM settings from sdkconfig.
	const requires = ['esp_driver_gpio', 'esp_driver_i2c', 'esp_driver_spi', 'esp_driver_uart', 'esp_driver_usb_serial_jtag', 'esp_partition', 'esp_psram', 'esp_timer', 'pthread', 'vfs'];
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
	if (valueOperations.includes(212) || valueOperations.includes(213)) cargoFeatures.push('number-lists');
	if (languageFeatures.includes('iterator-protocols') || valueOperations.some(operation => operation >= 220 && operation <= 229)) cargoFeatures.push('iterator-protocols');
	if (languageFeatures.includes('generators')) cargoFeatures.push('generators');
	const looseCoercion = valueOperations.includes(131) || valueOperations.includes(133);
	if (valueOperations.includes(130) || looseCoercion) cargoFeatures.push('loose-equality');
	if (looseCoercion) cargoFeatures.push('loose-coercion');
	// Typed native metadata: async device replies and synchronous resource info.
	if (firmwareNativeData(features, nativeImports, lowering, nativeDataProof)) cargoFeatures.push('native-data');
	// SSR does not require a network or display. Select its native snapshot engine
	// from verified reachable imports without changing older manifest schemas.
	if (nativeImports.some(binding => binding.name === 'silicts.ssr.snapshot')) cargoFeatures.push('ssr');
	if (features.threading) {
		sources.push('uvm_thread.c');
		defines.push('UVM_WITH_THREADING');
		cargoFeatures.push('threading');
	}
	if (features.gui || features.audio) {
		for (const { driver, native } of firmwareDriverPackages(features, { project, policies })) {
			for (const file of native.sources) {
				const source = path.resolve(driver.baseDirectory, file);
				sources.push(path.dirname(source) === path.resolve(platformSources) ? path.basename(source) : source);
			}
			requires.push(...native.requires);
			defines.push(...native.defines);
		}
	}
	if (features.audio) { sources.push('uvm_audio.c'); defines.push('UVM_WITH_AUDIO'); }
	if (audioDecoders) {
		const { codecs } = validateAudioDecoderSelection(audioDecoders);
		if (codecs.length && !features.audio) throw new Error('Audio decoders require selected audio hardware');
		if (codecs.length) {
			sources.push('uvm_audio_decode.c');
			defines.push('UVM_AUDIO_DECODE=1', ...codecs.map(codec => `UVM_AUDIO_${codec.toUpperCase()}=1`));
		}
	}
	if (videoDecoder && validateVideoDecoderSelection(videoDecoder).jpeg) {
		if (!features.gui) throw new Error('Native JPEG presentation requires a display');
		sources.push('uvm_video.c');
		defines.push('UVM_WITH_VIDEO=1');
	}
	if (features.gui) {
		defines.push('UVM_WITH_GUI', 'UVM_LVGL_FIRMWARE_WIDGETS', 'LV_CONF_INCLUDE_SIMPLE', 'LV_KCONFIG_IGNORE');
		cargoFeatures.push('gui');
	}
	const network = features.network ? firmwareNetworkSelection(features, nativeImports) : { tcp: false, httpServer: false };
	if (features.network) {
		sources.push('uvm_network.c');
		requires.push('esp_wifi', 'esp_netif', 'esp_event', 'nvs_flash', 'lwip');
	}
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
		// An HTTPS listener is the HTTP server group over TLS sessions.
		requires.push('esp-tls', ...(network.httpServer ? ['esp_https_server'] : []), 'mbedtls');
		defines.push('UVM_WITH_TLS');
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
