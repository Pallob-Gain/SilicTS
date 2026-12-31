// SilicTS offline Widgets continuation probe. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { compileSource } from '../compiler/index.mjs';
import { startHost } from './network-fixtures.mjs';

test('Widgets tab changes preserve queued peers and input values across a real suspension', { timeout: 60000 }, async t => {
	const fileName = resolve('examples/widgets/src/main.ts');
	const app = await readFile(resolve('examples/widgets/src/app.tsx'), 'utf8');
	// The shipping handler changes tabs synchronously. Exercise the same
	// screen, assets and native event binding with an asynchronous handler.
	const probe = app.replace('onChange={value => tab.value = value}', `onChange={async value => {
		console.log('input', value);
		Promise.resolve(value).then(peer => console.log('peer', peer));
		await value;
		console.log('ready', value);
		await new Promise<void>(resolve => setTimeout(resolve, 1));
		tab.value = value;
		console.log('selected', value);
	}}`);
	assert.notEqual(probe, app);
	const bytes = compileSource(await readFile(fileName, 'utf8'), {
		fileName, target: 'ES3C28P', files: { 'app.tsx': probe },
	});
	const dir = await mkdtemp(join(tmpdir(), 'silicts-async-widgets-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = join(dir, 'widgets.uvm');
	await writeFile(file, bytes);
	const runtime = process.env.UVM_RUNTIME ?? resolve(process.env.CARGO_TARGET_DIR ?? 'target', 'debug',
		process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
	const host = startHost(runtime, [file], process.cwd());
	try {
		const ready = line => line.startsWith('Widgets demo ready');
		await host.waitLog(ready);
		const tabs = () => host.snapshots.at(-1).widgets.find(widget => widget.kind === 'TabView');
		assert.equal(tabs().value, 0);
		for (const index of [1, 2, 0]) {
			const offset = host.logs.length;
			host.child.stdin.write('input ' + tabs().id + ' ' + index + '\n');
			await host.waitLog(line => line === 'selected ' + index, offset);
			assert.deepEqual(host.logs.slice(offset), ['input', 'peer', 'ready', 'selected'].map(label => label + ' ' + index));
			assert.equal(tabs().value, index);
		}
		const offset = host.logs.length;
		host.child.stdin.write('reset\n');
		await host.waitLog(ready, offset);
		assert.equal(tabs().value, 0);
	} finally {
		await host.stop();
	}
});
