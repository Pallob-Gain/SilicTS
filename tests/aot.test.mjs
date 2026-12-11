// uVM LLVM native/interpreter equivalence tests. Project license not yet selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile, readFile, rm, rename, readdir, stat } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource, compileFileArtifact, compileSourceArtifact } from '../compiler/index.mjs';
import { encodePackage, OP } from '../compiler/bytecode.mjs';
import { findClang, parseAot, buildAot } from '../tools/aot.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const suffix = process.platform === 'win32' ? '.exe' : '';
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }

function processResult(executable, args = [], commands = []) {
	const result = spawnSync(executable, args, { cwd: root, windowsHide: true, encoding: 'latin1',
		timeout: 20000, maxBuffer: 8 * 1024 * 1024, input: Buffer.from([...commands, 'quit', ''].join('\n')) });
	assert.equal(result.error, undefined, result.error?.message);
	// Replies are binary frames; `--inspect` prints the package description as JSON.
	const frames = decodeOutput(result.stdout);
	return { status: result.status, stdout: result.stdout, stderr: result.stderr,
		replies: frames.length ? frames : frames.text.filter(line => line.trim()).map(line => JSON.parse(line)) };
}

test('AOT command rejects ambiguous or unsupported options', () => {
	assert.throws(() => parseAot([]), /requires/);
	assert.throws(() => parseAot(['app.uvm', '--opt', 'fast']), /optimization/);
	assert.throws(() => parseAot(['app.uvm', '--target', 'esp32s3']), /firmware/);
	assert.throws(() => parseAot(['app.uvm', '-o', 'a.exe', '--output', 'b.exe']), /Repeated/);
	assert.throws(() => parseAot(['app.uvm', '--clang']), /Missing/);
	assert.equal(parseAot(['app.uvm', '--opt', '0']).opt, '0');
});

