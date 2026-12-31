// SilicTS silent Music fixture checks. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { validateSource } from '../tools/board-kit-images.mjs';
import { plan } from '../tools/board-kit.mjs';
import { FrameReader } from '../tools/protocol.mjs';
import { runtime } from './thread-fixtures.mjs';

const fileName = resolve('examples/music/src/silent.tsx');

test('the silent fixture shares the real player modules without settings, codec, drive or network', async t => {
	const directory = mkdtempSync(join(tmpdir(), 'silicts-silent-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const original = readFileSync(fileName, 'utf8');
	// The desktop host has no renderer to retire canvas commands. Open the
	// playlist, which stops the spectrum, and run the track 200 times faster.
	const source = original.replace('const library = state(false)', 'const library = state(true)')
		.replace('new SilentWriter(i64(rate))', 'new SilentWriter(i64(rate) * 200)');
	assert.notEqual(source, original);
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName, target: 'ES3C28P', publicDir: resolve('examples/music/public') });
	const files = sourceMap.files.map(file => file.path.replaceAll('\\', '/'));
	for (const name of ['app.tsx', 'player.tsx', 'playlist.tsx', 'canvas.ts', 'sources.ts', 'playback.ts', 'control-wake.ts'])
		assert.ok(files.some(file => file.includes('/examples/music/src/') && basename(file) === name), name);
	assert.equal(files.some(file => /config|\/sdk\/(?:audio|fs|net|wifi|http|tls)\//.test(file)), false, files.join('\n'));

	const file = join(directory, 'silent.uvm');
	writeFileSync(file, binary);
	const child = spawn(runtime, [file], { windowsHide: true });
	const pass = await new Promise((accept, reject) => {
		const timer = setTimeout(() => reject(new Error('Silent track did not finish')), 90000);
		t.after(() => { clearTimeout(timer); child.kill(); });
		child.on('error', reject);
		const reader = new FrameReader({ onFrame(frame) {
			if (frame.faulted) reject(new Error(JSON.stringify(frame.failure)));
			const line = frame.logs.find(log => log.startsWith('Silent music pass 1 '));
			if (line) accept(line);
		} });
		child.stdout.on('data', bytes => reader.push(bytes));
	});
	// The bundled WAV has a 44-byte header. Every PCM byte passed the queue.
	const bytes = readFileSync('examples/music/public/spinning-wheels.wav').length - 44;
	assert.match(pass, new RegExp('^Silent music pass 1 bytes=' + bytes + ' late=\\d+$'));
});

test('board workloads accept the isolated entries and still refuse the applications', () => {
	for (const source of ['examples/music/src/silent.tsx', 'examples/buffer/src/main.ts']) validateSource(source);
	for (const source of ['examples/music/src/main.tsx', 'examples/music/src/app.tsx', 'examples/wifi-server/src/main.ts', 'examples/audio/src/main.ts'])
		assert.throws(() => validateSource(source), /isolated/);
	assert.throws(() => validateSource('examples/music/config.ts'), /Forbidden|isolated/);
	const setup = JSON.parse(readFileSync('tools/board-kit.example.json', 'utf8'));
	const work = source => ({ name: 'probe', source, durationSec: 30, profileIntervalMs: 5000 });
	for (const source of ['examples/music/src/silent.tsx', 'examples/buffer/src/main.ts']) {
		const { images, workloads } = plan({ ...setup, workloads: [work(source)] });
		assert.deepEqual(workloads[0].images.map(name => images.get(name).source), [source, source]);
		assert.ok(images.get('work-probe-candidate').profile);
	}
	assert.throws(() => plan({ ...setup, workloads: [work('examples/music/src/main.tsx')] }), /Invalid workload/);
});
