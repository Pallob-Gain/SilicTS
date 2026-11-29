// SilicTS firmware capability selection. Project license not yet selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { firmwareFeatures, firmwareComponents, validateFirmwareFeatures } from '../tools/firmware-features.mjs';
import { validateFirmwareMemoryConfig, validateFirmwareProtocolConfig } from '../tools/firmware-config.mjs';

test('resolved firmware configuration must preserve PSRAM even without display components', () => {
	const valid = { SPIRAM: true, SPIRAM_MODE_OCT: true, SPIRAM_USE_MALLOC: true };
	assert.doesNotThrow(() => validateFirmwareMemoryConfig(valid));
	for (const key of Object.keys(valid)) {
		for (const value of [false, undefined]) {
			assert.throws(() => validateFirmwareMemoryConfig({ ...valid, [key]: value }), /omitted board PSRAM/);
		}
	}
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
});

test('a board with a built-in display does not make a headless package link GUI', () => {
	const features = firmwareFeatures({ application: { target: 'hosyond-esp32s3-2.8cap', display: null }, nativeImports: [] });
	assert.deepEqual(features, { gui: false, network: false, networkApis: [], filesystem: false, filesystemDrivers: [] });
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
	assert.ok(component.sources.includes('uvm_touch_ft6336.c'));
	assert.ok(component.requires.includes('esp_lcd'));
	assert.equal(component.requires.includes('esp_wifi'), false);
});

test('linked network bindings select the network group independently of GUI', () => {
	for (const name of ['wifi', 'net', 'tcp', 'http', 'udp', 'tls', 'ws']) {
		const features = firmwareFeatures({ nativeImports: [{ name: `silicts.${name}.operation` }] });
		assert.deepEqual(features, { gui: false, network: true, networkApis: [name], filesystem: false, filesystemDrivers: [] });
		const component = firmwareComponents(features);
		assert.ok(component.sources.includes('uvm_network.c'));
		assert.ok(component.requires.includes('esp_http_server'));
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
	const secure = component('tls');
	assert.ok(secure.requires.includes('esp-tls'));
	assert.ok(secure.requires.includes('esp_https_server'));
	assert.ok(secure.defines.includes('UVM_WITH_TLS'));
	const websocket = component('http', 'ws');
	assert.ok(websocket.requires.includes('mbedtls'));
	assert.ok(websocket.defines.includes('UVM_WITH_WEBSOCKET'));
	assert.equal(websocket.requires.includes('esp_https_server'), false);
	const wss = component('tls', 'ws');
	assert.ok(wss.defines.includes('UVM_WITH_TLS'));
	assert.ok(wss.defines.includes('UVM_WITH_WEBSOCKET'));
	assert.equal(new Set(wss.requires).size, wss.requires.length);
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
		{ ...expected, extra: true }, null, [],
	]) assert.throws(() => validateFirmwareFeatures(declared, description), /disagree/);
	assert.throws(() => validateFirmwareFeatures(expected, { application: { display: null } }), /disagree/);
});
