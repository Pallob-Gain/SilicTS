// SilicTS selected transport regression. Project license not selected.
import test from 'node:test';
import { PLATFORM_NEEDS } from '../compiler/libraries.mjs';
import assert from 'node:assert/strict';
import { firmwareNetworkSelection } from '../tools/firmware-features.mjs';
import { validateFirmwareNetworkSelection } from '../tools/firmware-network-policy.mjs';

// Every version 3 image links lwIP's IPv4 input path.
const ip4 = '42000000 T ip4_input\n';
const accessPoint = '42000300 T hostap_init\n42000400 T dhcps_start\n';

test('HTTP sockets remain available without the unused direct TCP SDK adapter', () => {
	const features = { network: true, networkApis: ['http', 'wifi', 'ws'] };
	const plan = firmwareNetworkSelection(features);
	assert.equal(plan.tcp, false);
	assert.equal(plan.httpServer, true);
	assert.deepEqual(validateFirmwareNetworkSelection(plan, features, ip4 + '42000000 T lwip_connect\n42000010 T httpd_start'), plan);
	const tlsFeatures = { network: true, networkApis: ['tls', 'wifi'] };
	// lwIP's global tcp_connect and the local one inside esp-tls are not the adapter.
	assert.deepEqual(validateFirmwareNetworkSelection(firmwareNetworkSelection(tlsFeatures), tlsFeatures,
		ip4 + '42000000 T tcp_connect\n4228f21c t tcp_connect\n42000010 T esp_tls_conn_new_async'), { version: 4, tcp: false, httpServer: false, tlsServer: false, httpsServer: false, ipv6: false, ipv6NeededBy: [], softAp: false, softApNeededBy: [] });
	for (const symbol of ['direct_tcp_listen', 'direct_tcp_connect.constprop.0', 'direct_tcp_operation.isra.0'])
		assert.throws(() => validateFirmwareNetworkSelection(plan, features, `42000000 t ${symbol}\n42000010 T httpd_start\n`), /unused direct TCP/);
	// Only symbols count: application bytes may contain an adapter diagnostic's text.
	assert.deepEqual(validateFirmwareNetworkSelection(plan, features, ip4 + '42000010 T httpd_start\n'), plan);
	assert.throws(() => validateFirmwareNetworkSelection({ ...plan, tcp: true }, features, ''), /selection disagrees/);
	const tcp = { network: true, networkApis: ['tcp'] };
	assert.equal(validateFirmwareNetworkSelection(firmwareNetworkSelection(tcp), tcp, ip4).tcp, true);
});

test('firmware links the ESP-IDF HTTP server exactly when an HTTP server import is linked', () => {
	const client = { network: true, networkApis: ['net', 'tls', 'udp', 'wifi'] };
	const plan = firmwareNetworkSelection(client);
	assert.deepEqual(plan, { version: 4, tcp: false, httpServer: false, tlsServer: false, httpsServer: false, ipv6: false, ipv6NeededBy: [], softAp: false, softApNeededBy: [] });
	assert.deepEqual(validateFirmwareNetworkSelection(plan, client, '42000000 T ip4_input\r\n42000000 T esp_wifi_start\r\n42000010 T uvm_network_submit\r\n'), plan);
	// Any defined server symbol, global or local, means the server was linked.
	for (const symbol of ['T httpd_start', 't httpd_accept_conn', 'T httpd_ssl_start', 'T httpd_req_recv'])
		assert.throws(() => validateFirmwareNetworkSelection(plan, client, `42000000 T esp_wifi_start\r\n42001000 ${symbol}\r\n`), /linked the ESP-IDF HTTP server/);
	// Similar names from other components are not the server.
	assert.deepEqual(validateFirmwareNetworkSelection(plan, client, ip4 + '42000000 T http_parser_execute\n42000010 T esp_http_client_init\n'), plan);
	// A project native library may link the IDF server for its own use.
	assert.deepEqual(validateFirmwareNetworkSelection(plan, client, ip4 + '42001000 T httpd_start\n', { nativeLibraries: ['web-ui'] }), plan);
	// The selection itself must match the package: a server import selects it.
	assert.throws(() => validateFirmwareNetworkSelection({ ...plan, httpServer: true }, client, '42001000 T httpd_start\n'), /selection disagrees/);
	const listen = [{ name: 'silicts.tls.httpListen' }], https = firmwareNetworkSelection(client, listen);
	assert.equal(https.httpServer, true);
	assert.throws(() => validateFirmwareNetworkSelection(plan, client, '', { nativeImports: listen }), /selection disagrees/);
	const server = '42001020 T mbedtls_ssl_handshake_server_step\n';
	assert.deepEqual(validateFirmwareNetworkSelection(https, client, ip4 + server + '42001000 T httpd_ssl_start\n42001010 T httpd_start\n', { nativeImports: listen }), https);
	assert.throws(() => validateFirmwareNetworkSelection(https, client, ip4 + server + '42001000 T httpd_ssl_start\n', { nativeImports: listen }), /missing its selected HTTP server/);
});

