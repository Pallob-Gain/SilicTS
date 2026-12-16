// SilicTS interleaved lock tests. Project license not selected.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { withHostLock } from '../tools/host-lock.mjs';

const python = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
async function fixture(t) {
	const dir = await mkdtemp(join(tmpdir(), 'silicts-lock-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return { python, path: join(dir, 'test.lock'), label: 'test', waitSec: 5 };
}

test('independent waiters never overlap and exceptions release the handle', async t => {
	const options = await fixture(t);
	let active = 0;
	const contender = () => withHostLock(options, async () => {
		assert.equal(++active, 1);
		await delay(100);
		active--;
	});
	await Promise.all([contender(), contender(), contender()]);
	await assert.rejects(withHostLock(options, () => { throw new Error('interrupted'); }), /interrupted/);
	await contender();
});

test('unrecognized locks are never cleared', async t => {
	const options = await fixture(t);
	await writeFile(options.path, 'older lock');
	await assert.rejects(withHostLock({ ...options, waitSec: 0 }, assert.fail), /locked/);
	assert.equal(await readFile(options.path, 'utf8'), 'older lock');
});

test('kernel releases lock after an unexpected holder exit', async t => {
	const options = await fixture(t);
	const proc = spawn(python, ['-B', 'tools/host_lock.py', options.path, '3', 'test', '0'], { windowsHide: true });
	const exit = once(proc, 'exit');
	try {
		await Promise.race([once(proc.stdout, 'data'), exit.then(() => { throw new Error('early exit'); })]);
		await assert.rejects(withHostLock({ ...options, waitSec: 0 }, assert.fail), /locked/);
	} finally {
		proc.kill('SIGKILL');
		await exit;
	}
	await withHostLock(options, () => {});
});
