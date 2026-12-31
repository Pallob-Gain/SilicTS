// SilicTS native widget compiler/runtime integration. Project license not selected.
import { CURRENT_PACKAGE_MAGIC } from '../compiler/opcodes.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource, compileFileArtifact } from '../compiler/index.mjs';
import { decodeReplies } from './host-replies.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
let directory, sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); directory = mkdtempSync(join(output, 'widgets-test-')); });
after(() => { if (directory) { assert.equal(dirname(resolve(directory)), output); rmSync(directory, { recursive: true, force: true }); } });
function compile(children, locals = 'const text=state("Elena");const enabled=state(true);const selected=state(0);const date=state("2026-11-29");const point=state(30);', helpers = '') {
	return compileSource(`import {createDisplay} from '@silicts/display';import {render} from '@silicts/ui';import {App} from './app';
		const display=createDisplay();render(App,{display});`, { fileName: join(directory, 'main.ts'), target: 'desktop', files: {
		'app.tsx': `import {View,Text,Button,state} from '@silicts/ui';import {TextInput,Switch,Checkbox,Dropdown,Calendar,Chart,Gauge,Canvas,ScrollView,TabView,Tab} from '@silicts/widgets';
			${helpers}export function App(){${locals}return <View>${children}</View>;}`,
	} });
}
function run(binary, commands = []) {
	const file = join(directory, `${sequence++}.uvm`); writeFileSync(file, binary);
	const result = spawnSync(runtime, [file], { cwd: root, encoding: 'latin1', windowsHide: true, timeout: 15000, input: Buffer.from([...commands, 'quit', ''].join('\n')), maxBuffer: 8 * 1024 * 1024 });
	assert.equal(result.error, undefined); assert.equal(result.status, 0, result.stderr);
	return decodeReplies(runtime, file, result.stdout);
}

