// SilicTS offline streaming playback regressions. Project license not selected.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { compileSource } from '../compiler/index.mjs';
import { execute, runtime } from './thread-fixtures.mjs';

// Compile the actual loops and ring helpers in the VM. Supply only a synthetic
// clock, speaker and call state. No application imports or settings are loaded.
async function helpers(name, functions) {
	const source = await readFile(new URL('../examples/voice-assistant/src/' + name, import.meta.url), 'utf8');
	const file = ts.createSourceFile(name, source, ts.ScriptTarget.ES2022, true);
	return file.statements.filter(node =>
		ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) ||
		(ts.isVariableStatement(node) && node.declarationList.declarations.every(d => d.name.text !== 'listener')) ||
		(ts.isFunctionDeclaration(node) && functions.includes(node.name.text))
	).map(node => node.getText(file)).join('\n');
}

test('offline voice playback preserves partial writes, late blocks and short replies, and cancels locally', async t => {
	const source = `
		${await helpers('sound.ts', ['level', 'mouth', 'hearing'])}
		${await helpers('live.ts', [
			'appendBytes', 'createSignal', 'raise', 'createFrame', 'fillFrame', 'createCall', 'connected', 'mute',
			'buffered', 'nextAudio', 'consume', 'discard',
		])}
		${await helpers('voice.ts', [
			'createVoice', 'audioMicros', 'tap', 'withinCall', 'going', 'stopPlayback', 'device', 'talk', 'listen',
			'waitForLead', 'reply', 'playReply', 'reportTiming', 'reportPlayback', 'follow', 'speechWaiting', 'settle',
		])}

		const SPEAKING = 3, HEARING = 1, THINKING = 2;
		interface Pose { mood: int; level: f32; blocks: int; started: i64; envelope: Buffer | null }
		const pose: Pose = { mood: 0, level: 0, blocks: 0, started: 0, envelope: null };
		const settings = { volume: 25, gainDb: 6, hangUpAfterMs: 30000 };
		let now: i64 = 1000000;
		const timer = { getMicroseconds: (): i64 => now };
		interface ClientWebSocket { closed: boolean; send(text: string, ms: int): Promise<void> }
		interface AudioDevice {
			simulated: boolean;
			read(bytes: int, ms: int): Promise<Buffer>;
			write(piece: Buffer): Promise<int>;
			drain(ms: int): Promise<void>;
			close(): Promise<void>;
			setOutputGain(gain: int): Promise<void>;
		}
		const session = createCall({ transcript: () => {}, notice: () => {} });
		const socket: ClientWebSocket = { closed: false, send: async () => {
			if (mode === 'mute') {
				socket.closed = true;
				throw new Error('socket closed during mute');
			}
		} };
		session.ws = socket;
		function silence(call: Call, on: boolean): void {}
		function sendAudio(call: Call, pcm: Buffer): void { throw new Error('unexpected input'); }
		async function flushed(call: Call): Promise<void> {}
		async function sleep(ms: int): Promise<void> { now += ms * 1000; }

		let mode = '';
		let written = 0, drains = 0, closes = 0, gain = 0;
		let arrival: i64 = 0;
		let deliveries = 0;
		// One 80 ms packet every 125 ms matches the rate of the reported
		// 6728 ms reply that took 10528 ms to play.
		function deliver(): void {
			while (!session.ended && arrival <= now) {
				session.lastAudio = arrival;
				session.size += 2560;
				deliveries++;
				arrival += 125000;
				if (deliveries === 64) session.ended = true;
			}
		}
		async function pause(signal: Signal, ms: int): Promise<void> {
			if (mode === 'slow' || mode === 'recover' || mode === 'abortLead') {
				const next = now + ms * 1000;
				now = next < arrival ? next : arrival;
				deliver();
				if (mode === 'abortLead' && deliveries === 6) tap();
			} else if (mode === 'drip' || mode === 'quietEnd') {
				now += ms * 1000;
				session.lastAudio = now;
				session.size += CHUNK_BYTES;
			} else if (mode === 'prefill') session.ended = true;
			else if (mode === 'gap' && now + ms * 1000 >= arrival) {
				now = arrival;
				session.lastAudio = now;
				session.size += BLOCK_BYTES;
				arrival += 128000;
			} else now += ms * 1000;
		}
		const sink: AudioDevice = {
			simulated: false,
			read: async (): Promise<Buffer> => { throw new Error('unexpected microphone read'); },
			write: async piece => {
				if (written !== session.head) throw new Error('lost or repeated samples');
				if (mode === 'partial' && written === 320 && pose.blocks !== 1) throw new Error('mouth ahead');
				if (mode === 'gap' && written === BLOCK_BYTES) console.log('gap', now - 1128000);
				if (mode === 'slow' && written === 0) console.log('slow lead', now - 1000000);
				if (mode === 'startup') console.log('startup', now - 1000000);
				const count = mode === 'partial' && piece.length > 320 ? 320 : piece.length;
				written += count;
				now += audioMicros(count);
				if (mode === 'slow' || mode === 'recover') deliver();
				if (mode === 'gap' && written === 4 * BLOCK_BYTES) session.ended = true;
				if (mode === 'finish') session.ended = true;
				if (mode === 'timeout') now = voice.deadline;
				if (mode === 'tap') {
					tap();
					throw new Error('write cancelled');
				}
				return count;
			},
			drain: async () => {
				drains++;
				if (mode === 'drain') {
					tap();
					throw new Error('drain cancelled');
				}
			},
			close: async () => { closes++; },
			setOutputGain: async value => { gain = value; },
		};
		async function openStream(options: { sampleRate: int; volume: int }): Promise<AudioDevice> { return sink; }
		function prepare(scenario: string, bytes: int): void {
			now = 1000000;
			mode = scenario;
			written = 0;
			drains = 0;
			voice.audio = sink;
			voice.tapped = false;
			voice.deadline = now + 10000000;
			discard(session);
			socket.closed = false;
			session.size = bytes;
			session.ended = false;
			session.lastAudio = now;
			voice.envelope.fill(0);
			pose.blocks = 0;
		}
		function tone(amplitude: int): Buffer {
			const block = Buffer.alloc(BLOCK_BYTES);
			for (let i = 0; i < BLOCK_BYTES; i += 4) {
				block.writeInt16LE(i16(amplitude), i);
				block.writeInt16LE(i16(-amplitude), i + 2);
			}
			return block;
		}
		const loud = tone(2000), soft = tone(120);
		for (let i = 0; i < 42; i++) {
			const block = i >= 17 && i < 20 ? soft : loud;
			block.copy(session.ring, i * BLOCK_BYTES);
		}
		prepare('partial', 21 * BLOCK_BYTES);
		await reply(session, sink);
		console.log('partial', written, session.size, drains, pose.blocks);

		prepare('gap', BLOCK_BYTES);
		arrival = now + 138000;
		await playReply(session, sink);
		console.log('after gap', written, drains);

		async function slowStreams(): Promise<void> {
			for (let i = 17; i < 20; i++) loud.copy(session.ring, i * BLOCK_BYTES);
			prepare('slow', 2560);
			deliveries = 1;
			arrival = now + 125000;
			await reply(session, sink);
			console.log('slow', written, drains, session.size);

			// Quiet audio already buffered before the speech onset must not
			// hide a slow producer, even if mute takes part of a packet interval.
			prepare('slow', BLOCK_BYTES + 2560);
			soft.copy(session.ring, 0);
			deliveries = 1;
			arrival = now + 125000;
			now += 60000;
			await reply(session, sink);
			console.log('with lead', written, drains, session.size);
			loud.copy(session.ring, 0);

			prepare('recover', 2560);
			deliveries = 1;
			arrival = now + 125000;
			await playReply(session, sink);
			console.log('recover', written, drains, session.size);

			prepare('drip', BLOCK_BYTES);
			await waitForLead(session);
			console.log('bounded', now - 1000000, session.head);
			soft.copy(session.ring, BLOCK_BYTES);
			soft.copy(session.ring, 2 * BLOCK_BYTES);
			prepare('quietEnd', BLOCK_BYTES);
			await waitForLead(session);
			console.log('quiet end', now - 1000000, session.head);
			loud.copy(session.ring, BLOCK_BYTES);
			loud.copy(session.ring, 2 * BLOCK_BYTES);
		}
		await slowStreams();

		prepare('startup', CHUNK_BYTES);
		await reply(session, sink);
		prepare('finish', 3 * BLOCK_BYTES + CHUNK_BYTES);
		await reply(session, sink);
		console.log('finish', written, drains);
		prepare('mute', CHUNK_BYTES);
		await reply(session, sink);
		console.log('mute', written, drains);
		prepare('prefill', CHUNK_BYTES);
		await reply(session, sink);
		console.log('prefill', written, drains);
		prepare('closed', CHUNK_BYTES);
		session.ended = true;
		await talk(session, sink);
		console.log('closed', written, drains);

		prepare('tap', 3 * BLOCK_BYTES);
		await reply(session, sink);
		console.log('tap', closes, drains, voice.audio === null);
		await device();
		console.log('reopened', gain);
		prepare('drain', CHUNK_BYTES);
		session.ended = true;
		await reply(session, sink);
		console.log('drain cancelled', closes, voice.audio === null);
		prepare('timeout', 3 * BLOCK_BYTES);
		await reply(session, sink);
		console.log('timeout', closes, drains, voice.audio === null);

		prepare('abortLead', 2560);
		deliveries = 1;
		arrival = now + 125000;
		await reply(session, sink);
		console.log('cancel lead', written, drains, voice.audio === null);

		// A quiet stretch longer than the turn detector's timeout still leads to
		// speech already in the ring. Preserve it all without a second startup wait.
		for (let i = 1; i < 9; i++) soft.copy(session.ring, i * BLOCK_BYTES);
		prepare('soft', 10 * BLOCK_BYTES);
		await reply(session, sink);
		console.log('soft', written, drains);

		// Keep one soft block even when it ends right at the ring boundary.
		prepare('lead', 3 * BLOCK_BYTES);
		session.head = RING_BYTES - session.size;
		soft.copy(session.ring, RING_BYTES - BLOCK_BYTES);
		console.log('waiting', speechWaiting(session), session.size);
		session.size += CHUNK_BYTES;
		console.log('onset', speechWaiting(session), session.size, session.ring.readInt16LE(session.head));
		console.log('done');
	`;
	const binary = compileSource(source, { fileName: 'voice-playback.ts' });
	const dir = await mkdtemp(join(tmpdir(), 'silicts-voice-playback-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const input = join(dir, 'playback.uvm');
	await writeFile(input, binary);
	const { logs } = await execute(process.env.UVM_RUNTIME ?? runtime, [input]);
	assert.match(logs[0], /^Reply: 2688 ms of audio \(2308 ms with speech\) in 2688 ms, 0 underruns$/);
	assert(logs.includes('Reply: 5120 ms of audio (5120 ms with speech) in 5120 ms, 0 underruns'));
	assert(logs.includes('Reply: 5248 ms of audio (5120 ms with speech) in 5248 ms, 0 underruns'));
	assert(logs.some(line => line.includes('empty gaps 2 refills 1')));
	assert.deepEqual(logs.filter(line => !/^(Reply:|Reply timing:|Microphone:)/.test(line)), [
		'partial 86016 0 1 84', 'gap 10000', 'after gap 16384 1',
		'slow lead 3875000', 'slow 163840 1 0', 'slow lead 3750000', 'with lead 167936 1 0', 'recover 163840 1 0',
		'bounded 4000000 0', 'quiet end 720000 0', 'startup 320000',
		'finish 13312 1', 'mute 1024 1', 'prefill 1024 1', 'closed 1024 1',
		'tap 1 0 true', 'reopened 6', 'drain cancelled 2 true', 'timeout 3 0 true', 'cancel lead 0 0 true',
		'soft 40960 1', 'waiting false 4096', 'onset true 5120 120', 'done',
	]);
});
