// SilicTS intrinsic identity boundary tests. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import ts from 'typescript';
import { createBuiltinRegistry, rejectTrustedOverrides, sdkDirectory } from '../compiler/builtins.mjs';
import { BindingRegistry } from '../compiler/bindings.mjs';
import { compileSource } from '../compiler/index.mjs';

const library = path.resolve('sdk/lib/silicts.d.ts');
const fixture = path.resolve('out/s1a/builtin-identity.ts');
function create(source, extra = new Map()) {
	const options = { noLib: true, strict: true, noEmit: true, target: ts.ScriptTarget.ES2022, types: [] };
	const host = ts.createCompilerHost(options), original = host.getSourceFile.bind(host);
	const overlays = new Map([[fixture, source], ...extra]);
	host.getSourceFile = (file, version, error, fresh) => overlays.has(path.resolve(file))
		? ts.createSourceFile(file, overlays.get(path.resolve(file)), version, true)
		: original(file, version, error, fresh);
	const program = ts.createProgram([library, fixture, path.join(sdkDirectory, 'primitives.d.ts'),
		path.join(sdkDirectory, 'buffer.d.ts'), path.join(sdkDirectory, 'timers.d.ts'), ...extra.keys()], options, host);
	return { program, checker: program.getTypeChecker(), source: program.getSourceFile(fixture) };
}
function named(source, name) {
	let found;
	const visit = node => { if (ts.isIdentifier(node) && node.text === name) found = node; ts.forEachChild(node, visit); };
	visit(source); return found;
}
test('intrinsics use selected declaration symbols and genuine Promise types', () => {
	const { program, checker, source } = create('const task = Promise.resolve(1); const integer = u8(1); setTimeout(() => {}, 1);');
	const registry = createBuiltinRegistry(program, { standardLibrary: library });
	assert.equal(registry.isGlobal(named(source, 'Promise'), 'Promise'), true);
	assert.equal(registry.isGlobal(named(source, 'setTimeout'), 'setTimeout'), true);
	assert.equal(registry.isType(checker.getTypeAtLocation(named(source, 'task')), 'Promise'), true);
	assert.equal(registry.intrinsics.get(registry.type('Promise')).kind, 'promise');
	assert.equal(registry.intrinsics.get(registry.type('PromiseLike')).kind, 'promise');
	assert.equal(registry.intrinsics.get(registry.value('Number')).kind, 'number-conversion');
	assert.equal(registry.isOwnedSource(program.getSourceFile(path.join(sdkDirectory, 'primitives.d.ts'))), true);
});
test('same-named application and ambient-module declarations do not become intrinsics', () => {
	const fake = path.resolve('out/s1a/foreign/sdk/primitives.d.ts');
	const { program, checker, source } = create('namespace Foreign { export interface Promise<T> { value: T } }\nlet task: Foreign.Promise<number>;\nfunction scope() { const Number = (value: string) => value; return Number("x"); }',
		new Map([[fake, 'export declare function u8(value: string): string;']]));
	const registry = createBuiltinRegistry(program, { standardLibrary: library });
	assert.equal(registry.isType(checker.getTypeAtLocation(named(source, 'task')), 'Promise'), false);
	assert.equal(registry.isGlobal(named(source, 'Number'), 'Number'), false);
	assert.equal(registry.isOwnedSource(program.getSourceFile(fake)), false);
	const fakeSymbol = checker.getSymbolAtLocation(program.getSourceFile(fake).statements[0].name);
	assert.equal(registry.intrinsics.has(fakeSymbol), false);
});
test('declaration content cannot be replaced by an application compiler host', () => {
	const { program } = create('', new Map([[library, 'interface Promise<T> { fabricated: T }']]));
	assert.throws(() => createBuiltinRegistry(program, { standardLibrary: library }), /Trusted declaration contents were replaced/);
});
test('application virtual inputs cannot overlay trusted SDK declarations', () => {
	assert.throws(() => rejectTrustedOverrides(new Map([[path.join(sdkDirectory, 'primitives.d.ts'), ''] ])), /cannot replace trusted SDK/);
	assert.throws(() => rejectTrustedOverrides(new Map([[path.join(sdkDirectory, 'canvas/types.ts'), ''] ])), /cannot replace trusted SDK/);
	assert.doesNotThrow(() => rejectTrustedOverrides(new Map([[path.resolve('out/s1a/app.d.ts'), ''] ])));
});

