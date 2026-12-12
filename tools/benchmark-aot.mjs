#!/usr/bin/env node
// uVM reproducible desktop AOT benchmark. Project license not yet selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, writeFile, stat } from 'node:fs/promises';
import { cpus, platform, arch, release } from 'node:os';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';
import { CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';
import { buildAot } from './aot.mjs';
import { decodeOutput } from './protocol.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const suffix = process.platform === 'win32' ? '.exe' : '.native';
const workloads = [
	{ name: 'arithmetic', source: `let result=0;let i=0;while(i<1000){result=(result+i*17)%65521;i++;}console.log(result);` },
	{ name: 'function-calls', source: `function next(value:number,index:number):number{return (value+index*17)%65521;}
		let result=0;let i=0;while(i<500){result=next(result,i);i++;}console.log(result);` },
	{ name: 'gpio-helpers', source: `import {gpio,toggle,read} from '@uvm/hardware';const led=gpio.output({pin:7});
		let i=0;while(i<500){toggle(led);i++;}console.log(read(led));` },
];

function parse(args) {
	const options = { iterations: 1000, samples: 7, warmup: 100, output: join(root, 'out', 'aot-benchmark'), opt: '2' };
	const names = { '--iterations': 'iterations', '--samples': 'samples', '--warmup': 'warmup', '--output': 'output', '--clang': 'clang', '--opt': 'opt' };
	const seen = new Set();
	for (let index = 0; index < args.length; index++) {
		if (args[index] === '--help') return { help: true };
		const key = names[args[index]];
		if (!key || seen.has(key)) throw new Error(`Unknown or repeated option: ${args[index]}`);
		seen.add(key);
		const value = args[++index];
		if (!value || value.startsWith('--')) throw new Error(`Missing value for ${args[index - 1]}`);
		options[key] = ['iterations', 'samples', 'warmup'].includes(key) ? Number(value) : value;
	}
	for (const [key, min, max] of [['iterations', 1, 100000], ['samples', 1, 51], ['warmup', 0, 10000]])
		if (!Number.isInteger(options[key]) || options[key] < min || options[key] > max) throw new Error(`${key} must be an integer from ${min} to ${max}`);
	options.output = resolve(options.output);
	return options;
}

function execute(executable, args) {
	const result = spawnSync(executable, args, { cwd: root, windowsHide: true, encoding: 'latin1',
		input: 'quit\n', timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
	if (result.error || result.status !== 0) throw new Error(result.error?.message ?? result.stderr ?? 'benchmark failed');
	return decodeOutput(result.stdout)[0];
}

function summarize(values) {
	const sorted = [...values].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	return { medianNs: sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2,
		minNs: sorted[0], maxNs: sorted.at(-1), samplesNs: values };
}

async function main() {
	const options = parse(process.argv.slice(2));
	if (options.help) {
		console.log('node tools/benchmark-aot.mjs [--iterations 1000] [--samples 7] [--warmup 100] [--output DIRECTORY] [--clang PATH] [--opt 2]\nBuilds release interpreter and LLVM executables, verifies behavior, and alternates timed runs. Results are desktop measurements, not microcontroller estimates.');
		return;
	}
	await mkdir(options.output, { recursive: true });
	const report = { format: 'uvm-aot-benchmark-v1', timestamp: new Date().toISOString(),
		host: { platform: platform(), arch: arch(), release: release(), cpu: cpus()[0]?.model },
		options, timing: 'In-process command execution, including managed frames/reset and resource limits; excludes process launch, package load, warmup, compilation, JSON and stdout.',
		results: [] };
	let first = true;
	for (const workload of workloads) {
		const input = join(options.output, `${workload.name}.uvm`);
		const binary = compileSource(workload.source, { packageVersion: CURRENT_PACKAGE_VERSION, fileName: join(options.output, `${workload.name}.ts`) });
		await writeFile(input, binary);
		const app = await buildAot({ input, output: join(options.output, `${workload.name}${suffix}`),
			clang: options.clang, opt: options.opt, emitIr: join(options.output, `${workload.name}.ll`) }, { build: first, quiet: true });
		first = false;
		const expected = execute(app.runtime, [input]);
		assert.deepEqual(execute(app.output, []), expected, 'Native behavior must match before measuring performance');
		const samples = { interpreter: [], native: [] };
		let instructions = 0;
		const args = ['--benchmark', String(options.iterations), '--warmup', String(options.warmup)];
		for (let sample = 0; sample < options.samples; sample++) {
			for (const backend of sample % 2 ? ['native', 'interpreter'] : ['interpreter', 'native']) {
				const result = backend === 'native' ? execute(app.output, args) : execute(app.runtime, [input, ...args]);
				assert.deepEqual(result.snapshot, expected, 'Timed commands must preserve the same observable result');
				assert.equal(result.instructions, expected.metrics.instructions * options.iterations);
				instructions = result.instructions;
				samples[backend].push(result.nsPerIteration);
			}
		}
		const interpreted = summarize(samples.interpreter), native = summarize(samples.native);
		const result = { name: workload.name, interpreter: interpreted, native, speedup: interpreted.medianNs / native.medianNs,
			instructionsPerIteration: instructions / options.iterations, packageBytes: binary.length,
			interpreterExecutableBytes: (await stat(app.runtime)).size, nativeExecutableBytes: (await stat(app.output)).size,
			build: app.manifest, logs: expected.logs };
		report.results.push(result);
		console.log(`${workload.name}: interpreter ${(interpreted.medianNs / 1000).toFixed(1)} us, native ${(native.medianNs / 1000).toFixed(1)} us, ${result.speedup.toFixed(2)}x (median of ${options.samples})`);
	}
	const file = join(options.output, 'results.json');
	await writeFile(file, JSON.stringify(report, null, '\t') + '\n');
	console.log(`Benchmark report: ${file}`);
}

main().catch(error => { console.error(`uVM benchmark: ${error.message}`); process.exitCode = 1; });
