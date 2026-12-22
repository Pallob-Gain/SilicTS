// SilicTS bounded streaming HTML renderer. Project license not selected.
import { snapshot as snapshotData } from './native';
import { timer } from '@silicts/system';

export interface Writer {
	write(chunk: string): Promise<void>;
	/** Optional bounded-buffer fast path. False must consume none of the chunk. */
	tryWrite?(chunk: string): boolean;
	/** Opt into small-token coalescing before this expensive transport writer. */
	readonly coalesce?: boolean;
}
export type Template = (writer: Writer) => Promise<void>;
export type Component<P> = (props: P) => Template;
export type Child<N extends NativeNumeric = f32> = Template | string | N | boolean | null | undefined;

/** Copy bounded request data before the first write; never retain live props. */
function snapshot<P>(props: P): P {
	const copy = snapshotData(props);
	if (copy instanceof Error) throw copy;
	return copy;
}

/** Stream a full document. HTTP Response.render also supplies the content type. */
export async function render<P>(component: Component<P>, props: P, writer: Writer): Promise<void> {
	const template = component(snapshot(props));
	await writer.write('<!doctype html>');
	if (writer.coalesce === true) await stream(template, writer);
	else await template(writer);
}

/** Stream a fragment without a doctype or implicit document wrapper. */
export async function renderFragment<P>(component: Component<P>, props: P, writer: Writer): Promise<void> {
	const template = component(snapshot(props));
	if (writer.coalesce === true) await stream(template, writer);
	else await template(writer);
}

// Coalesce small dynamic tokens before entering a transport writer. The pending
// string remains <=256 UTF-16 units (<=768 UTF-8 bytes); no document is retained.
async function stream(template: Template, writer: Writer): Promise<void> {
	let pending = '', length = 0, writing = false, finished = false;
	let flushedAt = timer.getMicroseconds();
	const flush = async (): Promise<void> => {
		if (length === 0) return;
		const text = pending;
		pending = ''; length = 0;
		const result = write(writer, text);
		if (result !== undefined) await result;
		flushedAt = timer.getMicroseconds();
	};
	const sink: Writer = {
		tryWrite(text: string): boolean {
			if (writing || finished) return false;
			if (text.length === 0) return true;
			if (length + text.length > 256) return false;
			if (length !== 0 && timer.getMicroseconds() - flushedAt >= 50000) return false;
			pending += text; length += text.length;
			return true;
		},
		write: async (text: string): Promise<void> => {
			if (finished) throw new Error('SSR template is finished');
			if (writing) throw new Error('Await the previous SSR write before writing again');
			writing = true;
			try {
				await flush();
				if (finished) throw new Error('SSR template is finished');
				if (text.length > 256) await writeLong(writer, text);
				else { pending = text; length = text.length; }
			} finally { writing = false; }
		},
	};
	try {
		await template(sink);
		if (writing) throw new Error('Await the previous SSR write before completing the template');
		writing = true;
		await flush();
	} finally { finished = true; }
}

/** Lazy lists: at most 128 items, one item template alive at a time. */
export function each<T, N extends NativeNumeric = f32>(items: readonly T[], component: (item: T, index: int) => Child<N>): Template {
	if (items.length > 128) throw new Error('SSR list exceeds 128 items');
	return async (writer: Writer): Promise<void> => {
		for (let index = 0; index < items.length; index++) {
			const pending = child(writer, component(items[index], index));
			if (pending !== undefined) await pending;
		}
	};
}

/** Compiler implementation detail: bounded chunks, respecting backpressure. */
export function write(writer: Writer, value: string): Promise<void> | void {
	if (value.length === 0) return;
	if (value.length > 256) return writeLong(writer, value);
	return chunk(writer, value);
}

function chunk(writer: Writer, value: string): Promise<void> | void {
	if (writer.tryWrite !== undefined && writer.tryWrite(value)) return;
	return writer.write(value);
}

