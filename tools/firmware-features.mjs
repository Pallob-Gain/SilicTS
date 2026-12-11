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

// All platform sources/dependencies added to the generated IDF component live
// here. Native-library recipe sources remain independent and are appended by
// the builder, including direct display libraries that do not need LVGL.
export function firmwareComponents(features, { arduino = false, usbDfu = false, nativeLibraries = [], nativeImports = [], valueOperations = [], languageFeatures = [], project, policies = [], audioDecoders, videoDecoder } = {}) {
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
	if (!Array.isArray(valueOperations) || valueOperations.some((operation, index) => !Number.isInteger(operation)
		|| operation < 0 || operation > 65535 || (index > 0 && valueOperations[index - 1] >= operation)))
		throw new Error('Invalid firmware value operation selection');
	if (!Array.isArray(languageFeatures) || languageFeatures.some((feature, index) => !['bigint', 'regexp', 'packed-records', 'iterator-protocols', 'generators'].includes(feature)
		|| languageFeatures.indexOf(feature) !== index)) throw new Error('Invalid firmware language feature selection');
	if (languageFeatures.includes('bigint') || valueOperations.some(operation => operation >= 134 && operation <= 138)) cargoFeatures.push('bigint');
	if (languageFeatures.includes('regexp') || valueOperations.some(operation => operation >= 192 && operation <= 199)) cargoFeatures.push('regexp');
	if (valueOperations.includes(139)) cargoFeatures.push('numeric-updates');
	if (valueOperations.some(operation => operation >= 200 && operation <= 207)) cargoFeatures.push('regexp-strings');
	if (languageFeatures.includes('packed-records') || valueOperations.includes(208)) cargoFeatures.push('packed-records');
	if (languageFeatures.includes('iterator-protocols') || valueOperations.some(operation => operation >= 220 && operation <= 229)) cargoFeatures.push('iterator-protocols');
	if (languageFeatures.includes('generators')) cargoFeatures.push('generators');
	const looseCoercion = valueOperations.includes(131) || valueOperations.includes(133);
	if (valueOperations.includes(130) || looseCoercion) cargoFeatures.push('loose-equality');
	if (looseCoercion) cargoFeatures.push('loose-coercion');
	// Typed native metadata: async device replies and synchronous resource info.
	if (features.audio || features.network || features.filesystem || nativeImports.some(binding => binding.name === 'uvm.resource.info')) cargoFeatures.push('native-data');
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
