// SilicTS selected native transport link checks. Project license not selected.
import { firmwareNetworkSelection } from './firmware-features.mjs';

// Any defined esp_http_server/esp_https_server symbol (httpd_start,
// httpd_ssl_start, httpd_req_recv, ...) in GNU nm -C --defined-only output.
const httpServerSymbol = /^\s*[0-9a-fA-F]+\s+[A-Za-z]\s+httpd_\w+\s*$/m;

/**
 * Check a manifest's selected transports against the verified package and the
 * linked symbols. Version 1 plans record only direct TCP; their firmware always
 * linked the HTTP server. Version 2 plans also record `httpServer`: firmware
 * without it links no httpd_* symbol unless a project native library may bring
 * the IDF server itself (`nativeLibraries` lists project library ids).
 */
export function validateFirmwareNetworkSelection(plan, features, symbols, { nativeImports = [], nativeLibraries = [] } = {}) {
	const expected = firmwareNetworkSelection(features, nativeImports);
	const legacy = plan?.version === 1;
	const required = legacy ? { version: 1, tcp: expected.tcp } : expected;
	if (!features?.network || !plan || Object.keys(plan).length !== Object.keys(required).length
		|| Object.entries(required).some(([key, value]) => plan[key] !== value))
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
	if (!legacy) {
		const linked = httpServerSymbol.test(symbols);
		if (plan.httpServer && !/^\s*[0-9a-fA-F]+\s+T\s+httpd_start\s*$/m.test(symbols))
			throw new Error('Firmware is missing its selected HTTP server');
		if (!plan.httpServer && linked && nativeLibraries.length === 0)
			throw new Error('Firmware linked the ESP-IDF HTTP server without a linked HTTP server import');
	}
	return required;
}