async function writeLong(writer: Writer, value: string): Promise<void> {
	for (let start = 0; start < value.length;) {
		let end = Math.min(start + 256, value.length);
		const code = value.charCodeAt(end - 1);
		if (end < value.length && code >= 0xd800 && code <= 0xdbff) end--;
		const pending = chunk(writer, value.slice(start, end));
		if (pending !== undefined) await pending;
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

function escaped(writer: Writer, value: string, attribute: boolean): Promise<void> | void {
	if (!needsEscape(value, attribute)) return write(writer, value);
	return escapedLong(writer, value, attribute);
}

async function escapedLong(writer: Writer, value: string, attribute: boolean): Promise<void> {
	for (let start = 0; start < value.length;) {
		let end = Math.min(start + 192, value.length);
		const code = value.charCodeAt(end - 1);
		if (end < value.length && code >= 0xd800 && code <= 0xdbff) end--;
		const pending = write(writer, escapeWindow(value.slice(start, end), attribute));
		if (pending !== undefined) await pending;
		start = end;
	}
}

/** Compiler implementation detail. Function children are lazy HTML templates. */
export function child<N extends NativeNumeric>(writer: Writer, value: Child<N>): Promise<void> | void {
	if (value === null || value === undefined || typeof value === 'boolean') return;
	if (typeof value === 'function') return value(writer);
	if (typeof value !== 'string' && typeof value !== 'number') throw new Error('SSR children must be text, numbers, or templates');
	const text = String(value);
	if (text.length <= 256 && !needsEscape(text, false)) {
		if (text.length === 0 || (writer.tryWrite !== undefined && writer.tryWrite(text))) return;
		return writer.write(text);
	}
	return escaped(writer, text, false);
}

/** Compiler implementation detail: the markup of a scalar child, if it needs
 * no escaping and fits the chunk after the text already in it. Every other
 * value takes the ordered path below, including one that will be rejected. */
export function scalar<N extends NativeNumeric>(writer: Writer, text: string, value: Child<N>): string | Promise<void> {
	if (value === null || value === undefined || typeof value === 'boolean') return '';
	const room = 256 - text.length;
	if (typeof value === 'number') {
		const digits = String(value);
		return digits.length <= room ? digits : ordered(writer, text, value);
	}
	if (typeof value !== 'string' || value.length > room || needsEscape(value, false)) return ordered(writer, text, value);
	return value;
}

/** Finish the current chunk, then the child. */
async function ordered<N extends NativeNumeric>(writer: Writer, text: string, value: Child<N>): Promise<void> {
	const first = write(writer, text);
	if (first !== undefined) await first;
	const next = child(writer, value);
	if (next !== undefined) await next;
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
export function attribute<N extends NativeNumeric>(writer: Writer, name: string, value: string | N | boolean | null | undefined, boolean: boolean, isUrl: boolean): Promise<void> | void {
	if (value === null || value === undefined) return;
	if (boolean) {
		if (typeof value !== 'boolean') throw new Error('SSR Boolean attribute requires a Boolean');
		if (value) return write(writer, ' ' + name);
		return;
	}
	if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') throw new Error('SSR attribute requires a scalar');
	const text = String(value);
	if (isUrl) url(text);
	if (text.length <= 192 && !needsEscape(text, true)) {
		const markup = ' ' + name + '="' + text + '"';
		if (markup.length > 256) return write(writer, markup);
		if (writer.tryWrite !== undefined && writer.tryWrite(markup)) return;
		return writer.write(markup);
	}
	return attributeLong(writer, name, text);
}

/** Compiler implementation detail: like scalar(), for an attribute without a URL. */
export function scalarAttribute<N extends NativeNumeric>(writer: Writer, text: string, name: string, value: string | N | boolean | null | undefined, boolean: boolean): string | Promise<void> {
	if (value === null || value === undefined) return '';
	const room = 256 - text.length;
	if (boolean) {
		if (value === false) return '';
		return value === true && name.length < room ? ' ' + name : orderedAttribute(writer, text, name, value, boolean);
	}
	if (typeof value === 'string') {
		if (value.length + name.length + 4 > room || needsEscape(value, true)) return orderedAttribute(writer, text, name, value, boolean);
		return ' ' + name + '="' + value + '"';
	}
	if (typeof value !== 'number' && typeof value !== 'boolean') return orderedAttribute(writer, text, name, value, boolean);
	const markup = ' ' + name + '="' + String(value) + '"';
	return markup.length <= room ? markup : orderedAttribute(writer, text, name, value, boolean);
}

/** Finish the current chunk, then the attribute. */
async function orderedAttribute<N extends NativeNumeric>(writer: Writer, text: string, name: string, value: string | N | boolean | null | undefined, boolean: boolean): Promise<void> {
	const first = write(writer, text);
	if (first !== undefined) await first;
	const next = attribute(writer, name, value, boolean, false);
	if (next !== undefined) await next;
}

async function attributeLong(writer: Writer, name: string, text: string): Promise<void> {
	await write(writer, ' ' + name + '="');
	await escaped(writer, text, true);
	await write(writer, '"');
}