test('selections link the TLS server role, HTTPS listener and IPv6 exactly as selected', () => {
	const client = { network: true, networkApis: ['tls', 'udp', 'wifi'] };
	const plan = firmwareNetworkSelection(client);
	const server = '42001020 T mbedtls_ssl_handshake_server_step\n';
	// Client-only TLS: no mbedTLS server handshake, no IPv6, a byte-coded event queue.
	const sized = '3fca4cf0 00000010 b wifi_events\n';
	assert.deepEqual(validateFirmwareNetworkSelection(plan, client, ip4, { sizedSymbols: sized }), plan);
	assert.throws(() => validateFirmwareNetworkSelection(plan, client, ip4 + server), /Client-only TLS firmware linked the mbedTLS server handshake/);
	assert.deepEqual(validateFirmwareNetworkSelection(plan, client, ip4 + server, { nativeLibraries: ['tls-tool'] }), plan);
	for (const symbol of ['ip6_input', 'nd6_tmr'])
		assert.throws(() => validateFirmwareNetworkSelection(plan, client, `${ip4}42000100 T ${symbol}\n`), /linked IPv6/);
	assert.throws(() => validateFirmwareNetworkSelection(plan, client, ''), /missing its IPv4 input/);
	assert.throws(() => validateFirmwareNetworkSelection(plan, client, ip4, { sizedSymbols: '3fca4cf0 00001000 b wifi_events\n' }), /one-byte state codes/);
	assert.throws(() => validateFirmwareNetworkSelection(plan, client, ip4, { sizedSymbols: '' }), /one-byte state codes/);
	assert.throws(() => validateFirmwareNetworkSelection({ ...plan, ipv6: true }, client, ip4), /selection disagrees/);
	// TLS stream listeners and accepted sessions select the server role, not esp_https_server.
	for (const name of ['silicts.tls.listen', 'silicts.tls.accept']) {
		const imports = [{ name }], listener = firmwareNetworkSelection(client, imports);
		assert.deepEqual(listener, { ...plan, tlsServer: true });
		assert.deepEqual(validateFirmwareNetworkSelection(listener, client, ip4 + server, { nativeImports: imports }), listener);
		assert.throws(() => validateFirmwareNetworkSelection(listener, client, ip4, { nativeImports: imports }), /missing its selected TLS server role/);
		assert.throws(() => validateFirmwareNetworkSelection(listener, client, ip4 + server + '42001000 T httpd_ssl_start\n', { nativeImports: imports }), /without a linked HTTP server import/);
		assert.throws(() => validateFirmwareNetworkSelection(plan, client, ip4, { nativeImports: imports }), /selection disagrees/);
	}
	// A plain HTTP server with a TLS listener links the HTTP server but not esp_https_server.
	const web = { network: true, networkApis: ['http', 'tls', 'wifi'] }, raw = [{ name: 'silicts.tls.listen' }];
	const both = firmwareNetworkSelection(web, raw);
	assert.deepEqual(both, { ...plan, httpServer: true, tlsServer: true });
	assert.deepEqual(validateFirmwareNetworkSelection(both, web, ip4 + server + '42001010 T httpd_start\n', { nativeImports: raw }), both);
	assert.throws(() => validateFirmwareNetworkSelection(both, web, ip4 + server + '42001010 T httpd_start\n42001000 T httpd_ssl_start\n', { nativeImports: raw }), /esp_https_server without a linked HTTPS listener/);
	const listen = [{ name: 'silicts.tls.httpListen' }], https = firmwareNetworkSelection(client, listen);
	assert.deepEqual(https, { ...plan, httpServer: true, tlsServer: true, httpsServer: true });
	assert.throws(() => validateFirmwareNetworkSelection(https, client, ip4 + server + '42001010 T httpd_start\n', { nativeImports: listen }), /missing its selected HTTPS listener/);
});

