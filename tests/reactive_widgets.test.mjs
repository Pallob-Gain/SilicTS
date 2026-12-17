// uVM visibility/progress compiler-runtime tests. No project license selected.
import { CURRENT_PACKAGE_MAGIC } from '../compiler/opcodes.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { compileSource } from '../compiler/index.mjs';
import { decodeReplies } from './host-replies.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
let temporary, sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); temporary = mkdtempSync(join(output, 'reactive-widgets-test-')); });
after(() => { if (temporary) { assert.equal(dirname(resolve(temporary)), output); rmSync(temporary, { recursive: true, force: true }); } });
function compile(children, { rootStyle = '', rootProps = '', imports = '', prefix = '', locals = '', ...options } = {}) {
	return compileSource(`import {View,Text,Button,Image,Progress,render,state} from '@uvm/ui';
		import {createDisplay} from '@uvm/display'; ${imports} ${prefix}
		const display=createDisplay({driver:'virtual',width:480,height:480});
		function Screen(){${locals} return <View ${rootStyle ? `style={${rootStyle}}` : ''} ${rootProps}>${children}</View>;}
		render(Screen,{display});`, { fileName: join(temporary, 'main.tsx'), ...options });
}
function execute(binary, commands = []) {
	const file = join(temporary, `${sequence++}.uvm`); writeFileSync(file, binary);
	const result = spawnSync(runtime, [file], { cwd: root, encoding: 'latin1', timeout: 10000,
		input: Buffer.from([...commands, 'quit', ''].join('\n')), maxBuffer: 4 * 1024 * 1024 });
	assert.equal(result.error, undefined);
	return { ...result, replies: decodeReplies(runtime, file, result.stdout) };
}
const version = bytes => bytes.toString('ascii', 0, 4);

test('bootstrap GUI features include board policy while direct App.tsx entries are rejected', () => {
	for (const [children, options] of [
		['<View visible={true}/>', {}], ['<Progress value={0}/>', {}],
		['', { rootStyle: "{borderRadius:12,borderWidth:1,borderColor:'#123456'}" }],
		['<Text style={{fontWeight:"bold",textAlign:"right"}}>text</Text>', {}],
	]) assert.equal(version(compile(children, options)), CURRENT_PACKAGE_MAGIC);
	assert.equal(version(compile('<Text>ordinary</Text>')), CURRENT_PACKAGE_MAGIC);
	assert.equal(version(compile('', { prefix: 'console.error("diagnostic");' })), CURRENT_PACKAGE_MAGIC);
	assert.equal(version(compile('', { imports: `import {uart} from '@uvm/hardware';`, prefix: `const serial=uart.open({port:'UART1',pins:{tx:17,rx:18}});` })), CURRENT_PACKAGE_MAGIC);
	assert.throws(() => compileSource(`import {View} from '@uvm/ui';export function App(){return <View/>;}`, { fileName: 'app.tsx' }), /main\.ts bootstrap/);
});

test('new widget source types, static options, placement and pure bindings are enforced', () => {
	for (const [children, options, expected] of [
		['<View visible={1}/>', {}, /boolean/],
		['<View visible="false"/>', {}, /boolean/],
		['', { rootProps: 'visible={true}' }, /root View/],
		['<Text visible={true}>text</Text>', {}, /visible/],
		['<Progress/>', {}, /value/], ['<Progress value={"50"}/>', {}, /number/],
		['<Progress value={null}/>', {}, /number/],
		['<Progress value={50} variant="circle"/>', {}, /circle/],
		['<Progress value={50} variant={mode.value}/>', { locals: "const mode=state('bar');" }, /bar|ring|variant/],
		['<Progress value={50}>text</Progress>', {}, /children|cannot contain/],
		['<Progress value={50} onClick={()=>{}}/>', {}, /onClick/],
		['<Progress value={50} style={{width:0}}/>', {}, /1 to 1024/],
		['<Progress value={50} style={{height:1.5}}/>', {}, /1 to 1024/],
		['<Progress value={50} style={{width:1025}}/>', {}, /1 to 1024/],
		['<Progress value={50} style={{fontWeight:"bold"}}/>', {}, /fontWeight/],
		['<Progress value={charge.value++}/>', { locals: 'const charge=state(50);' }, /cannot modify/],
		['<View visible={page.value++===0}/>', { locals: 'const page=state(0);' }, /cannot modify/],
		['<Progress value={serial.read()===null?0:50}/>', { imports: `import {uart} from '@uvm/hardware';`, prefix: `const serial=uart.open({port:'UART1',pins:{tx:17,rx:18}});` }, /Reactive bindings cannot call/],
	]) assert.throws(() => compile(children, options), expected);
	for (const body of ['<Progress value={50}/>', '<View visible={false}/>', '<Text style={{fontWeight:"bold"}}>text</Text>'])
		assert.throws(() => compileSource(`import {View,Text,Progress} from '@uvm/ui';export function App(){return <View>${body}</View>;}`, { fileName: 'app.tsx' }), /main.ts bootstrap/);
});

