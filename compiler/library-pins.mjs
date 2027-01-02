// SilicTS project pin comparison for both the compiler and the launcher. MIT licensed.
// Keep startup and installation diagnostics independent of the compiler's core registry.
import { isDeepStrictEqual } from 'node:util';

export function pinsMatch(specs, pins) {
	return !!pins && typeof pins === 'object' && !Array.isArray(pins) && Object.keys(pins).length === Object.keys(specs).length &&
		Object.entries(specs).every(([id, spec]) => Object.hasOwn(pins, id) && pins[id] && isDeepStrictEqual(spec, pins[id].spec) &&
			/^[0-9a-f]{64}$/.test(pins[id].integrity));
}
