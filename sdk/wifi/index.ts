// SilicTS Wi-Fi lifecycle. Project license not selected.
import { wifiStart, wifiStop, wifiWait } from '../net/native';
import type { InterfaceInfo } from '../net/types';
export { info } from '../net/index';
export interface AccessPointOptions { ssid: string; password?: string; channel?: number; maxClients?: number }
export interface StationOptions { ssid: string; password?: string; timeoutMs?: number; powerSave?: 'none' | 'minimum' }
function credentials(ssid: string, password: string): void {
	if (Buffer.byteLength(ssid) < 1 || Buffer.byteLength(ssid) > 32) throw new Error('SSID must contain 1..32 UTF-8 bytes');
	if (ssid.includes('\0') || password.includes('\0')) throw new Error('Wi-Fi credentials cannot contain NUL');
	const length = Buffer.byteLength(password);
	if (length !== 0 && (length < 8 || length > 63)) throw new Error('Wi-Fi password must contain 8..63 UTF-8 bytes, or be empty for an open network');
}
export async function startAccessPoint(options: AccessPointOptions): Promise<InterfaceInfo> {
	const password = options.password ?? '';
	credentials(options.ssid, password);
	const channel = options.channel ?? 1;
	const maxClients = options.maxClients ?? 4;
	if (!Number.isFinite(channel) || channel % 1 !== 0 || channel < 1 || channel > 11) throw new Error('AP channel must be 1..11');
	if (!Number.isFinite(maxClients) || maxClients % 1 !== 0 || maxClients < 1 || maxClients > 4) throw new Error('AP supports 1..4 clients');
	return JSON.parse(await wifiStart(JSON.stringify({ mode: 'ap', ssid: options.ssid, password, channel, maxClients, timeoutMs: 15000 })));
}
export async function connect(options: StationOptions): Promise<InterfaceInfo> {
	const password = options.password ?? '';
	credentials(options.ssid, password);
	const timeoutMs = options.timeoutMs ?? 15000;
	if (!Number.isFinite(timeoutMs) || timeoutMs % 1 !== 0 || timeoutMs < 1 || timeoutMs > 60000) throw new Error('Wi-Fi timeout must be 1..60000 ms');
	const powerSave = options.powerSave ?? 'minimum';
	if (powerSave !== 'none' && powerSave !== 'minimum') throw new Error('Wi-Fi powerSave must be none or minimum');
	return JSON.parse(await wifiStart(JSON.stringify({ mode: 'station', ssid: options.ssid, password, channel: 1, maxClients: 4, timeoutMs, powerSave })));
}
export async function stop(): Promise<void> { await wifiStop(); }
export async function nextEvent(timeoutMs = 0): Promise<InterfaceInfo | null> {
	const event = await wifiWait(timeoutMs);
	return event === '' ? null : JSON.parse(event);
}
