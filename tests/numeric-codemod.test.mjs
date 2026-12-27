// SilicTS N1 SDK migration tests. Project license not selected.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { BindingRegistry } from '../compiler/bindings.mjs';
import { createBuiltinRegistry } from '../compiler/builtins.mjs';
import { selectSdk } from '../compiler/sdk-selection.mjs';
import { previewMachineTypes } from '../compiler/sound.mjs';
import { installExceptionTypeProjection } from '../compiler/exception-types.mjs';
import { installMachineDeclarations } from '../compiler/numeric-representation.mjs';
import { commonType, numericTypes } from '../compiler/numeric-rules.mjs';
import { previewSdk } from '../tools/numeric-codemod.mjs';

const root = path.resolve(import.meta.dirname, '..');
const sdk = path.join(root, 'sdk');
const { files, report } = previewSdk();
const lib = 'lib/silicts.d.ts';
const sources = new Map([...files].map(([file, text]) => [file, ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)]));

test('7a covers the reviewed SDK inventory deterministically and preserves runtime names', () => {
	assert.deepEqual(previewSdk(), { files, report });
	assert.deepEqual(report, []);
	for (const [file, src] of sources) {
		const original = fs.readFileSync(path.join(sdk, file), 'utf8');
		assert.equal(files.get(file), original, file);
		function check(node) {
			// Awaited<T> asks whether U is any plain value. No value has the type of such a test.
			const isAsked = ts.isUnionTypeNode(node.parent ?? node) && ts.isConditionalTypeNode(node.parent.parent) && node.parent.parent.extendsType === node.parent;
			if (node.kind === ts.SyntaxKind.NumberKeyword && !isAsked) {
				assert.equal(file, 'primitives.d.ts');
				assert.ok(ts.isIntersectionTypeNode(node.parent));
				assert.equal(node, node.parent.types[0]);
				assert.ok(ts.isTypeAliasDeclaration(node.parent.parent));
			}
			ts.forEachChild(node, check);
		}
		check(src);
	}
	assert.match(files.get('ssr/index.ts'), /typeof value !== 'number'/);
	assert.match(files.get('canvas/index.ts'), /const number = Number\(value\)/);
	assert.match(files.get('hardware/definitions.d.ts'), /\{ number: u8;/);
	assert.ok(report.every(row => row.file.startsWith('sdk/') && row.reason && row.line > 0 && !row.needsReview));
	assert.match(files.get('json/types.ts'), /type JsonValue = .*f64/);
	assert.match(files.get('fs/types.ts'), /size: i64; mtimeMs: i64/);
	assert.match(files.get('audio/encoded.ts'), /decodedFrames: u64/);
	assert.match(files.get('websocket/client.ts'), /left: i64/);
});

test('machine expressions preserve validation and widen before scaling or extracting fields', () => {
	const deadline = files.get('system/deadline.ts');
	assert.match(deadline, /remainingMilliseconds\(deadline: i64\): int/);
	assert.match(deadline, /if \(deadline <= now\) return 0;[\s\S]*i32\(1 \+ \(us - 1\) \/ 1000\)/);
	assert.match(files.get('sntp/index.ts'), /i64\(data.readUInt32BE\(44\)\) \* 1000/);
	const ws = files.get('websocket/client.ts');
	assert.match(ws, /const info = i64\(frameHeader/);
	assert.match(ws, /c.left < available \? int\(c.left\) : available/);
	assert.match(files.get('canvas/index.ts'), /radius: f32 = 0/);
	assert.match(files.get('audio/index.ts'), /bytes % 2 !== 0/);
	assert.match(files.get('thread/index.ts'), /priority !== 0 && priority !== 1 && priority !== 2/);
	assert.match(files.get('hardware/peripherals/rmt.ts'), /duration0 < 1 \|\| duration0 > 32767/);
	assert.match(fs.readFileSync(path.join(sdk, 'audio/index.ts'), 'utf8'), /bytes % 2 !== 0/);
});

// Resolve only generated files in memory. Do not scan or type-check applications.
function bind(probe, project) {
	const inputs = new Map([...files].map(([file, text]) => [path.join(sdk, file), text]));
	const testFile = path.join(sdk, '__n1_probe.ts');
	inputs.set(testFile, probe);
	const { compilerOptions } = ts.readConfigFile(path.join(root, 'tsconfig.json'), ts.sys.readFile).config;
	const { options } = ts.parseJsonConfigFileContent({ compilerOptions, files: [...inputs.keys()] }, ts.sys, root);
	const host = ts.createCompilerHost(options);
	host.getSourceFile = (file, version) => {
		const text = inputs.get(path.resolve(file));
		return text === undefined ? undefined : ts.createSourceFile(file, text, version, true);
	};
	installExceptionTypeProjection(host);
	if (project) installMachineDeclarations(host, sdk);
	const program = ts.createProgram([...inputs.keys()], options, host);
	const diagnostics = ts.getPreEmitDiagnostics(program);
	assert.deepEqual(diagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')), []);
	const checker = program.getTypeChecker();
	const result = {};
	for (const statement of program.getSourceFile(testFile).statements) {
		if (!ts.isVariableStatement(statement)) continue;
		for (const item of statement.declarationList.declarations) {
			if (item.initializer) result[item.name.text] = checker.typeToString(checker.getTypeAtLocation(item));
		}
	}
	return result;
}

test('S10 Math preserves integer and float kinds and the generated SDK binds in both editor and projected mode', () => {
	const sample = [
		"import { state, stateTuple } from '@uvm/ui';",
		"import { timer } from '@silicts/system';",
		'const counter = state(0), group = stateTuple([0, 1.5]);',
		'counter.value = 2; group[0].value = 3;',
		'const microseconds = timer.getMicroseconds();',
		'const fractionSign = Math.sign(0.25);',
		'const maximum = Math.max(2, 3.5), root = Math.sqrt(2), doubleRoot = Math.sqrt(f64(2));',
		'const mixed = Math.pow(f32(2), f64(3));',
		'const base = Math.pow(f32(2), 3), exponent = Math.pow(2.5, f32(3));',
		'const typed = Math.pow(f32(2), int(3)), adapted = Math.min(1.5, f32(2), u16(3));',
		'const buffer = Buffer.alloc(8);',
		'const mapped = buffer.map((value, index) => value + index);',
		'const filtered = buffer.filter((value, index) => value > index);',
		'const reduced = buffer.reduce((previous, current) => previous + current);',
		'const product = Math.imul(42, 1);',
		'const leading = Math.clz32(1);',
	];
	const expected = {
		counter: 'State<i32>', group: '[State<i32>, State<f32>]', microseconds: 'i64',
		maximum: 'f32', root: 'f32', doubleRoot: 'f64',
		fractionSign: 'f32', mixed: 'f64', product: 'i32', leading: 'i32',
		base: 'f32', exponent: 'f32', typed: 'f32', adapted: 'f32',
		buffer: 'Buffer', mapped: 'Uint8Array<ArrayBuffer>', filtered: 'Uint8Array<ArrayBuffer>', reduced: 'u8',
	};
	sample.push(...numericTypes.map(kind => 'declare const v_' + kind + ': ' + kind + ';'));
	for (const kind of numericTypes) {
		const value = 'v_' + kind;
		const float = kind.startsWith('f');
		for (const other of numericTypes) {
			const key = 'pair_' + kind + '_' + other;
			const result = commonType([kind, other], { pointer: 32 });
			if (result !== commonType([kind, other], { pointer: 64 })) continue; // The checker owns target selection.
			sample.push('const ' + key + ' = Math.max(' + value + ', v_' + other + ');');
			expected[key] = result;
		}
		for (const method of ['abs', 'sign', 'min', 'max', 'floor', 'ceil', 'round', 'trunc', 'sqrt', 'sin', 'cos', 'tan', 'log', 'exp', 'pow']) {
			const key = method + '_' + kind;
			const args = ['min', 'max', 'pow'].includes(method) ? value + ', ' + value : value;
			sample.push('const ' + key + ' = Math.' + method + '(' + args + ');');
			expected[key] = float ? kind : method === 'sign' ? 'i32' :
				['abs', 'min', 'max', 'floor', 'ceil', 'round', 'trunc'].includes(method) ? kind : 'f32';
		}
	}
	assert.deepEqual(bind(sample.join('\n'), false), expected);
	const projected = Object.fromEntries(Object.entries(expected).map(([key, value]) => [key, value.replaceAll('f64', 'number')]));
	assert.deepEqual(bind(sample.join('\n'), true), projected);
});

test('the complete generated SDK passes machine expression checks and preserves numeric call-site widths', t => {
	// The binding registry verifies the exact contents on disk. Supply
	// the generated files under their own SDK root, as in a real build.
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'silicts-preview-'));
	t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
	const sdk = path.join(temp, 'sdk');
	const entry = path.join(temp, 'main.ts');
	const sources = [entry];
	for (const [file, text] of files) {
		const dest = path.join(sdk, file);
		fs.mkdirSync(path.dirname(dest), { recursive: true });
		fs.writeFileSync(dest, text);
		sources.push(dest);
	}
	fs.writeFileSync(entry, `
		import { child, attribute, each, Writer, Child } from '@silicts/ssr';
		import { Shared, SharedData, SharedScalar, SharedValue, Frozen } from '@silicts/thread';
		declare const sink: Writer;
		declare const lo: i32;
		declare const hi: u64;
		declare const packed: PackedArray<u64>;
		declare const real: f32;
		declare const precise: f64;
		const defaultChild: Child = real;
		const defaultScalar: SharedScalar = real;
		const defaultValue: SharedValue = real;
		const preciseChild: Child<f64> = precise;
		const preciseScalar: SharedScalar<f64> = precise;
		const preciseValue: SharedValue<f64> = precise;
		const signed: Child<i32> = lo;
		const wide: Child<u64> = hi;
		child(sink, lo);
		child(sink, hi + 1);
		attribute(sink, 'x', lo + 1, false, false);
		attribute(sink, 'y', hi, false, false);
		const values: u64[] = [hi];
		each(values, value => value + 2);
		interface Payload { x: i32; y: u64; values: PackedArray<u64>; }
		const record: SharedData<Payload> = { x: lo, y: hi, values: packed };
		const frozen: Frozen<Payload> = record;
		const a = frozen.x, b = frozen.y, c = frozen.values[0];
		const signedCell = new Shared(lo);
		const unsignedCell = new Shared<u64>(hi + 1);
		const alias = unsignedCell;
		const signedValue = signedCell.value, unsignedValue = alias.value;
	`);
	const catalog = selectSdk('machine', sdk);
	const options = {
		target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
		paths: Object.fromEntries(Object.entries(catalog.sourceModules).map(([name, file]) => [name, [file]])),
		noLib: true, noEmit: true, types: [], strict: true, noImplicitOverride: true, exactOptionalPropertyTypes: true,
		noImplicitReturns: true, jsx: ts.JsxEmit.Preserve,
	};
	const host = ts.createCompilerHost(options);
	installExceptionTypeProjection(host);
	installMachineDeclarations(host, sdk);
	const program = ts.createProgram(sources, options, host);
	assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => [d.code, d.messageText]), []);
	const source = program.getSourceFile(entry);
	const checker = program.getTypeChecker();
	const registry = new BindingRegistry(program, checker, catalog);
	const builtins = createBuiltinRegistry(program, {
		sdk, numerics: 'machine', nativeTypes: registry.nativeTypes,
		nativeSymbols: [registry.natives, registry.resources, registry.methods, registry.callbacks, registry.nativeMethods]
			.flatMap(group => [...group.keys()]),
	});
	const preview = pointer => previewMachineTypes(program, { builtins, pointer, numerics: 'machine', primitiveFile: path.join(sdk, 'primitives.d.ts') });
	const result = preview(32);
	for (const { diagnostics } of [result, preview(64)])
		assert.deepEqual(diagnostics.map(d => [d.code, d.file?.fileName, d.messageText]), []);
	assert.ok([...result.kinds.keys()].some(n => n.getSourceFile().fileName.endsWith('/http/client-core.ts')));
	const calls = [...result.conversions].filter(([arg]) => arg.getSourceFile() === source &&
		(ts.isCallExpression(arg.parent) || ts.isArrowFunction(arg.parent)));
	assert.deepEqual(calls.map(([arg, conversion]) => [arg.getText(), conversion.to]), [
		['lo', 'i32'], ['hi + 1', 'u64'], ['lo + 1', 'i32'], ['hi', 'u64'], ['value + 2', 'u64'],
	]);
	const locals = new Map([...result.bindings].filter(([d]) => d.getSourceFile() === source).map(([d, k]) => [d.name.text, k]));
	for (const [name, kind] of Object.entries({ signed: 'i32', wide: 'u64', value: 'u64', a: 'i32', b: 'u64', c: 'u64',
		signedValue: 'i32', unsignedValue: 'u64' }))
		assert.equal(locals.get(name), kind, name);
});