test('application merges cannot alter trusted constructors, methods or types', () => {
	for (const source of [
		'interface PromiseConstructor { resolve(value: number): Promise<string>; }',
		'interface ArrayConstructor { isArray(value: unknown): value is string[]; }',
		'interface Promise<T> { fabricated: T; }',
	]) {
		const { program } = create(source);
		assert.throws(() => createBuiltinRegistry(program, { standardLibrary: library }), /cannot augment trusted builtins/);
	}
});

const nativeFile = path.join(sdkDirectory, 'canvas/native.d.ts');
const typeFile = path.join(sdkDirectory, 'canvas/types.ts');
const canvasBinding = { source: nativeFile, export: 'mounted', id: 'silicts.canvas.mounted',
	parameters: ['canvasHandle'], result: 'boolean',
	handles: [{ source: typeFile, type: 'NativeCanvasHandle', kind: 'canvasHandle' }] };
function bind(program, natives = [canvasBinding]) {
	return new BindingRegistry(program, program.getTypeChecker(), { natives, resources: [], methods: [], callbacks: [] });
}
test('descriptor source contents are verified for declarations and handle type implementations', () => {
	for (const [file, replacement] of [
		[nativeFile, fs.readFileSync(nativeFile, 'utf8').replace('mounted(handle: NativeCanvasHandle): boolean', 'mounted(handle: NativeCanvasHandle): never')],
		[typeFile, fs.readFileSync(typeFile, 'utf8').replace('readonly __nativeCanvas: unique symbol', '')],
	]) {
		assert.notEqual(replacement, fs.readFileSync(file, 'utf8'), 'fixture must alter the selected declaration');
		const { program } = create('', new Map([[nativeFile, fs.readFileSync(nativeFile, 'utf8')], [file, replacement]]));
		assert.throws(() => bind(program), /Native binding source contents were replaced/);
	}
});
test('exact descriptor source checks also apply to installed external bindings', () => {
	// Use an existing non-SDK source to exercise the descriptor boundary without
	// creating a package or mutating disk. A manufactured host source is rejected.
	const file = path.resolve('examples/counter/src/main.ts');
	const { program } = create('', new Map([[file, 'export function nativeRead(): number { return 0; }']]));
	assert.throws(() => bind(program, [{ source: file, export: 'nativeRead', parameters: [], result: 'number' }]),
		/Native binding source contents were replaced/);
});
test('descriptor-owned native handle identities are marked without trusting copied properties', () => {
	const { program } = create('', new Map([[nativeFile, fs.readFileSync(nativeFile, 'utf8')]]));
	const bindings = bind(program), registry = createBuiltinRegistry(program, { nativeTypes: bindings.nativeTypes });
	assert.equal(bindings.nativeTypes.size, 1);
	for (const [symbol] of bindings.nativeTypes)
		assert.deepEqual(registry.intrinsics.get(symbol), { kind: 'native-type', representation: 'sdk:canvasHandle' });
	const replacement = fs.readFileSync(typeFile, 'utf8').replace('readonly __nativeCanvas: unique symbol', '');
	const altered = create('', new Map([[nativeFile, fs.readFileSync(nativeFile, 'utf8')], [typeFile, replacement]]));
	const source = altered.program.getSourceFile(typeFile);
	const declaration = source.statements.find(node => ts.isInterfaceDeclaration(node) && node.name.text === 'NativeCanvasHandle');
	const forged = altered.checker.getSymbolAtLocation(declaration.name);
	assert.throws(() => createBuiltinRegistry(altered.program, { nativeTypes: [[forged, 'canvasHandle']] }),
		/Trusted native type contents were replaced/);
});
test('the default compiler rejects SDK type overlays and foreign native signature augmentation', () => {
	const fileName = path.resolve('out/s1a/native-contract.ts');
	const handleOverlay = fs.readFileSync(typeFile, 'utf8').replace('readonly __nativeCanvas: unique symbol', '');
	assert.throws(() => compileSource('import { mounted } from "../../sdk/canvas/native"; import type { NativeCanvasHandle } from "../../sdk/canvas/types"; const fake: NativeCanvasHandle = {}; console.log(mounted(fake));',
		{ fileName, files: { [typeFile]: handleOverlay } }), /cannot replace trusted SDK/);
	const source = '/// <reference path="./native-extra.d.ts" />\nimport { acquire, mounted } from "../../sdk/canvas/native"; const value: never = mounted(acquire(0)); console.log(value);';
	const foreign = 'import "../../sdk/canvas/native"; declare module "../../sdk/canvas/native" { export function mounted(handle: import("../../sdk/canvas/types").NativeCanvasHandle): never; }';
	assert.throws(() => compileSource(source, { fileName, files: { 'native-extra.d.ts': foreign } }),
		/cannot augment native binding contracts/);
});
