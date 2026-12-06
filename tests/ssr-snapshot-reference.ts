// SilicTS frozen JSON roundtrip reference for the native snapshot tests only.
// This is not shipped SDK code. Project license not selected.
import { Buffer } from 'node:buffer';
let snapshotParses = 0;
export function snapshotParseCalls(): number { return snapshotParses; }
// This is a limit preflight, not a JSON parser. Its only input is the normalized
// output of JSON.stringify below. Skip complete strings in native operations so
// copying request props does not run a byte-by-byte TypeScript parser on device.
function preflight(encoded: string): void {
	if (Buffer.byteLength(encoded, 'utf8') > 16384) throw new Error('SSR props: JSON input length limit exceeded');
	const containers: number[] = [];
	let position = 0, values = 0, expectValue = true;
	while (position < encoded.length) {
		const token = encoded.charCodeAt(position);
		if (token === 93 || token === 125) { containers.pop(); expectValue = false; position++; continue; }
		if (token === 58) { expectValue = true; position++; continue; }
		if (token === 44) { expectValue = containers[containers.length - 1] === 91; position++; continue; }
		if (expectValue) {
			if (containers.length > 8) throw new Error('SSR props: JSON nesting limit exceeded');
			if (++values > 256) throw new Error('SSR props: JSON value limit exceeded');
		}
		if (token === 91 || token === 123) {
			containers.push(token); expectValue = token === 91; position++; continue;
		}
		if (token === 34) {
			let end = position;
			while (true) {
				end = encoded.indexOf('"', end + 1);
				let backslashes = 0;
				for (let before = end - 1; before > position && encoded.charCodeAt(before) === 92; before--) backslashes++;
				if (backslashes % 2 === 0) break;
			}
			position = end + 1;
		} else {
			// Numbers, booleans and null cannot contain JSON delimiters.
			let end = encoded.length;
			const comma = encoded.indexOf(',', position), arrayEnd = encoded.indexOf(']', position), objectEnd = encoded.indexOf('}', position);
			if (comma >= 0) end = Math.min(end, comma);
			if (arrayEnd >= 0) end = Math.min(end, arrayEnd);
			if (objectEnd >= 0) end = Math.min(end, objectEnd);
			position = end;
		}
		expectValue = false;
	}
}

/** Copy request data before the first write. No live device objects or accessors. */
export function snapshot<P>(props: P): P | Error {
	try {
	const encoded = JSON.stringify(props);
	if (encoded === undefined) throw new Error('SSR props must be plain JSON data');
	// Reject snapshot-limit violations before native parser allocation. Global
	// runtime limits, including serialization limits above, remain fatal.
	preflight(encoded);
	// The SilicTS native parser creates null-prototype records. Malformed external
	// JSON must continue to use @silicts/json.tryParse, not this trusted path.
	snapshotParses++;
	return JSON.parse(encoded) as P;
	} catch (error) { return error as Error; }
}