function members(file, type) {
	const source = sources.get(file);
	const declarations = type ? source.statements.find(s => s.name?.text === type).members : source.statements;
	return function member(name) {
		const found = declarations.find(d => d.name?.getText() === name || name === '[]' && ts.isIndexSignatureDeclaration(d));
		assert.ok(found, file + ' ' + type + '.' + name);
		return found;
	};
}

test('S15 separates valid clock counters, fallible dates, calendar fields, timer IDs and animation time', () => {
	const date = members(lib, 'Date'), ctor = members(lib, 'DateConstructor');
	assert.equal(ctor('now').type.getText(), 'i64');
	for (const name of ['parse', 'UTC']) assert.equal(ctor(name).type.getText(), 'f64');
	for (const name of ['valueOf', 'getTime']) assert.equal(date(name).type.getText(), 'f64');
	for (const name of ['getUTCFullYear', 'getUTCMonth', 'getUTCDate', 'getUTCDay', 'getUTCHours',
		'getUTCMinutes', 'getUTCSeconds', 'getUTCMilliseconds', 'getTimezoneOffset'])
		assert.equal(date(name).type.getText(), 'int');
	assert.match(files.get(lib), /new\(value: NativeNumeric \| string \| Date\): Date/);
	const timer = members('timers.d.ts');
	for (const name of ['setTimeout', 'setInterval', 'requestAnimationFrame']) {
		assert.equal(timer(name).type.getText(), 'u32');
		if (name !== 'requestAnimationFrame') assert.equal(timer(name).parameters[1].type.getText(), 'int');
	}
	for (const name of ['clearTimeout', 'clearInterval', 'cancelAnimationFrame'])
		assert.equal(timer(name).parameters[0].type.getText(), 'u32 | undefined');
	assert.equal(timer('requestAnimationFrame').parameters[0].type.parameters[0].type.getText(), 'f64');
	let validated = 0;
	const exactTimeouts = [];
	function checkTimeout(node) {
		if (node.name?.text === 'timeoutMs' && node.type) {
			// The private audio validator receives int.tryFrom(wait). Its
			// result must be a definite int before the native call.
			const file = node.getSourceFile().fileName;
			const validator = file === 'audio/index.ts' && ts.isParameter(node) &&
				ts.isFunctionDeclaration(node.parent) && node.parent.name?.text === 'timeout';
			if (validator) {
				assert.equal(node.type.getText(), 'int | undefined');
				assert.equal(node.parent.type.getText(), 'int');
				validated++;
			} else if ((file === 'audio/types.ts' && ts.isParameter(node) && ts.isMethodSignature(node.parent) &&
				node.parent.parent.name?.text === 'AudioDevice') ||
				(file === 'sntp/index.ts' && ts.isPropertySignature(node) && node.parent.name?.text === 'QueryOptions')) {
				// Preserve the caller's width through the exact conversion so
				// fractional timeouts cannot silently truncate to valid values.
				const type = node.parent.typeParameters.find(p => p.name.text === node.type.getText());
				assert.ok(node.questionToken);
				assert.equal(type.constraint.getText(), 'NativeNumeric');
				assert.equal(type.default.getText(), 'int');
				exactTimeouts.push(node.parent.name.text);
			} else assert.equal(node.type.getText(), 'int', file);
		}
		ts.forEachChild(node, checkTimeout);
	}
	for (const src of sources.values()) checkTimeout(src);
	assert.equal(validated, 1);
	assert.deepEqual(exactTimeouts.sort(), ['QueryOptions', 'drain', 'read', 'write']);
});

