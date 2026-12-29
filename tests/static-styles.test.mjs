// SilicTS compile-time layout expressions. Project license not selected.
import { CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'),
	'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
let directory, sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); directory = mkdtempSync(join(output, 'static-styles-')); });
after(() => { if (directory) { assert.equal(dirname(resolve(directory)), output); rmSync(directory, { recursive: true, force: true }); } });
function compile(app, files = {}, dimensions = [320, 240]) {
	return compileSource(`import {render} from '@silicts/ui';import {display} from './display';
		import {App} from './app';render(App,{display});`, {
		fileName: join(directory, 'main.ts'), target: 'desktop', files: {
			'display.ts': `import {createDisplay} from '@silicts/display';
				export const display=createDisplay({width:${dimensions[0]},height:${dimensions[1]}});`,
			'app.tsx': `import {View,Text,state} from '@silicts/ui';import {display} from './display';${app}`,
			...files,
		},
	});
}
function execute(binary) {
	const file = join(directory, `${sequence++}.uvm`); writeFileSync(file, binary);
	const result = spawnSync(runtime, [file], { cwd: root, encoding: 'latin1', windowsHide: true,
		timeout: 10000, input: 'quit\n', maxBuffer: 4 * 1024 * 1024 });
	assert.equal(result.error, undefined);
	assert.equal(result.status, 0, result.stderr || result.stdout);
	const snapshot = decodeOutput(result.stdout)[0];
	assert.equal(snapshot.faulted, false, result.stdout);
	return snapshot;
}

test('display arithmetic folds into styles with normal precedence and no package upgrade', () => {
	const binary = compile(`export function App(){return <View style={{width:display.getWidth()-40,height:display.getHeight()-80}}>
		<View style={{width:(80+20)*2,height:100/4,gap:11%4,padding:2**3}}/>
	</View>;}`);
	assert.equal(binary.readUInt16LE(4), CURRENT_PACKAGE_VERSION);
	const literal = compile(`export function App(){return <View style={{width:280,height:160}}>
		<View style={{width:200,height:25,gap:3,padding:8}}/>
	</View>;}`);
	assert.deepEqual(binary, literal, 'static arithmetic must produce the same package as literal styles');
	const snapshot = execute(binary);
	assert.deepEqual(snapshot.widgets[0].style, { width: 280, height: 160 });
	assert.deepEqual(snapshot.widgets[1].style, { width: 200, height: 25, gap: 3, padding: 8 });
});

test('imported scalar layout constants and conditional styles adapt to compiled display size', () => {
	for (const [width, height] of [[320, 240], [240, 320], [480, 320], [800, 480]]) {
		const compact = width < 600 || height < 400, padding = compact ? 8 : 20;
		const binary = compile(`import {compact,padding,contentWidth,portrait} from './layout';
			export function App(){return <View style={{width:contentWidth,padding:padding,gap:compact?6:12,flexDirection:portrait?'column':'row'}}>
				<Text>{contentWidth}</Text><Text>{compact}</Text></View>;}`, {
			'layout.ts': `import {display} from './display';
				export const compact=display.getWidth()<600||display.getHeight()<400;
				export const padding=compact?8:20;
				export const contentWidth=display.getWidth()-padding*2;
				export const portrait=display.getHeight()>display.getWidth();`,
		}, [width, height]);
		const snapshot = execute(binary);
		assert.deepEqual(snapshot.widgets[0].style, { width: width - padding * 2, padding,
			gap: compact ? 6 : 12, flexDirection: height > width ? 'column' : 'row' });
		assert.equal(snapshot.widgets[1].text, String(width - padding * 2));
		assert.equal(snapshot.widgets[2].text, String(compact));
	}
});

test('static component scalar props allow arithmetic without mixing repeated instances', () => {
	const binary = compile(`import {Panel} from './panel';export function App(){return <View>
		<Panel width={display.getWidth()-40} compact={true}/><Panel width={200} compact={false}/></View>;}`, {
		'panel.tsx': `import {View} from '@silicts/ui';export function Panel(props:{width:int;compact:boolean}){
			return <View style={{width:props.width-8,height:props.compact?20:40,gap:!props.compact?8:4}}/>;}`,
	});
	assert.deepEqual(execute(binary).widgets.slice(1).map(widget => widget.style), [
		{ width: 272, height: 20, gap: 4 }, { width: 192, height: 40, gap: 8 },
	]);
});

