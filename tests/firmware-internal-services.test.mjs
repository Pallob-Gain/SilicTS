// SilicTS firmware service memory selection.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { firmwareBoard } from '../tools/firmware-boards.mjs';
import { firmwareMemoryOverlay, validateFirmwareMemoryConfig, validateFirmwareProtocolConfig } from '../tools/firmware-config.mjs';

const internal = firmwareBoard('esp32s3'), external = firmwareBoard('ES3C28P');
function settings(name, board) {
	const overlay = firmwareMemoryOverlay('sdkconfig.' + name + '.defaults', board);
	const text = readFileSync(new URL('../platforms/esp-idf/' + overlay, import.meta.url), 'utf8');
	return Object.fromEntries([...text.matchAll(/^CONFIG_(\w+)=(\S+)/gm)].map(([, key, value]) =>
		[key, value === 'y' || value === 'n' ? value === 'y' : Number(value)]));
}

test('internal-only services use the chip heap and retain stack protection and filesystem settings', () => {
	for (const name of ['network', 'threading', 'tls', 'tls-server', 'filesystem']) {
		const file = 'sdkconfig.' + name + '.defaults';
		assert.equal(firmwareMemoryOverlay(file, external), file);
	}
	for (const board of [internal, firmwareBoard('esp32c3'), firmwareBoard('esp32')]) {
		assert.deepEqual(settings('network', board), { LWIP_MAX_SOCKETS: settings('network', external).LWIP_MAX_SOCKETS });
		assert.deepEqual(settings('threading', board), {
			FREERTOS_CHECK_STACKOVERFLOW_CANARY: true, FREERTOS_WATCHPOINT_END_OF_STACK: true,
		});
		assert.deepEqual(settings('filesystem', board), settings('filesystem', external));
	}
});

test('TLS changes only the allocator, including when a listener is linked', () => {
	const features = { network: true, networkApis: ['tls'] };
	const local = settings('tls', internal), psram = settings('tls', external);
	assert.deepEqual(local, { ...psram, MBEDTLS_INTERNAL_MEM_ALLOC: true, MBEDTLS_EXTERNAL_MEM_ALLOC: false });
	for (const tlsServer of [false, true]) {
		const roles = { LWIP_IPV6: false, MBEDTLS_TLS_CLIENT: true, MBEDTLS_TLS_SERVER: tlsServer };
		const check = (board, config) => validateFirmwareProtocolConfig({ ...config, ...roles }, features, { tlsServer }, board);
		check(internal, local);
		check(external, psram);
		assert.throws(() => check(internal, psram), /internal RAM allocation/);
		assert.throws(() => check(external, local), /PSRAM allocation/);
		assert.throws(() => check(internal, { ...local, MBEDTLS_EXTERNAL_MEM_ALLOC: true }), /internal RAM allocation/);
		assert.throws(() => check(internal, { ...local, MBEDTLS_HAVE_TIME_DATE: false }), /certificate-date/);
	}
	assert.throws(() => validateFirmwareMemoryConfig({ IDF_TARGET: internal.chip, MBEDTLS_EXTERNAL_MEM_ALLOC: true }, internal), /internal RAM/);
});
