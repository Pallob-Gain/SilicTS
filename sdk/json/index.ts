// SilicTS bounded JSON decoding. Project license not selected.
import type { JsonValue, ParseResult, DecodeOptions, DecodeResult } from './types';
export type { Base64 } from './base64';
export type { JsonValue, JsonObject, ParseResult, DecodeOptions, DecodeResult, DecodeErrorCode } from './types';

/** Validate the input against a concrete data type. Undeclared members are skipped by default. */
export declare function decode<T>(input: string | ArrayBuffer | ArrayBufferView, options?: DecodeOptions): DecodeResult<T>;

/** Bounds for dynamic JsonValue documents. Length is measured in UTF-8 bytes. */
export const limits = { maxLength: 16384, maxDepth: 8, maxValues: 256 } as const;

/** Recoverable dynamic parsing for requests and other untrusted text. */
export function tryParse(text: string): ParseResult {
	const parsed = decode<JsonValue>(text);
	if (parsed.ok) return { ok: true, value: parsed.value, error: '' };
	return { ok: false, value: null, error: 'JSON ' + parsed.code + ' at ' + parsed.path + ' (byte ' + parsed.offset + ')' };
}
