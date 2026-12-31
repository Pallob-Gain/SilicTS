// SilicTS frozen board input selection. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { realpathSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { pinnedInputs, root, sourceTree } from '../tools/board-kit-images.mjs';

test('select only a clean, exact registered checkout for a pinned board image', t => {
	// Mock Git so the test neither needs nor launches another checkout.
	const here = realpathSync(root);
	const other = realpathSync(join(here, 'examples'));
	const common = realpathSync(join(here, 'tools'));
	const pin = 'a'.repeat(40);
	const spec = { source: 'examples/benchmark/src/main.ts', commit: pin };
	const flat = spec.source.replace('/src/', '/');
	const blob = path => '100644 blob ' + 'b'.repeat(40) + '\t' + path + '\n';
	let listing = '', status = '', tracked = true, tree = blob(spec.source);
	let info = [other, common, pin];
	const record = (path, state) => ['worktree ' + path, 'HEAD ' + pin, state, '', ''].join('\0');
	t.mock.method(childProcess, 'execFileSync', (command, args, { cwd }) => {
		assert.equal(command, 'git');
		if (args.includes('worktree')) return listing;
		if (args.includes('rev-parse')) {
			if (!args.includes('HEAD')) return common + '\n';
			return (cwd === here ? [here, common, pin] : info).join('\n') + '\n';
		}
		if (args.includes('ls-tree')) {
			assert.deepEqual(args.slice(-4), [pin, '--', spec.source, flat]);
			return tree;
		}
		if (args.includes('ls-files')) {
			assert.ok(args.includes(tree === blob(flat) ? flat : spec.source) && args.includes('tools/upload-firmware.mjs'));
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
	assert.deepEqual(pinnedInputs(spec), { cwd: other, entry: spec.source });
	assert.throws(() => pinnedInputs({ ...spec, source: flat }), /Unsupported/);
	tree = blob(flat);
	assert.deepEqual(pinnedInputs(spec), { cwd: other, entry: flat });
	for (tree of ['', blob(flat) + blob(spec.source), blob(flat).replace('100644', '120000'), blob('other.ts')])
		assert.throws(() => sourceTree(spec), /No clean/);
	tree = blob(spec.source);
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
