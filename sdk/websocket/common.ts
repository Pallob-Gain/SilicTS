// SilicTS WebSocket rules shared by the server and client. Project license not selected.
export type Message = { type: 'text'; data: string } | { type: 'binary'; data: Buffer };
export function timeout(value: number): void {
	if (!Number.isFinite(value) || value % 1 !== 0 || value < 0 || value > 60000) throw new Error('WebSocket timeout must be 0..60000 milliseconds');
}
export function validClose(code: number): boolean {
	return Number.isFinite(code) && code % 1 === 0 &&
		((code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) || (code >= 3000 && code <= 4999));
}
export function utf8(bytes: Buffer): string {
	const text = bytes.toString();
	if (!Buffer.from(text).equals(bytes)) throw new Error('Invalid WebSocket UTF-8');
	return text;
}
/** A close frame payload: the code, then a reason of at most 123 UTF-8 bytes. */
export function closePayload(code: number, reason: string): Buffer {
	if (!validClose(code)) throw new Error('Invalid WebSocket close code');
	const text = Buffer.from(reason);
	if (text.length > 123) throw new Error('WebSocket close reason exceeds 123 bytes');
	const payload = Buffer.alloc(text.length + 2);
	payload.writeUInt16BE(code, 0); text.copy(payload, 2);
	return payload;
}
