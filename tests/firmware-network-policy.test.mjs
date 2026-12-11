// SilicTS selected transport regression. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { firmwareNetworkSelection } from '../tools/firmware-features.mjs';
import { validateFirmwareNetworkSelection } from '../tools/firmware-network-policy.mjs';

test('HTTP sockets remain available without the unused direct TCP SDK adapter', () => {
	const features = { network: true, networkApis: ['http', 'wifi', 'ws'] };
	const plan = firmwareNetworkSelection(features), image = Buffer.from('HTTP request');
	assert.equal(plan.tcp, false);
	assert.deepEqual(validateFirmwareNetworkSelection(plan, features, '42000000 T lwip_connect\n42000010 T httpd_start', image), plan);
	const tlsFeatures = { network: true, networkApis: ['tls', 'wifi'] };
	// lwIP's global tcp_connect and the local one inside esp-tls are not the adapter.
	assert.deepEqual(validateFirmwareNetworkSelection(firmwareNetworkSelection(tlsFeatures), tlsFeatures,
		'42000000 T tcp_connect\n4228f21c t tcp_connect\n42000010 T httpd_start', image), { version: 1, tcp: false });
	for (const symbol of ['direct_tcp_listen', 'direct_tcp_connect.constprop.0', 'direct_tcp_operation.isra.0'])
		assert.throws(() => validateFirmwareNetworkSelection(plan, features, `42000000 t ${symbol}\n`, image), /unused direct TCP/);
	// A legitimate application may log text identical to an adapter diagnostic.
	assert.deepEqual(validateFirmwareNetworkSelection(plan, features, '', Buffer.from('TCP read size must be 1..4096')), plan);
	assert.throws(() => validateFirmwareNetworkSelection({ ...plan, tcp: true }, features, '', image), /selection disagrees/);
	const tcp = { network: true, networkApis: ['tcp'] };
	assert.equal(validateFirmwareNetworkSelection(firmwareNetworkSelection(tcp), tcp, '', image).tcp, true);
});