test('S16 lengths and callback indexes are signed, code units are u16', () => {
	for (const type of ['Array', 'ReadonlyArray']) {
		const array = members(lib, type);
		for (const name of ['length', 'indexOf', 'findIndex']) assert.equal(array(name).type.getText(), 'int');
		assert.equal(array('[]').parameters[0].type.getText(), 'int');
		assert.equal(array('keys').type.getText(), 'ArrayIterator<int>');
		assert.equal(array('entries').type.getText(), 'ArrayIterator<[int, T]>');
		assert.equal(array('map').parameters[0].type.parameters[2].type.getText(), 'int');
	}
	assert.equal(members(lib, 'Array')('push').type.getText(), 'int');
	for (const type of ['ReadonlyMap', 'ReadonlySet']) assert.equal(members(lib, type)('size').type.getText(), 'int');
	for (const name of ['byteLength', 'byteOffset']) assert.equal(members(lib, 'ArrayBufferView')(name).type.getText(), 'int');
	const string = members(lib, 'String');
	assert.equal(string('charCodeAt').type.getText(), 'u16');
	for (const name of ['length', 'indexOf', 'search']) assert.equal(string(name).type.getText(), 'int');
});

test('S17 element types flow through indexing, callbacks, iterator entries and binary reads/writes', () => {
	const widths = { Int8: 'i8', Uint8: 'u8', Uint8Clamped: 'u8', Int16: 'i16', Uint16: 'u16', Int32: 'i32', Uint32: 'u32', Float32: 'f32', Float64: 'f64' };
	for (const [storage, kind] of Object.entries({ ...widths, Packed: 'T' })) {
		const array = members(storage === 'Packed' ? 'primitives.d.ts' : lib, storage + 'Array');
		assert.equal(array('[]').type.getText(), kind);
		assert.equal(array('at').type.getText(), kind + ' | undefined');
		assert.equal(array('entries').type.getText(), 'ArrayIterator<[int, ' + kind + ']>');
		assert.equal(array('values').type.getText(), 'ArrayIterator<' + kind + '>');
		for (const method of ['map', 'filter', 'reduce']) {
			const overloads = array(method).parent.members.filter(m => m.name?.text === method);
			assert.equal(overloads.length, 2);
			for (const overload of overloads) {
				const callback = overload.parameters[0].type;
				const accumulator = method === 'reduce' && overload.typeParameters ? 'U' : kind;
				assert.equal(callback.type.getText(), method === 'filter' ? 'boolean' : accumulator);
				assert.deepEqual(callback.parameters.slice(1, 3).map(p => p.type.getText()), [kind, 'int']);
				if (method === 'reduce') {
					assert.equal(callback.parameters[0].type.getText(), accumulator);
					assert.equal(overload.type.getText(), accumulator);
				}
			}
		}
		assert.equal(array('fill').parameters[0].type.getText(), kind);
	}
	assert.equal(members('hardware/types.ts', 'SerialBuffer')('[]').type.getText(), 'u8');
	for (const [name, kind] of Object.entries({ ...widths, U64: 'u64', I64: 'i64' })) {
		if (name === 'Uint8Clamped') continue;
		const data = members(name.endsWith('64') && kind !== 'f64' ? 'buffer.d.ts' : lib, 'DataView');
		assert.equal(data('get' + name).type.getText(), kind);
		assert.deepEqual(data('set' + name).parameters.slice(0, 2).map(p => p.type.getText()), ['int', kind]);
	}
	const buffer = members('buffer.d.ts', 'Buffer');
	for (const [storage, kind] of Object.entries({ UInt8: 'u8', Int8: 'i8', UInt16: 'u16', Int16: 'i16', UInt32: 'u32', Int32: 'i32', UInt64: 'u64', Int64: 'i64', Float: 'f32', Double: 'f64' })) {
		for (const order of storage.endsWith('8') ? [''] : ['LE', 'BE']) {
			const read = buffer('read' + storage + order), write = buffer('write' + storage + order);
			assert.equal(read.type.getText(), kind);
			assert.equal(read.parameters[0].type.getText(), 'int');
			assert.deepEqual(write.parameters.map(p => p.type.getText()), [kind, 'int']);
			assert.equal(write.type.getText(), 'int');
		}
	}
});
