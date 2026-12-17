// SilicTS reactive style bindings (UVM37 property codes 17..32). Project license not selected.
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
before(() => { mkdirSync(output, { recursive: true }); directory = mkdtempSync(join(output, 'reactive-styles-')); });
after(() => { if (directory) { assert.equal(dirname(resolve(directory)), output); rmSync(directory, { recursive: true, force: true }); } });

function compile(app) {
	return compileSource(`import {render} from '@silicts/ui';import {createDisplay} from '@silicts/display';
		import {App} from './app';render(App,{display:createDisplay({width:320,height:240})});`, {
		fileName: join(directory, 'main.ts'), target: 'desktop', files: {
			'app.tsx': `import {View,Text,Button,state} from '@silicts/ui';${app}`,
		},
	});
}
function execute(binary, commands = [], status = 0) {
	const file = join(directory, `${sequence++}.uvm`); writeFileSync(file, binary);
	const result = spawnSync(runtime, [file], { cwd: root, encoding: 'latin1', windowsHide: true,
		timeout: 10000, input: Buffer.from([...commands, 'quit', ''].join('\n')) });
	assert.equal(result.error, undefined);
	assert.equal(result.status, status, result.stderr);
	const replies = decodeOutput(result.stdout);
	assert.equal(replies.length, commands.length + 1, result.stdout);
	return replies;
}

const toggle = `const on = state(false); const size = state(40);
export function App(){return <View style={{width: size.value + 100, backgroundColor: on.value ? 'navy' : '#ff000080',
	flexDirection: on.value ? 'row' : 'column', gap: 4}}>
	<Button style={{borderWidth: on.value ? 2 : 0, borderColor: on.value ? 0x00ff00ff : '#00ff00'}} onClick={() => { on.value = !on.value; size.value = size.value + 10; }}>Toggle</Button>
	<Button onClick={() => { size.value = size.value; }}>Same</Button>
	<Button onClick={() => { size.value = -500; }}>Break</Button>
	<Text style={{fontSize: 14}}>{size.value}</Text>
</View>;}`;

test('state-driven styles update the binary record and its revision; static entries stay', () => {
	const binary = compile(toggle);
	assert.equal(binary.readUInt16LE(4), CURRENT_PACKAGE_VERSION);
	const [initial, toggled, same, back, reset] = execute(binary, ['click 1', 'click 2', 'click 1', 'reset']);
	assert.equal(initial.faulted, false);
	assert.deepEqual(initial.widgets[0].style, { width: 140, gap: 4, backgroundColor: '#ff000080', flexDirection: 'column' });
	assert.deepEqual(initial.widgets[1].style, { borderWidth: 0, borderColor: '#00ff00' });
	assert.deepEqual(initial.widgets[4].style, { fontSize: 14 });

	assert.deepEqual(toggled.widgets[0].style, { width: 150, gap: 4, backgroundColor: '#000080', flexDirection: 'row' });
	assert.deepEqual(toggled.widgets[1].style, { borderWidth: 2, borderColor: '#00ff00' });
	assert.ok(toggled.widgets[0].styleRevision > (initial.widgets[0].styleRevision ?? 0));
	assert.ok(toggled.updates.some(update => update.id === 0 && update.property === 'style'));
	assert.ok(toggled.updates.some(update => update.id === 1 && update.property === 'style'));
	assert.equal(toggled.widgets[4].styleRevision, undefined, 'unbound styles never change revision');

	// Rewriting the same value leaves the record and its revision untouched.
	assert.equal(same.widgets[0].styleRevision, toggled.widgets[0].styleRevision);
	assert.ok(!same.updates.some(update => update.property === 'style'));

	assert.deepEqual(back.widgets[0].style, { width: 160, gap: 4, backgroundColor: '#ff000080', flexDirection: 'column' });
	assert.ok(back.widgets[0].styleRevision > toggled.widgets[0].styleRevision);

	assert.deepEqual(reset.widgets[0].style, initial.widgets[0].style);
	assert.deepEqual(reset.widgets[1].style, initial.widgets[1].style);
});

test('invalid reactive style values are binding failures, not partial records', () => {
	const [, broken] = execute(compile(toggle), ['click 3'], 1);
	assert.equal(broken.faulted, true);
	assert.match(broken.failure.message, /style|width|finite|4096/i);
});

test('reactive styles reject what static styles reject at compile time', () => {
	assert.throws(() => compile(`const n = state(0);
		export function App(){return <View><Text style={{gap: n.value}}>x</Text></View>;}`), /only supported on View/);
	assert.throws(() => compile(`const name = state('red');
		export function App(){return <View style={{color: name.value}}/>;}`), /Reactive color must be a color string literal/);
	assert.throws(() => compile(`const on = state(false);
		export function App(){return <View style={{alignItems: on.value ? 'center' : 'middle'}}/>;}`), /not assignable/);
});
