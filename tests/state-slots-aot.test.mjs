// SilicTS direct UI state access in native code. Project license not selected.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang, parseAot } from '../tools/aot.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
const skip = missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false;
mkdirSync(resolve('out'), { recursive: true });
const directory = mkdtempSync(resolve('out', 'state-slots-'));
after(() => rmSync(directory, { recursive: true, force: true }));
let sequence = 0;

function run(executable, args, commands) {
	const result = spawnSync(executable, args, { input: [...commands, 'quit', ''].join('\n'),
		encoding: 'latin1', windowsHide: true, timeout: 15000 });
	assert.ifError(result.error);
	return { status: result.status, frames: decodeOutput(result.stdout) };
}

/** Compare every frame of the interpreter with fixed, budgeted, dual and countdown code. */
async function compare(source, commands) {
	const base = join(directory, `app-${sequence++}`), input = `${base}.uvm`, output = `${base}.exe`, emitIr = `${base}.ll`;
	writeFileSync(input, compileSource(source, { fileName: `${base}.tsx`, target: 'desktop' }));
	const build = process.env.UVM_TEST_AOT_NO_BUILD !== '1' && sequence === 1;
	const app = await buildAot({ input, output, clang, emitIr, fixedShape: true }, { quiet: true, build });
	const expected = run(app.runtime, [input], commands);
	assert.deepEqual(run(output, [], commands), expected, 'fixed AOT');
	const ir = readFileSync(emitIr, 'utf8');
	await buildAot({ input, output, clang }, { quiet: true, build: false });
	assert.deepEqual(run(output, ['--budget', '1000000'], commands), expected, 'budgeted AOT');
	assert.deepEqual(run(output, [], commands), expected, 'dual AOT');
	await buildAot({ ...parseAot([input, '--fixed-shape']), output, clang, emitIr, checkpointCountdown: true }, { quiet: true, build: false });
	// Production code counts down and has no exact native charges.
	const uncounted = ({ status, frames }) => ({ status, frames: frames.map(frame =>
		({ ...frame, metrics: { ...frame.metrics, instructions: 0 }, failure: frame.failure && { ...frame.failure, instructions: 0 } })) });
	assert.deepEqual(uncounted(run(output, [], commands)), uncounted(expected), 'countdown AOT');
	return { frames: expected.frames, ir };
}

const app = body => `import {state,render,View,Text,Button} from '@silicts/ui';
	import {createDisplay} from '@silicts/display';
	const display=createDisplay();render(App,{display});
	function App(){${body}}`;
const calls = (ir, helper) => ir.split(`call i32 @uvm_aot_${helper}(`).length - 1;
const refreshed = frames => frames.map(frame => frame.metrics.bindingsEvaluated);

test('scalar states refresh their readers exactly once per real change', { skip }, async () => {
	const { frames, ir } = await compare(app(`
		const whole=state(0);const flag=state(true);const single=state<f32>(1.5);
		const wide=state<f64>(0.0);const byte=state<u8>(250);const short=state<i16>(-7);
		const long=state<i64>(-7);const size=state<u64>(0);
		return <View>
			<Text>{whole.value}</Text><Text>{flag.value?'on':'off'}</Text><Text>{single.value}</Text>
			<Text>{1.0/wide.value}</Text><Text>{byte.value}</Text><Text>{short.value}</Text>
			<Text>{long.value}</Text><Text>{size.value}</Text>
			<View visible={short.value<0}/>
			<Button onClick={()=>{whole.value=whole.value;flag.value=flag.value;byte.value=250;short.value=-7;long.value=-7;size.value=0;}}>Same</Button>
			<Button onClick={()=>{whole.value++;whole.value+=2;}}>Count</Button>
			<Button onClick={()=>flag.value=!flag.value}>Flag</Button>
			<Button onClick={()=>{single.value=0.0/(single.value-single.value);wide.value=0.0/(wide.value-wide.value);}}>NaN</Button>
			<Button onClick={()=>wide.value=wide.value*-1.0}>Sign</Button>
			<Button onClick={()=>{byte.value+=10;short.value=short.value*-1;}}>Narrow</Button>
			<Button onClick={()=>{whole.value=9;whole.value=3;}}>Return</Button>
			<Button onClick={()=>{single.value=-single.value;wide.value=-wide.value;}}>Negate</Button>
			<Button onClick={()=>{long.value+=4294967296;size.value--;}}>Wide</Button>
		</View>;`),
	['click 10', 'click 11', 'click 12', 'click 14', 'click 14', 'click 13', 'click 13', 'click 17', 'click 15', 'click 16', 'click 18', 'reset', 'click 10']);
	for (const frame of frames) assert.equal(frame.faulted, false, JSON.stringify(frame.failure));
	const texts = at => frames[at].widgets.slice(1, 9).map(widget => widget.text);
	assert.deepEqual(texts(0), ['0', 'on', '1.5', 'Infinity', '250', '-7', '-7', '0']);
	assert.deepEqual(texts(11), ['3', 'off', 'NaN', 'NaN', '4', '7', '4294967289', '18446744073709551615']);
	assert.deepEqual(texts(12), texts(0));
	// Equal values and an intermediate change refresh what the interpreter
	// refreshes. A zero with another sign is a change.
	assert.equal(refreshed(frames)[1], 0);
	assert.deepEqual(refreshed(frames).slice(4, 6), [1, 1]);
	assert.equal(refreshed(frames)[9], 3);
	// A second NaN is no change, not even the negated one with other bits.
	assert.deepEqual(refreshed(frames).slice(6, 9), [2, 0, 0]);
	// The low half of the i64 state stays equal.
	assert.equal(refreshed(frames)[11], 2);
	assert.equal(calls(ir, 'load_state'), 0, ir);
	assert.equal(calls(ir, 'store_state'), 0, ir);
});

