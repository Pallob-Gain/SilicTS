// SilicTS frozen board input selection. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { realpathSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { root, sourceTree } from '../tools/board-kit-images.mjs';

test('select only a clean, exact registered checkout for a pinned board image', t => {
	// Mock Git so the test neither needs nor launches another checkout.
	const here = realpathSync(root);
	const other = realpathSync(join(here, 'examples'));
	const common = realpathSync(join(here, 'tools'));
	const pin = 'a'.repeat(40);
	const spec = { source: 'examples/benchmark/main.ts', commit: pin };
	let listing = '', status = '', tracked = true;
	let info = [other, common, pin];
	const record = (path, state) => ['worktree ' + path, 'HEAD ' + pin, state, '', ''].join('\0');
	t.mock.method(childProcess, 'execFileSync', (command, args, { cwd }) => {
		assert.equal(command, 'git');
		if (args.includes('worktree')) return listing;
		if (args.includes('rev-parse')) {
			if (!args.includes('HEAD')) return common + '\n';
			return (cwd === here ? [here, common, pin] : info).join('\n') + '\n';
		}
		if (args.includes('ls-files')) {
			assert.ok(args.includes(spec.source) && args.includes('tools/upload-firmware.mjs'));
			if (!tracked) throw new Error('missing sources');
			return '';
		}
		assert.ok(args.includes('status') && args.includes('tools') && args.includes('examples/benchmark'));
		return status;
	});
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
	syncBuiltinESMExports();

	assert.throws(() => sourceTree({ ...spec, commit: 'HEAD' }), /full board image commit/);
	assert.throws(() => sourceTree(spec), /No clean/);
	listing = record(other, 'prunable directory missing');
	assert.throws(() => sourceTree(spec), /No clean/);
	listing = record(other, 'detached');
	assert.equal(sourceTree(spec), other);
	listing += record(here, 'branch refs/heads/dev');
	assert.equal(sourceTree(spec), here);
	listing = record(other, 'detached');
	status = ' M runtime/src/lib.rs\n';
	assert.throws(() => sourceTree(spec), /No clean/);
	status = '';
	tracked = false;
	assert.throws(() => sourceTree(spec), /No clean/);
	tracked = true;
	for (info of [[other, common, 'b'.repeat(40)], [other, here, pin], [here, common, pin]]) {
		assert.throws(() => sourceTree(spec), /No clean/);
	}
});