test('LLVM AOT executes the same verified packages as the interpreter', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false,
	// This matrix builds many native executables and can contend with other
	// Cargo/linker jobs. Keep execution deadlines per process (20s above),
	// while allowing the full build matrix to finish on Windows hosts.
	timeout: 1200000,
}, async t => {
	assert.ok(clang, missing);
	await mkdir(output, { recursive: true });
	const directory = await mkdtemp(join(output, 'aot-test-'));
	let sequence = 0, runtime, build = true;
	async function compile(binary, opt = '2', assets = []) {
		const id = sequence++;
		const input = join(directory, `app-${id}.uvm`);
		await writeFile(input, binary);
		for (const asset of assets) {
			await mkdir(join(directory, 'assets'), { recursive: true });
			await writeFile(join(directory, asset.path), asset.data);
		}
		const result = await buildAot({ input, output: join(directory, `app-${id}${suffix || '.native'}`),
			clang, opt, emitIr: join(directory, `app-${id}.ll`) }, { build, quiet: true });
		build = false;
		runtime = result.runtime;
		return { ...result, input, ir: join(directory, `app-${id}.ll`) };
	}
	function equal(app, commands = [], args = []) {
		const interpreted = processResult(runtime, [app.input, ...args], commands);
		const compiled = processResult(app.output, args, commands);
		assert.equal(compiled.status, interpreted.status, compiled.stderr);
		assert.deepEqual(compiled.replies, interpreted.replies);
		assert.equal(compiled.stderr, interpreted.stderr);
		return compiled;
	}
	try {
		await t.test('touch calibration metadata survives LLVM compilation and logical input/reset', async () => {
			const binary = compileSource(`import {View,Text,Button,state,render} from '@silicts/ui';
				import {createTouch} from '@silicts/touch';import {createDisplay} from '@silicts/display';
				const touch=createTouch({orientation:{mirrorX:true,swapXY:true}});
				const display=createDisplay({touch});render(App,{display});
				function App(){const count=state(0);return <View><Text>{count.value}</Text>
					<Button onClick={()=>count.value++}>Tap</Button></View>;}`, {
				fileName: join(directory, 'touch.tsx'), target: 'hosyond-esp32s3-2.8cap',
			});
			assert.equal(binary.toString('ascii', 0, 4), 'UVMb');
			const app = await compile(binary);
			const description = equal(app, [], ['--inspect']).replies[0];
			assert.deepEqual(description.application.touch.orientation, { mirrorX: true, mirrorY: false, swapXY: true });
			assert.equal(description.application.boardPolicy.version, 3);
			assert.deepEqual(description.application.boardPolicy.drivers.map(driver => driver.id),
				[description.application.display.driver, description.application.touch.driver]);
			const result = equal(app, ['click 2', 'reset']);
			assert.equal('application' in result.replies[0], false, 'snapshots carry no static package metadata');
			assert.equal(result.replies[1].widgets[1].text, '1');
			assert.equal(result.replies[2].widgets[1].text, '0');
		});
		await t.test('native widget typed events and reactive chart arrays agree across LLVM and interpreter', async () => {
			const binary = compileSource(`import {View,Text,Button,state,render} from '@silicts/ui';
				import {TextInput,Switch,Chart} from '@silicts/widgets';import {createDisplay} from '@silicts/display';
				const display=createDisplay();render(Demo,{display});
				function Demo(){const text=state('Hi');const checked=state(false);const point=state(20);return <View>
					<TextInput value={text.value} onChange={value=>text.value=value}/>
					<Switch checked={checked.value} onChange={value=>checked.value=value}/>
					<Chart series={[{name:'A',color:'#2196f3',points:[10,20]}]} data={[[10,point.value]]}/>
					<Button onClick={()=>point.value=60}>Update</Button><Text>{text.value}</Text></View>;}`, { fileName: join(directory, 'widgets.tsx'), target: 'desktop' });
			const app = await compile(binary);
			const result = equal(app, ['input 1 text Hello', 'input 2 true', 'click 4', 'input 1 42', 'reset']);
			assert.equal(result.replies[1].widgets[1].value, 'Hello');
			assert.equal(result.replies[2].widgets[2].value, true);
			assert.deepEqual(result.replies[3].widgets[3].value, [[10,60]]);
		});
		await t.test('Slider numeric callbacks and display brightness agree across interpreter and LLVM', async () => {
			const binary = compileSource(`import {View,Text,Slider,state,render} from '@silicts/ui';
				import {createDisplay,setBrightness} from '@silicts/display';
				const display=createDisplay();render(App,{display});
				function App(){const brightness=state(100);return <View>
					<Slider value={brightness.value} onChange={value=>{setBrightness(value);brightness.value=value;}}/>
					<Text>{brightness.value}</Text></View>;}`, { fileName: join(directory, 'slider.tsx'), target: 'desktop' });
			const app = await compile(binary);
			const result = equal(app, ['change 1 35', 'change 1 0', 'change 1 100', 'change 1 101', 'reset']);
			assert.equal(result.replies[1].displayBrightness, 35);
			assert.equal(result.replies[1].widgets[1].value, 35);
			assert.equal(result.replies[2].displayBrightness, 0);
			assert.equal(result.replies.at(-1).displayBrightness, 100);
		});
		await t.test('all examples preserve startup, reactive callbacks, GPIO, serial and reset', async () => {
			for (const [name, entry, commands] of [
				['headless', 'main.ts', ['gpio 1 0', 'reset', 'dispose', 'reset']],
				['counter', 'main.ts', ['click 3', 'click 3', 'click 4', 'click 5', 'reset']],
				['modules', 'main.tsx', ['click 3', 'click 3', 'dispose', 'reset']],
				['serial', 'main.ts', ['serial 0 48656c6c6f00ff', 'serial 0 0d0a', 'reset']],
				['exceptions', 'main.tsx', ['click 3', 'reset']],
				['smart-hub', 'main.ts', ['click 10', 'reset']],
			]) {
				const artifact = compileFileArtifact(join(root, 'examples', name, entry),
					{ target: ['headless', 'counter', 'serial'].includes(name) ? 'uvm-esp32s3-reference' : 'desktop' });
				const app = await compile(artifact.binary, '2', artifact.assets);
				const result = equal(app, commands);
				assert.equal(result.replies[0].faulted, false, name);
				assert.equal(app.manifest.backend, 'llvm');
				const ir = await readFile(app.ir, 'utf8');
				assert.match(ir, /define i32 @uvm_aot_fn_/);
				assert.doesNotMatch(ir, /@.*(?:interpret|execute_bytecode)/);
			}
		});

		await t.test('UVM3 serial callbacks retain native execution compatibility', async () => {
			// Current bootstrap compilation emits UVM26. Build a genuine UVM3
			// fixture so this test continues exercising the legacy loader/AOT path.
			const serial = encodePackage({
				minimumVersion: 3, constants: ['startup', 'receive', null], states: [],
				functions: [
					{ name: 0, registers: 1, instructions: [[OP.CONST, 0, 2, 0], [OP.RETURN, 0, 0, 0]] },
					{ name: 1, registers: 3, instructions: [
						[OP.SERIAL_READ, 0, 0, 0], [OP.CONST, 1, 2, 0], [OP.EQ, 2, 0, 1],
						[OP.JUMP_FALSE, 2, 0, 5], [OP.RETURN, 1, 0, 0],
						[OP.SERIAL_WRITE, 0, 0, 0], [OP.JUMP, 0, 0, 0],
					] },
				],
				widgets: [], bindings: [], events: [], startup: 0,
				application: { target: 'desktop', chip: 'desktop', revision: '1', buses: [], gpios: [], display: null,
					uarts: [{ port: 1, pins: { tx: 17, rx: 18 }, baudRate: 115200, dataBits: 8, parity: 'none', stopBits: 1, onReadable: 1 }] },
			});
			assert.equal(serial.toString('ascii', 0, 4), 'UVM3');
			const result = equal(await compile(serial), ['serial 1 00017fff', 'reset']);
			assert.equal(result.status, 0);
			assert.equal(result.replies[1].serialTx.map(record => record.data).join(''), '00017fff');
		});

		await t.test('scalar operations, direct helper calls and error identity match at O0 and O2', async () => {
			const binary = compileSource(`
				function arithmetic(x:number,y:number):number{let n=0;while(n<4){x=x+y;n++;}return -x%3;}
				function identity(error:Error):Error{return error;}
				const error=new Error('same');console.log(identity(error)===error,error.name,error.message,error instanceof Error);
				console.log(arithmetic(2,3), 5-2, 5*2, 5/2, 5%2, 2<=2, 2<1, !false);
				console.log(0/0,1/0,1/-0,(0/0)===(0/0),'x'+3,true,null);
				function answer():number{try{throw new Error('discarded');}finally{return 9;}}
				console.log(answer());`, { fileName: join(directory, 'scalar.ts') });
			for (const opt of ['0', '2']) {
				const result = equal(await compile(binary, opt));
				assert.equal(result.status, 0);
				assert.ok(result.replies[0].logs.includes('true Error same true'));
			}
		});

		await t.test('cross-function catches, rethrows and finalizer replacement preserve order', async () => {
			const binary = compileSource(`
				function leaf(error:Error):number{try{throw error;}finally{console.log('leaf finally');}}
				function middle(error:Error):number{try{return leaf(error);}catch(caught){console.log('middle',caught===error);throw caught;}finally{console.log('middle finally');}}
				try{middle(new Error('original'));}catch(error){console.log('outer',error);}finally{console.log('outer finally');}
				function replace():number{try{return 1;}finally{throw new Error('replacement');}}
				try{replace();}catch(error){console.log(error);}
				try{try{throw new Error('first');}finally{throw new Error('last');}}catch(error){console.log(error);}
			`, { fileName: join(directory, 'finally.ts') });
			const result = equal(await compile(binary));
			assert.equal(result.status, 0);
			assert.deepEqual(result.replies[0].logs, ['leaf finally', 'middle true', 'middle finally', 'outer Error: original', 'outer finally', 'Error: replacement', 'Error: last']);
		});

		await t.test('scalar guards skip never-number operands and reused registers and accept omitted defaults', async () => {
			// Each fast body below used to carry a guard that a real call always
			// failed (a string or null operand, a class temporary reused for the
			// receiver, an omitted default). Results must match the interpreter,
			// including explicit undefined taking the same path as an omitted default.
			const artifact = compileSourceArtifact(`interface Handle { readonly id: number }
				class Channel {
					private closed = false;
					private total = 0;
					constructor(private handle: Handle) {}
					add(step = 1): number { this.total += step; return this.total; }
					describe(): string { return 'channel ' + this.handle.id + (this.closed ? ' closed' : ' open') + ' ' + this.total; }
				}
				function greet(name: string, count: number): string { return 'hi ' + name + count; }
				function missing(value: string | null): boolean { return value === null; }
				function scaled(value: number, factor = 2): number { return value * factor; }
				function same(value = 0): boolean { return value === 1; }
				function flag(on = false): string { return on ? 'on' : 'off'; }
				function total(values: number[]): number { let sum = 0; for (let i = 0; i < values.length; i++) sum += values[i]; return sum; }
				const channel = new Channel({ id: 7 });
				const enabled = true;
				console.log(greet('a', 2), missing(null), missing('b'), scaled(3), scaled(3, 4), scaled(3, undefined));
				console.log(same(), same(1), same(undefined), same(0), same(2), flag(), flag(true), flag(enabled));
				console.log(channel.add(), channel.add(5), channel.add(undefined), channel.describe(), total([1, 2, 3.5]));`,
			{ fileName: join(directory, 'guards.ts'), target: 'desktop' });
			const app = await compile(artifact.binary);
			const result = equal(app, ['reset']);
			assert.equal(result.status, 0);
			assert.deepEqual(result.replies[0].logs, ['hi a2 true false 6 12 6', 'false true false false false off on on',
				'1 6 7 channel 7 open 7 6.5']);
			const ir = await readFile(app.ir, 'utf8');
			const fast = name => {
				const fn = artifact.sourceMap.functions.find(item => item.name === name || item.name.startsWith(`${name}_`));
				assert.ok(fn, name);
				const start = ir.indexOf(`define internal i32 @uvm_aot_fn_${fn.id}_fast(`);
				assert.ok(start >= 0, `${name} has a fast body`);
				return ir.slice(start, ir.indexOf('\n}\n', start));
			};
			for (const name of ['greet', 'missing', 'total', 'Channel_constructor', 'Channel_describe'])
				assert.doesNotMatch(fast(name), /label %guard_fallback/, name);
			for (const name of ['scaled', 'same', 'flag', 'Channel_add'])
				assert.match(fast(name), /br i1 %guard_\d+_omitted, label %guard_\d+_default, label %guard_fallback/, name);
			assert.match(fast('same'), /load i1, ptr %omitted_0/);
		});

		await t.test('for loops in helpers preserve continue increments and nearest-loop breaks at O0 and O2', async () => {
			const binary = compileSource(`
				function total(n:number):number {
					let value=0;
					for(let i=0;i<n;i++) {
						if(i===1)continue;
						if(i===5)break;
						value+=i;
					}
					return value;
				}
				function nested():number {
					let value=0;
					for(let i=0;i<3;i++) {
						let j=0;
						while(true) { j++; if(j===1)continue; value+=i+j; break; }
					}
					return value;
				}
				console.log(total(10),nested());
				let i=0;for(;;){i++;if(i<3)continue;break;}console.log(i);
			`, { fileName: join(directory, 'loops.ts') });
			for (const opt of ['0', '2']) {
				const result = equal(await compile(binary, opt), ['reset']);
				assert.equal(result.status, 0);
				assert.deepEqual(result.replies[0].logs, ['9 9', '3']);
			}
		});

		await t.test('loop exits unwind finalizers and replace pending completions identically', async () => {
			const binary = compileSource(`
				function cleanup():number {
					for(let i=0;i<3;i++) {
						try { try { if(i===0)continue; break; } finally { console.log('inner',i); } }
						finally { console.log('outer',i); }
					}
					return 7;
				}
				function replaceReturn():number {
					for(let i=0;i<3;i++) { try { return 10; } finally { if(i<2)continue; break; } }
					return 20;
				}
				function retainReturn():number {
					try { return 42; } finally { for(let i=0;i<3;i++) { if(i===0)continue; break; } }
				}
				console.log(cleanup(),replaceReturn(),retainReturn());
				for(;;) { try { throw new Error('discarded'); } finally { break; } }
				console.log('throw replaced');
				try { for(let i=0;i<2;i++) { try { continue; } finally { throw new Error('replacement'); } } }
				catch(error) { console.log(error); }
			`, { fileName: join(directory, 'loop-finally.ts') });
			const result = equal(await compile(binary), ['reset']);
			assert.equal(result.status, 0);
			assert.deepEqual(result.replies[0].logs,
				['inner 0', 'outer 0', 'inner 1', 'outer 1', '7 20 42', 'throw replaced', 'Error: replacement']);
		});

		await t.test('unlimited startup, optional yielding and watchdog ownership match native execution', async () => {
			const binary = compileSource(`import {scheduler,watchdog,type Watchdog} from '@uvm/system';
				function work(wdt:Watchdog):number {
					let sum=0;
					try { for(let i=0;i<1000000;i++) {sum+=i;if(i%10000===0){scheduler.yield();wdt.feed();}} return sum; }
					finally { console.log('cleanup'); }
				}
				const wdt=watchdog.start({timeoutMs:10000});console.log(work(wdt));wdt.stop();
			`, { fileName: join(directory, 'system.ts') });
			const result = equal(await compile(binary), ['reset']);
			assert.equal(result.status, 0);
			assert.deepEqual(result.replies[0].logs, ['cleanup', '499999500000']);
			assert.ok(result.replies[0].metrics.instructions > 10000000);
		});

		await t.test('watchdog timeout bypasses catch/finally in interpreter and AOT without yielding', async () => {
			const binary = compileSource(`import {watchdog} from '@uvm/system';
				watchdog.start({timeoutMs:20});
				try { while(true){} } catch(error) { console.log('must not catch'); } finally { console.log('must not finalize'); }
			`, { fileName: join(directory, 'watchdog-timeout.ts') });
			const app = await compile(binary);
			// Wall-clock expiry can occur after different instruction counts in
			// each backend. Compare observable failure semantics, not timing.
			for (const result of [processResult(runtime, [app.input]), processResult(app.output)]) {
				assert.equal(result.status, 1, result.stderr);
				assert.equal(result.replies[0].disposed, true);
				assert.equal(result.replies[0].faulted, true);
				assert.equal(result.replies[0].failure.kind, 'runtime');
				assert.equal(result.replies[0].failure.message, 'application watchdog timeout');
				assert.deepEqual(result.replies[0].logs, []);
			}
		});

		await t.test('uncaught exceptions panic, clean resources and reset identically', async () => {
			const app = await compile(compileSource(`import {gpio} from '@uvm/hardware';const led=gpio.output({pin:7});
				led.write(true);try{throw new Error('panic');}finally{console.error('cleanup');}`,
			{ fileName: join(directory, 'panic.ts') }));
			const result = equal(app, ['snapshot', 'reset']);
			assert.equal(result.status, 1);
			assert.equal(result.replies[0].faulted, true);
			assert.deepEqual(result.replies[0].gpio, []);
			assert.deepEqual(result.replies[0].logs, ['cleanup']);
		});

		await t.test('every instruction budget boundary preserves side effects and fatal trap behavior', async () => {
			const app = await compile(compileSource(`
				function sum(n:number):number{let value=0;for(;n>0;n--){if(n===2)continue;value+=n;}return value;}
				try{console.log('before');console.log(sum(3));}finally{console.log('finally');}`,
			{ fileName: join(directory, 'budget.ts') }));
			const count = equal(app).replies[0].metrics.instructions;
			for (let budget = 1; budget <= count + 1; budget++) equal(app, [], ['--budget', String(budget)]);
		});

		await t.test('recursion depth and string limits remain fatal and bounded', async () => {
			for (const source of [
				`function recurse(n:number):number{return recurse(n+1);}try{recurse(0);}finally{console.log('must not run');}`,
				`function grow(text:string):string{return text+text;}let text='x';try{while(true){text=grow(text);}}finally{console.log('must not run');}`,
			]) {
				const app = await compile(compileSource(source, { fileName: join(directory, 'limits.ts') }));
				const result = equal(app);
				assert.equal(result.status, 1);
				assert.equal(result.replies[0].failure.kind, 'runtime');
				assert.deepEqual(result.replies[0].logs, []);
			}
		});

		await t.test('serial buffers cross helper calls with unchanged binary bytes and callback lifetime', async () => {
			const app = await compile(compileSource(`import {uart,type SerialBuffer} from '@uvm/hardware';
				const port=uart.open({port:'UART1',pins:{tx:17,rx:18}});
				function checksum(buffer:SerialBuffer):number{let value=0;let i=0;while(i<buffer.length){value+=buffer[i];i++;}return value;}
				port.onData((buffer)=>{console.log(buffer.length,checksum(buffer),buffer.toString('hex'));port.write(buffer);});`,
			{ fileName: join(directory, 'serial.ts') }));
			const result = equal(app, ['serial 0 00017fff', 'serial 0 68c3a9', 'reset']);
			assert.equal(result.status, 0);
		});

		await t.test('native executable relocates with external assets and does not need source package', async () => {
			const artifact = compileFileArtifact(join(root, 'examples', 'assets', 'main.tsx'), { assets: 'external' });
			const app = await compile(artifact.binary, '2', artifact.assets);
			const expected = equal(app, ['asset 0']).replies;
			const relocated = join(directory, 'relocated');
			await mkdir(relocated);
			const moved = join(relocated, `app${suffix || '.native'}`);
			await buildAot({ input: app.input, output: moved, clang }, { build: false, quiet: true });
			await rename(app.input, `${app.input}.moved`);
			assert.deepEqual(processResult(moved, [], ['asset 0']).replies, expected);
			for (const asset of artifact.assets) assert.equal((await stat(join(relocated, asset.path))).size, asset.data.length);
			// Missing pixels do not prevent startup; their error is deferred until requested.
			await rm(join(relocated, artifact.assets[0].path));
			const missing = processResult(moved, [], ['asset 0']);
			assert.equal(missing.replies[0].faulted, false);
			assert.equal(missing.replies[1].type, 'error');
		});

		await t.test('benchmark protocol excludes serialization and reports matching instruction totals', async () => {
			const app = await compile(compileSource(`let n=0;while(n<20){n++;}console.log(n);`, { fileName: join(directory, 'bench.ts') }));
			const args = ['--benchmark', '5', '--warmup', '1'];
			const a = processResult(runtime, [app.input, ...args]).replies[0];
			const b = processResult(app.output, args).replies[0];
			assert.equal(a.type, 'benchmark'); assert.equal(b.backend, 'llvm-aot');
			assert.equal(a.instructions, b.instructions);
			assert.deepEqual(a.snapshot, b.snapshot);
			assert.ok(a.elapsedNs > 0 && b.elapsedNs > 0);
		});

		await t.test('invalid packages never produce an executable and private build directories are removed', async () => {
			const input = join(directory, 'invalid.uvm');
			await writeFile(input, Buffer.from('not a package'));
			await assert.rejects(buildAot({ input, clang, output: join(directory, `bad${suffix || '.native'}`) }, { build: false, quiet: true }), /package|header|truncated/i);
			assert.ok((await readdir(directory)).every(name => !name.startsWith('.uvm-aot-')));
		});
	} finally {
		assert.equal(dirname(resolve(directory)), output);
		await rm(directory, { recursive: true, force: true });
	}
});

test('scalar guard source rejects non-number calls to numeric defaults', () => {
 for (const source of [
  'function same(value=0):boolean{return value===1;} same(true);',
  'function same(value=0):boolean{return value===1;} same("1");',
  'function same(value=0):boolean{return value===1;} const loose:any=true; same(loose);',
  'function same(value=0):boolean{return value===1;} same("1" as any);',
 ]) assert.throws(() => compileSource(source, {target:'desktop'}), /any|assignable|number|Argument/);
});
