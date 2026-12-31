// SilicTS offline voice input pacing. Project license not selected.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { compileSource } from '../compiler/index.mjs';
import { execute, runtime } from './thread-fixtures.mjs';

// Compile the real silence pump without importing the app, its settings or a socket.
async function helpers() {
	const source = await readFile(new URL('../examples/voice-assistant/src/live.ts', import.meta.url), 'utf8');
	const file = ts.createSourceFile('live.ts', source, ts.ScriptTarget.ES2022, true);
	const names = new Set([
		'appendBytes', 'createSignal', 'createFrame', 'fillFrame', 'createCall', 'connected',
		'errorText', 'sendFailed', 'silence', 'pump',
	]);
	return file.statements.filter(node =>
		ts.isInterfaceDeclaration(node) || ts.isVariableStatement(node) ||
		(ts.isFunctionDeclaration(node) && names.has(node.name.text))
	).map(node => node.getText(file)).join('\n');
}

test('silence stays paced across late wakes, backpressure, unmuting and close', async t => {
	const source = `
		const BLOCK_BYTES = 4096;
		interface ClientWebSocket { closed: boolean; sendText(bytes: Buffer, ms: int): Promise<void> }
		${await helpers()}
		const call = createCall({ transcript: () => {}, notice: () => {} });
		let now: i64 = 0, next: i64 = 0;
		const timer = { getMicroseconds: (): i64 => now };
		let alarm: (() => void) | null = null;
		function sleep(ms: int): Promise<void> {
			if (alarm !== null || ms <= 0) throw new Error('duplicate or unpaced pump');
			next = now + i64(ms) * 1000;
			return new Promise<void>(resolve => { alarm = resolve; });
		}
		async function wake(late: int): Promise<void> {
			const resume = alarm;
			if (resume === null) throw new Error('missing timer');
			alarm = null;
			now = next + i64(late) * 1000;
			resume();
		}
		const pending: (() => void)[] = [];
		const socket: ClientWebSocket = {
			closed: false,
			sendText: (bytes, ms) => {
				if (bytes !== call.silence) throw new Error('expected the prebuilt frame');
				console.log('frame', now / 1000, bytes.length);
				return new Promise<void>(resolve => { pending.push(resolve); });
			},
		};
		call.ws = socket;
		silence(call, true);
		silence(call, true);
		await wake(4);   // Minor slip, keep the original schedule.
		await wake(0);
		await wake(255); // Nearly a full frame late.
		await wake(0);   // All four sends pending. Drop one frame.
		console.log('full', now / 1000, call.sent, call.dropped, call.inFlight);
		pending[0]();
		await Promise.resolve();
		await wake(600); // Several missed intervals. Send only once.
		pending[1]();
		await Promise.resolve();
		await wake(0);
		silence(call, false);
		await wake(0);
		for (let i = 2; i < pending.length; i++) pending[i]();
		await Promise.resolve();
		console.log('stopped', call.pumping, call.inFlight, call.sent, call.dropped);
		silence(call, true);
		socket.closed = true;
		await wake(0);
		pending[6]();
		await Promise.resolve();
		console.log('closed', call.pumping, call.inFlight, alarm === null);
		console.log('done');
	`;
	const binary = compileSource(source, { fileName: 'voice-pacing.ts' });
	const dir = await mkdtemp(join(tmpdir(), 'silicts-voice-pacing-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const input = join(dir, 'pacing.uvm');
	await writeFile(input, binary);
	const { logs } = await execute(process.env.UVM_RUNTIME ?? runtime, [input]);
	const length = JSON.stringify({ type: 'session.input_audio.append', audio: Buffer.alloc(8192).toString('base64') }).length;
	assert.deepEqual(logs, [
		`frame 0 ${length}`, `frame 260 ${length}`, `frame 512 ${length}`, `frame 1023 ${length}`, 'full 1279 8 2 4',
		`frame 2135 ${length}`, `frame 2391 ${length}`, 'stopped false 0 12 2',
		`frame 2647 ${length}`, 'closed false 0 true', 'done',
	]);
});
