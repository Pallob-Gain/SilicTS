// SilicTS Music volume, polling and hidden-screen regressions. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {compileSource} from '../compiler/index.mjs';
import {decodeOutput} from '../tools/protocol.mjs';
import ts from 'typescript';
import {startHost} from './network-fixtures.mjs';

const music = resolve(import.meta.dirname, '../examples/music');
const turn = () => new Promise(resolve => setImmediate(resolve));
const source = name => readFileSync(resolve(music, 'src', name), 'utf8');

// Keep the real PCM, decoder, animation and notification loops. Fake devices
// and a manually advanced clock make the ordering independent of host speed.
function player(devices = []) {
	const timers = new Map(), calls = [], state = value => ({value});
	let id = 0, now = 0;
	const schedule = (callback, ms) => {
		timers.set(++id, {callback, ms});
		return id;
	};
	const modules = {
		'@silicts/ui': {state, stateTuple: () => [], render() {}},
		'@silicts/system': {timer: {getMicroseconds: () => now}},
		'@silicts/audio': {openStream({volume}) { calls.push('open ' + volume); return devices.shift(); }},
		'@silicts/fs/promises': {open: () => ({read: bytes => Buffer.alloc(bytes), close() { calls.push('file closed'); }})},
		'@silicts/resources': {read: (id, offset, bytes) => Buffer.alloc(bytes)},
		'@silicts/canvas': {createCanvasRef: () => ({current: {getContext: () => ({
			clearRect() { calls.push('clear'); }, strokeLines() { calls.push('stroke'); },
		})}})},
		'./layout': {artSize: 146},
		'./sources': {spectrumBands() { calls.push('sample'); }},
		'./time': {formatTime: seconds => String(seconds)},
	};
	function load(name, code) {
		const result = ts.transpileModule(code, {fileName: name, compilerOptions: {
			target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React,
		}});
		const exports = {};
		const casts = 'const int=Math.trunc,i32=int,usize=int,i64=int,u8=int,u32=int,f32=Math.fround,PackedArray=Float32Array;';
		new Function('require', 'exports', 'setTimeout', 'clearTimeout', casts + result.outputText)(
			name => modules[name] ?? {}, exports, schedule, id => timers.delete(id));
		return exports;
	}
	for (const name of ['control-wake', 'playback', 'canvas']) modules['./' + name] = load(name + '.ts', source(name + '.ts'));
	const app = load('main.tsx', source('main.tsx').replace('bootstrap();',
		'export {playing, library, volume, elapsed, animate, playPcm, encodedControls};'));
	app.playing.value = true;
	app.library.value = true;
	return {
		...app, calls, timers,
		setClock(microseconds) { now = microseconds; },
		move(value) { app.volume.value = value; modules['./control-wake'].controlWake.notify(); },
		hide() { app.library.value = true; modules['./canvas'].cancelSpectrum(); },
		show() { app.library.value = false; modules['./control-wake'].playerWake.notify(); },
		fire(ms) {
			assert.equal(timers.size, 1);
			const [[id, timer]] = timers;
			assert.equal(timer.ms, ms);
			timers.delete(id);
			timer.callback();
		},
	};
}
const track = kind => ({kind, dataBytes: 4096, sampleRate: 16000, dataOffset: 0, resource: 1, path: '/offline.wav'});

for (const kind of ['resource', 'file']) test('Music ' + kind + ' volume bypasses a pending PCM write and coalesces moves', async () => {
	const writing = Promise.withResolvers(), first = Promise.withResolvers(), last = Promise.withResolvers();
	const commands = [], retiring = [];
	const device = {
		write() { commands.push('write'); return writing.promise; },
		setVolume(percent) { commands.push(percent); return percent === 12 ? first.promise : last.promise; },
		drain() { retiring.push('drain'); }, close() { retiring.push('close'); },
	};
	const app = player([device, {write: () => 4096, drain() {}, close() {}}]);
	const pending = app.playPcm(track(kind));
	await turn();
	assert.deepEqual(commands, ['write']);
	assert.equal(app.timers.size, 0);
	app.move(12);
	assert.deepEqual(commands, ['write'], 'UI callback must return before submitting volume');
	await turn();
	assert.deepEqual(commands, ['write', 12]);
	for (let i = 13; i <= 95; i++) app.move(i);
	await turn();
	assert.deepEqual(commands, ['write', 12], 'only one volume operation at a time');
	first.resolve();
	await turn();
	assert.deepEqual(commands, ['write', 12, 95]);
	writing.resolve(4096);
	await turn();
	assert.deepEqual(retiring, [], 'pending volume must retire before drain or close');
	app.move(4);
	last.resolve();
	assert.equal(await pending, 'ended');
	assert.deepEqual(retiring, ['drain', 'close']);
	assert.deepEqual(app.calls, kind === 'file' ? ['open 60', 'file closed'] : ['open 60'], 'hidden player should do no spectrum work');
	assert.equal(await app.playPcm(track('resource')), 'ended');
	assert.equal(app.calls.at(-1), 'open 4');
	assert.deepEqual(commands, ['write', 12, 95], 'retired device must receive no new commands');
	assert.equal(app.timers.size, 0);
});