test('extended style bounds, enums and widget applicability fail at compilation', () => {
	for (const [children, rootStyle, expected] of [
		['', '{borderRadius:129}', /borderRadius/], ['', '{borderRadius:1.5}', /borderRadius/],
		['', '{borderWidth:-1}', /borderWidth/], ['', '{borderWidth:17}', /borderWidth/],
		['', '{borderWidth:0.25}', /borderWidth/], ['', '{fontWeight:"heavy"}', /heavy/],
		['', '{textAlign:"left"}', /only on Text and Button/],
		['<Text style={{borderRadius:2}}>text</Text>', '', /only on View and Button/],
		['<Text style={{borderColor:"red"}}>text</Text>', '', /only on View and Button/],
		['<Button style={{textAlign:"justify"}}>text</Button>', '', /justify/],
		['', `{borderColor:'${'x'.repeat(65)}'}`, /64 characters/],
	]) assert.throws(() => compile(children, { rootStyle }), expected);
});

test('page visibility guards nested hidden button events and retains values through navigation and reset', () => {
	const binary = compile(`<View visible={page.value===0}><View><Button onClick={()=>count.value++}>Increment</Button></View><Text>{count.value}</Text></View>
		<View visible={page.value===1}><Progress value={charge.value} variant="ring"/><Button onClick={()=>charge.value+=25}>Charge</Button></View>
		<Button onClick={()=>page.value=1-page.value}>Page</Button>`, {
		locals: 'const page=state(0);const count=state(0);const charge=state(25);',
	});
	const result = execute(binary, ['click 7', 'click 3', 'click 8', 'click 3', 'click 7', 'click 8', 'reset']);
	assert.equal(result.status, 0, result.stderr);
	const [initial, hiddenCharge, increment, pageOne, hiddenIncrement, charged, pageZero, reset] = result.replies;
	assert.equal(initial.widgets[1].visible, true); assert.equal(initial.widgets[5].visible, false);
	assert.equal(Object.hasOwn(initial.widgets[0], 'visible'), false);
	assert.equal(Object.hasOwn(initial.widgets[2], 'visible'), false);
	assert.equal(hiddenCharge.type, 'error'); assert.match(hiddenCharge.message, /hidden|visible/i);
	assert.equal(increment.widgets[4].text, '1');
	assert.deepEqual(pageOne.updates, [{ id: 1, property: 'visible', value: false }, { id: 5, property: 'visible', value: true }]);
	assert.equal(hiddenIncrement.type, 'error'); assert.match(hiddenIncrement.message, /hidden|visible/i);
	assert.deepEqual(charged.updates, [{ id: 6, property: 'value', value: 50 }]);
	assert.equal(pageZero.widgets[4].text, '1'); assert.equal(pageZero.widgets[6].value, 50);
	assert.deepEqual(reset.widgets, initial.widgets); assert.deepEqual(reset.states, initial.states);
	assert.equal(reset.metrics.subscriptions, initial.metrics.subscriptions);
});

