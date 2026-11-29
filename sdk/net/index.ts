// SilicTS network interface information. Project license not selected.
import { netInfo, netLookup } from './native';
import type { InterfaceInfo, LookupOptions, LookupResult } from './types';
export type { InterfaceInfo, AddressInfo, LookupOptions, LookupResult } from './types';
export async function info(): Promise<InterfaceInfo> { return JSON.parse(await netInfo()); }
/** Resolve the first IPv4 result using the platform resolver. No DNS record API. */
export async function lookup(host: string, options: LookupOptions = {}): Promise<LookupResult> {
	if (typeof host !== 'string' || host.length === 0 || host.length > 253 || host.includes('\0')) throw new Error('Invalid network hostname');
	const timeoutMs = options.timeoutMs ?? 5000;
	if (!Number.isFinite(timeoutMs) || timeoutMs % 1 !== 0 || timeoutMs < 1 || timeoutMs > 60000) throw new Error('DNS timeout must be 1..60000 milliseconds');
	return { address: await netLookup(host, timeoutMs), family: 4 };
}