test('IPv6 is omitted without a linked library that needs it and kept, with its reason, when one does', () => {
	const features = { network: true, networkApis: ['udp', 'wifi'] };
	const ipv6 = '42000100 T ip6_input\n42000200 T nd6_tmr\n';
	// Excluded: no library, or only libraries that declare they need no IPv6.
	for (const libraryNeeds of [[], [{ id: 'silicts-websocket', declared: true, needs: [] }], [{ id: 'gauge-art', declared: true, needs: ['lvgl-grid'] }]]) {
		const plan = firmwareNetworkSelection(features, [], libraryNeeds);
		assert.deepEqual([plan.ipv6, plan.ipv6NeededBy], [false, []]);
		assert.deepEqual(validateFirmwareNetworkSelection(plan, features, ip4, { libraryNeeds }), plan);
		assert.throws(() => validateFirmwareNetworkSelection(plan, features, ip4 + ipv6, { libraryNeeds }), /IPv4-only firmware linked IPv6/);
	}
	// Kept: a library declares lwip-ipv6, or declares nothing (it may include lwIP headers).
	const all = PLATFORM_NEEDS;
	for (const libraryNeeds of [[{ id: 'mesh-tool', declared: true, needs: ['lwip-ipv6'] }], [{ id: 'mesh-tool', declared: false, needs: all }]]) {
		const plan = firmwareNetworkSelection(features, [], libraryNeeds);
		assert.deepEqual([plan.ipv6, plan.ipv6NeededBy], [true, ['mesh-tool']]);
		assert.equal(plan.softAp, libraryNeeds[0].needs.includes('wifi-softap'));
		assert.deepEqual(validateFirmwareNetworkSelection(plan, features, ip4 + ipv6 + (plan.softAp ? accessPoint : ''), { libraryNeeds }), plan);
		// The positive control: the selected stack must actually be linked.
		assert.throws(() => validateFirmwareNetworkSelection(plan, features, ip4, { libraryNeeds }), /missing the IPv6 stack needed by mesh-tool/);
		// The decision is re-derived, never taken from the manifest.
		assert.throws(() => validateFirmwareNetworkSelection(plan, features, ip4 + ipv6), /selection disagrees/);
		assert.throws(() => validateFirmwareNetworkSelection({ ...plan, ipv6NeededBy: [] }, features, ip4 + ipv6, { libraryNeeds }), /selection disagrees/);
	}
});

test('access point code is linked exactly when an import or a library selects SoftAP', () => {
	const features = { network: true, networkApis: ['wifi'] }, station = firmwareNetworkSelection(features);
	assert.deepEqual(validateFirmwareNetworkSelection(station, features, ip4), station);
	const nativeImports = [{ name: 'silicts.wifi.startAccessPoint' }], libraryNeeds = [{ id: 'mesh-tool', declared: true, needs: ['wifi-softap'] }];
	for (const line of accessPoint.trim().split('\n')) {
		assert.throws(() => validateFirmwareNetworkSelection(station, features, `${ip4}${line}\n`), /Station-only firmware linked access point code/);
		// A project library cannot bring SoftAP unless it declares the need.
		assert.throws(() => validateFirmwareNetworkSelection(station, features, `${ip4}${line}\n`, { nativeLibraries: ['mesh-tool'] }), /Station-only/);
		for (const options of [{ nativeImports }, { libraryNeeds }]) {
			const plan = firmwareNetworkSelection(features, options.nativeImports, options.libraryNeeds);
			assert.deepEqual(validateFirmwareNetworkSelection(plan, features, ip4 + accessPoint, options), plan);
			assert.throws(() => validateFirmwareNetworkSelection(plan, features, ip4 + accessPoint.replace(line + '\n', ''), options), /missing its access point/);
		}
	}
	assert.throws(() => validateFirmwareNetworkSelection({ ...station, softAp: true }, features, ip4 + accessPoint), /selection disagrees/);
});

test('network selections of earlier builds are rejected', () => {
	const features = { network: true, networkApis: ['tls', 'wifi'] }, plan = firmwareNetworkSelection(features);
	assert.deepEqual(validateFirmwareNetworkSelection(plan, features, ip4), plan);
	for (const old of [undefined, { version: 1, tcp: false }, { version: 2, tcp: false, httpServer: false }, { ...plan, version: 3 }, { ...plan, version: 5 }])
		assert.throws(() => validateFirmwareNetworkSelection(old, features, ip4), /selection disagrees/);
});

test('only default-trust TLS clients select the public bundle and both symbols must survive linking', () => {
	const features = { network: true, networkApis: ['tls'] };
	const roots = '3c010000 R _binary_x509_crt_bundle_start\n', attach = '42000200 T esp_crt_bundle_attach\n';
	const options = { nativeImports: [{ name: 'silicts.tls.connectDefault' }] };
	const plan = firmwareNetworkSelection(features, options.nativeImports);
	assert.equal(plan.tlsBundle, true);
	assert.deepEqual(validateFirmwareNetworkSelection(plan, features, ip4 + roots + attach, options), plan);
	for (const missing of [ip4, ip4 + roots, ip4 + attach])
		assert.throws(() => validateFirmwareNetworkSelection(plan, features, missing, options), /missing its selected public TLS/);
	const privateOptions = { nativeImports: [{ name: 'silicts.tls.connect' }] };
	const privateOnly = firmwareNetworkSelection(features, privateOptions.nativeImports);
	assert.throws(() => validateFirmwareNetworkSelection(plan, features, ip4 + roots + attach, privateOptions), /selection disagrees/);
	assert.throws(() => validateFirmwareNetworkSelection(privateOnly, features, ip4 + roots, privateOptions), /without a default-trust client/);
	assert.deepEqual(validateFirmwareNetworkSelection(privateOnly, features, ip4, privateOptions), privateOnly);
});
