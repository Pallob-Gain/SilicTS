// SilicTS offline voice event dispatch. Project license not selected.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { compileSource } from '../compiler/index.mjs';
import { execute, runtime } from './thread-fixtures.mjs';

// Compile only the receive helpers, with a local sink in place of a socket.
// Keep config, connection setup, hardware and the application entry out of the test.
async function handlers() {
	const source = await readFile(new URL('../examples/voice-assistant/src/live.ts', import.meta.url), 'utf8');
	const file = ts.createSourceFile('live.ts', source, ts.ScriptTarget.ES2022, true);
	const helpers = new Set([
		'appendBytes', 'createSignal', 'pause', 'raise', 'createFrame', 'fillFrame', 'createCall', 'changed',
		'find', 'stringStart', 'stringValue', 'eventType', 'shortValue', 'escaped', 'textValue', 'numberValue', 'quickAudio',
		'put', 'handle', 'handleLarge', 'transcript', 'serverError', 'usage', 'ended', 'errorMessage', 'closedText',
		'delegated', 'audioDelta', 'store',
	]);
	return file.statements.filter(node =>
		(ts.isImportDeclaration(node) && ['@silicts/json', '@silicts/system'].includes(node.moduleSpecifier.text)) ||
		(ts.isVariableStatement(node) && node.declarationList.declarations.every(d =>
			d.initializer && ts.isLiteralExpression(d.initializer))) ||
		ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) ||
		(ts.isFunctionDeclaration(node) && helpers.has(node.name.text))
	).map(node => node.getText(file)).join('\n');
}

test('offline voice events use typed control messages and preserve direct and oversized audio', async t => {
	const source = `
		const BLOCK_BYTES = 4096;
		interface ClientWebSocket { closed: boolean; send(text: string): Promise<void> }
		${await handlers()}
		const call = createCall({
			transcript: (user, text) => console.log('words', user, text),
			notice: text => console.log('notice', text),
		});
		call.ws = { closed: false, send: async text => { console.log('delegated', text.includes('"delegation_id":"d1"')); } };
		async function deliver(text: string) {
			const data = Buffer.from(text);
			if (!quickAudio(call, data, data.length)) await handle(call, data, data.length);
			else console.log('fast audio');
		}
		await deliver('{"type":"future","data":{"type":"session.closed"}}');
		await deliver('{"session":{"type":"audio/pcm"},"type":"session.started"}');
		console.log('state', call.started, call.ended);
		await deliver('{"type":"session.input_transcript.delta","delta":"h\\\\u0069"}');
		await deliver('{"delta":"hello","type":"session.output_transcript.delta"}');
		await deliver('{"type":"session.usage.updated","usage":{"seconds":2.5}}');
		console.log('usage', call.seconds);
		await deliver('{"type":"future","data":{"type":"session.output_audio.delta","delta":"AQI="}}');
		await deliver('{"data":{"type":"session.output_audio.delta","delta":"AQI="},"type":"future"}');
		console.log('nested', call.size);
		call.scratch[0] = 77;
		await deliver('{"type":"session.output_audio.delta","delta":"AQI="}');
		await deliver('{"type": "session.output_audio.delta","delta": "AwQ="}');
		await deliver('{"type": "session.output_audio.delta","padding":"${'x'.repeat(16385)}","delta":"BQY="}');
		console.log('pcm', call.size, call.ring[0], call.ring[3], call.ring[5], call.scratch[0]);
		await deliver('{"type": "session.output_audio.delta","delta":"Bwg"}');
		await deliver('{"type": "session.output_audio.delta","delta":"CQoLDA"}');
		// Escaping the initial slash leaves an incomplete group at the slice boundary.
		await deliver('{"type":"session.output_audio.delta","delta":"\\\\/${'A'.repeat(32767)}DQo"}');
		console.log('unpadded', call.size, call.ring[7], call.ring[11], call.ring[12], call.ring[call.size - 2], call.ring[call.size - 1]);
		call.head = RING_BYTES - 2;
		call.size = 0;
		await deliver(' { "type" : "session.output_audio.delta", "delta" : "\\\\/wABAg==", "seq": 1 }');
		console.log('wrapped', call.size, call.ring[RING_BYTES - 2], call.ring[RING_BYTES - 1], call.ring[0], call.ring[1]);
		await deliver('{"type":"session.output_audio.delta","nested":{"delta":"AQI="},"delta":"AwQ="}');
		const offset = Buffer.from('prefix{"delta":"BQY=","type":"session.output_audio.delta"}tail').subarray(6);
		console.log('offset', quickAudio(call, offset, offset.length - 4), call.size, call.ring[2], call.ring[5]);
		const usageBytes = Buffer.from('{"type":"session.usage.updated","usage":{"seconds":3}}ignored');
		await handle(call, usageBytes, usageBytes.length - 7);
		console.log('prefix', call.seconds);
		const short = Buffer.from('{"type":"session.output_audio.delta","delta":"AQI"}');
		call.size = RING_BYTES - 1;
		console.log('backpressure', quickAudio(call, short, short.length), call.size);
		await deliver('{"type":"session.delegation.created","delegation":{"target":"responses","id":"d0"}}');
		await deliver('{"type":"session.delegation.created","delegation":{"target":"client","id":"d1"}}');
		await deliver('{"type":"error","error":{"message":"retry","code":null}}');
		await deliver('{"type":"session.closed","usage":{"seconds":4},"reason":"expired"}');
		console.log('closed', call.ended, call.seconds, call.reason);
		const refused = createCall(call.listener);
		const reason = Buffer.from('{"type":"error","error":{"code":"denied"}}');
		await handle(refused, reason, reason.length);
		console.log('refused', refused.ended, refused.reason);
		console.log('done');
	`;
	const binary = compileSource(source, { fileName: 'voice-events.ts' });
	const dir = await mkdtemp(join(tmpdir(), 'silicts-voice-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const input = join(dir, 'events.uvm');
	await writeFile(input, binary);
	const { logs } = await execute(process.env.UVM_RUNTIME ?? runtime, [input]);
	assert.deepEqual(logs, [
		'state true false', 'words true hi', 'words false hello', 'usage 2.5',
		'nested 0', 'fast audio', 'fast audio', 'pcm 6 1 4 6 77', 'fast audio', 'fast audio',
		'unpadded 24590 8 12 252 13 10', 'fast audio', 'wrapped 4 255 0 1 2', 'offset true 8 3 6', 'prefix 3', 'backpressure false 524287',
		'delegated true', 'Server error: retry', 'notice retry',
		'closed true 4 The session reached its time limit', 'Server error: denied', 'refused true denied', 'done',
	]);
});
