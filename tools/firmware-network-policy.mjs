// SilicTS selected native transport link checks. Project license not selected.
import { firmwareNetworkSelection } from './firmware-features.mjs';

// Any defined esp_http_server/esp_https_server symbol (httpd_start,
// httpd_ssl_start, httpd_req_recv, ...) in GNU nm -C --defined-only output.
const httpServerSymbol = /^\s*[0-9a-fA-F]+\s+[A-Za-z]\s+httpd_\w+\s*$/m;
const defined = (symbols, name) => new RegExp(`^\\s*[0-9a-fA-F]+\\s+[A-Za-z]\\s+${name}\\s*$`, 'm').test(symbols);
// The Wi-Fi event queue holds one-byte state codes (uvm_network.c).
const WIFI_EVENT_QUEUE_BYTES = 64;

/**
 * Check a manifest's selected transports against the verified package and the
 * linked symbols. Firmware without `httpServer` links no httpd_* symbol unless
 * a project native library may bring the IDF server itself (`nativeLibraries`
 * lists project library ids). It links mbedTLS's server handshake exactly when a
 * TLS listener is selected, httpd_ssl_start exactly for the HTTPS listener,
 * IPv6 input and neighbour discovery exactly when a native library keeps IPv6
 * (`libraryNeeds`, from validateFirmwareNativeLibraryNeeds), the access point's
 * authenticator and DHCP server exactly when SoftAP is selected, and a Wi-Fi event
 * queue of one-byte codes (`sizedSymbols` is GNU nm -C -S --defined-only output).
 */
export function validateFirmwareNetworkSelection(plan, features, symbols, { nativeImports = [], nativeLibraries = [], libraryNeeds = [], sizedSymbols } = {}) {
	const expected = firmwareNetworkSelection(features, nativeImports, libraryNeeds);
	if (!features?.network || !plan || Object.keys(plan).length !== Object.keys(expected).length
		|| Object.entries(expected).some(([key, value]) => JSON.stringify(plan[key]) !== JSON.stringify(value)))
		throw new Error('Native transport selection disagrees with package features');
	// Our adapter helpers are local symbols with a direct_tcp_ prefix, because
	// other code linked without the direct SDK has tcp_ names of its own: lwIP
	// exports a global tcp_connect and esp-tls keeps a local one for TLS clients.
	// Symbols alone do not prove absence of inlined code: the native preprocessor
	// tests cover guarded omission. Never scan arbitrary application bytes for a
	// diagnostic string; user code is allowed to contain that same text.
	if (!plan.tcp && /^\s*[0-9a-fA-F]+\s+t\s+direct_tcp_(?:listen|connect|operation)(?:$|[.\s])/m.test(symbols))
		throw new Error('Firmware retained an unused direct TCP adapter');
	// IDF server functions are global archive members, never inlined into the
	// SilicTS adapter, so their names prove whether the server was linked.
	const linked = httpServerSymbol.test(symbols);
	if (plan.httpServer && !/^\s*[0-9a-fA-F]+\s+T\s+httpd_start\s*$/m.test(symbols))
		throw new Error('Firmware is missing its selected HTTP server');
	if (!plan.httpServer && linked && nativeLibraries.length === 0)
		throw new Error('Firmware linked the ESP-IDF HTTP server without a linked HTTP server import');
	// lwIP is configured once for the whole image: IPv6 is linked exactly
	// when a library keeps it, and the IPv4 path is the positive control.
	if (!defined(symbols, 'ip4_input')) throw new Error('Firmware is missing its IPv4 input path');
	const ipv6 = defined(symbols, 'ip6_input') || defined(symbols, 'nd6_tmr');
	if (!plan.ipv6 && ipv6) throw new Error('IPv4-only firmware linked IPv6 input or neighbour discovery');
	if (plan.ipv6 && !(defined(symbols, 'ip6_input') && defined(symbols, 'nd6_tmr')))
		throw new Error(`Firmware is missing the IPv6 stack needed by ${plan.ipv6NeededBy.join(', ')}`);
	// The Wi-Fi driver registers hostap_init when it is built with SoftAP, and
	// esp_netif references dhcps_start when lwIP has its DHCP server.
	for (const name of ['hostap_init', 'dhcps_start']) if (defined(symbols, name) !== plan.softAp)
		throw new Error(plan.softAp ? `Firmware is missing its access point (${name})` : `Station-only firmware linked access point code (${name})`);
	if (features.networkApis.includes('tls')) {
		const server = defined(symbols, 'mbedtls_ssl_handshake_server_step');
		if (plan.tlsServer && !server) throw new Error('Firmware is missing its selected TLS server role');
		if (!plan.tlsServer && server && nativeLibraries.length === 0)
			throw new Error('Client-only TLS firmware linked the mbedTLS server handshake');
	}
	const bundle = defined(symbols, '_binary_x509_crt_bundle_start');
	if (plan.tlsBundle && (!bundle || !defined(symbols, 'esp_crt_bundle_attach')))
		throw new Error('Firmware is missing its selected public TLS certificate bundle');
	if (!plan.tlsBundle && bundle && nativeLibraries.length === 0)
		throw new Error('Firmware linked the public TLS certificate bundle without a default-trust client');
	const https = defined(symbols, 'httpd_ssl_start');
	if (plan.httpsServer && !https) throw new Error('Firmware is missing its selected HTTPS listener');
	if (!plan.httpsServer && https && nativeLibraries.length === 0)
		throw new Error('Firmware linked esp_https_server without a linked HTTPS listener import');
	if (sizedSymbols !== undefined) {
		const queue = /^\s*[0-9a-fA-F]+\s+([0-9a-fA-F]+)\s+[bBdD]\s+wifi_events\s*$/m.exec(sizedSymbols);
		if (!queue || parseInt(queue[1], 16) > WIFI_EVENT_QUEUE_BYTES)
			throw new Error(`Wi-Fi event queue must hold one-byte state codes (at most ${WIFI_EVENT_QUEUE_BYTES} bytes)`);
	}
	return expected;
}