test('every mask word selects its own state', { skip }, async () => {
	const ids = [0, 31, 32, 63, 64, 95, 96, 129];
	const { frames, ir } = await compare(app(`
		${Array.from({ length: 130 }, (_, id) => `const s${id}=state(${id});`).join('')}
		return <View>${ids.map(id => `<Text>{s${id}.value}</Text>`).join('')}
			${ids.map(id => `<Button onClick={()=>s${id}.value+=1000}>B</Button>`).join('')}
			<Button onClick={()=>{${ids.map(id => `s${id}.value--;`).join('')}s1.value++;}}>All</Button>
		</View>;`),
	[...ids.map((_, index) => `click ${1 + ids.length + index}`), `click ${1 + 2 * ids.length}`]);
	const values = [...ids];
	for (const [index] of ids.entries()) {
		values[index] += 1000;
		const frame = frames[index + 1];
		assert.equal(frame.metrics.bindingsEvaluated, 1);
		assert.deepEqual(frame.widgets.slice(1, 1 + ids.length).map(widget => widget.text), values.map(String));
	}
	assert.equal(frames.at(-1).metrics.bindingsEvaluated, ids.length);
	assert.equal(calls(ir, 'load_state') + calls(ir, 'store_state'), 0);
});

test('loops, calls, closures and resumed bodies record like the interpreter', { skip }, async () => {
	const { frames, ir } = await compare(app(`
		const sum=state(0);const ready=state(false);const level=state<f64>(0.25);
		return <View>
			<Text>{(ready.value?'ready ':'idle ')+sum.value}</Text><Text>{level.value}</Text>
			<Button onClick={()=>{for(let i=0;i<300;i++){sum.value+=i;if(sum.value>40000)sum.value-=40000;}}}>Loop</Button>
			<Button onClick={()=>{const add=(by:i32):i32=>{sum.value+=by;return sum.value;};const twice=(by:i32):i32=>add(by)+add(by);console.log(twice(4),sum.value);}}>Calls</Button>
			<Button onClick={async()=>{sum.value=1;await Promise.resolve();ready.value=true;level.value+=0.5;}}>Async</Button>
			<Button onClick={()=>{try{sum.value+=1;if(sum.value>0)throw new Error('kept '+sum.value);}catch(error){console.log(error.message);ready.value=false;}}}>Throw</Button>
			<Button onClick={()=>{let last=0;[1,2,3].forEach(by=>{sum.value+=by;last=sum.value;});console.log(last);}}>Each</Button>
		</View>;`),
	['click 3', 'click 4', 'click 5', 'click 6', 'click 7', 'reset', 'click 7']);
	for (const frame of frames) assert.equal(frame.faulted, false, JSON.stringify(frame.failure));
	let sum = 0;
	for (let i = 0; i < 300; i++) { sum += i; if (sum > 40000) sum -= 40000; }
	assert.equal(frames[1].widgets[1].text, `idle ${sum}`);
	assert.deepEqual(frames[2].logs, [`${2 * sum + 12} ${sum + 8}`]);
	// The resumed body settles in a turn of its own.
	assert.equal(frames[4].widgets[1].text, 'ready 1');
	assert.equal(frames[4].widgets[2].text, '0.75');
	assert.deepEqual(frames[5].logs, ['kept 2']);
	assert.equal(frames[5].widgets[1].text, 'idle 2');
	assert.equal(frames[6].widgets[1].text, 'idle 8');
	assert.equal(frames[8].widgets[1].text, 'idle 6');
	assert.equal(calls(ir, 'load_state') + calls(ir, 'store_state'), 0, ir);
});

