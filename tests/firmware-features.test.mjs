// SilicTS firmware capability selection. Project license not yet selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { firmwareFeatures, firmwareComponents, validateFirmwareFeatures, firmwareNetworkSelection, firmwareNetworkSdkconfigOverlays, firmwareDriverPackages, firmwareTouchProfileSources } from '../tools/firmware-features.mjs';
import { validateFirmwareMemoryConfig, validateFirmwareProtocolConfig } from '../tools/firmware-config.mjs';
import { firmwareBoard } from '../tools/firmware-boards.mjs';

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
		HTTPD_WS_SUPPORT: true };
	const protocols = { networkApis: ['tls', 'udp', 'ws'] };
	assert.doesNotThrow(() => validateFirmwareProtocolConfig(valid, protocols));
	assert.doesNotThrow(() => validateFirmwareProtocolConfig({}, { networkApis: ['http'] }));
	for (const key of Object.keys(valid)) {
		assert.throws(() => validateFirmwareProtocolConfig({ ...valid, [key]: undefined }, protocols), /Generated (TLS|UDP|WebSocket) configuration/);
	}
	// The HTTP server overlay is required only when the selection links the server.
	const server = { HTTPD_MAX_REQ_HDR_LEN: 4096, HTTPD_MAX_URI_LEN: 1024, HTTPD_QUEUE_WORK_BLOCKING: false };
	const http = { networkApis: ['http'] }, selected = { version: 2, tcp: false, httpServer: true };
	assert.doesNotThrow(() => validateFirmwareProtocolConfig(server, http, selected));
	for (const changed of [{ HTTPD_MAX_REQ_HDR_LEN: 512 }, { HTTPD_MAX_URI_LEN: undefined }, { HTTPD_QUEUE_WORK_BLOCKING: true }])
		assert.throws(() => validateFirmwareProtocolConfig({ ...server, ...changed }, http, selected), /Generated HTTP server configuration/);
	assert.doesNotThrow(() => validateFirmwareProtocolConfig({}, { networkApis: ['tcp', 'wifi'] }, { version: 2, tcp: true, httpServer: false }));
	// Version 1 selections predate the overlay; their builds are not rechecked.
	assert.doesNotThrow(() => validateFirmwareProtocolConfig({}, http, { version: 1, tcp: false }));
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

test('only legacy packages with complete onboard display wiring inherit board touch', () => {
	const board = firmwareBoard('hosyond-esp32s3-2.8cap');
	const application = { target: board.id, buses: [structuredClone(board.defaultDisplay.bus)],
		display: { driver: board.defaultDisplay.driver, connection: { ...board.defaultDisplay.connection, bus: 0 } } };
	assert.equal(firmwareFeatures({ application }).touchDriver, 'ft6336g');
	assert.equal(firmwareFeatures({ application: { ...application, touch: null } }).touchDriver, null);
	assert.equal(firmwareFeatures({ application: { ...application, display: null } }).touchDriver, null);
	const rewired = structuredClone(application);
	rewired.buses[0].pins.miso = null;
	assert.equal(firmwareFeatures({ application: rewired }).touchDriver, null);
	rewired.buses = application.buses;
	rewired.display.connection.dc = 14;
	assert.equal(firmwareFeatures({ application: rewired }).touchDriver, null);
});

