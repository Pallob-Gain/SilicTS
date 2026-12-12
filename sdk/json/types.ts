// SilicTS closed JSON data contracts. Project license not selected.
export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
/** JSON object reads include undefined because a requested key may be absent. */
export interface JsonObject { [key: string]: JsonValue | undefined }
export interface ParseResult {
	ok: boolean;
	value: JsonValue;
	error: string;
}

export interface DecodeOptions {
	/** Undeclared properties are validated and skipped by default. */
	unknownFields?: 'strip' | 'reject';
}
export type DecodeErrorCode = 'syntax' | 'missing' | 'kind' | 'range' | 'variant' | 'duplicate' | 'limit';
export type DecodeResult<T> =
	| { ok: true; value: T }
	| { ok: false; code: DecodeErrorCode; path: string; offset: number };
