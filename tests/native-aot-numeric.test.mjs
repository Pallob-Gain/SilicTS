// SilicTS native scalar lowering conformance. Project license not yet selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { decodeOutput, replyLines } from '../tools/protocol.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const suffix = process.platform === 'win32' ? '.exe' : '.native';
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }

function execute(executable, args = [], commands = []) {
	const result = spawnSync(executable, args, { cwd: root, windowsHide: true, encoding: 'latin1',
		input: Buffer.from([...commands, 'quit', ''].join('\n')), timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
	assert.equal(result.error, undefined, result.error?.message);
	return { status: result.status, stderr: result.stderr,
		replies: decodeOutput(result.stdout) };
}

// Awaited jobs must run before stdin is closed; a queued quit cancels them.
async function completeAsync(executable, args) {
	const child = spawn(executable, args, { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
	const logs = [];
	let buffer = '', stderr = '', completed = false, closed = false;
	child.once('close', () => { closed = true; });
	try {
		await new Promise((resolve, reject) => {
			const deadline = setTimeout(() => { child.kill(); reject(new Error(`Async scalar test timed out: ${stderr}`)); }, 15000);
			child.once('error', error => { clearTimeout(deadline); reject(error); });
			child.stderr.on('data', bytes => { stderr += bytes; });
			replyLines(child.stdout).on('data', bytes => {
				buffer += bytes;
				let newline;
				while ((newline = buffer.indexOf('\n')) !== -1) {
					const line = buffer.slice(0, newline).trim(); buffer = buffer.slice(newline + 1);
					if (!line) continue;
					try {
						const snapshot = JSON.parse(line);
						assert.equal(snapshot.faulted, false, JSON.stringify(snapshot.failure));
						logs.push(...snapshot.logs);
						if (!completed && snapshot.logs.includes('done')) {
							completed = true;
							child.stdin.end('quit\n');
						}
					} catch (error) { clearTimeout(deadline); child.kill(); reject(error); }
				}
			});
			child.once('close', code => {
				clearTimeout(deadline);
				try {
					assert.ok(completed, `Host exited before completion: ${stderr}`);
					assert.equal(code, 0, stderr);
					resolve();
				} catch (error) { reject(error); }
			});
		});
		return logs;
	} finally {
		if (!closed) { child.kill(); await new Promise(resolve => child.once('close', resolve)); }
	}
}

test('fixed UVM40 resumes restore only live scalar inputs after fulfillment and rejection', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false,
	timeout: 300000,
}, async t => {
	assert.ok(clang, missing);
	await mkdir(output, { recursive: true });
	const directory = await mkdtemp(join(output, 'fixed-resume-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const input = join(directory, 'resume.uvm');
	const emitIr = join(directory, 'resume.ll');
	await writeFile(input, compileSource(`
		// Constants can be rematerialized. Use parameters to exercise real resume slots.
		async function value(fail: boolean, success: f64, base: f64, failure: f64): Promise<f64> {
			// An edge-only slot before the shared input changes its packed index.
			try {
				await (fail ? Promise.reject(new Error('rejected')) : Promise.resolve());
				return base + success;
			} catch (error) {
				console.log(error.message);
				return base + failure;
			}
		}
		class Gauge {
			count = 0;
			get amount(): f64 {
				this.count++;
				if (this.count === 2) throw new Error('second read');
				return 7;
			}
		}
		async function sample(g: { readonly amount: f64 }, factor: f64): Promise<f64> {
			await Promise.resolve();
			try {
				return g.amount * factor;
			} catch (error) {
				console.log(error.message);
				return -factor;
			}
		}
		const gauge = new Gauge();
		// The result of allSettled opens the class. The indexed receiver then keeps
		// the checked property read after await.
		const gauges = [gauge];
		console.log((await Promise.allSettled([Promise.resolve(gauge)])).length);
		console.log(await sample(gauges[0], 3));
		console.log(await sample(gauges[0], 4));
		console.log(gauge.count);
		console.log(await value(false, 2.5, 10.25, 3.5));
		// A function that is also called through a variable checks its parameters.
		const calls: Array<(fail: boolean, success: f64, base: f64, failure: f64) => Promise<f64>> = [value];
		console.log(await calls[0](true, 2.5, 10.25, 3.5));
		console.log('done');
	`, { fileName: join(directory, 'resume.ts'), target: 'desktop', packageVersion: 40 }));
	const app = await buildAot({ input, output: join(directory, 'resume' + suffix), clang, emitIr,
		fixedShape: true }, { quiet: true });
	const expected = await completeAsync(app.runtime, [input]);
	assert.deepEqual(expected, ['1', '21', 'second read', '-4', '2', '12.75', 'rejected', '13.75', 'done']);
	assert.deepEqual(await completeAsync(app.output, []), expected);
	const ir = await readFile(emitIr, 'utf8');
	assert.match(ir, /%initialized_\d+ = icmp eq i32 %resume_pc,/);
	assert.match(ir, /%resume_mask = select i1 %first_resume/);
	// The check of each parameter writes the local that the function reads.
	assert.match(ir, /unbox_read_0:/);
	assert.match(ir, /read_trap_\d+:/);
	assert.match(ir, /%restore_\d+_input = load i64/);
	assert.doesNotMatch(ir, /%restore_\d+_tag = load i8/);
	assert.doesNotMatch(ir, /call i32 @uvm_aot_(?:register_initialized|try_get_)/);
});

test('fixed UVM40 preserves async completion through awaited finally cleanup and scalar defaults', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false,
	timeout: 300000,
}, async t => {
	assert.ok(clang, missing);
	await mkdir(output, { recursive: true });
	const directory = await mkdtemp(join(output, 'fixed-finally-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const input = join(directory, 'finally.uvm');
	await writeFile(input, compileSource(`
		async function run(mode: f64): Promise<f64> {
			try {
				await (mode === 3 ? Promise.reject(new Error('rejected')) : Promise.resolve());
				if (mode === 1) return 41;
				if (mode === 2) throw new Error('thrown');
			} finally {
				// Normal, return and throw all resume at this same cleanup site.
				await Promise.resolve();
				console.log('cleanup', mode);
			}
			return 23;
		}
		for (let mode = 0; mode < 4; mode++) {
			try { console.log(await run(mode)); }
			catch (error) { console.log(error.message); }
		}
		function scale(x: f64 = 2.5, positive: boolean = true, factor: f64 = 4): f64 {
			return positive ? x * factor : -x * factor;
		}
		console.log(scale(), scale(0, true), scale(undefined, false, 3), scale(4, undefined, 2));
		class Meter {
			async read(x: f64 = 7, double: boolean = false): Promise<f64> {
				await Promise.resolve();
				return double ? x * 2 : x + 1;
			}
		}
		const meter = new Meter();
		console.log(await meter.read());
		console.log(await meter.read(undefined, true));
		console.log(await meter.read(0, false));
		console.log(await meter.read(3, true));
		console.log('done');
	`, { fileName: join(directory, 'finally.ts'), target: 'desktop', packageVersion: 40 }));
	const app = await buildAot({ input, output: join(directory, 'finally' + suffix), clang, fixedShape: true }, { quiet: true });
	const expected = await completeAsync(app.runtime, [input]);
	assert.deepEqual(expected, [
		'cleanup 0', '23', 'cleanup 1', '41', 'cleanup 2', 'thrown', 'cleanup 3', 'rejected',
		'10 0 -7.5 8', '8', '14', '1', '6', 'done',
	]);
	assert.deepEqual(await completeAsync(app.output, []), expected);
});

test('strict numeric calls reject type erasure, unsafe casts and untyped failures', () => {
	for (const [source, diagnostic] of [
		[`function mixed(value:any):any{return value+1;}`, /any is not supported/],
		[`function late(value:f64){return value*2;}late('bad' as unknown as number);`, /Unsafe type assertion/],
		[`function late(value:f64){return value*2;}late('bad');`, /not assignable/],
		[`throw 2;`, /Error protocol/],
		[`Promise.reject('rejected');`, /Error|not assignable/],
	]) assert.throws(() => compileSource(source, { fileName: join(output, 'strict-numeric.ts'), target: 'desktop', packageVersion: 40 }), diagnostic);
});

test('fixed scalar calls keep short primitive loops and proven nonzero choices native', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 180000,
}, async t => {
	assert.ok(clang, missing);
	await mkdir(output, { recursive: true });
	const directory = await mkdtemp(join(output, 'scalar-calls-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const input = join(directory, 'calls.uvm'), emitIr = join(directory, 'calls.ll');
	await writeFile(input, compileSource(`
		function mix(x: u32, step: u32): u32 {
			for (let i: u32 = u32(0); i < u32(3); i++) x += step;
			return x;
		}
		function choose(flag: boolean, x: u32): u32 {
			const n = flag ? u32(3) : u32(5);
			return x / n;
		}
		console.log(mix(u32(7), u32(4)), choose(true, u32(60)), choose(false, u32(60)));
		console.log(mix(u32(4294967295), u32(1)));
	`, { fileName: join(directory, 'calls.ts'), target: 'desktop', packageVersion: 40 }));
	const app = await buildAot({ input, output: join(directory, 'calls' + suffix), clang, opt: '2', emitIr,
		fixedShape: true }, { quiet: true });
	const expected = execute(app.runtime, [input]);
	assert.equal(expected.status, 0, expected.stderr);
	assert.deepEqual(expected.replies.flatMap(reply => reply.logs), ['19 20 12', '2']);
	assert.deepEqual(execute(app.output), expected);
	const ir = await readFile(emitIr, 'utf8');
	const calls = ir.match(/%kernel_result_\d+ = call (?:fastcc )?i32 @uvm_aot_scalar_kernel_\d+/g);
	assert.equal(calls?.length, 4);
	assert.match(ir, /udiv i32/);
	// Startup uses the async ABI but never suspends in this program.
	// Only results consumed by console formatting should need a writeback.
	const startup = ir.match(/^define .*@uvm_aot_fn_0\([^]*?^\}/m)?.[0];
	assert.ok(startup);
	assert.doesNotMatch(startup, /call .*@uvm_aot_(prepare_call|finish_call_scalar|set_bool)\(/);
	assert.ok((startup.match(/call .*@uvm_aot_set_primitive\(/g) ?? []).length <= 4);
});

test('native scalar lowering preserves numeric semantics and managed boundaries', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false,
	timeout: 600000,
}, async t => {
	assert.ok(clang, missing);
	await mkdir(output, { recursive: true });
	const directory = await mkdtemp(join(output, 'native-aot-numeric-'));
	let first = true, sequence = 0;
	async function compile(source, opt = '2') {
		const id = sequence++;
		const input = join(directory, `${id}.uvm`);
		const ir = join(directory, `${id}.ll`);
		await writeFile(input, compileSource(source, { fileName: join(directory, `${id}.ts`), target: 'desktop', packageVersion: 40 }));
		const app = await buildAot({ input, output: join(directory, `${id}${suffix}`), clang, opt, emitIr: ir }, { build: first, quiet: true });
		first = false;
		return { ...app, input, ir };
	}
	function equivalent(app, commands = [], args = []) {
		const expected = execute(app.runtime, [app.input, ...args], commands);
		const actual = execute(app.output, args, commands);
		assert.deepEqual(actual, expected);
		return actual;
	}
	try {
		await t.test('number/boolean joins, backedges and long straight-line regions retain all values', async () => {
			const longRegion = Array.from({ length: 70 }, (_, i) => `value=value+${i % 7 + 1};`).join('\n');
			const app = await compile(`
				function linear():f64{let value:f64=0.25;${longRegion}return value;}
				let value:f64=0.25;let positive=true;
				for(let i=0;i<103;i++){
					const term=i%3===0?i*0.25:-i*0.125;
					value=positive?value+term:value-term;
					positive=!positive;
					if(i%11===0)continue;
					if(i>91)break;
					value+=0.5;
				}
				console.log(value,positive);
				console.log(linear(),positive);
				let round:f64=0;while(round<17){value=value*0.5+round;round++;}
				console.log(value,round);
			`);
			const result = equivalent(app, ['reset']);
			assert.equal(result.status, 0);
			assert.equal(result.replies[0].logs.length, 3);
			const ir = await readFile(app.ir, 'utf8');
			assert.match(ir, /\bfadd double\b/, 'Arithmetic should reach LLVM as native scalar operations');
			assert.match(ir, /\bfcmp\b/, 'Numeric comparisons should reach LLVM directly');
		});

		await t.test('IEEE values and rounding agree at O0 and O2', async () => {
			const source = `
				function reciprocal(value:f64):f64{return 1/value;}
				function compare(value:f64):boolean{return value<=0;}
				let nan=f64(0)/0;let positiveInfinity=f64(1)/0;let negativeZero=-f64(0);
				console.log(nan===nan,nan<0,nan<=0,nan>0,nan>=0);
				console.log(positiveInfinity,-positiveInfinity,1/negativeZero,negativeZero===0);
				console.log(1/(-f64(4)%2),-5%2,5%-2,f64(0.1)+f64(0.2));
				let rounded:f64=9007199254740992;rounded+=1;console.log(rounded,rounded===9007199254740992);
				let tiny:f64=1e-300;tiny*=f64(1e-20);console.log(tiny>0,tiny<1e-300);
				let huge:f64=1e308;huge*=2;console.log(huge===positiveInfinity);
				console.log(reciprocal(negativeZero),reciprocal(positiveInfinity),compare(nan));
			`;
			for (const opt of ['0', '2']) {
				const result = equivalent(await compile(source, opt));
				assert.equal(result.status, 0);
				assert.equal(result.replies[0].logs[0], 'false false false false false');
				assert.equal(result.replies[0].logs[2], '-Infinity -1 1 0.30000000000000004');
			}
		});

		await t.test('calls, captured mutations and catch/finally see current scalar locals', async () => {
			const app = await compile(`
				function leaf(value:f64):f64 {if(value===2)throw new Error(String(value));return value*2;}
				function mixed(value:f64|string):f64|string {
					if(typeof value==='number')return value+1;
					return value+1;
				}
				function exercise():f64 {
					let total:f64=0;let captured=4;const mutate=()=>{captured+=7;};
					for(let i=0;i<6;i++){
						try{total+=leaf(i);if(i===3)mutate();}
						catch(error){total-=3;console.log('caught',error.message,total);}
						finally{total+=0.5;}
					}
					console.log('locals',total,captured,mixed(5),mixed('value'));
					try{return total+captured;}finally{console.log('return',total,captured);}
				}
				console.log('result',exercise());
			`);
			const result = equivalent(app, ['reset']);
			assert.equal(result.status, 0);
			assert.deepEqual(result.replies[0].logs, ['caught 2 0', 'locals 26 11 6 value1', 'return 26 11', 'result 37']);
		});

		await t.test('integer specialization preserves width boundaries and rejects lossy loop shapes', async () => {
			const app = await compile(`
				import {scheduler} from '@silicts/system';
				function eligible():f64{let count=0;for(let i:u32=0;i<u32(1000);i++){count++;if(i%u32(100)===u32(0))scheduler.yield();}return count;}
				function unsignedOverflow():f64{let value:f64=4294967294;for(let i=0;i<3;i++)value++;return value;}
				function signedOverflow():f64{let value:f64=2147483646;for(let i=0;i<3;i++)value++;return value;}
				function precisionLimit():f64{let value:f64=9007199254740991;for(let i=0;i<3;i++)value++;return value;}
				function multiplyWidth():f64{let value:f64=1073741824;for(let i=0;i<3;i++)value*=2;return value;}
				function unsignedCounter():f64{let count=0;for(let i:f64=4294967294;i<4294967297;i++)count++;return count;}
				function signedCounter():f64{let count=0;for(let i:f64=2147483646;i<2147483649;i++)count++;return count;}
				function empty():f64{let count=0;for(let i=0;i<0;i++)count++;return count;}
				function reversed():f64{let count=0;for(let i=5;i<3;i++)count++;return count;}
				function integerZero():f64{const n:i32=-0;return 1/f64(n);}
				function emptyZero():f64{let value:f64=-0.0;for(let i=0;i<0;i++)value++;return 1/value;}
				function exits():f64{let value=0;for(let i=0;i<10;i++){if(i===5)break;if(i===2)continue;value+=i;}return value;}
				function stride():f64{let value=0;for(let i=2;i<9;i+=2)value+=i;return value;}
				function branches():f64{let value=0;for(let i=0;i<8;i++){if(i%2===0)value+=i*3;else value-=i;}return value;}
				function remainderZero():f64{let value:f64=0;for(let i:f64=-4;i>-10;i-=2)value=i%2;return 1/value;}
				function signedZero():f64{let value:f64=-0.0;for(let i=0;i<3;i++)value*=1;return 1/value;}
				function fractional():f64{let value=0.25;for(let i=0;i<3;i++)value++;return value;}
				function dynamic(limit:f64):f64{let count=0;for(let i=0;i<limit;i++){if(i===5)break;count++;}return count;}
				console.log('width',unsignedOverflow(),signedOverflow(),precisionLimit(),multiplyWidth());
				console.log('counter',unsignedCounter(),signedCounter());
				console.log('zero',empty(),reversed(),emptyZero(),integerZero());
				console.log('control',exits(),stride(),branches());
				console.log('edge',remainderZero(),signedZero(),fractional());
				console.log('dynamic',dynamic(3.5),dynamic(-1),dynamic(f64(0)/0),dynamic(4294967296),dynamic(1e100));
				console.log('eligible',eligible());
			`);
			const result = equivalent(app, ['reset']);
			assert.equal(result.status, 0);
			assert.deepEqual(result.replies[0].logs, [
				'width 4294967297 2147483649 9007199254740992 8589934592',
				'counter 3 3', 'zero 0 0 -Infinity Infinity', 'control 8 20 20',
				'edge -Infinity -Infinity 3.25', 'dynamic 4 0 0 5 5', 'eligible 1000',
			]);
			const ir = await readFile(app.ir, 'utf8');
			assert.match(ir, /=\s*urem i32\s/, 'Proven nonnegative integer remainder must avoid floating arithmetic');
			assert.match(ir, /=\s*icmp ult i32\s/, 'Proven counter comparisons should use native integer operations');
		});

		await t.test('every explicit budget boundary retains strict effects and diagnostics', async () => {
			const app = await compile(`
				let total:f64=0;console.log('start');
				try{for(let i=0;i<5;i++){total+=i*0.5;if(i===2)console.log('middle',total);}}
				finally{console.log('finally',total);}
				console.log('end',total);
			`);
			const instructions = equivalent(app).replies[0].metrics.instructions;
			assert.ok(instructions > 100);
			for (let budget = 1; budget <= instructions + 1; budget++) {
				equivalent(app, [], ['--budget', String(budget)]);
			}
		});

		await t.test('failed scalar unwrap preserves effects before a fatal numeric operand trap', async () => {
			const app = await compile(`
				function late(value:f64|undefined):f64{console.log('before operand');return value!*2;}
				try{console.log(late(undefined));}
				finally{console.log('must not finalize');}
			`);
			const result = equivalent(app, ['reset']);
			assert.equal(result.status, 1);
			assert.deepEqual(result.replies[0].logs, ['before operand']);
			assert.equal(result.replies[0].failure.kind, 'runtime');
			assert.equal(result.replies[0].failure.message, 'panic: unwrap of null or undefined');
		});

		await t.test('async suspension preserves typed values and synchronous helpers', async () => {
			const app = await compile(`
				function step(value:f64,index:f64):f64{return value*2+index;}
				async function work():Promise<f64>{
					let value=0.5;let captured=1;const mutate=()=>{captured+=2;};
					try{for(let i=0;i<4;i++){value=step(value,i);await Promise.resolve(i);mutate();value+=0.25;}}
					finally{await Promise.resolve();console.log('finally',value,captured);}
					return value+captured;
				}
				console.log('answer',await work());console.log('done');
			`);
			const expected = await completeAsync(app.runtime, [app.input]);
			const actual = await completeAsync(app.output, []);
			assert.deepEqual(actual, expected);
			assert.deepEqual(actual, ['finally 22.75 9', 'answer 31.75', 'done']);
		});

		await t.test('async resume guards preserve union locals and rejection handlers', async () => {
			const app = await compile(`
				async function work(value:f64|string):Promise<void>{
					console.log('before',value);
					const joined=typeof value==='number'?value+1:value+'1';
					value=2;
					await Promise.resolve();
					console.log('after',joined,value);
				}
				async function rejection():Promise<f64>{
					let value:f64=0.25;
					try{value+=2;await Promise.reject(new Error('rejected'));value=100;}
					catch(error){value*=3;console.log(error.message,value);await Promise.resolve();value+=0.5;}
					finally{await Promise.resolve();value+=1;console.log('finalized',value);}
					return value;
				}
				await work('text');
				await work(4);
				console.log('answer',await rejection());console.log('done');
			`);
			const expected = await completeAsync(app.runtime, [app.input]);
			const actual = await completeAsync(app.output, []);
			assert.deepEqual(actual, expected);
			assert.deepEqual(actual, ['before text', 'after text1 2', 'before 4', 'after 5 2',
				'rejected 6.75', 'finalized 8.25', 'answer 8.25', 'done']);
			const ir = await readFile(app.ir, 'utf8');
			assert.match(ir, /restore_entry:/, 'Async functions should enter the typed continuation restoration path');
			// UVM40 verifies each continuation's initialized slots. This fixture
			// needs different saved inputs on fulfillment and rejection.
			assert.match(ir, /%initialized_\d+ = icmp (?:eq|ne) i32 %resume_pc,/);
			assert.match(ir, /%restore_\d+_input = load i64/);
			assert.doesNotMatch(ir, /call i32 @uvm_aot_register_initialized/);
		});

		await t.test('sparse scalar flushes preserve dirty values across joins, backedges and clean resumes', async () => {
			const app = await compile(`
				function diamond(flag:boolean):void{
					let value=1.25;console.log('base',value);
					if(flag)value+=2.5;
					console.log('join',value);
					if(flag)value+=4;else console.log('branch',value);
					console.log('join2',value);
					for(let i=0;i<4;i++){
						if(i%2===0)value+=0.5;else console.log('clean',value);
					}
					console.log('tail',value);
				}
				async function resumed(flag:boolean):Promise<void>{
					let value=2.25;console.log('resume start',value);
					await Promise.resolve();
					if(flag)value+=1;
					await Promise.resolve();
					console.log('resume end',value);
				}
				diamond(true);diamond(false);
				await resumed(true);await resumed(false);console.log('done');
			`);
			const expected = await completeAsync(app.runtime, [app.input]);
			const actual = await completeAsync(app.output, []);
			assert.deepEqual(actual, expected);
			assert.deepEqual(actual, [
				'base 1.25', 'join 3.75', 'join2 7.75', 'clean 8.25', 'clean 8.75', 'tail 8.75',
				'base 1.25', 'join 1.25', 'branch 1.25', 'join2 1.25', 'clean 1.75', 'clean 2.25', 'tail 2.25',
				'resume start 2.25', 'resume end 3.25', 'resume start 2.25', 'resume end 2.25', 'done',
			]);
		});

		await t.test('an optimized infinite numeric loop remains interruptible by the watchdog', async () => {
			const app = await compile(`import {watchdog} from '@silicts/system';
				watchdog.start({timeoutMs:30});
				try{let value=0;for(;;){value=(value+1)%65521;}}
				catch(error){console.log('must not catch');}
				finally{console.log('must not finalize');}
			`);
			for (const actual of [execute(app.runtime, [app.input]), execute(app.output)]) {
				assert.equal(actual.status, 1);
				const snapshot = actual.replies[0];
				assert.equal(snapshot.faulted, true);
				assert.equal(snapshot.disposed, true);
				assert.equal(snapshot.failure.message, 'application watchdog timeout');
				assert.deepEqual(snapshot.logs, []);
			}
		});
	} finally {
		assert.equal(dirname(resolve(directory)), output);
		await rm(directory, { recursive: true, force: true });
	}
});
