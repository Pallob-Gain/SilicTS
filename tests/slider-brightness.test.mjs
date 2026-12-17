// SilicTS slider and backlight integration tests. Project license not selected.
import { CURRENT_PACKAGE_MAGIC, CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';
import { crc32 } from '../compiler/bytecode.mjs';
import { decodeOutput, replyLines } from '../tools/protocol.mjs';
import { decodeReplies } from './host-replies.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'),
	'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
let temporary, sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); temporary = mkdtempSync(join(output, 'slider-test-')); });
after(() => { if (temporary) { assert.equal(dirname(resolve(temporary)), output); rmSync(temporary, { recursive: true, force: true }); } });
function compile(children, locals = 'const brightness=state(100);', scope = '@silicts', helpers = '') {
	return compileSource(`import {createDisplay} from '${scope}/display';import {render} from '${scope}/ui';
		import {App} from './app';const display=createDisplay();render(App,{display});`, {
		fileName: join(temporary, 'main.ts'), target: 'desktop', files: {
			'app.tsx': `import {View,Text,Button,Slider,state} from '${scope}/ui';import {setBrightness} from '${scope}/display';
				${helpers}export function App(){${locals}return <View>${children}</View>;}`,
		},
	});
}
function execute(binary, commands = []) {
	const file = join(temporary, `${sequence++}.uvm`); writeFileSync(file, binary);
	const result = spawnSync(runtime, [file], { cwd: root, encoding: 'latin1', windowsHide: true, timeout: 10000,
		input: Buffer.from([...commands, 'quit', ''].join('\n')), maxBuffer: 4 * 1024 * 1024 });
	assert.equal(result.error, undefined);
	return { ...result, replies: decodeReplies(runtime, file, result.stdout) };
}
const controls = `<Slider value={brightness.value} onChange={value=>{setBrightness(value);brightness.value=value;}}/>
	<Text>{brightness.value}</Text>`;

