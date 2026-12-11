// SilicTS closed JSON data contracts. Project license not selected.
export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
/** JSON object reads include undefined because a requested key may be absent. */
export interface JsonObject { [key: string]: JsonValue | undefined }
export interface ParseResult {
	ok: boolean;
	value: JsonValue;
	error: string;
}