test('invalid static style results are rejected; runtime-dependent styles become pure bindings', () => {
	for (const width of ['display.getWidth()-400', '1.0/0.0', '0.0/0.0', '2**20']) {
		assert.throws(() => compile(`export function App(){return <View style={{width:${width}}}/>;}`), /finite|nonnegative|4096|static/i);
	}
	// State-driven values compile to a typed reactive style binding (UVM37 code 17).
	const reactive = compile(`export function App(){const count=state(10);return <View style={{width:count.value-1}}/>;}`);
	assert.deepEqual(execute(reactive).widgets[0].style, { width: 9 });
	// Bindings stay pure: effects are rejected without executing, and startup locals are not captured.
	assert.throws(() => compile(`function width(){console.log('must not execute');return 320;}
		export function App(){return <View style={{width:width()-40}}/>;}`), /Reactive bindings cannot call helpers/);
	assert.throws(() => compile(`let width=320;export function App(){return <View style={{width:width-40}}/>;}`), /cannot capture startup local variables/);
});

test('ordinary runtime nonfinite arithmetic and short-circuit effects retain their behavior', () => {
	const binary = compileSource(`const infinite=1.0/0.0;const missing=0.0/0.0;const text='ab'+'cd';
		const equal=missing===missing;const alias=missing;
		let calls=0;function effect(){calls++;return 12;}
		const choose=false;const untouched=choose?effect():7;
		const fallback=choose&&effect();
		const bounds={width:4};bounds.width=9;const measured=bounds.width-1;
		console.log(infinite,missing,text,untouched,fallback,calls,equal,alias,measured);`,
		{ fileName: join(directory, 'runtime.ts') });
	assert.deepEqual(execute(binary).logs, ['Infinity NaN abcd 7 false 0 false NaN 8']);
});

test('layout reads do not fold a rounded division or overflowing integer intermediate as binary64', () => {
	for (const expression of ['display.getWidth()/3*3', '(display.getWidth()+2147483647)/2']) {
		assert.throws(() => compile(`const measured=${expression};
			export function App(){return <View><Text>{measured}</Text></View>;}`), /cannot capture startup local variables/);
	}
});

test('a layout reads a constant by its name like the number itself', () => {
	const layout = `export function App(){return <View style={{width:inner,height:SIZE,gap:half,padding:compact?Space.Small:Space.Large}}><Text>{inner} {half} {SIZE}</Text></View>;}`;
	const named = compile(`console.log('start'); enum Space { Small = 8, Large = 20 } const EDGE:i32=40, PART=3; const SIZE:u8=300;
		const measured=display.getWidth(), inner:i32=measured-EDGE*2-Space.Small; const half:i32=7/2; const compact=inner<PART*100; ${layout}`);
	assert.deepEqual(execute(named).widgets.map(({ style, text }) => text || style),
		[{ width: 232, height: 44, gap: 3, padding: 8 }, '232 3 44']);
	const form = (gap, color, title) => compile(`${gap === '12' ? '' : "class Theme { static readonly GAP: u8 = 12; static readonly COLOR: string = '#ff0000'; static readonly TITLE: string = 'Pump'; }"}
		const title=state(${title}); const count=state<i32>(${gap}); function Row(props:{size:i32;label:string}){return <View style={{width:props.size}}><Text>{props.label}</Text></View>;}
		export function App(){return <View style={{padding:${gap},backgroundColor:${color}}}><Text>{title.value}</Text><Row size={${gap}*2} label={${title}}/><Text>{count.value+${gap}}</Text></View>;}`);
	const read = binary => execute(binary).widgets.map(({ style, text }) => text || style);
	assert.deepEqual(read(form('Theme.GAP', 'Theme.COLOR', 'Theme.TITLE')), read(form('12', "'#ff0000'", "'Pump'")));
});

test('display-derived constants initialize cells captured before their declaration', () => {
	const binary = compile(`const read=()=>width;
		const width=display.getWidth()-40;
		console.log('Captured width:',read());
		export function App(){return <View style={{width:width}}><Text>{width}</Text></View>;}`);
	const snapshot = execute(binary);
	assert.deepEqual(snapshot.logs, ['Captured width: 280']);
	assert.equal(snapshot.widgets[1].text, '280');
	assert.deepEqual(snapshot.widgets[0].style, { width: 280 });
});