test('Slider delivers numeric changes and brightness tracks state through reset', () => {
	const binary = compile(controls);
	assert.equal(binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	assert.equal(binary.readUInt16LE(4), CURRENT_PACKAGE_VERSION);
	assert.deepEqual(compile(controls, undefined, '@uvm'), binary);
	const { status, stderr, replies } = execute(binary, ['change 1 25', 'change 1 0', 'change 1 100', 'reset']);
	assert.equal(status, 0, stderr);
	for (const [index, value] of [100, 25, 0, 100, 100].entries()) {
		assert.equal(replies[index].faulted, false);
		assert.equal(replies[index].displayBrightness, value);
		assert.equal(replies[index].widgets[1].kind, 'Slider');
		assert.equal(replies[index].widgets[1].value, value);
		assert.equal(replies[index].widgets[2].text, String(value));
	}
});

test('Slider rejects invalid input, non-slider targets, hidden controls and disposed input', () => {
	const binary = compile(`<View visible={visible.value}>${controls}</View><Button onClick={()=>visible.value=false}>Hide</Button>`,
		'const brightness=state(100);const visible=state(true);');
	const commands = ['change 2 -1', 'change 2 101', 'change 2 NaN', 'change 2 Infinity', 'change 4 20',
		'click 2', 'click 4', 'change 2 20', 'dispose', 'change 2 20', 'reset', 'change 2 20'];
	const { status, stderr, replies } = execute(binary, commands);
	assert.equal(status, 0, stderr);
	for (const index of [1, 2, 3, 4, 5, 6, 8, 10]) assert.equal(replies[index].type, 'error', commands[index - 1]);
	assert.equal(replies.at(-1).displayBrightness, 20);
	assert.equal(replies.at(-1).widgets[2].value, 20);
});

test('Slider bindings remain controlled and read-only sliders have no change handler', () => {
	const binary = compile(`<Slider value={42}/><Slider value={brightness.value} onChange={value=>console.log(value)}/>`);
	const { replies } = execute(binary, ['change 1 20', 'change 2 33']);
	assert.equal(replies[1].type, 'error');
	assert.equal(replies[2].widgets[2].value, 100, 'Handler must update state to change a controlled slider');
	assert.deepEqual(replies[2].logs, ['33']);
	assert.equal(replies[2].displayBrightness, 100);
});

test('invalid Slider bindings and brightness calls fault without exposing active controls', () => {
	// Slider.value takes an int (NaN converts to zero), while setBrightness
	// accepts f32, so a nonfinite argument must still reach its range check.
	const converted = execute(compile('<Slider value={0.0/0.0}/>'));
	assert.equal(converted.status, 0, converted.stderr);
	assert.equal(converted.replies[0].widgets[1].value, 0);
	for (const expression of ['-1', '101', '0.0/0.0', '1.0/0.0']) {
		const checked = expression === '0.0/0.0';
		const bound = execute(compile(`<Slider value={${checked ? 'int(' + expression + ')' : expression}}/>`));
		assert.equal(bound.replies[0].faulted, true);
		assert.match(bound.replies[0].failure.message, checked ? /conversion requires a finite integral value/ : /value binding must return a finite number from 0 to 100/);
		assert.deepEqual(bound.replies[0].widgets, []);
		const called = execute(compile(`<Slider value={100} onChange={value=>setBrightness(${expression})}/>`), ['change 1 20', 'reset']);
		assert.equal(called.replies[1].faulted, true);
		assert.match(called.replies[1].failure.message, /display brightness must be a finite number from 0 to 100/);
		assert.deepEqual(called.replies[1].widgets, []);
		assert.equal(called.replies[2].faulted, false);
		assert.equal(called.replies[2].displayBrightness, 100);
	}
	const binary = compileSource(`import {setBrightness} from '@silicts/display';setBrightness(50);`, { fileName: join(temporary, 'headless.ts') });
	const result = execute(binary);
	assert.equal(result.replies[0].faulted, true);
	assert.match(result.replies[0].failure.message, /display/i);
});

test('Slider rejects unsupported declarations and transitive binding effects', () => {
	for (const jsx of ['<Slider/>', '<Slider value={50}>text</Slider>', '<Slider value={50} variant="ring"/>',
		'<Slider value={50} style={{width:0}}/>', '<Slider value={50} onChange={()=>{}}/>',
		'<Slider value={50} onChange={(value=50)=>{}}/>', '<Slider value={50} onChange={(...value)=>{}}/>'])
		assert.throws(() => compile(jsx), /Slider|property|parameter|children|numeric|required|dimensions|variant/i);
	assert.throws(() => compile('<Slider value={effect()}/>', '', '@silicts', 'function effect(){setBrightness(50);return 50;}'), /binding|effect|pure/i);
});

test('Slider packages cannot be relabeled as UVM17', () => {
	const binary = Buffer.from(compile(controls));
	binary.write('UVMH'); binary.writeUInt16LE(17, 4); binary.writeUInt16LE(17, 6);
	binary.writeUInt32LE(crc32(binary.subarray(16)), 12);
	const result = execute(binary);
	assert.notEqual(result.status, 0);
	assert.ok(result.stderr.includes(`invalid package magic: expected UVM${CURRENT_PACKAGE_VERSION}, rebuild from source`), result.stderr);
});

test('async Slider callbacks retain separate mutable parameter captures across await', async () => {
	const binary = compile(`<Slider value={brightness.value} onChange={async value=>{
		const read=()=>value;value++;console.log('start',read());
		await new Promise<void>(resolve=>setTimeout(resolve,30));
		setBrightness(read());brightness.value=read();console.log('finish',read());
		completed.value++;if(completed.value===2)console.log('done');
	}}/><Text>{brightness.value}</Text>`, 'const brightness=state(100);const completed=state(0);');
	const file = join(temporary, `${sequence++}.uvm`); writeFileSync(file, binary);
	const child = spawn(runtime, [file], { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
	const logs = [];
	let pending = '', stderr = '', sent = false, completed = false, final;
	await new Promise((resolve, reject) => {
		const timeout = setTimeout(() => { child.kill(); reject(new Error(`Slider callback timed out: ${stderr}`)); }, 10000);
		child.once('error', error => { clearTimeout(timeout); reject(error); });
		child.stderr.on('data', value => { stderr += value; });
		replyLines(child.stdout).on('data', value => {
			pending += value;
			let end;
			while ((end = pending.indexOf('\n')) >= 0) {
				const line = pending.slice(0, end).trim(); pending = pending.slice(end + 1);
				if (!line) continue;
				try {
					const snapshot = JSON.parse(line);
					assert.equal(snapshot.faulted, false, line);
					logs.push(...snapshot.logs);
					if (!sent) { sent = true; child.stdin.write('change 1 10\nchange 1 40\n'); }
					if (snapshot.logs.includes('done')) { completed = true; final = snapshot; child.stdin.end('quit\n'); }
				} catch (error) { clearTimeout(timeout); child.kill(); reject(error); }
			}
		});
		child.once('close', code => {
			clearTimeout(timeout);
			try { assert.equal(code, 0, stderr); assert.ok(completed, stderr); resolve(); }
			catch (error) { reject(error); }
		});
	});
	assert.deepEqual(logs, ['start 11', 'start 41', 'finish 11', 'finish 41', 'done']);
	assert.equal(final.displayBrightness, 41);
	assert.equal(final.widgets[1].value, 41);
	assert.equal(final.widgets[2].text, '41');
});