test('Music volume failure waits for PCM output and closes both handles', async () => {
	const writing = Promise.withResolvers(), failure = new Error('volume failed');
	const app = player([{
		write() { return writing.promise; },
		async setVolume() { throw failure; },
		close() { app.calls.push('closed'); },
	}]);
	const pending = app.playPcm(track('file'));
	await turn();
	app.move(8);
	await turn();
	assert.deepEqual(app.calls, ['open 60']);
	writing.resolve(4096);
	await assert.rejects(pending, error => error === failure);
	assert.deepEqual(app.calls, ['open 60', 'closed', 'file closed']);
});

test('Music slider wakes preserve the decoder status deadline while the player is hidden', async () => {
	const app = player(), commands = [];
	let polls = 0;
	const decoder = {
		async setVolume(value) { commands.push(value); },
		async info() {
			polls++;
			return {state: polls === 2 ? 'ended' : 'playing', error: '', sampleRate: 16000, playedFrames: 48000,
				bufferedBytes: 16384, get levels() { assert.fail('hidden player read spectrum'); }};
		},
	};
	const pending = app.encodedControls(decoder, 60, {error: '', paused: false, pauseEpoch: 0});
	await turn();
	for (const ms of [3, 19, 52, 97, 149]) {
		app.setClock(ms * 1000);
		app.move(ms % 100);
		await turn();
		assert.equal(polls, 1);
		assert.equal(app.timers.size, 1);
		assert.equal([...app.timers.values()][0].ms, 150 - ms);
	}
	assert.deepEqual(commands, [3, 19, 52, 97, 49]);
	assert.equal(app.elapsed.value, '0:00');
	app.setClock(150000);
	app.fire(1);
	assert.equal(await pending, 'ended');
	assert.equal(polls, 2);
	assert.equal(app.timers.size, 0);
});

test('Music cancels drawing on navigation and sleeps until the player is shown again', async () => {
	const app = player();
	app.show();
	const drawing = app.animate();
	app.hide();
	app.fire(0);
	await drawing;
	assert.deepEqual(app.calls, []);
	app.fire(150);
	await turn();
	assert.equal(app.timers.size, 0);
	app.show();
	await turn();
	for (let i = 0; i < 3; i++) {
		app.fire(0);
		await turn();
	}
	assert.equal(app.calls[0], 'clear');
	assert.ok(app.calls.includes('stroke'));
});

