// SilicTS host semantic reference for SSR snapshot v2; not shipped SDK code.
// Project license not selected.
import { Buffer } from 'node:buffer';
type Data = undefined | null | boolean | number | string | Data[] | { [key: string]: Data };
let copies = 0;
export function snapshotCopyCalls(): number { return copies; }
function numberBytes(value: number): number {
	const text = String(value), parts = text.toLowerCase().split('e');
	if (parts.length === 1) return text.length;
	const negative = parts[0].startsWith('-'), digits = parts[0].replace('-', '').replace('.', '');
	const point = (parts[0].replace('-', '').split('.')[0].length) + Number(parts[1]);
	return (negative ? 1 : 0) + (point <= 0 ? 2 - point + digits.length : point >= digits.length ? point : digits.length + 1);
}
const encodedBytes = (text: string): number => Buffer.byteLength(JSON.stringify(text), 'utf8');

export function snapshot(props: Data): Data | Error {
	try {
		let bytes = 0, values = 0, limit = '';
		const path = new Set<object>();
		function visit(value: Data, depth: number): void {
			if (depth > 32) throw new Error('SSR snapshot nesting exceeds 32 levels');
			if (!limit) {
				values++;
				if (depth > 8) limit = 'SSR props: snapshot nesting limit exceeded';
				else if (values > 256) limit = 'SSR props: snapshot value limit exceeded';
			}
			if (value === undefined) bytes += 9;
			else if (value === null) bytes += 4;
			else if (typeof value === 'string') bytes += encodedBytes(value);
			else if (typeof value === 'boolean') bytes += value ? 4 : 5;
			else if (typeof value === 'number') bytes += Object.is(value, -0) ? 2 : numberBytes(value);
			else if (typeof value === 'object') {
				if (path.has(value)) throw new Error('SSR snapshot cannot copy a cyclic value');
				path.add(value); bytes += 2;
				if (Array.isArray(value)) {
					if (Object.getPrototypeOf(value) !== Array.prototype || Object.getOwnPropertyDescriptor(value, 'length')!.writable !== true) throw new Error('SSR props do not support custom array metadata');
					if (Reflect.ownKeys(value).some(key => key !== 'length' && (typeof key !== 'string' || !/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= value.length)))
						throw new Error('SSR props do not support named array properties');
					for (let index = 0; index < value.length; index++) {
						if (index) bytes++;
						const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
						if (descriptor && (!('value' in descriptor) || descriptor.enumerable !== true || descriptor.writable !== true || descriptor.configurable !== true)) throw new Error('SSR props do not support accessors');
						visit(descriptor ? descriptor.value : undefined, depth + 1);
					}
				} else {
					const prototype = Object.getPrototypeOf(value);
					if (prototype !== null && prototype !== Object.prototype) throw new Error('SSR props require plain records without class or custom prototypes');
					let index = 0;
					for (const key of Reflect.ownKeys(value)) {
						if (typeof key !== 'string') throw new Error('SSR props do not support symbol properties');
						const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
						if (!('value' in descriptor)) throw new Error('SSR props do not support accessors');
						bytes += (index++ ? 1 : 0) + encodedBytes(key) + 1;
						visit(descriptor.value, depth + 1);
					}
				}
				path.delete(value);
			} else throw new Error('SSR props support only plain records, arrays, and scalar data');
			if (bytes > 65536) throw new Error('SSR snapshot data cost exceeds 65536 bytes');
		}
		visit(props, 0);
		if (bytes > 16384) throw new Error('SSR props: snapshot input length limit exceeded');
		if (limit) throw new Error(limit);
		function copy(value: Data): Data {
			if (value === null || typeof value !== 'object') return value;
			const result = Array.isArray(value) ? new Array(value.length) : Object.create(Object.getPrototypeOf(value));
			for (const key of Reflect.ownKeys(value)) {
				if (Array.isArray(value) && key === 'length') continue;
				const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
				Object.defineProperty(result, key, { ...descriptor, value: copy(descriptor.value) });
			}
			return result;
		}
		copies++;
		return copy(props);
	} catch (error) { if (error instanceof Error) return error; throw error; }
}