test('a helper records for every entry that calls it', { skip }, async () => {
	const { frames, ir } = await compare(`import {state,render,View,Text,Button} from '@silicts/ui';
		import {createDisplay} from '@silicts/display';
		const count=state(1);const scale=state<f32>(0.5);const steps=state<i64>(0);
		function sum(times:i32):i32{let total=0;for(let i=0;i<times;i++)total+=count.value;return total;}
		function label(times:i32):string{return sum(times)+'+'+scale.value;}
		function add(by:i32):i32{count.value+=by;return sum(2);}
		function step(times:i32):void{for(let i=0;i<times;i++)steps.value++;}
		console.log(add(3));
		[1,2].forEach(times=>{step(times);});
		const display=createDisplay();render(App,{display});
		function App(){return <View><Text>{label(3)}</Text><Text>{steps.value}</Text>
			<Button onClick={()=>console.log(add(4))}>Add</Button>
			<Button onClick={()=>step(5)}>Step</Button>
			<Button onClick={()=>{[1,2].forEach(by=>{add(by);console.log(label(by));});}}>Each</Button>
			<Button onClick={()=>{scale.value*=2;}}>Scale</Button></View>;}`,
	['click 3', 'click 4', 'click 5', 'click 6', 'reset']);
	for (const frame of frames) assert.equal(frame.faulted, false, JSON.stringify(frame.failure));
	assert.deepEqual(frames.map(frame => frame.widgets.slice(1, 3).map(widget => widget.text)),
		[['12+0.5', '3'], ['24+0.5', '3'], ['24+0.5', '8'], ['33+0.5', '8'], ['33+1', '8'], ['12+0.5', '3']]);
	assert.deepEqual(frames.map(frame => frame.logs), [['8'], ['16'], [], ['9+0.5', '22+0.5'], [], ['8']]);
	// Each change reaches the binding that read the state two calls deep. Only
	// a binding and a closure call label, and the closure has no read mask.
	assert.deepEqual(refreshed(frames).slice(1, 5), [1, 1, 1, 1]);
	assert.equal(calls(ir, 'load_state') + calls(ir, 'store_state'), 0, ir);
});

test('managed states and typed event arguments keep the checked helper', { skip }, async () => {
	const { frames, ir } = await compare(`import {state,render,View,Text,Button} from '@silicts/ui';
		import {TextInput,Switch} from '@silicts/widgets';import {createDisplay} from '@silicts/display';
		const display=createDisplay();render(App,{display});
		function App(){const name=state('Ann');const on=state(false);const id=state<i64>(5);return <View>
			<TextInput value={name.value} onChange={value=>name.value=value}/>
			<Switch checked={on.value} onChange={value=>on.value=value}/>
			<Text>{name.value+' '+on.value+' '+id.value}</Text>
			<Button onClick={()=>{id.value++;name.value=name.value+'!';}}>Next</Button></View>;}`,
	['input 1 text Bob', 'input 1 text Bob', 'input 2 true', 'input 2 true', 'click 4', 'reset']);
	assert.deepEqual(frames.map(frame => frame.widgets[3].text),
		['Ann false 5', 'Bob false 5', 'Bob false 5', 'Bob true 5', 'Bob true 5', 'Bob! true 6', 'Ann false 5']);
	assert.deepEqual(refreshed(frames).slice(1, 6), [2, 0, 2, 0, 2]);
	// Three reads and two writes of the string, and the write of the argument
	// of the switch. The i64 state needs no helper.
	assert.deepEqual([calls(ir, 'load_state'), calls(ir, 'store_state')], [3, 3], ir);
});

test('function values that an event calls change the states of the event', { skip }, async () => {
	const { frames, ir } = await compare(`import {state,render,View,Text,Button} from '@silicts/ui';
		import {createDisplay} from '@silicts/display';
		type Act=(by:i32,name:string)=>i32;
		const acts:Act[]=[];
		let calls=0;
		function all(by:i32,name:string):i32{let sum=0;for(const act of acts)sum+=act(by,name);return sum;}
		const display=createDisplay();render(App,{display});
		function App(){
			const count=state(0);const last=state('none');const sum=state(0);
			return <View>
				<Text>{count.value}</Text><Text>{last.value}</Text><Text>{sum.value}</Text>
				<Button onClick={()=>{acts.push((by,name)=>{count.value+=by;last.value=name+count.value;calls++;return count.value;});
					acts.push((by,name)=>{if(count.value>by*4)throw new Error(name);return calls;});}}>Add</Button>
				<Button onClick={()=>{try{sum.value=all(2,'b');}catch(error){last.value='!'+error.message;}}}>Run</Button>
				<Button onClick={()=>{sum.value=all(-3,'c');}}>Back</Button>
			</View>;}`,
	['click 4', 'click 5', 'click 5', 'click 5', 'click 5', 'click 5', 'click 6', 'reset', 'click 4', 'click 5']);
	const texts = at => frames[at].widgets.slice(1, 4).map(widget => widget.text);
	assert.ok(ir.includes('call ptr @uvm_aot_open_closure('), ir);
	assert.deepEqual([1, 2, 3, 5, 6].map(at => texts(at)), [['0', 'none', '0'], ['2', 'b2', '3'], ['4', 'b4', '6'], ['8', 'b8', '12'], ['10', '!b', '12']]);
	// An error that nothing catches stops the program after the same changes.
	assert.equal(frames[7].faulted, true);
	assert.deepEqual(texts(8), ['0', 'none', '0']);
	assert.deepEqual(texts(10), ['2', 'b2', '3']);
});
