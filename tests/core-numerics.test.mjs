// SilicTS compiler and editor numeric target selection. MIT licensed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { hostWordBits } from '../compiler/native-signatures.mjs';
import { checkProject } from '../compiler/source-check.mjs';
import { resolveCore } from '../hardware/cores.mjs';

test('compiler and native bindings share desktop word width', () => {
	assert.equal(hostWordBits('ia32'), 32);
	assert.equal(hostWordBits('x64'), 64);
	assert.equal(resolveCore('desktop').numeric.pointerBits, hostWordBits());
	assert.equal(resolveCore('esp32s3').numeric.pointerBits, 32);
});

test('editor selects pointer width and software double diagnostics by the chip behind a local alias', t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silicts-core-numerics-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const write = (file, data) => fs.writeFileSync(path.join(dir, file), JSON.stringify(data));
	const project = path.join(dir, 'tsconfig.json');
	write('tsconfig.json', { compilerOptions: { target: 'ESNext', module: 'ESNext' }, files: ['main.ts'] });
	fs.writeFileSync(path.join(dir, 'main.ts'), 'function mixed(y:f32,d:f64){const result:f32=(y+d)*2;}');
	fs.mkdirSync(path.join(dir, 'boards'));
	write('silicts.json', { target: 'my-board' });
	for (const [target, bits, code] of [['desktop', hostWordBits(), 98109], ['uvm-esp32s3-reference', 32, 98115]]) {
		write('boards/my-board.json', { format: 'silicts-board-alias-v1', id: 'my-board', target });
		let pointer;
		const diagnostics = checkProject(project, { onReport(_program, report) { pointer = report.pointer; } });
		assert.deepEqual(diagnostics.map(item => item.code), [code]);
		assert.equal(pointer, bits);
	}
	write('silicts.json', { target: 'missing-board' });
	assert.deepEqual(checkProject(project).map(item => item.code), [98027]);
});
