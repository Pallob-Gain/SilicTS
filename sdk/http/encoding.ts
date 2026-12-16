// SilicTS bounded URL/form decoding. Project license not selected.

export class HttpError {
	readonly name = 'HttpError';
	constructor(public status: number, public message: string) {}
}
export interface Fields { [name: string]: string | undefined }
// Only decimal digits are allowed in HTTP framing. Return -1 for invalid
// syntax and -2 for overflow so callers retain their own protocol errors.
export function decimal(value: string): number {
	if (value.length === 0) return -1;
	let length = 0;
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code < 48 || code > 57) return -1;
		const digit = code - 48;
		// Check before multiplying, including the last digit of INT32_MAX.
		if (length > 214748364 || (length === 214748364 && digit > 7)) return -2;
		length = length * 10 + digit;
	}
	return length;
}
function hex(code: number): number {
	if (code >= 48 && code <= 57) return code - 48;
	if (code >= 65 && code <= 70) return code - 55;
	if (code >= 97 && code <= 102) return code - 87;
	return -1;
}
export function decode(value: string, form = false): string {
	const input = Buffer.from(value);
	const bytes = Buffer.alloc(input.length);
	let length = 0;
	for (let index = 0; index < input.length; index++) {
		const code = input[index];
		if (code === 37) {
			if (index + 2 >= input.length) throw new HttpError(400, 'Incomplete URL escape');
			const a = hex(input[++index]);
			const b = hex(input[++index]);
			if (a < 0 || b < 0) throw new HttpError(400, 'Invalid URL escape');
			bytes[length++] = a * 16 + b;
		} else bytes[length++] = form && code === 43 ? 32 : code;
	}
	const decoded = bytes.subarray(0, length);
	const text = decoded.toString();
	if (!Buffer.from(text).equals(decoded) || text.includes('\0')) throw new HttpError(400, 'Invalid URL UTF-8');
	return text;
}
export function fields(value: string): Fields {
	const result: Fields = Object.create(null);
	if (value === '') return result;
	const pairs = value.split('&');
	if (pairs.length > 64) throw new HttpError(400, 'Too many form/query fields');
	for (const pair of pairs) {
		const equals = pair.indexOf('=');
		const key = decode(equals < 0 ? pair : pair.slice(0, equals), true);
		result[key] = decode(equals < 0 ? '' : pair.slice(equals + 1), true);
	}
	return result;
}
export function headerName(value: string): string {
	if (value.length === 0 || value.length > 128) throw new Error('Invalid HTTP header name');
	const punctuation = "!#$%&'*+-.^_\x60|~";
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (!((code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || punctuation.includes(value[index]))) throw new Error('Invalid HTTP header name');
	}
	return value.toLowerCase();
}
