// SilicTS bounded raw resources. Project license not selected.
import * as native from './native';
import { Buffer } from '@silicts/buffer';
export interface ResourceInfo { id: number; route: string; mime: string; byteLength: number; checksum: number; storage: string; path?: string; }
/** Resolve an exact public route without opening/loading its bytes. */
export function info(route: string): ResourceInfo | null { return JSON.parse(native.info(route)) as ResourceInfo | null; }
/** Read at most 4096 bytes. The returned buffer owns its bounded byte range. */
export function read(id: number, offset: number, maximum: number = 4096): Buffer {
	if (!Number.isFinite(id) || id % 1 !== 0 || id < 0 || !Number.isFinite(offset) || offset % 1 !== 0 || offset < 0 || !Number.isFinite(maximum) || maximum % 1 !== 0 || maximum < 1 || maximum > 4096) throw new Error('Invalid resource read range');
	return Buffer.from(native.read(id, offset, maximum));
}
