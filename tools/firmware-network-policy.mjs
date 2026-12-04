// SilicTS selected native transport link checks. Project license not selected.
import { firmwareNetworkSelection } from './firmware-features.mjs';

export function validateFirmwareNetworkSelection(plan, features, symbols) {
	const expected = firmwareNetworkSelection(features);
	if (!features?.network || !plan || Object.keys(plan).length !== 2
		|| Object.entries(expected).some(([key, value]) => plan[key] !== value))
		throw new Error('Native transport selection disagrees with package features');
	// Our adapter helpers are local symbols. lwIP also exports a global
	// tcp_connect used by TLS and other socket clients without the direct SDK.
	// Symbols alone do not prove absence of inlined code: the native preprocessor
	// tests cover guarded omission. Never scan arbitrary application bytes for a
	// diagnostic string; user code is allowed to contain that same text.
	if (!plan.tcp && /^\s*[0-9a-fA-F]+\s+t\s+tcp_(?:listen|connect|operation)(?:$|[.\s])/m.test(symbols))
		throw new Error('Firmware retained an unused direct TCP adapter');
	return expected;
}
