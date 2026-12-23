// SilicTS UVM40 numeric state and JSX contracts. Project license not yet selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { decodeOutput } from '../tools/protocol.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { MACHINE_OP as M } from '../compiler/numeric-bytecode.mjs';
import { previewSdk } from '../tools/numeric-codemod.mjs';
import { instructionOffset } from './package-sections.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'silicts-machine-states-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const sdkDirectory = path.join(root, 'sdk');
for (const [name, source] of previewSdk().files) {
	const file = path.join(sdkDirectory, name);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, source);
}

function compile(init, handler = '()=>count.value++', child = '<Text>{count.value}</Text>', prelude = '') {
	const source = `
		import {state,render,Button,View,Text} from '@silicts/ui';
		import {createDisplay} from '@silicts/display';
		${prelude}
		function App(){
			const count=${init};
			return <View>${child}<Button onClick={${handler}}>Count</Button></View>;
		}
		const display=createDisplay({width:320,height:240});
		render(App,{display});
	`;
	const { binary, sourceMap } = compileSourceArtifact(source, {
		fileName: path.join(root, 'main.tsx'), sdkDirectory, target: 'desktop', numerics: 'machine', packageVersion: 40,
	});
	const body = name => {
		const first = instructionOffset(binary, sourceMap.functions.find(fn => fn.name.startsWith(name)).id);
		return Array.from({ length: binary.readUInt32LE(first - 4) }, (_, pc) => {
			const pos = first + 8 * pc, c = binary.readUInt32LE(pos + 4);
			return { op: binary[pos], kind: c & 255, selector: (c >>> 8) & 255 };
		});
	};
	body.binary = binary;
	return body;
}

test('preview state and rendered text agree across a click, including exact 64-bit words',
	{ skip: !process.env.SILICTS_MACHINE_RUNTIME }, () => {
		const pathName = path.join(root, 'click.uvm');
		for (const [init, before, after] of [
			['state(0)', 0, 1], ['state(1.5)', 1.5, 2.5], ['state<u8>(255)', 255, 0],
			['state<f64>(1.25)', 1.25, 2.25],
			['state<u64>(0xffffffffffffffff)', '18446744073709551615', 0],
			['state<i64>(-9007199254740993)', '-9007199254740993', '-9007199254740992'],
		]) {
			fs.writeFileSync(pathName, compile(init).binary);
			const proc = spawnSync(process.env.SILICTS_MACHINE_RUNTIME, [pathName], {
				input: 'click 2\nquit\n', windowsHide: true, timeout: 10_000,
			});
			if (proc.error) throw proc.error;
			assert.equal(proc.status, 0, proc.stderr.toString());
			const frames = decodeOutput(proc.stdout);
			assert.equal(frames.length, 2);
			for (const [index, expected] of [before, after].entries()) {
				const frame = frames[index], state = frame.states[0];
				assert.equal(frame.faulted, false, frame.failure);
				assert.equal(typeof state.value, 'number');
				assert.equal(state.exactInteger ?? state.value, expected, init);
				assert.equal(frame.widgets[1].text, String(expected), init);
			}
		}
	});

test('numeric state renders and increment callbacks write the exact machine width', () => {
	for (const [init, kind] of [
		['state<u8>(255)', 1], ['state(0)', 6], ['state(1.5)', 9],
		['state<f64>(1.25)', 0], ['state<u64>(0xffffffffffffffff)', 7],
	]) {
		const body = compile(init);
		assert.equal(body('text_').filter(i => i.op === OP.LOAD_STATE).length, 1, init);
		const click = body('click_');
		assert.deepEqual(click.filter(i => i.op === OP.LOAD_STATE || i.op === OP.STORE_STATE).map(i => i.op),
			[OP.LOAD_STATE, OP.STORE_STATE], init);
		const numeric = click.filter(i => i.op === OP.PRIMITIVE);
		assert.equal(numeric.find(i => i.selector === M.ADD).kind, kind === 1 ? 6 : kind, init);
		assert.equal(numeric.at(-1).kind, kind, init);
		if (kind === 1) assert.equal(numeric.at(-1).selector, M.WRAP);
	}
});

test('discarded returns retain their write and explicit return and child contracts still apply', () => {
	const init = 'state<u8>(255)';
	const body = compile(init, '()=>{return count.value++;}');
	assert.equal(body('click_').filter(i => i.op === OP.STORE_STATE).length, 1);
	assert.throws(() => compile(init, '():string=>count.value++'), /not assignable to type 'string'/);
	assert.throws(() => compile(init, undefined, '<NeedsFloat>{count.value}</NeedsFloat>',
		'function NeedsFloat(props:{children:f32}){return <Text>{props.children}</Text>;}'),
		/JSX property: native numeric kinds are disjoint: u8 cannot become f32/);
});

test('a local conditional alias with the SDK spelling provides no numeric identity proof', () => {
	assert.throws(() => compile('state<u8>(255)', undefined, '<Text>{read(count.value)}</Text>', `
		type __silictsNumericValue<T>=T extends string?string:i32;
		function read<T>(x:T):__silictsNumericValue<T>{throw new Error('no');}
	`), /JSX property: conditional\/indexed generic types require a complete representation proof/);
});

test('a number of any type can be text between tags', () => {
	for (const text of ['{f32(count.value) / 10}° now', '{count.value} of {f64(count.value) * 0.5}', '{u64(count.value)}'])
		assert.equal(compile('state<i32>(5)', undefined, `<Text>${text}</Text>`)('text_').some(i => i.op === OP.LOAD_STATE), true, text);
});
