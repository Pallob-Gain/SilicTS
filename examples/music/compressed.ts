// SilicTS native MP3/AAC pipeline; encoded bytes only cross the SDK boundary.
// Project license not selected. Decoder output and DMA stay on native workers.
import {open as openMp3} from '@silicts/audio/mp3';
import {open as openAac} from '@silicts/audio/aac';
import type {EncodedAudio, DecoderInfo} from '@silicts/audio/mp3';
import {requestStream} from '@silicts/http/stream';
import type {Headers} from '@silicts/http/stream';
import * as fs from '@silicts/fs/promises';
export type {EncodedAudio, DecoderInfo};
export interface EncodedReader { read(): Promise<Buffer>; close(): Promise<void> }
export async function openDecoder(format: string, volume: u8): Promise<EncodedAudio> {
	return format === 'aac' ? await openAac({volume: Number(volume)}) : await openMp3({volume: Number(volume)});
}
export async function radioReader(host: string, port: u16, path: string): Promise<EncodedReader> {
	const headers: Headers = Object.create(null);
	headers['icy-metadata'] = '0';
	const response = await requestStream({host, port: Number(port), path, headers, timeoutMs:10000});
	if (response.status !== 200 || response.headers['icy-metaint'] !== undefined) {
		await response.close(); throw new Error('Radio requires HTTP 200 without ICY metadata');
	}
	return {read: () => response.readStream(4096, 10000), close: () => response.close()};
}
interface FileReaderOwner {
	file: fs.FileHandle;
	pending: Promise<Buffer> | null;
	closing: boolean;
	closed: boolean;
	closeTask: Promise<void> | null;
}
async function readFile(owner: FileReaderOwner): Promise<Buffer> {
	if (owner.closing) throw new Error('Encoded file reader is closing');
	if (owner.pending !== null) throw new Error('Await the previous encoded file read');
	const operation = owner.file.read(4096);
	owner.pending = operation;
	try { return await operation; }
	finally { owner.pending = null; }
}
async function retireFile(owner: FileReaderOwner): Promise<void> {
	// The filesystem has no abort-read API; retire its bounded operation before
	// closing the handle. The read caller still observes its original error.
	if (owner.pending !== null) { try { await owner.pending; } catch (_) {} }
	await owner.file.close();
	owner.closed = true;
}
async function closeFile(owner: FileReaderOwner): Promise<void> {
	if (owner.closed) return;
	if (owner.closeTask !== null) { await owner.closeTask; return; }
	owner.closing = true;
	const task = retireFile(owner);
	owner.closeTask = task;
	try { await task; }
	finally { owner.closeTask = null; }
}
export async function fileReader(path: string): Promise<EncodedReader> {
	const owner: FileReaderOwner = {file: await fs.open(path, 'r'), pending: null, closing: false, closed: false, closeTask: null};
	return {read: () => readFile(owner), close: () => closeFile(owner)};
}
/** At most two bounded SDK chunks: current bytes plus one lookahead read.
 * Native decoding owns its independent 64 KiB encoded ring. */
interface EncodedSink {
	write(bytes: Buffer, timeoutMs?: number): Promise<number>;
	finish(timeoutMs?: number): Promise<void>;
}
export interface FeedControl { paused: boolean; stopped: boolean; pauseEpoch: u32 }
function sleep(): Promise<void> { return new Promise<void>(resolve => setTimeout(resolve, 50)); }
// Only a paused producer allocates this waiter. The running path proceeds
// directly to its real I/O Promise, avoiding redundant async checkpoints.
async function waitUntilResumed(control: FeedControl): Promise<void> {
	while (control.paused && !control.stopped) await sleep();
}
type PrefetchedChunk = {bytes: Buffer; failed: false; error: undefined} | {bytes: null; failed: true; error: Error};
/** Observe rejection immediately, even while the current output write waits. */
async function readAhead(reader: EncodedReader): Promise<PrefetchedChunk> {
	try { return {bytes: await reader.read(), failed: false, error: undefined}; }
	catch (error) { return {bytes: null, failed: true, error}; }
}
async function writeChunk(decoder: EncodedSink, bytes: Buffer, control: FeedControl): Promise<boolean> {
	let offset = 0;
	while (offset < bytes.length) {
		while (control.paused && !control.stopped) await waitUntilResumed(control);
		if (control.stopped) return false;
		let count = 0;
		const epoch = control.pauseEpoch;
		try { count = await decoder.write(offset === 0 ? bytes : bytes.subarray(offset)); }
		catch (error) {
			if (control.stopped) return false;
			if ((control.paused || control.pauseEpoch !== epoch) && error instanceof Error && error.message.includes('ETIMEDOUT')) continue;
			throw error;
		}
		if (!Number.isFinite(count) || count % 1 !== 0 || count <= 0 || count > bytes.length - offset) throw new Error('Invalid encoded write progress');
		offset += count;
	}
	return true;
}
async function finishStream(decoder: EncodedSink, control: FeedControl): Promise<void> {
	while (!control.stopped) {
		while (control.paused && !control.stopped) await waitUntilResumed(control);
		if (control.stopped) return;
		const epoch = control.pauseEpoch;
		try { await decoder.finish(); return; }
		catch (error) {
			if (control.stopped) return;
			if ((control.paused || control.pauseEpoch !== epoch) && error instanceof Error && error.message.includes('ETIMEDOUT')) continue;
			throw error;
		}
	}
}
export async function feed(reader: EncodedReader, decoder: EncodedSink, control: FeedControl): Promise<void> {
	let pending: Promise<PrefetchedChunk> | null = null;
	try {
		while (control.paused && !control.stopped) await waitUntilResumed(control);
		if (control.stopped) return;
		let bytes = await reader.read();
		while (bytes.length !== 0) {
			if (bytes.length > 4096) throw new Error('Encoded source exceeded its 4096-byte chunk limit');
			// Recheck paused after a real wait: another queued control may have
			// paused again between waiter completion and this continuation.
			while (control.paused && !control.stopped) await waitUntilResumed(control);
			if (control.stopped) return;
			pending = readAhead(reader);
			if (!await writeChunk(decoder, bytes, control)) return;
			const next = await pending;
			pending = null;
			if (control.stopped) return;
			if (next.failed) throw next.error;
			bytes = next.bytes;
		}
		await finishStream(decoder, control);
	} finally {
		if (pending !== null) {
			// Abort a network read before retiring its Promise. Filesystem close
			// can report busy; still retire that bounded read before caller cleanup.
			try { await reader.close(); } catch (_) {}
			await pending;
		}
	}
}