test('linked network bindings select the network group independently of GUI', () => {
	for (const name of ['wifi', 'net', 'tcp', 'http', 'udp', 'tls', 'ws']) {
		const features = firmwareFeatures({ nativeImports: [{ name: `silicts.${name}.operation` }] });
		assert.deepEqual(features, { gui: false, displayDriver: null, touchDriver: null, network: true, networkApis: [name], filesystem: false, filesystemDrivers: [], peripheralDrivers: [], threading: false, audio: false, audioDriver: null });
		const component = firmwareComponents(features);
		assert.ok(component.sources.includes('uvm_network.c'));
		// HTTP server operations and WebSocket upgrades of their requests link the server.
		const server = name === 'http' || name === 'ws';
		assert.deepEqual(firmwareNetworkSelection(features), { version: 2, tcp: name === 'tcp', httpServer: server });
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
	// An HTTPS listener is the HTTP server over TLS, even before any request
	// operation is linked.
	const listenImports = [{ name: 'silicts.tls.httpListen' }];
	const https = firmwareComponents(firmwareFeatures({ nativeImports: listenImports }), { nativeImports: listenImports });
	assert.ok(https.requires.includes('esp_https_server'));
	assert.ok(https.requires.includes('esp_http_server'));
	assert.ok(https.defines.includes('UVM_WITH_HTTP_SERVER'));
	assert.deepEqual(firmwareNetworkSelection(firmwareFeatures({ nativeImports: listenImports }), listenImports), { version: 2, tcp: false, httpServer: true });
	const websocket = component('http', 'ws');
	assert.ok(websocket.requires.includes('mbedtls'));
	assert.ok(websocket.defines.includes('UVM_WITH_WEBSOCKET'));
	assert.ok(websocket.defines.includes('UVM_WITH_HTTP_SERVER'));
	assert.equal(websocket.requires.includes('esp_https_server'), false);
	const wss = component('tls', 'ws');
	assert.ok(wss.defines.includes('UVM_WITH_TLS'));
	assert.ok(wss.defines.includes('UVM_WITH_WEBSOCKET'));
	assert.ok(wss.requires.includes('esp_https_server'));
	assert.equal(new Set(wss.requires).size, wss.requires.length);
});

test('protocol sdkconfig overlays follow the selected groups, with server limits only for the HTTP server', () => {
	const overlays = (...names) => firmwareNetworkSdkconfigOverlays(firmwareFeatures({ nativeImports: names.map(name => ({ name: `silicts.${name}.operation` })) }));
	assert.deepEqual(overlays(), []);
	assert.deepEqual(overlays('wifi', 'net', 'tcp'), []);
	assert.deepEqual(overlays('wifi', 'net', 'tls', 'udp'), ['sdkconfig.tls.defaults', 'sdkconfig.udp.defaults']);
	assert.deepEqual(overlays('http', 'wifi'), ['sdkconfig.http-server.defaults']);
	assert.deepEqual(overlays('http', 'ws'), ['sdkconfig.http-server.defaults', 'sdkconfig.websocket.defaults']);
	assert.deepEqual(overlays('http', 'tls', 'ws'), ['sdkconfig.http-server.defaults', 'sdkconfig.tls.defaults', 'sdkconfig.https-server.defaults', 'sdkconfig.websocket.defaults']);
	const listenImports = [{ name: 'silicts.tls.httpListen' }];
	assert.deepEqual(firmwareNetworkSdkconfigOverlays(firmwareFeatures({ nativeImports: listenImports }), listenImports),
		['sdkconfig.http-server.defaults', 'sdkconfig.tls.defaults', 'sdkconfig.https-server.defaults']);
	const directory = new URL('../platforms/esp32s3/', import.meta.url);
	const settings = name => new Set([...readFileSync(new URL(name, directory), 'utf8').matchAll(/^CONFIG_([A-Z0-9_]+)=/gm)].map(match => match[1]));
	// Each overlay configures only components its group adds to the minimal build.
	assert.ok([...settings('sdkconfig.http-server.defaults')].every(key => key.startsWith('HTTPD_')));
	assert.deepEqual([...settings('sdkconfig.https-server.defaults')], ['ESP_HTTPS_SERVER_ENABLE']);
	for (const name of ['sdkconfig.network.defaults', 'sdkconfig.tls.defaults', 'sdkconfig.udp.defaults'])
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

test('legacy feature manifests remain valid while incomplete driver declarations are rejected', () => {
	const description = { application: { display: { driver: 'st7789' }, touch: null } };
	const expected = firmwareFeatures(description);
	const { audio, audioDriver, threading, peripheralDrivers, ...seven } = expected;
	const { displayDriver, touchDriver, ...five } = seven;
	const { filesystem, filesystemDrivers, ...three } = five;
	assert.deepEqual(validateFirmwareFeatures(seven, description), expected);
	assert.deepEqual(validateFirmwareFeatures(five, description), expected);
	assert.deepEqual(validateFirmwareFeatures(three, description), expected);
	for (const partial of [{ ...five, displayDriver }, { ...three, displayDriver, touchDriver },
		{ ...expected, displayDriver: undefined }, { ...expected, touchDriver: undefined }]) {
		assert.throws(() => validateFirmwareFeatures(partial, description), /disagree/);
	}
	const fsDescription = { ...description, nativeImports: [{ name: 'silicts.fs.readFile' }] };
	const { displayDriver: unusedDisplay, touchDriver: unusedTouch, peripheralDrivers: unusedPeripherals, threading: unusedThreads, audio: unusedAudio, audioDriver: unusedAudioDriver, ...oldFilesystem } = firmwareFeatures(fsDescription);
	assert.deepEqual(validateFirmwareFeatures(oldFilesystem, fsDescription), firmwareFeatures(fsDescription));
	assert.throws(() => validateFirmwareFeatures(three, fsDescription), /disagree/);
});


test('direct TCP and HTTP server selection follow imports independently', () => {
	const feature = names => firmwareFeatures({ nativeImports: names.map(name => ({ name: `silicts.${name}.operation` })) });
	for (const names of [[], ['wifi'], ['wifi', 'http', 'ws'], ['udp'], ['tls']]) {
		const selected = feature(names), component = firmwareComponents(selected);
		const server = names.includes('http');
		assert.deepEqual(firmwareNetworkSelection(selected), { version: 2, tcp: false, httpServer: server });
		assert.equal(component.defines.includes('UVM_WITH_TCP'), false);
		assert.equal(component.requires.includes('esp_http_server'), server);
		if (names.length) assert.ok(component.requires.includes('lwip'));
	}
	for (const names of [['tcp'], ['wifi', 'tcp'], ['wifi', 'http', 'ws', 'tcp']]) {
		const selected = feature(names), component = firmwareComponents(selected);
		const server = names.includes('http');
		assert.deepEqual(firmwareNetworkSelection(selected), { version: 2, tcp: true, httpServer: server });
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
