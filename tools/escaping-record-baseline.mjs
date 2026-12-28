// SilicTS fixed AOT escaping-record helper census. Project license not selected.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const fixture = join(root, 'tests/fixtures/escaping-record');
// Keep the original control and helper counts frozen. The machine fixture
// differs only in the type spelling of its exact, bounded integer inputs.
export const machineFixture = readFileSync(join(fixture, 'main.ts'), 'utf8')
	.replace(/:\s*number\b/g, ': int');

export function helperCensus(ir) {
	const functions = {};
	let total = 0;
	// A function with a private body is counted there. Its entry only passes
	// the parameters on.
	const own = new Set([...ir.matchAll(/^define [^\n@]*@(uvm_aot_fn_\d+)_body\(/gm)].map(match => match[1]));
	for (const [, name, inner, body] of ir.matchAll(/^define [^\n@]*@(uvm_aot_fn_\d+)(_body)?\([^\n]*\{([\s\S]*?)^\}/gm)) {
		if (own.has(name) && !inner) continue;
		const calls = {};
		for (const [, helper] of body.matchAll(/\bcall\b[^\n@]*@(uvm_aot_\w+)\(/g)) {
			calls[helper] = (calls[helper] ?? 0) + 1;
			total++;
		}
		functions[name] = Object.fromEntries(Object.keys(calls).sort().map(key => [key, calls[key]]));
	}
	if (!total) throw new Error('No AOT helpers found in the fixed IR');
	return { total, internal: (ir.match(/^define internal /gm) ?? []).length, functions };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	if (process.argv[2] !== '--update') throw new Error('Use --update after building the release AOT emitter');
	const target = resolve(root, process.env.CARGO_TARGET_DIR ?? 'target');
	const emitter = join(target, 'release', process.platform === 'win32' ? 'uvm-aot.exe' : 'uvm-aot');
	await mkdir(join(root, 'out'), { recursive: true });
	const scratch = await mkdtemp(join(root, 'out', 'escaping-record-'));
	try {
		const source = machineFixture;
		await writeFile(join(scratch, 'test.uvm'), compileSource(source, { fileName: 'fixture.ts' }));
		// Match buildAot({fixedShape:true}). Omitting the layout measures
		// the portable lowering instead of the native string operations.
		const version = execFileSync('rustc', ['-vV'], { encoding: 'utf8', windowsHide: true });
		const triple = /^host:\s*(\S+)/m.exec(version)?.[1];
		if (!triple) throw new Error('Missing Rust host triple');
		execFileSync(emitter, ['test.uvm', '--emit-llvm', 'test.ll', '--fixed-shape',
			'--target-triple', triple, '--emit-layout', 'layout.h'], { cwd: scratch, windowsHide: true });
		const report = helperCensus(await readFile(join(scratch, 'test.ll'), 'utf8'));
		await writeFile(join(root, 'out', 'escaping-record-current.json'), JSON.stringify(report, null, '\t') + '\n');
		console.log(report.total, 'calls in', Object.keys(report.functions).length, 'functions');
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}
