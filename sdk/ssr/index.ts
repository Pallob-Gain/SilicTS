// SilicTS bounded streaming HTML renderer. Project license not selected.
import { Buffer } from '@silicts/buffer';

export interface Writer { write(chunk: string): Promise<void>; }
export type Template = (writer: Writer) => Promise<void>;
export type Component<P> = (props: P) => Template;
export type Child = Template | string | number | boolean | null | undefined;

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
function snapshot<P>(props: P): P {
	const encoded = JSON.stringify(props);
	if (encoded === undefined) throw new Error('SSR props must be plain JSON data');
	// Reject snapshot-limit violations before native parser allocation. Global
	// runtime limits, including serialization limits above, remain fatal.
	preflight(encoded);
	// The SilicTS native parser creates null-prototype records. Malformed external
	// JSON must continue to use @silicts/json.tryParse, not this trusted path.
	return JSON.parse(encoded) as P;
}

/** Stream a full document. HTTP Response.render also supplies the content type. */
export async function render<P>(component: Component<P>, props: P, writer: Writer): Promise<void> {
	const template = component(snapshot(props));
	await writer.write('<!doctype html>');
	await template(writer);
}

/** Stream a fragment without a doctype or implicit document wrapper. */
export async function renderFragment<P>(component: Component<P>, props: P, writer: Writer): Promise<void> {
	const template = component(snapshot(props));
	await template(writer);
}

/** Lazy lists: at most 128 items, one item template alive at a time. */
export function each<T>(items: readonly T[], component: (item: T, index: number) => Child): Template {
	if (items.length > 128) throw new Error('SSR list exceeds 128 items');
	return async (writer: Writer): Promise<void> => {
		for (let index = 0; index < items.length; index++) await child(writer, component(items[index], index));
	};
}

/** Compiler implementation detail: bounded chunks, respecting backpressure. */
export async function write(writer: Writer, value: string): Promise<void> {
	if (value.length <= 256) { if (value.length) await writer.write(value); return; }
	for (let start = 0; start < value.length;) {
		let end = Math.min(start + 256, value.length);
		const code = value.charCodeAt(end - 1);
		if (end < value.length && code >= 0xd800 && code <= 0xdbff) end--;
		await writer.write(value.slice(start, end));
		start = end;
	}
}

function needsEscape(value: string, attribute: boolean): boolean {
	return value.includes('&') || value.includes('<') || value.includes('>')
		|| (attribute && (value.includes('"') || value.includes("'")));
}

// A source window is at most 192 UTF-16 units, so even entirely quoted attribute
// text expands to at most 1152 ASCII bytes. Skip ordinary Unicode spans natively;
// extracting one UTF-16 unit with charAt would split astral characters.
function escapeWindow(value: string, attribute: boolean): string {
	let result = '', start = 0;
	while (start < value.length) {
		let next = value.length, entity = '';
		const amp = value.indexOf('&', start), less = value.indexOf('<', start), greater = value.indexOf('>', start);
		if (amp >= 0 && amp < next) { next = amp; entity = '&amp;'; }
		if (less >= 0 && less < next) { next = less; entity = '&lt;'; }
		if (greater >= 0 && greater < next) { next = greater; entity = '&gt;'; }
		if (attribute) {
			const quote = value.indexOf('"', start), apostrophe = value.indexOf("'", start);
			if (quote >= 0 && quote < next) { next = quote; entity = '&quot;'; }
			if (apostrophe >= 0 && apostrophe < next) { next = apostrophe; entity = '&#39;'; }
		}
		result += value.slice(start, next) + entity;
		start = next + 1;
	}
	return result;
}

async function escaped(writer: Writer, value: string, attribute: boolean): Promise<void> {
	if (!needsEscape(value, attribute)) { await write(writer, value); return; }
	for (let start = 0; start < value.length;) {
		let end = Math.min(start + 192, value.length);
		const code = value.charCodeAt(end - 1);
		if (end < value.length && code >= 0xd800 && code <= 0xdbff) end--;
		await write(writer, escapeWindow(value.slice(start, end), attribute));
		start = end;
	}
}

/** Compiler implementation detail. Function children are lazy HTML templates. */
export async function child(writer: Writer, value: Child): Promise<void> {
	if (value === null || value === undefined || typeof value === 'boolean') return;
	if (typeof value === 'function') { await value(writer); return; }
	if (typeof value !== 'string' && typeof value !== 'number') throw new Error('SSR children must be text, numbers, or templates');
	const text = String(value);
	if (text.length <= 256 && !needsEscape(text, false)) { if (text.length) await writer.write(text); return; }
	await escaped(writer, text, false);
}

/** HTML escaping does not make an executable URL safe. */
function url(value: string): void {
	if (value !== value.trim()) throw new Error('SSR URL contains leading or trailing whitespace');
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code <= 32 || code === 127 || code === 92) throw new Error('SSR URL contains forbidden whitespace or control characters');
	}
	const colon = value.indexOf(':');
	if (colon < 0) return;
	const slash = value.indexOf('/'), query = value.indexOf('?'), fragment = value.indexOf('#');
	if ((slash >= 0 && slash < colon) || (query >= 0 && query < colon) || (fragment >= 0 && fragment < colon)) return;
	const scheme = value.slice(0, colon).toLowerCase();
	if (scheme !== 'http' && scheme !== 'https') throw new Error('SSR URL scheme is not allowed');
}

/** Compiler implementation detail; attribute names come only from checked JSX. */
export async function attribute(writer: Writer, name: string, value: string | number | boolean | null | undefined, boolean: boolean, isUrl: boolean): Promise<void> {
	if (value === null || value === undefined) return;
	if (boolean) {
		if (typeof value !== 'boolean') throw new Error('SSR Boolean attribute requires a Boolean');
		if (value) await write(writer, ' ' + name);
		return;
	}
	if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') throw new Error('SSR attribute requires a scalar');
	const text = String(value);
	if (isUrl) url(text);
	if (text.length <= 192 && !needsEscape(text, true)) {
		const markup = ' ' + name + '="' + text + '"';
		if (markup.length <= 256) await writer.write(markup);
		else await write(writer, markup);
		return;
	}
	await write(writer, ' ' + name + '="');
	await escaped(writer, text, true);
	await write(writer, '"');
}
