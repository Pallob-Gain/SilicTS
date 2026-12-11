// SilicTS recoverable JSON conformance inputs. Project license not selected.
const valid = [
	'null', 'true', 'false', '0', '-0', '-12.75e+2', '1e309',
	'"hello"', '"literal 😀"', '"escaped \\ud83d\\ude00"',
	'"\\b\\f\\n\\r\\t\\/\\\\\\\""',
	'"\\u0000\\u001f\\u007f\\u00e9\\u4e2d"',
	'"é\\n😀\\t中"', '"\\ud800\\udc00\\udbff\\udfff"',
	'[]', '{}', '[1,null,false,"x"]',
	'{"name":"device","reading":23.5,"nested":{"ready":true}}',
	'{"duplicate":1,"duplicate":2}', '{"__proto__":{"polluted":true},"constructor":7}',
	' \t\r\n { "1": 1, "0": 0, "other": [] } \n',
];
const invalid = [
	'', ' ', '{bad', '[1,]', '{"x":1,}', '{"x" 1}', '{"x":}',
	'null false', 'undefined', 'NaN', 'Infinity', '01', '-01', '-', '.1', '1.', '1e', '1e+',
	'"unfinished', '"\\q"', '"\\uZZZZ"', '"\\u123"', '"raw\nnewline"',
	'"\\ud800"', '"\\udc00"', '"\\ud800\\u0041"',
	'trué', 'nul😀', 'falsé', '1eé', '"\\ud83dé"', '"\\ué123"',
	'"\\ud83d\\ud83d"', '"\\ud83d\\ude0"', '\u00a0null', 'null\u00a0',
];
export const jsonCases = [
	{
		name: 'recoverable JSON matches Node for supported valid data',
		source: `import { tryParse } from '@silicts/json';
function check(text: string): void {
	const parsed = tryParse(text);
	console.log(parsed.ok, JSON.stringify(parsed.value), parsed.error.length === 0);
}
${valid.map(value => `check(${JSON.stringify(value)});`).join('\n')}`,
		logs: valid.map(value => `true ${JSON.stringify(JSON.parse(value))} true`),
	},
	{
		name: 'malformed JSON rejects recoverably and permits the next request',
		source: `import { tryParse } from '@silicts/json';
function reject(text: string): void {
	const parsed = tryParse(text);
	console.log(parsed.ok, parsed.value === null, parsed.error.length > 0);
}
${invalid.map(value => `reject(${JSON.stringify(value)});`).join('\n')}
console.log('next request', tryParse('{"ok":true}').ok);`,
		logs: [...invalid.map(() => 'false true true'), 'next request true'],
	},
	{
		name: 'JSON enforces UTF-8 byte boundaries and scans large text without changing limits',
		source: `import { tryParse } from '@silicts/json';
function ascii(): void {
	const exact = tryParse('"' + 'x'.repeat(16382) + '"');
	const value = exact.value;
	console.log('ascii', exact.ok, typeof value === 'string' && value.length === 16382);
	console.log('ascii over', tryParse('"' + 'x'.repeat(16383) + '"').ok);
}
function unicode(): void {
	const exact = tryParse('"' + 'é'.repeat(8191) + '"');
	const value = exact.value;
	console.log('unicode', exact.ok, typeof value === 'string' && value.length === 8191);
	console.log('unicode over', tryParse('"' + 'é'.repeat(8192) + '"').ok);
}
function escaped(): void {
	const result = tryParse('"' + '\\\\n'.repeat(256) + '"');
	const value = result.value;
	console.log('escapes', result.ok, typeof value === 'string' && value.length === 256);
}
ascii(); unicode(); escaped(); console.log('still alive', tryParse('true').ok);`,
		logs: ['ascii true true', 'ascii over false', 'unicode true true', 'unicode over false',
			'escapes true true', 'still alive true'],
	},
	{
		name: 'JSON limits and null prototype objects prevent unsafe request expansion',
		source: `import { tryParse, limits } from '@silicts/json';
function limitsTest(): void {
	console.log('limits', limits.maxLength, limits.maxDepth, limits.maxValues);
	console.log('depth', tryParse('['.repeat(8) + '0' + ']'.repeat(8)).ok,
		tryParse('['.repeat(9) + '0' + ']'.repeat(9)).ok);
	console.log('depth escapes', tryParse('['.repeat(8) + '"\\\\ud83d\\\\ude00"' + ']'.repeat(8)).ok);
	console.log('length', tryParse(' '.repeat(16383) + '0').ok, tryParse(' '.repeat(16384) + '0').ok);
	console.log('values', tryParse('[' + '0,'.repeat(254) + '0]').ok,
		tryParse('[' + '0,'.repeat(255) + '0]').ok);
}
function prototypeTest(): void {
	const result = tryParse('{"__proto__":{"polluted":true},"constructor":7}');
	const value = result.value;
	if (value === null || typeof value !== 'object') throw new Error('Expected a JSON object');
	console.log('prototype', result.ok, Object.getPrototypeOf(value) === null,
		Object.hasOwn(value, '__proto__'));
}
limitsTest(); prototypeTest(); console.log('alive');`,
		logs: ['limits 16384 8 256', 'depth true false', 'depth escapes true', 'length true false',
			'values true false', 'prototype true true true', 'alive'],
	},
];