test('compiled Music playlist uses the full mixer height and preserves the slider across navigation', {timeout: 60000}, async () => {
	// Resolve a synthetic config without loading local credentials.
	// Browsing the mixer must not start audio or contact a radio station.
	const fileName = resolve(music, 'src/main.tsx');
	const entry = source('main.tsx').replace("from '../config'", "from './offline-test'");
	assert.ok(entry.includes("from './offline-test'"));
	const settings = "export const settings = {drive: 'flash', wifi: {ssid: '', password: ''}, station: {host: 'localhost', path: '/', port: 8000, title: 'Test', artist: 'Test'}};";
	const binary = compileSource(entry, {fileName, target: 'ES3C28P', files: {'offline-test.ts': settings}});
	const root = resolve(music, '../..');
	await mkdir(resolve(root, 'out'), {recursive: true});
	const input = resolve(await mkdtemp(resolve(root, 'out/music-ui-')), 'app.uvm');
	await writeFile(input, binary);
	const runtime = resolve(root, process.env.CARGO_TARGET_DIR || 'target', 'debug',
		process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
	function run(commands) {
		const result = spawnSync(runtime, [input, '--budget', '5000000'], {
			cwd: root, windowsHide: true, input: commands + 'quit\n', encoding: 'latin1', timeout: 10000,
		});
		assert.equal(result.error, undefined);
		assert.equal(result.status, 0, result.stderr);
		const replies = decodeOutput(result.stdout);
		for (const reply of replies) assert.equal(reply.faulted, false, JSON.stringify(reply.failure));
		return replies;
	}
	const {widgets} = run('')[0];
	const toggle = widgets.find(w => w.kind === 'Button' && w.text === 'ALL TRACKS');
	const volume = widgets.find(w => w.kind === 'Slider' && w.value === 60);
	assert.ok(toggle && volume);
	assert.equal(volume.style.height, widgets[volume.parent].style.height);
	const show = 'click ' + toggle.id + '\n';
	const replies = run(show + 'change ' + volume.id + ' 0\nchange ' + volume.id + ' 76\n' + show + show);
	assert.ok(replies.some(reply => reply.widgets[volume.id].value === 0 && reply.widgets.some(w => w.text === '0%')));
	const last = replies.at(-1).widgets;
	assert.equal(last[toggle.id].text, 'NOW PLAYING');
	assert.equal(last[volume.id].value, 76);
	assert.ok(last.some(w => w.text === '76%'));
});

test('Music scans a bounded directory window and reuses it across page and playback requests', {timeout: 90000}, async t => {
	const root = resolve(music, '../..');
	const fileName = resolve(music, 'src/main.tsx');
	// Open the real simulated SD volume. Keep empty placeholders away from
	// the decoder and use a log to synchronize with each async page turn.
	const entry = source('main.tsx').replace("from '../config'", "from './offline-test'")
		.replace('reading = null; pageRequest.value = 0;', "reading = null; pageRequest.value = 0; console.log('Page', page.value);")
		.replace('await playbackLoop();', `
			await selectTrack();
			console.log('Selected', activePath());
			while (page.value === 8) await new Promise<void>(resolve => setTimeout(resolve, 5));
			stepRequest.value = 1;
			await selectTrack();
			console.log('Advanced', activePath());
		`) + `
			function activePath(): string {
				const track = active;
				return track === null ? '' : track.path;
			}
		`;
	assert.ok(entry.includes("from './offline-test'") && entry.includes("'Selected'") && entry.includes("'Page'"));
	const settings = "export const settings = {drive: 'sd', wifi: {ssid: '', password: ''}, station: {host: 'localhost', path: '/', port: 8000, title: 'Test radio', artist: 'Test'}};";
	const binary = compileSource(entry, {fileName, target: 'ES3C28P', publicDir: resolve(music,'public'), files: {'offline-test.ts': settings}});
	await mkdir(resolve(root,'out'), {recursive:true});
	const directory = await mkdtemp(resolve(root,'out/music-list-'));
	t.after(() => rm(directory, {recursive:true, force:true}));
	const input = resolve(directory,'app.uvm');
	await writeFile(input, binary);
	const folder = resolve(input + '.storage', 'sd', 'music');
	await mkdir(folder, {recursive:true});
	for (let i = 1; i <= 73; i++) await writeFile(resolve(folder,'song-' + String(i).padStart(2,'0') + '.MP3'), '');
	const runtime = resolve(root, process.env.CARGO_TARGET_DIR || 'target', 'debug',
		process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
	const host = startHost(runtime, [input], root);
	try {
		await host.waitLog(line => line.startsWith('Music player mounted'));
		const widgets = () => host.snapshots.at(-1).widgets;
		const button = label => widgets().find(w => w.kind === 'Button' && w.text.endsWith(label));
		const rows = () => widgets().filter(w => w.kind === 'Button' && w.text.endsWith('.MP3'));
		const names = () => rows().map(row => row.text.split('. ')[1]);
		const turnPage = async (action, target) => {
			const offset = host.logs.length;
			host.child.stdin.write('click ' + button(action).id + '\n');
			await host.waitLog(line => line === 'Page ' + target, offset);
		};
		host.child.stdin.write('click ' + button('ALL TRACKS').id + '\n');
		await host.waitLog(line => line === 'Music player ready');
		const list = widgets().find(w => w.kind === 'ScrollView');
		assert.ok(list && button('Spinning Wheels') && button('Test radio'), host.logs.join('\n'));
		assert.equal(rows().length,8,host.logs.join('\n'));
		const ids = rows().map(row => row.id);
		const all = names();
		let pageEight;
		for (let page = 1; page <= 9; page++) {
			await turnPage('Next',page);
			assert.deepEqual(rows().map(row => row.id), page === 9 ? ids.slice(0,1) : ids);
			assert.ok(rows().every(row => widgets()[row.parent].parent === list.id));
			all.push(...names());
			if (page === 8) pageEight = names();
		}
		assert.equal(new Set(all).size,73);
		assert.equal(button('Next').enabled,false);
		assert.ok(!host.logs.some(line => line.startsWith('Selected')));
		await turnPage('Prev',8);
		assert.deepEqual(names(),pageEight);
		host.child.stdin.write('click ' + rows()[7].id + '\n');
		await host.waitLog(line => line.startsWith('Selected '));
		assert.ok(host.logs.includes('Selected /sd/music/' + all[71]),host.logs.join('\n'));
		assert.match(rows()[7].text,/^▶ /);
		await turnPage('Prev',7);
		await host.waitLog(line => line.startsWith('Advanced '));
		assert.ok(host.logs.includes('Advanced /sd/music/' + all[72]),host.logs.join('\n'));
		assert.deepEqual(names(),all.slice(56,64));
	} finally { await host.stop(); }
});
