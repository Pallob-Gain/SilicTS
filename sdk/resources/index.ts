// SilicTS bounded raw resources. Project license not selected.
import * as native from './native';
export interface ResourceInfo { id: int; route: string; mime: string; byteLength: int; checksum: u32; storage: string; path?: string; }
/** Resolve an exact public route without opening/loading its bytes. */
export function info(route: string): ResourceInfo | null { return native.info(route) ?? null; }
/** Read at most 4096 bytes. The returned buffer owns its bounded byte range. */
export function read(id: int, offset: int, maximum: int = 4096): Buffer {
	if (!Number.isFinite(id) || id < 0 || !Number.isFinite(offset) || offset < 0 || !Number.isFinite(maximum) || maximum < 1 || maximum > 4096) throw new Error('Invalid resource read range');
	return native.read(id, offset, maximum);
}
