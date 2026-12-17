// SilicTS N1 binary64 alias and declaration ownership. Project license not selected.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { compileFileArtifact, compileSource } from '../compiler/index.mjs';
import { numericRepresentation } from '../compiler/numeric-representation.mjs';
import { inSdkDirectory } from '../compiler/sdk-selection.mjs';
import { checkProject, formatSourceDiagnostic } from '../compiler/source-check.mjs';
import { SDK_MODULES } from '../sdk/catalog.mjs';

const ordinary = {};
const machine = { ...ordinary, numerics: 'machine' };

test('SDK selection rejects sources outside the SDK including other Windows drives', () => {
	const sdk = path.resolve('sdk');
	assert.equal(inSdkDirectory(sdk, path.join(sdk, 'system/index.ts')), true);
	assert.equal(inSdkDirectory(sdk, path.resolve('sdk-copy/system/index.ts')), false);
	if (process.platform === 'win32') assert.equal(inSdkDirectory('C:/project/sdk', 'E:/project/app.ts'), false);
});

test('the classifier distinguishes a writable number from a literal and native brands', () => {
	for (const [flags, exact, like] of [
		[ts.TypeFlags.Number, true, true],
		[ts.TypeFlags.NumberLiteral, false, true],
		[ts.TypeFlags.NumberLiteral | ts.TypeFlags.EnumLiteral, false, true],
		[ts.TypeFlags.Intersection, false, false],
		[ts.TypeFlags.BigInt, false, false],
	]) assert.deepEqual(numericRepresentation({ flags }), { exact, like });
});

test('the checked-in SDK uses f64 for binary64 and rejects number annotations', () => {
	const source = 'let x: f64 = 5; console.log(x * 3);';
	assert.deepEqual(compileSource(source, machine), compileSource(source, ordinary));
	assert.throws(() => compileSource(source.replace('f64', 'number')), /instead of number/);
});

test('binary64 annotations preserve UVM39 paths through closures, lists, classes and JSON', () => {
	const source = `
		interface Point { x: f64; y: f64 }
		class Scale {
			constructor(readonly factor: f64) {}
			scale(x: f64): f64 { return this.factor * x; }
		}
		function run(x: f64, y: f64 = 2): f64 {
			const scale = new Scale(y);
			const twice = (a: f64): f64 => a * 2;
			const p: Point = JSON.parse<Point>('{"x":1,"y":2}');
			const values: f64[] = [x, p.x, p.y];
			const next = values.map((v: f64): f64 => v + 1);
			const total = next.reduce<f64>((sum, v): f64 => sum + v, 0);
			return scale.scale(twice(total));
		}
		console.log(run(5));`;
	const binary = compileSource(source, ordinary);
	assert.equal(binary.toString('ascii', 0, 4), 'UVMd');
	assert.deepEqual(binary, compileSource(source, machine));
});

test('machine mode does not rewrite local f64 spellings or other native widths', () => {
	const source = "type f64 = string; function f64(s: string): f64 { return s + '!'; } console.log(f64('ok'));";
	assert.deepEqual(compileSource(source, machine), compileSource(source, ordinary));
	assert.doesNotThrow(() => compileSource('function left(x:f32): f64 {return x;} console.log(left(f32(3)));', machine));
	assert.throws(() => compileSource('let x: any = 2; console.log(x);', machine), /any is not supported/);
});

function copiedSdk(t) {
	const project = fs.mkdtempSync(path.join(os.tmpdir(), 'silicts-numeric-sdk-'));
	t.after(() => fs.rmSync(project, { recursive: true, force: true }));
	const original = path.resolve(import.meta.dirname, '../sdk');
	const sdkDirectory = path.join(project, 'generated-sdk');
	fs.cpSync(original, sdkDirectory, { recursive: true, filter: file => fs.statSync(file).isDirectory() || file.endsWith('.ts') });
	return { project, original, sdkDirectory };
}

test('both compiler entry points select the generated SDK and reject declaration overlays', t => {
	const { project, original, sdkDirectory } = copiedSdk(t);
	const options = { ...machine, sdkDirectory };
	const primitives = path.join(sdkDirectory, 'primitives.d.ts');
	fs.appendFileSync(primitives, '\ntype GeneratedDouble = f64;\n');
	const entry = path.join(project, 'main.ts'), config = path.join(project, 'tsconfig.json');
	const source = "import { timer } from '@silicts/system'; const x: GeneratedDouble = f64(timer.getMicroseconds()); console.log(x);";
	fs.writeFileSync(entry, source);
	fs.writeFileSync(config, JSON.stringify({
		compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler',
			paths: Object.fromEntries(Object.entries(SDK_MODULES).map(([name, file]) => [name, [file]])) },
		files: [entry, ...ts.sys.readDirectory(original, ['.d.ts'])],
	}));
	assert.deepEqual(checkProject(config, options).map(formatSourceDiagnostic), []);
	assert.deepEqual(compileFileArtifact(entry, options).binary, compileSource(source.replace('GeneratedDouble', 'f64'), ordinary));
	assert.throws(() => compileFileArtifact(entry, ordinary), /GeneratedDouble/);
	assert.throws(() => checkProject(config, { ...options, virtualFiles: new Map([[primitives, 'type f64 = string;']]) }), /trusted SDK/);
	assert.throws(() => compileFileArtifact(entry, { ...options, files: { [primitives]: 'type f64 = string;' } }), /trusted SDK/);
});

test('generated SDK preserves Canvas, Video and numeric constructor identities', t => {
	const { sdkDirectory } = copiedSdk(t);
	const options = { ...machine, fileName: path.resolve(import.meta.dirname, '../examples/widgets/numeric-case.tsx') };
	const source = `
		import { View, render } from '@silicts/ui';
		import { Canvas, Video } from '@silicts/widgets';
		import { createCanvasRef } from '@silicts/canvas';
		import { createVideoRef } from '@silicts/video';
		import { createDisplay } from '@silicts/display';
		import font from './assets/fonts/DejaVuSans.ttf';
		const paint = createCanvasRef();
		const movie = createVideoRef();
		function App() {
			return <View style={{ fontFamily: font }}>
				<Canvas ref={paint} width={80} height={64}/>
				<Video ref={movie} width={80} height={64}/>
			</View>;
		}
		console.log(u8(1) == u8(2));
		render(App, { display: createDisplay() });`;
	const expected = compileSource(source, options);
	assert.deepEqual(compileSource(source, { ...options, sdkDirectory }), expected);
});
