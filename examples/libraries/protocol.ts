// SilicTS byte protocol example. Project license not selected.
export interface Frame {
	kind: number;
	sequence: number;
	payload: number[];
	checksum: number;
}

function checkByte(value: number): void {
	if (!Number.isFinite(value) || value < 0 || value > 255 || Math.floor(value) !== value) {
		throw new Error('Protocol values must be bytes');
	}
}

// CRC-16/CCITT-FALSE: polynomial 0x1021, initial 0xffff, no reflection/xorout.
// The standard ASCII "123456789" check value is 0x29b1 (10673).
export function crc16(bytes: number[]): number {
	let crc = 0xffff;
	for (let index = 0; index < bytes.length; index++) {
		checkByte(bytes[index]);
		crc ^= bytes[index] << 8;
		for (let bit = 0; bit < 8; bit++) {
			crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
		}
	}
	return crc;
}

// Wire layout: marker, kind, sequence, payload length, payload, CRC high/low.
// This complete-frame codec is intentionally separate from a serial transport.
export function encodeFrame(kind: number, sequence: number, payload: number[]): number[] {
	checkByte(kind);
	checkByte(sequence);
	if (payload.length > 255) throw new Error('Frame payload exceeds 255 bytes');
	const bytes = [0xa5, kind, sequence, payload.length, ...payload];
	const checksum = crc16(bytes);
	bytes.push(checksum >>> 8, checksum & 0xff);
	return bytes;
}

export function decodeFrame(bytes: number[]): Frame {
	if (bytes.length < 6 || bytes[0] !== 0xa5 || bytes.length !== bytes[3] + 6) {
		throw new Error('Invalid frame header or length');
	}
	const content = bytes.slice(0, -2);
	checkByte(bytes[bytes.length - 2]);
	checkByte(bytes[bytes.length - 1]);
	const checksum = (bytes[bytes.length - 2] << 8) | bytes[bytes.length - 1];
	if (crc16(content) !== checksum) throw new Error('Frame checksum mismatch');
	return { kind: bytes[1], sequence: bytes[2], payload: bytes.slice(4, -2), checksum };
}
