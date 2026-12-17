// SilicTS host-only SDK boundary for deadline tests. Project license not selected.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

export function source(name) {
	return readFileSync(new URL('../sdk/' + name + '.ts', import.meta.url), 'utf8');
}

// Node's transpiler leaves the SDK's checked integer constructors as calls.
function integer(min, max) {
	const tryFrom = value => Number.isInteger(value) && value >= min && value <= max ? (value === 0 ? 0 : value) : undefined;
	return Object.assign(value => {
		const result = tryFrom(value);
		assert.notEqual(result, undefined, 'invalid checked integer ' + value);
		return result;
	}, { tryFrom });
}
const i32 = integer(-2147483648, 2147483647), u16 = integer(0, 65535), u8 = integer(0, 255);

export function sdk(name, imports = {}) {
	let text = source(name);
	// Emulate only the i64 division. The outer i32 cast must still reject
	// fractions, non-finite values and overflow just like the compiled SDK.
	if (name === 'system/deadline') text = text.replace('(us - 1) / 1000', 'Math.trunc((us - 1) / 1000)');
	const js = ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
	const exports = {};
	new Function('require', 'exports', 'int', 'i32', 'u16', 'u8', js)(
		id => imports[id] ?? assert.fail(id), exports, i32, i32, u16, u8);
	return exports;
}
export function clock(getMicroseconds) {
	const system = { timer: { getMicroseconds } };
	return { '../system/index': system, '../system/deadline': sdk('system/deadline', { './index': system }) };
}
