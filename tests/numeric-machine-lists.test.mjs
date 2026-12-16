// SilicTS machine numeric list proofs. Project license not selected.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP, REP } from '../compiler/opcodes.mjs';
import { VALUE } from '../compiler/library.mjs';
import { previewSdk } from '../tools/numeric-codemod.mjs';
import { instructionOffset } from './package-sections.mjs';

test('UVM39 dense numeric arrays preserve element kinds across aliases, loops and callbacks', t => {
	const sdkDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'silicts-n1-lists-'));
	t.after(() => fs.rmSync(sdkDirectory, { recursive: true, force: true }));
	for (const [file, source] of previewSdk().files) {
		const dest = path.join(sdkDirectory, file);
		fs.mkdirSync(path.dirname(dest), { recursive: true });
		fs.writeFileSync(dest, source);
	}
	const kinds = ['u8','i8','u16','i16','u32','i32','u64','i64','f32','f64'];
	const cases = kinds.map(k => `
		function list_${k}() {
			const a:${k}[] = [];
			const alias = a;
			alias.push(1);
			a[0] = 2;
			let sum:${k} = 0;
			for (const v of a) sum += v;
			const b:${k}[] = a.map<${k}>((x):${k} => x + x);
			console.log(sum, b[0], a.length);
		}
		list_${k}();`).join('\n');
	const { binary, sourceMap } = compileSourceArtifact(cases + `
		function consume(items:u8[]) { return items.length; }
		function escapeAlias() {
			const items:u8[] = [];
			const alias = items;
			items.push(2);
			return consume(alias);
		}
		function fold() {
			const a:i32[] = [1,2];
			const b:i32[] = a.map((v,i) => v+i);
			return b.reduce((s,v) => s+v, 0);
		}
		console.log(escapeAlias(), fold());`,
		{ fileName: 'main.ts', numerics: 'machine', sdkDirectory, packageVersion: 39, target: 'desktop' });
	function instructions(name) {
		const { id } = sourceMap.functions.find(fn => fn.name === name);
		const base = instructionOffset(binary, id);
		return Array.from({ length: binary.readUInt32LE(base - 4) }, (_, pc) => {
			const p = base + pc * 8;
			return { op: binary[p], b: binary.readUInt16LE(p + 2), c: binary.readUInt32LE(p + 4) };
		});
	}
	for (const k of kinds) {
		const code = instructions('list_' + k);
		const selector = k === 'f64' ? VALUE.NUMBER_LIST : VALUE.PRIMITIVE_LIST;
		assert.equal(code.filter(i => i.op === OP.VALUE_OP && i.b === selector).length, 2, k);
		assert.ok(code.some(i => i.op === OP.SEQ_OP && i.c >>> 16 === 1), k);
		assert.ok(code.filter(i => i.op === OP.SEQ_GET).length >= 3, k);
		assert.ok(code.some(i => i.op === OP.UNBOX && i.c === (k === 'f64' ? REP.NUMBER : REP[k.toUpperCase()])), k);
		assert.ok(!code.some(i => i.op === OP.VALUE_OP && [VALUE.PUSH, VALUE.GET, VALUE.ARRAY].includes(i.b) ||
			i.op === OP.CLOSURE || i.op === OP.INVOKE || i.op === OP.CALL), k);
	}
	const escaped = instructions('escapeAlias');
	assert.ok(escaped.some(i => i.op === OP.VALUE_OP && i.b === VALUE.ARRAY));
	assert.ok(!escaped.some(i => i.op === OP.VALUE_OP && i.b === VALUE.PRIMITIVE_LIST));
	const fold = instructions('fold');
	assert.equal(fold.filter(i => i.op === OP.VALUE_OP && i.b === VALUE.PRIMITIVE_LIST).length, 2);
	assert.ok(!fold.some(i => i.op === OP.CLOSURE || i.op === OP.INVOKE || i.op === OP.CALL));
});
