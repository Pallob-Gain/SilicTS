// SilicTS bounded, recoverable JSON parsing for request-facing SDK code.
// Project license not selected. This module is compiled ordinary TypeScript.
import { Buffer } from '@silicts/buffer';
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export interface ParseResult {
	ok: boolean;
	value: JsonValue;
	error: string;
}

// maxLength counts UTF-8 bytes. Keep recursion below the 32-frame runtime limit
// and allocations below its container budget. Larger request formats should
// use a streaming protocol.
export const limits = { maxLength: 16384, maxDepth: 8, maxValues: 256 } as const;

class Parser {
	position = 0;
	values = 0;
	private bytes: Buffer;
	constructor(text: string) { this.bytes = Buffer.from(text); }
	peek(): number {
		const bytes = this.bytes, position = this.position;
		return position < bytes.length ? bytes[position] : -1;
	}
	read(): number { const byte = this.peek(); this.position++; return byte; }
	slice(start: number, end: number): string { return this.bytes.toString('utf8', start, end); }
	keyword(expected: string): void {
		for (let index = 0; index < expected.length; index++) {
			if (this.read() !== expected.charCodeAt(index)) this.fail('Invalid JSON keyword');
		}
	}
	fail(message: string): never {
		throw new Error(message + ' at byte ' + this.position);
	}
	space(): void {
		const bytes = this.bytes, length = bytes.length;
		let position = this.position;
		while (position < length) {
			const code = bytes[position];
			if (code !== 32 && code !== 9 && code !== 10 && code !== 13) break;
			position++;
		}
		this.position = position;
	}
	digit(): boolean {
		const code = this.peek();
		return code >= 48 && code <= 57;
	}
	hex(): number {
		if (this.position + 4 > this.bytes.length) this.fail('Incomplete Unicode escape');
		let value = 0;
		for (let index = 0; index < 4; index++) {
			const code = this.read();
			const digit = code >= 48 && code <= 57 ? code - 48
				: code >= 65 && code <= 70 ? code - 55 : code >= 97 && code <= 102 ? code - 87 : -1;
			if (digit < 0) this.fail('Invalid Unicode escape');
			value = value * 16 + digit;
		}
		return value;
	}
	unicode(): string {
		const first = this.hex();
		if (first >= 0xd800 && first <= 0xdbff) {
			if (this.read() !== 92 || this.read() !== 117) this.fail('Unpaired Unicode surrogate');
			const second = this.hex();
			if (second < 0xdc00 || second > 0xdfff) this.fail('Unpaired Unicode surrogate');
			return String.fromCharCode(first, second);
		}
		if (first >= 0xdc00 && first <= 0xdfff) this.fail('Unpaired Unicode surrogate');
		return String.fromCharCode(first);
	}
	escape(): string {
		const escaped = this.read();
		if (escaped === 34 || escaped === 92 || escaped === 47) return String.fromCharCode(escaped);
		if (escaped === 98) return '\b';
		if (escaped === 102) return '\f';
		if (escaped === 110) return '\n';
		if (escaped === 114) return '\r';
		if (escaped === 116) return '\t';
		if (escaped === 117) return this.unicode();
		return this.fail('Invalid string escape');
	}
	string(): string {
		const bytes = this.bytes, length = bytes.length;
		const parts: string[] = [];
		let position = this.position + 1, start = position;
		while (position < length) {
			const code = bytes[position];
			if (code === 34) {
				if (position > start) parts.push(bytes.toString('utf8', start, position));
				this.position = position + 1;
				return parts.join('');
			}
			if (code < 32) { this.position = position; this.fail('Unescaped control character'); }
			if (code !== 92) {
				position++;
				continue;
			}
			// Decode complete UTF-8 runs, never individual bytes of a character.
			if (position > start) parts.push(bytes.toString('utf8', start, position));
			this.position = position + 1;
			parts.push(this.escape());
			position = this.position; start = position;
		}
		this.position = position;
		return this.fail('Unterminated string');
	}
	digits(): void {
		const bytes = this.bytes, length = bytes.length;
		const start = this.position;
		let position = start;
		while (position < length) {
			const code = bytes[position];
			if (code < 48 || code > 57) break;
			position++;
		}
		this.position = position;
		if (position === start) this.fail('Expected a digit');
	}
	exponent(): void {
		const exponent = this.peek();
		if (exponent === 101 || exponent === 69) {
			this.position++;
			const sign = this.peek();
			if (sign === 43 || sign === 45) this.position++;
			this.digits();
		}
	}
	number(): number {
		const start = this.position;
		if (this.peek() === 45) this.position++;
		if (this.peek() === 48) this.position++;
		else this.digits();
		if (this.peek() === 46) {
			this.position++;
			this.digits();
		}
		this.exponent();
		return Number(this.slice(start, this.position));
	}
	array(depth: number): JsonValue[] {
		const result: JsonValue[] = [];
		this.position++; this.space();
		if (this.peek() === 93) { this.position++; return result; }
		while (true) {
			result.push(this.value(depth + 1)); this.space();
			const separator = this.read();
			if (separator === 93) return result;
			if (separator !== 44) this.fail('Expected comma or closing bracket');
		}
	}
	object(depth: number): { [key: string]: JsonValue } {
		const result: { [key: string]: JsonValue } = Object.create(null);
		this.position++; this.space();
		if (this.peek() === 125) { this.position++; return result; }
		while (true) {
			this.space();
			if (this.peek() !== 34) this.fail('Expected an object key');
			const key = this.string(); this.space();
			if (this.read() !== 58) this.fail('Expected a colon');
			result[key] = this.value(depth + 1); this.space();
			const separator = this.read();
			if (separator === 125) return result;
			if (separator !== 44) this.fail('Expected comma or closing brace');
		}
	}
	value(depth: number): JsonValue {
		if (depth > 8) this.fail('JSON nesting limit exceeded');
		if (++this.values > 256) this.fail('JSON value limit exceeded');
		this.space();
		const token = this.peek();
		if (token === 34) return this.string();
		if (token === 45 || (token >= 48 && token <= 57)) return this.number();
		if (token === 116) { this.keyword('true'); return true; }
		if (token === 102) { this.keyword('false'); return false; }
		if (token === 110) { this.keyword('null'); return null; }
		if (token === 91) return this.array(depth);
		if (token === 123) return this.object(depth);
		return this.fail('Expected a JSON value');
	}
	parse(): JsonValue {
		const value = this.value(0); this.space();
		if (this.position !== this.bytes.length) this.fail('Unexpected trailing input');
		return value;
	}
}

/** Parse bounded plain JSON without turning malformed input into a VM trap.
 * Objects have a null prototype. Unsupported lone surrogates and input limits
 * return ok:false; fatal VM allocation/instruction failures remain fatal.
 */
export function tryParse(text: string): ParseResult {
	if (Buffer.byteLength(text, 'utf8') > 16384) return { ok: false, value: null, error: 'JSON input length limit exceeded' };
	try {
		return { ok: true, value: new Parser(text).parse(), error: '' };
	} catch (error) {
		return { ok: false, value: null, error: error instanceof Error ? error.message : 'Invalid JSON' };
	}
}
