// uVM compile-time component composition integration. Project license not selected.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';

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
	const result = spawnSync(runtime, [file], { cwd: root, input: commands.map(command => `${command}\n`).join(''),
		encoding: 'utf8', timeout: 10000, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
	assert.equal(result.error, undefined, result.error?.message);
	assert.equal(result.status, 0, result.stderr);
	const snapshots = result.stdout.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
	assert.ok(snapshots.every(snapshot => !snapshot.faulted && snapshot.type === 'snapshot'), result.stdout);
	return snapshots;
}

test('imported components forward shared state and static scalar props without wrapper widgets', () => {
	const binary = compile(`import {View,state} from '@uvm/ui';import {Panel as Controls,Readout} from './public';
		export function App(){const count=state(0);return <View><Controls count={count} label="Increment" width={120}/><Readout count={count}/></View>;}`, {
		'public.ts': `export {Panel,Readout} from './panel';`,
		'panel.tsx': `import {View,Text,Button,type State} from '@uvm/ui';import {ValueText} from './value';
			export function Panel(props:{count:State<number>;label:string;width:number}){return <View style={{width:props.width}}>
			<Button onClick={()=>props.count.value++}>{props.label}</Button><ValueText count={props.count}/></View>;}
			export function Readout(props:{count:State<number>}){return <ValueText count={props.count}/>;}`,
		'value.tsx': `import {Text,type State} from '@uvm/ui';export function ValueText(props:{count:State<number>}){return <Text>{props.count.value}</Text>;}`,
	});
	assert.equal(binary.toString('ascii', 0, 4), 'UVMR');
	const initial = run(binary)[0];
	assert.deepEqual(initial.widgets.map(widget => widget.kind), ['View', 'View', 'Button', 'Text', 'Text']);
	assert.equal(JSON.parse(initial.widgets[1].style).width, 120);
	const clicked = run(binary, ['click 2']).at(-1);
	assert.deepEqual(clicked.widgets.filter(widget => widget.kind === 'Text').map(widget => widget.text), ['1', '1']);
});

test('repeated component instances preserve independent local state and delayed closure contexts', () => {
	const binary = compile(`import {View,state} from '@uvm/ui';import {Counter} from './counter';
		export function App(){const total=state(0);return <View><Counter label="Left" total={total}/><Counter label="Right" total={total}/></View>;}`, {
		'counter.tsx': `import {View,Text,Button,state,type State} from '@uvm/ui';
			export function Counter(props:{label:string;total:State<number>}){const count=state(1);return <View>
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
		function Root(props:{count:State<number>;label:string;literal:string}){return <View><Text>{props.label}:{props.count.value}</Text><Text>{props.literal}</Text></View>;}
		export function App(){const count=state(7);return <Root count={count} label="A &amp; B" literal={'A &amp; B'}/>;}`);
	assert.deepEqual(run(binary)[0].widgets.map(widget=>widget.kind), ['View', 'Text', 'Text']);
	assert.deepEqual(run(binary)[0].widgets.filter(widget=>widget.kind==='Text').map(widget=>widget.text), ['A & B:7', 'A &amp; B']);
});

test('component binding helpers remain pure and resolve each instance separately', () => {
	const binary = compile(`import {View,state} from '@uvm/ui';import {Label} from './label';
		export function App(){const left=state(2);const right=state(3);return <View><Label value={left}/><Label value={right}/></View>;}`, {
		'label.tsx': `import {Text,type State} from '@uvm/ui';import {double} from './math';
			export function Label(props:{value:State<number>}){return <Text>{double(props.value.value)}</Text>;}`,
		'math.ts': `export function double(value:number){return value*2;}`,
	});
	assert.deepEqual(run(binary)[0].widgets.filter(widget => widget.kind === 'Text').map(widget => widget.text), ['4', '6']);
	assert.throws(() => compile(`import {View} from '@uvm/ui';import {Label} from './label';export function App(){return <View><Label/></View>;}`, {
		'label.tsx': `import {Text} from '@uvm/ui';function change(){console.log('effect');return 1;}export function Label(){return <Text>{change()}</Text>;}`,
	}), /Reactive bindings/);
});

test('components reject recursion, dynamic props, render effects, slots and unsupported object values', () => {
	for (const [source, expected] of [
		[`function Child():JSX.Element{return <Child/>;}export function App(){return <View><Child/></View>;}`, /Recursive component/],
		[`function Child(props:{value:number}){return <Text>{props.value}</Text>;}export function App(){const count=state(0);return <View><Child value={count.value}/></View>;}`, /static|configuration|scalar/i],
		[`function Child(){console.log('render effect');return <Text>Bad</Text>;}export function App(){return <View><Child/></View>;}`, /Components support/],
		[`function Child(props:{children?:unknown}){return <Text>Bad</Text>;}export function App(){return <View><Child><Text>Slot</Text></Child></View>;}`, /children|slots/],
		[`function Child(props:{value:{x:number}}){return <Text>Bad</Text>;}export function App(){return <View><Child value={{x:1}}/></View>;}`, /static scalar/],
		[`function Child(props:{callback:()=>void}){return <Button onClick={props.callback}>Bad</Button>;}export function App(){return <View><Child callback={()=>{}}/></View>;}`, /static|literal|scalar/i],
		[`function Child(props:{label:string}){return <Text>{props.label}</Text>;}export function App(){return <View><Child {...{label:'spread'}}/></View>;}`, /spreads/],
	]) assert.throws(() => compile(`import {View,Text,Button,state} from '@uvm/ui';${source}`), expected);
	const chain = Array.from({length:32}, (_,i) => `function Layer${i}():JSX.Element{return ${i===31?'<View/>':`<Layer${i+1}/>`};}`).join('\n');
	assert.throws(() => compile(`import {View} from '@uvm/ui';${chain}export function App(){return <Layer0/>;}`), /32 levels/);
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
			export function Row(props:{slots:[State<string>,State<string>,State<string>];meta:{title:State<string>;count:State<number>;ready:State<boolean>}}){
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

test('module-level state groups are ordinary startup states shared by App and its props', () => {
	const binary = compile(`import {View,Text,Button,stateTuple,stateObject} from '@uvm/ui';
		const labels=stateTuple(['x','y']);const flags=stateObject({on:false});
		export function App(){return <View><Text>{labels[0].value}{flags.on.value ? '!' : '?'}</Text><Button onClick={()=>{labels[1].value='z';flags.on.value=true;}}>Go</Button><Text>{labels[1].value}</Text></View>;}`);
	const initial = run(binary)[0];
	assert.deepEqual(initial.widgets.filter(widget => widget.kind === 'Text').map(widget => widget.text), ['x?', 'y']);
	const buttonId = initial.widgets.find(widget => widget.kind === 'Button').id;
	assert.deepEqual(run(binary, [`click ${buttonId}`]).at(-1).widgets.filter(widget => widget.kind === 'Text').map(widget => widget.text), ['x!', 'z']);
});

test('state groups reject non-literal, empty, indexed-object and unknown-field access at compile time', () => {
	for (const [source, expected] of [
		[`const names=stateTuple([]);export function App(){return <View/>;}`, /stateTuple requires/],
		[`const names=stateTuple(['a'+'b']);export function App(){return <View><Text>{names[0].value}</Text></View>;}`, /static scalar literal/],
		[`const meta=stateObject({title:'a'});export function App(){return <View><Text>{meta.missing.value}</Text></View>;}`, /Unknown state field missing/],
		[`const meta=stateObject({title:'a'});export function App(){return <View>{meta.map((item)=><Text>x</Text>)}</View>;}`, /requires an array group/],
		[`export function App(){const bad=state([]);return <View/>;}`, /static scalar literal/],
		[`const names=stateTuple(['a','b']);const i=0;export function App(){return <View><Text>{names[i].value}</Text></View>;}`, /literal integer/],
	]) assert.throws(() => compile(`// @ts-nocheck
		import {View,Text,state,stateTuple,stateObject} from '@uvm/ui';${source}`), expected);
});
