// uVM compile-time component composition integration. Project license not selected.
import { CURRENT_PACKAGE_MAGIC } from '../compiler/opcodes.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'),
	'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
let directory, sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); directory = mkdtempSync(join(output, 'components-')); });
after(() => { if (directory) { assert.equal(dirname(resolve(directory)), output); rmSync(directory, { recursive: true, force: true }); } });

function compile(app, files = {}) {
	return compileSource(`import {createDisplay} from '@uvm/display';import {render} from '@uvm/ui';import {App} from './app';
		const display=createDisplay({driver:'virtual',width:320,height:240});render(App,{display});`, {
		fileName: join(directory, 'main.ts'), files: { 'app.tsx': app, ...files },
	});
}
function run(binary, commands = []) {
	const file = join(directory, `${sequence++}.uvm`); writeFileSync(file, binary);
	const result = spawnSync(runtime, [file], { cwd: root, input: Buffer.from(commands.map(command => `${command}\n`).join('')),
		encoding: 'latin1', timeout: 10000, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
	assert.equal(result.error, undefined, result.error?.message);
	assert.equal(result.status, 0, result.stderr);
	const snapshots = decodeOutput(result.stdout);
	assert.ok(snapshots.every(snapshot => !snapshot.faulted && snapshot.type === 'snapshot'), result.stdout);
	return snapshots;
}

test('imported components forward shared state and static scalar props without wrapper widgets', () => {
	const binary = compile(`import {View,state} from '@uvm/ui';import {Panel as Controls,Readout} from './public';
		export function App(){const count=state(0);return <View><Controls count={count} label="Increment" width={120}/><Readout count={count}/></View>;}`, {
		'public.ts': `export {Panel,Readout} from './panel';`,
		'panel.tsx': `import {View,Text,Button,type State} from '@uvm/ui';import {ValueText} from './value';
			export function Panel(props:{count:State<int>;label:string;width:int}){return <View style={{width:props.width}}>
			<Button onClick={()=>props.count.value++}>{props.label}</Button><ValueText count={props.count}/></View>;}
			export function Readout(props:{count:State<int>}){return <ValueText count={props.count}/>;}`,
		'value.tsx': `import {Text,type State} from '@uvm/ui';export function ValueText(props:{count:State<int>}){return <Text>{props.count.value}</Text>;}`,
	});
	assert.equal(binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	const initial = run(binary)[0];
	assert.deepEqual(initial.widgets.map(widget => widget.kind), ['View', 'View', 'Button', 'Text', 'Text']);
	assert.equal(initial.widgets[1].style.width, 120);
	const clicked = run(binary, ['click 2']).at(-1);
	assert.deepEqual(clicked.widgets.filter(widget => widget.kind === 'Text').map(widget => widget.text), ['1', '1']);
});

test('repeated component instances preserve independent local state and delayed closure contexts', () => {
	const binary = compile(`import {View,state} from '@uvm/ui';import {Counter} from './counter';
		export function App(){const total=state(0);return <View><Counter label="Left" total={total}/><Counter label="Right" total={total}/></View>;}`, {
		'counter.tsx': `import {View,Text,Button,state,type State} from '@uvm/ui';
			export function Counter(props:{label:string;total:State<int>}){const count=state(1);return <View>
			<Button onClick={()=>setTimeout(async()=>{
				await new Promise<void>(resolve=>setTimeout(resolve,1));count.value++;props.total.value++;console.log(props.label);
			},1)}>{props.label}</Button><Text>{props.label}:{count.value}:{props.total.value}</Text></View>;}`,
	});
	const initial = run(binary)[0], buttons = initial.widgets.filter(widget => widget.kind === 'Button');
	const snapshots = run(binary, [`click ${buttons[0].id}`, `click ${buttons[0].id}`, `click ${buttons[1].id}`]);
	assert.deepEqual(snapshots.at(-1).widgets.filter(widget => widget.kind === 'Text').map(widget => widget.text), ['Left:3:3', 'Right:2:3']);
	assert.deepEqual(snapshots.flatMap(snapshot => snapshot.logs), ['Left', 'Left', 'Right']);
	const reset = run(binary, [`click ${buttons[0].id}`, 'reset']);
	assert.deepEqual(reset.at(-1).widgets.filter(widget => widget.kind === 'Text').map(widget => widget.text), ['Left:1:0', 'Right:1:0']);
});

test('root composition forwards props and decodes JSX attribute entities exactly once', () => {
	const binary = compile(`import {View,Text,state,type State} from '@uvm/ui';
		function Root(props:{count:State<int>;label:string;literal:string}){return <View><Text>{props.label}:{props.count.value}</Text><Text>{props.literal}</Text></View>;}
		export function App(){const count=state(7);return <Root count={count} label="A &amp; B" literal={'A &amp; B'}/>;}`);
	assert.deepEqual(run(binary)[0].widgets.map(widget=>widget.kind), ['View', 'Text', 'Text']);
	assert.deepEqual(run(binary)[0].widgets.filter(widget=>widget.kind==='Text').map(widget=>widget.text), ['A & B:7', 'A &amp; B']);
});

test('component binding helpers remain pure and resolve each instance separately', () => {
	const binary = compile(`import {View,state} from '@uvm/ui';import {Label} from './label';
		export function App(){const left=state(2);const right=state(3);return <View><Label value={left}/><Label value={right}/></View>;}`, {
		'label.tsx': `import {Text,type State} from '@uvm/ui';import {double} from './math';
			export function Label(props:{value:State<int>}){return <Text>{double(props.value.value)}</Text>;}`,
		'math.ts': `export function double(value:int){return value*2;}`,
	});
	assert.deepEqual(run(binary)[0].widgets.filter(widget => widget.kind === 'Text').map(widget => widget.text), ['4', '6']);
	assert.throws(() => compile(`import {View} from '@uvm/ui';import {Label} from './label';export function App(){return <View><Label/></View>;}`, {
		'label.tsx': `import {Text} from '@uvm/ui';function change(){console.log('effect');return 1;}export function Label(){return <Text>{change()}</Text>;}`,
	}), /Reactive bindings/);
});

test('components reject recursion, dynamic props, render effects, slots and unsupported object values', () => {
	for (const [source, expected] of [
		[`function Child():JSX.Element{return <Child/>;}export function App(){return <View><Child/></View>;}`, /Recursive component/],
		[`function Child(props:{value:int}){return <Text>{props.value}</Text>;}export function App(){const count=state(0);return <View><Child value={count.value}/></View>;}`, /static|configuration|scalar/i],
		[`function Child(){console.log('render effect');return <Text>Bad</Text>;}export function App(){return <View><Child/></View>;}`, /Components support/],
		[`function Child(props:{children?:JSX.Element}){return <Text>Bad</Text>;}export function App(){return <View><Child><Text>Slot</Text></Child></View>;}`, /children|slots/],
		[`function Child(props:{value:{x:int}}){return <Text>Bad</Text>;}export function App(){return <View><Child value={{x:1}}/></View>;}`, /static scalar/],
		[`function Child(props:{callback:()=>void}){return <Button onClick={props.callback}>Bad</Button>;}export function App(){return <View><Child callback={()=>{}}/></View>;}`, /static|literal|scalar/i],
		[`function Child(props:{label:string}){return <Text>{props.label}</Text>;}export function App(){return <View><Child {...{label:'spread'}}/></View>;}`, /spreads/],
	]) assert.throws(() => compile(`import {View,Text,Button,state} from '@uvm/ui';${source}`), expected);
	const chain = Array.from({length:32}, (_,i) => `function Layer${i}():JSX.Element{return ${i===31?'<View/>':`<Layer${i+1}/>`};}`).join('\n');
	assert.throws(() => compile(`import {View} from '@uvm/ui';${chain}export function App(){return <Layer0/>;}`), /32 levels/);
});

test('forwarded scalar JSX props retain integer arithmetic and exact wide constants', () => {
	const binary = compile(`import {View,Text,Button,state,type State} from '@uvm/ui';
		interface Props { count:State<int>; step:int; wide:u64 }
		function Counter(props:Props){return <View>
			<Text>{props.wide+1}</Text>
			<Button onClick={()=>props.count.value+=props.step}>{props.count.value+props.step}</Button>
		</View>;}
		function Forward(p:Props){return <Counter count={p.count} step={p.step} wide={p.wide}/>;}
		export function App(){const count=state(0);return <View>
			<Forward count={count} step={2} wide={9007199254740993}/>
		</View>;}`);
	const button = snapshot => snapshot.widgets.find(widget => widget.kind === 'Button');
	const initial = run(binary)[0];
	assert.equal(initial.widgets.find(widget => widget.kind === 'Text').text, '9007199254740994');
	assert.equal(button(initial).text, '2');
	assert.equal(button(run(binary, [`click ${button(initial).id}`]).at(-1)).text, '4');
});

test('fixed state groups lower to scalar states for index, field, prop and map access', () => {
	const binary = compile(`import {View,Text,Button,state,stateTuple,stateObject,type State} from '@uvm/ui';import {Row} from './row';
		export function App(){
			const names=stateTuple(['first','second','third']);
			const meta=stateObject({title:'Song',count:0,ready:true});
			return <View>
				<Text>{names[0].value}:{meta.title.value}:{meta.count.value}</Text>
				<Button onClick={()=>{names[1].value='B';meta.count.value++;}}>Change</Button>
				<Row slots={names} meta={meta}/>
			</View>;
		}`, {
		'row.tsx': `import {View,Text,type State} from '@uvm/ui';
			export function Row(props:{slots:[State<string>,State<string>,State<string>];meta:{readonly title:State<string>;readonly count:State<int>;readonly ready:State<boolean>}}){
				return <View>{props.slots.map((slot,index)=><Text>{index}:{slot.value}</Text>)}<Text>{props.meta.title.value}:{props.meta.count.value}</Text></View>;
			}`,
	});
	const initial = run(binary)[0];
	assert.deepEqual(initial.widgets.filter(widget => widget.kind === 'Text').map(widget => widget.text),
		['first:Song:0', '0:first', '1:second', '2:third', 'Song:0']);
	const buttonId = initial.widgets.find(widget => widget.kind === 'Button').id;
	const changed = run(binary, [`click ${buttonId}`]).at(-1);
	assert.deepEqual(changed.widgets.filter(widget => widget.kind === 'Text').map(widget => widget.text),
		['first:Song:1', '0:first', '1:B', '2:third', 'Song:1']);
});

test('a state that starts with a constant is a prop of its number type', () => {
	const binary = compile(`import {View,Text,state,stateObject,type State} from '@uvm/ui';const START=5;
		function Row(props:{page:State<i32>;level:State<f32>;name:State<string>}){return <Text>{props.name.value+(props.page.value+1)+' '+props.level.value/2}</Text>;}
		export function App(){const page=state(0),start=state(START),first=state('a'),second=state('b'),level=state<f32>(5),meta=stateObject({n:1,level:2.5,name:'c',on:true});
			return <View><Row page={page} level={level} name={first}/><Row page={start} level={level} name={second}/><Row page={meta.n} level={meta.level} name={meta.name}/></View>;}`);
	const text = JSON.stringify(run(binary, ['snapshot']));
	for (const label of ['a1 2.5', 'b6 2.5', 'c2 1.25']) assert.ok(text.includes(label), label + ' in ' + text.slice(0, 600));
});

test('module-level state groups are ordinary startup states shared by App and its props', () => {
	const binary = compile(`import {View,Text,Button,stateTuple,stateObject} from '@uvm/ui';
		const labels=stateTuple(['x','y']);const flags=stateObject({on:false});
		export function App(){return <View><Text>{labels[0].value}{flags.on.value ? '!' : '?'}</Text><Button onClick={()=>{labels[1].value='z';flags.on.value=true;}}>Go</Button><Text>{labels[1].value}</Text></View>;}`);
	const initial = run(binary)[0];
	assert.deepEqual(initial.widgets.filter(widget => widget.kind === 'Text').map(widget => widget.text), ['x?', 'y']);
	const buttonId = initial.widgets.find(widget => widget.kind === 'Button').id;
	assert.deepEqual(run(binary, [`click ${buttonId}`]).at(-1).widgets.filter(widget => widget.kind === 'Text').map(widget => widget.text), ['x!', 'z']);
});

// A runtime index compares with each position; the index is evaluated once, before an assigned value.
const indexedTuples = `import {View,Text,Button,state,stateTuple} from '@uvm/ui';
	const ROWS = 4;
	const COUNT: usize = 3;
	const rows = stateTuple(ROWS, 'r');
	const flags = stateTuple(COUNT, false);
	const tail = stateTuple(new Array<string>(2).fill('z'));
	const touched = state(0);
	const report = state('');
	const selected = state(0);
	const slot = state<u8>(1);
	function pick(index: int): int { touched.value++; return index; }
	function fill(): void {
		for (let i = 0; i < ROWS; i++) rows[i].value = 'row' + i;
		for (let i = 0; i < tail.length; i++) tail[i].value = 'tail' + i;
		selected.value = 2;
		for (let i: usize = 0; i < COUNT; i++) flags[i].value = true;
		flags[0].value = false;
		rows[pick(1)].value += '!';
		const read = rows[pick(3)].value;
		rows[pick(0)].value = 'n' + touched.value;
		let caught = '';
		// Keep the second access fractional after division.
		let index: f32 = ROWS;
		try { rows[index].value = 'x'; } catch (error) { if (error instanceof Error) caught += error.message; }
		index = index / 8;
		try { caught += rows[index].value; } catch (error) { if (error instanceof Error) caught += '|' + error.message; }
		report.value = read + ',' + touched.value + ',' + caught;
	}
	export function App(){return <View>
		<Text>{rows[0].value}|{rows[1].value}|{rows[2].value}|{rows[3].value}</Text>
		<Text>{flags[0].value ? 'T' : 'F'}{flags[1].value ? 'T' : 'F'}{flags[2].value ? 'T' : 'F'}</Text>
		<Text>{report.value}</Text>
		<Button onClick={() => fill()}>Fill</Button>
		<Text>{rows[selected.value].value}:{rows[ROWS - 1].value}:{rows[rows.length - 2].value}:{flags[COUNT - 1].value ? 'T' : 'F'}{flags[slot.value].value ? 'T' : 'F'}</Text>
		<Text>{tail[0].value}{tail[1].value}</Text>
		<Button onClick={() => { selected.value = 9; }}>Far</Button>
	</View>;}`;
const texts = snapshot => snapshot.widgets.filter(widget => widget.kind === 'Text').map(widget => widget.text);

test('state tuples take a constant length, and ordinary code indexes them at runtime', () => {
	const binary = compile(indexedTuples);
	const initial = run(binary)[0];
	assert.deepEqual(texts(initial), ['r|r|r|r', 'FFF', '', 'r:r:r:FF', 'zz']);
	const [button, far] = initial.widgets.filter(widget => widget.kind === 'Button').map(widget => widget.id);
	const outside = 'State index is outside rows (0..3)';
	const clicked = run(binary, [`click ${button}`, `click ${far}`]);
	assert.deepEqual(texts(clicked.at(-2)), ['n3|row1!|row2|row3', 'FTT', `row3,3,${outside}|${outside}`, 'row2:row3:row2:TT', 'tail0tail1']);
	// A binding cannot throw: an index outside the tuple reads undefined, like an array element.
	assert.equal(texts(clicked.at(-1))[3], 'undefined:row3:row2:TT');
});

test('runtime state tuple indexes agree in LLVM O2 and the interpreter', { timeout: 300000 }, async t => {
	let clang;
	try { clang = findClang(); } catch (error) {
		if (process.env.UVM_REQUIRE_LLVM === '1') throw error;
		t.skip(error.message); return;
	}
	const binary = compile(indexedTuples), input = join(directory, 'indexed.uvm'); writeFileSync(input, binary);
	const [button, far] = run(binary)[0].widgets.filter(widget => widget.kind === 'Button').map(widget => widget.id);
	const built = await buildAot({ input, output: join(directory, process.platform === 'win32' ? 'indexed.exe' : 'indexed.native'), clang, opt: '2' }, { quiet: true });
	const actual = spawnSync(built.output, [], { cwd: root, encoding: 'latin1', windowsHide: true, timeout: 20000, input: `click ${button}\nclick ${far}\nquit\n`, maxBuffer: 8 * 1024 * 1024 });
	assert.equal(actual.status, 0, actual.stderr);
	const native = decodeOutput(actual.stdout);
	assert.deepEqual(native.map(texts), run(binary, [`click ${button}`, `click ${far}`]).map(texts));
});

test('state groups reject non-literal, empty, indexed-object and unknown-field access at compile time', () => {
	for (const [source, expected] of [
		[`const names=stateTuple([]);export function App(){return <View/>;}`, /stateTuple requires/],
		[`const names=stateTuple(['a'+'b']);export function App(){return <View><Text>{names[0].value}</Text></View>;}`, /static scalar literal/],
		[`const meta=stateObject({title:'a'});export function App(){return <View><Text>{meta.missing.value}</Text></View>;}`, /Property 'missing' does not exist/],
		[`const meta=stateObject({title:'a'});export function App(){return <View>{meta.map(()=><Text>x</Text>)}</View>;}`, /Property 'map' does not exist/],
		[`const meta=stateObject({title:'a'});meta.title=state('b');export function App(){return <View/>;}`, /'title'.*read-only property/],
		[`const meta=stateObject({title:'a'});meta.title.value=42;export function App(){return <View/>;}`, /'number' is not assignable to type 'string'/],
		[`const meta=stateObject({song:{title:'a'}});export function App(){return <View/>;}`, /not assignable to type 'StateScalar'/],
		[`const names=stateTuple(['a',{title:'b'}]);export function App(){return <View/>;}`, /not assignable to type 'StateScalar'|Generic constraint: element: \{ title: "b"; \} is not assignable/],
		[`export function App(){const bad=state([]);return <View/>;}`, /No overload matches this call/],
		[`const names=stateTuple(['a','b']);export function App(){return <View><Text>{names[2].value}</Text></View>;}`, /has no element at index '2'/],
		// The filled-array overload has no static tuple length in TypeScript.
		// SilicTS must still check every constant index against the fixed group.
		[`const names=stateTuple(new Array<string>(2).fill('a'));const i=2;export function App(){return <View><Text>{names[i].value}</Text></View>;}`, /State index 2 is outside names \(0\.\.1\)/],
		[`const names=stateTuple(new Array<string>(2).fill('a'));export function App(){return <View><Text>{names[-1].value}</Text></View>;}`, /State index -1 is outside names/],
		[`const names=stateTuple(new Array<string>(2).fill('a'));export function App(){return <View><Text>{names[0.5].value}</Text></View>;}`, /State index 0\.5 is outside names/],
		[`const names=stateTuple(0,'a');export function App(){return <View/>;}`, /constant integer length from 1 to 64/],
		[`const names=stateTuple(65,'a');export function App(){return <View/>;}`, /constant integer length from 1 to 64/],
		[`const names=stateTuple(1.5,'a');export function App(){return <View/>;}`, /constant integer length from 1 to 64|f32 cannot become i32/],
		[`const names=stateTuple(new Array<string>(0).fill(''));export function App(){return <View/>;}`, /constant integer length from 1 to 64/],
		[`const names=stateTuple(['a','b']);function Row(props:{label:State<string>}){return <Text>x</Text>;}export function App(){return <View><Row label={names[Number('1')]}/></View>;}`, /A component prop needs names\[index\] with a build-time index/],
	]) assert.throws(() => compile(`import {View,Text,state,stateTuple,stateObject,type State} from '@uvm/ui';${source}`), expected);
});