test('native widgets use typed controlled callbacks and reset correctly', () => {
	const binary = compile(`<TextInput value={text.value} onChange={value=>text.value=value}/>
		<Switch checked={enabled.value} onChange={value=>enabled.value=value}/>
		<Checkbox label="Notify" checked={enabled.value} onChange={value=>enabled.value=value}/>
		<Dropdown options={['A','B','C']} selected={selected.value} onChange={value=>selected.value=value}/>
		<Calendar value={date.value} onChange={value=>date.value=value}/><Text>{text.value}</Text>`);
	assert.equal(binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	const replies = run(binary, ['input 1 text Hello 世界', 'input 2 false', 'input 3 true', 'input 4 2', 'input 5 text 2024-02-29', 'reset']);
	assert.equal(replies[0].faulted, false);
	assert.equal(replies[1].widgets[1].value, 'Hello 世界');
	assert.equal(replies[1].widgets[6].text, 'Hello 世界');
	assert.equal(replies[2].widgets[2].value, false);
	assert.equal(replies[3].widgets[2].value, true);
	assert.equal(replies[4].widgets[4].value, 2);
	assert.equal(replies[5].widgets[5].value, '2024-02-29');
	assert.equal(replies[6].widgets[1].value, 'Elena');
});

test('native input rejects wrong types, range, invalid date, disabled, hidden and disposed controls', () => {
	const binary = compile(`<TextInput value={text.value} maxLength={8} enabled={enabled.value} onChange={value=>text.value=value}/>
		<Dropdown options={['A','B']} selected={selected.value} onChange={value=>selected.value=value}/>
		<Calendar value={date.value} onChange={value=>date.value=value}/>
		<View visible={false}><Switch checked={true} onChange={value=>enabled.value=value}/></View>
		<Button onClick={()=>enabled.value=false}>Disable</Button>`);
	const commands = ['input 1 12', 'input 1 text 123456789', 'input 2 -1', 'input 2 2', 'input 2 0.5', 'input 3 text 2023-02-29', 'input 3 text 1800-01-01', 'input 5 false', 'click 6', 'input 1 text Hi', 'dispose', 'input 2 0', 'reset'];
	const replies = run(binary, commands);
	for (const i of [1,2,3,4,5,6,7,8,10,12]) assert.equal(replies[i].type, 'error', commands[i - 1]);
	assert.equal(replies.at(-1).faulted, false);
});

test('reactive chart data constructs fresh bounded arrays and updates native values', () => {
	const binary = compile(`<Chart series={[{name:'A',color:'#2196f3',points:[10,30]}]} data={[[10,point.value]]}/>
		<Gauge value={point.value}/><Button onClick={()=>point.value=60}>Update</Button>`);
	const replies = run(binary, ['click 3', 'reset']);
	assert.deepEqual(replies[0].widgets[1].value, [[10,30]]);
	assert.deepEqual(replies[1].widgets[1].value, [[10,60]]);
	assert.equal(replies[1].widgets[2].value, 60);
	assert.deepEqual(replies[2].widgets[1].value, [[10,30]]);
	assert.throws(() => compile('<Chart series={[{name:"A",color:"#2196f3",points:[10]}]} data={[[effect()]]}/>', '', 'function effect(){console.log("bad");return 10;}'), /pure|effect|binding/i);
});

test('canvas command lists compile into native descriptors, update reactively, and stay bounded', () => {
	const binary = compile(`<Canvas capacity={2} data={[[1,0,0,100,point.value,0,255,2],[0,0,0,0,0,0,0,0]]} style={{width:120,height:120}}/>
		<Button onClick={()=>point.value=90}>Bump</Button>`);
	assert.equal(binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	const replies = run(binary, ['click 2', 'reset']);
	assert.deepEqual(replies[0].widgets[1].value, [[1,0,0,100,30,0,255,2],[0,0,0,0,0,0,0,0]]);
	assert.deepEqual(replies[1].widgets[1].value, [[1,0,0,100,90,0,255,2],[0,0,0,0,0,0,0,0]]);
	assert.deepEqual(replies[2].widgets[1].value, [[1,0,0,100,30,0,255,2],[0,0,0,0,0,0,0,0]]);
	assert.equal(replies.at(-1).faulted, false);
	assert.throws(() => compile('<Canvas capacity={1} data={[[1,0,0,0,0,0,0,0],[0,0,0,0,0,0,0,0]]}/>'), /capacity|rows/i);
	assert.throws(() => compile('<Canvas data={[[1,0,0,0,0,0,0]]}/>'), /8 numbers/i);
	assert.throws(() => compile('<Canvas capacity={65}/>'), /capacity/i);
	assert.throws(() => compile('<Canvas data={[[effect(),0,0,0,0,0,0,0]]}/>', '', 'function effect(){console.log("bad");return 1;}'), /pure|effect|binding/i);
});

test('native widget configuration rejects unsupported options and invalid composition', () => {
	for (const jsx of ['<TextInput value={text.value} maxLength={0}/>', '<Dropdown selected={0} options={[]}/>', '<Dropdown selected={0} options={["bad\\noption"]}/>',
		'<Calendar value={date.value} minYear={2200}/>', '<Chart series={[{name:"A",color:"red",points:[1]}]}/>', '<Gauge value={20} minimum={100} maximum={0}/>',
		'<Tab title="Orphan"/>', '<TabView selected={0}><Text>Bad child</Text></TabView>', '<Switch checked={true}>child</Switch>', '<TextInput value={text.value} onChange={()=>{}}/>'])
		assert.throws(() => compile(jsx), /TextInput|Dropdown|Calendar|Chart|Gauge|Tab|Switch|parameter|children|range|minimum|year/i, jsx);
	assert.throws(() => compile('<Chart series={[{name:"A",color:"#2196f3",points:[10]}]} data={[[10,20]]}/>'), /point counts/);
});

test('native widget attributes accept parentheses, Boolean shorthand and JSX text entities', () => {
	const replies = run(compile('<Checkbox label="Alerts &amp; notices" checked={true} enabled style={(({width:240}))} onChange={(value=>enabled.value=value)}/>'));
	assert.equal(replies[0].widgets[1].config.label, 'Alerts & notices');
	assert.equal(replies[0].widgets[1].enabled, true);
});

test('Widgets example compiles board defaults with panel-format artwork and external fonts', () => {
	const artifact = compileFileArtifact(join(root, 'examples/widgets/src/main.ts'), { target: 'hosyond-esp32s3-2.8cap', assets: 'external' });
	assert.equal(artifact.binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	assert.equal(artifact.assets.filter(asset => /\.rgb565(a8)?$/.test(asset.path)).length, 2);
	assert.equal(artifact.assets.filter(asset => asset.path.endsWith('.ttf')).length, 2);
	assert.ok(artifact.binary.length < 65536);
});