test('Progress defaults and static card styles survive the binary runtime boundary', () => {
	const { status, stderr, replies: [snapshot] } = execute(compile(`<Progress value={0}/><Progress value={100} variant={'ring'} style={{width:120,color:'#62d4b2',backgroundColor:'#243544'}}/>
		<Button style={{borderRadius:128,borderWidth:16,borderColor:'navy',fontWeight:'normal',textAlign:'center'}}>Start</Button>
		<Text style={{fontWeight:'bold',textAlign:'right'}}>Ready</Text>`, { rootStyle: "{borderRadius:0,borderWidth:0,borderColor:'#fff',fontWeight:'bold'}" }));
	assert.equal(status, 0, stderr);
	assert.deepEqual(snapshot.widgets.slice(1, 3).map(widget => [widget.kind, widget.variant, widget.value, widget.style]), [
		['Progress', 'bar', 0, { width: 160, height: 12 }],
		['Progress', 'ring', 100, { width: 120, height: 96, color: '#62d4b2', backgroundColor: '#243544' }],
	]);
	assert.equal(snapshot.widgets[3].style.borderRadius, 128);
	assert.equal(snapshot.widgets[4].style.textAlign, 'right');
});

test('conditional numeric bindings track active state and suppress unchanged progress updates', () => {
	const result = execute(compile(`<Progress value={first.value?left.value:right.value}/>
		<Button onClick={()=>left.value+=10}>Left</Button><Button onClick={()=>right.value+=10}>Right</Button>
		<Button onClick={()=>first.value=!first.value}>Switch</Button>`, {
		locals: 'const first=state(true);const left=state(10);const right=state(10);',
	}), ['click 3', 'click 4', 'click 2', 'click 3']);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(result.replies[1].updates, []); assert.equal(result.replies[1].metrics.bindingsEvaluated, 0);
	assert.deepEqual(result.replies[2].updates, [{ id: 1, property: 'value', value: 20 }]);
	assert.deepEqual(result.replies[3].updates, []); assert.equal(result.replies[3].metrics.bindingsEvaluated, 0);
	assert.deepEqual(result.replies[4].updates, [{ id: 1, property: 'value', value: 30 }]);
});

test('out-of-range and nonfinite Progress results panic in binding evaluation and reset can recover', () => {
	for (const value of ['-1', '100.01', '0.0/0.0', '1.0/0.0']) {
		const result = execute(compile(`<Progress value={${value}}/>`));
		assert.equal(result.status, 1);
		assert.equal(result.replies[0].faulted, true); assert.equal(result.replies[0].failure.phase, 'binding');
		assert.deepEqual(result.replies[0].widgets, []);
	}
	const result = execute(compile(`<Progress value={charge.value}/><Button onClick={()=>{try{charge.value=101;}catch(error){console.error(error);}}}>Invalid</Button>`,
		{ locals: 'const charge=state(50);' }), ['click 2', 'reset']);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.replies[1].faulted, true); assert.equal(result.replies[1].failure.phase, 'binding');
	assert.deepEqual(result.replies[1].logs, []);
	assert.equal(result.replies[2].faulted, false); assert.equal(result.replies[2].widgets[1].value, 50);
});

test('Current package combines embedded images, visibility, Progress, errors and UART callbacks without version downgrade', () => {
	const pixels = Buffer.from([255, 0, 0, 128]);
	writeFileSync(join(temporary, 'icon.png'), PNG.sync.write({ width: 1, height: 1, data: pixels }));
	const binary = compile(`<View visible={true}><Progress value={charge.value}/><Image source={icon}/>
		<Button onClick={()=>{try{throw new Error('notice');}catch(error){console.error(error);}}}>Notice</Button></View>`, {
		imports: `import icon from './icon.png';import {uart} from '@uvm/hardware';`,
		prefix: `const charge=state(10);const serial=uart.open({port:'UART1',pins:{tx:17,rx:18}});
			serial.onReadable(()=>{let byte=serial.read();while(byte!==null){serial.write(byte);charge.value=byte%101;byte=serial.read();}});`,
	});
	assert.equal(version(binary), CURRENT_PACKAGE_MAGIC);
	const result = execute(binary, ['click 4', 'serial 1 ff', 'assets']);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(result.replies[1].logs, ['Error: notice']); assert.deepEqual(result.replies[1].logLevels, ['error']);
	assert.equal(result.replies[2].widgets[2].value, 53);
	assert.deepEqual(result.replies[2].serialTx, [{ port: 1, data: 'ff' }]);
	assert.deepEqual(Buffer.from(result.replies[3].assets[0].data, 'base64'), pixels);
});
