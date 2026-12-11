// SilicTS selected transport regression. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { firmwareNetworkSelection } from '../tools/firmware-features.mjs';
import { validateFirmwareNetworkSelection } from '../tools/firmware-network-policy.mjs';

test('HTTP sockets remain available without the unused direct TCP SDK adapter', () => {
	const features = { network: true, networkApis: ['http', 'wifi', 'ws'] };
	const plan = firmwareNetworkSelection(features);
	assert.equal(plan.tcp, false);
	assert.equal(plan.httpServer, true);
	assert.deepEqual(validateFirmwareNetworkSelection(plan, features, '42000000 T lwip_connect\n42000010 T httpd_start'), plan);
	const tlsFeatures = { network: true, networkApis: ['tls', 'wifi'] };
	// lwIP's global tcp_connect and the local one inside esp-tls are not the adapter.
	assert.deepEqual(validateFirmwareNetworkSelection(firmwareNetworkSelection(tlsFeatures), tlsFeatures,
		'42000000 T tcp_connect\n4228f21c t tcp_connect\n42000010 T esp_tls_conn_new_async'), { version: 2, tcp: false, httpServer: false });
	for (const symbol of ['direct_tcp_listen', 'direct_tcp_connect.constprop.0', 'direct_tcp_operation.isra.0'])
		assert.throws(() => validateFirmwareNetworkSelection(plan, features, `42000000 t ${symbol}\n42000010 T httpd_start\n`), /unused direct TCP/);
	// Only symbols count: application bytes may contain an adapter diagnostic's text.
	assert.deepEqual(validateFirmwareNetworkSelection(plan, features, '42000010 T httpd_start\n'), plan);
	assert.throws(() => validateFirmwareNetworkSelection({ ...plan, tcp: true }, features, ''), /selection disagrees/);
	const tcp = { network: true, networkApis: ['tcp'] };
	assert.equal(validateFirmwareNetworkSelection(firmwareNetworkSelection(tcp), tcp, '').tcp, true);
});

test('firmware links the ESP-IDF HTTP server exactly when an HTTP server import is linked', () => {
	const client = { network: true, networkApis: ['net', 'tls', 'udp', 'wifi'] };
	const plan = firmwareNetworkSelection(client);
	assert.deepEqual(plan, { version: 2, tcp: false, httpServer: false });
	assert.deepEqual(validateFirmwareNetworkSelection(plan, client, '42000000 T esp_wifi_start\r\n42000010 T uvm_network_submit\r\n'), plan);
	// Any defined server symbol, global or local, means the server was linked.
	for (const symbol of ['T httpd_start', 't httpd_accept_conn', 'T httpd_ssl_start', 'T httpd_req_recv'])
		assert.throws(() => validateFirmwareNetworkSelection(plan, client, `42000000 T esp_wifi_start\r\n42001000 ${symbol}\r\n`), /linked the ESP-IDF HTTP server/);
	// Similar names from other components are not the server.
	assert.deepEqual(validateFirmwareNetworkSelection(plan, client, '42000000 T http_parser_execute\n42000010 T esp_http_client_init\n'), plan);
	// A project native library may link the IDF server for its own use.
	assert.deepEqual(validateFirmwareNetworkSelection(plan, client, '42001000 T httpd_start\n', { nativeLibraries: ['web-ui'] }), plan);
	// The selection itself must match the package: a server import selects it.
	assert.throws(() => validateFirmwareNetworkSelection({ ...plan, httpServer: true }, client, '42001000 T httpd_start\n'), /selection disagrees/);
	const listen = [{ name: 'silicts.tls.httpListen' }], https = firmwareNetworkSelection(client, listen);
	assert.equal(https.httpServer, true);
	assert.throws(() => validateFirmwareNetworkSelection(plan, client, '', { nativeImports: listen }), /selection disagrees/);
	assert.deepEqual(validateFirmwareNetworkSelection(https, client, '42001000 T httpd_ssl_start\n42001010 T httpd_start\n', { nativeImports: listen }), https);
	assert.throws(() => validateFirmwareNetworkSelection(https, client, '42001000 T httpd_ssl_start\n', { nativeImports: listen }), /missing its selected HTTP server/);
});

test('version 1 network selections from earlier builds remain valid with their linked server', () => {
	const features = { network: true, networkApis: ['tls', 'wifi'] };
	const legacy = { version: 1, tcp: false };
	assert.deepEqual(validateFirmwareNetworkSelection(legacy, features, '42001000 T httpd_start\n'), legacy);
	assert.throws(() => validateFirmwareNetworkSelection({ ...legacy, tcp: true }, features, ''), /selection disagrees/);
	assert.throws(() => validateFirmwareNetworkSelection({ ...legacy, httpServer: false }, features, ''), /selection disagrees/);
	assert.throws(() => validateFirmwareNetworkSelection({ version: 3, tcp: false, httpServer: false }, features, ''), /selection disagrees/);
});
