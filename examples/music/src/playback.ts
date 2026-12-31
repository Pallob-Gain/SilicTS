// SilicTS bounded PCM pipeline helpers. Project license not selected.
export interface PcmWriter { write<T extends NativeNumeric = int>(pcm: Buffer, timeoutMs?: T): Promise<int> }
export interface PcmReader { read(bytes: int, timeoutMs: int): Promise<Buffer> }

/** Partial native writes retain the original bytes until every byte is accepted. */
export async function writeAll(device: PcmWriter, pcm: Buffer): Promise<void> {
	let offset = 0;
	while (offset < pcm.length) {
		const accepted = await device.write(offset === 0 ? pcm : pcm.subarray(offset));
		if (accepted < 2 || accepted % 2 !== 0 || accepted > pcm.length - offset) throw new Error('Invalid PCM write progress');
		offset += accepted;
	}
}

/** Both owned operations must finish before an error can close their resources. */
export async function finishPrefetch(writing: Promise<void>, reading: Promise<Buffer>): Promise<Buffer> {
	const results = await Promise.allSettled([writing, reading]);
	const output = results[0];
	const input = results[1];
	if (output.status === 'rejected') throw output.reason;
	if (input.status === 'rejected') throw input.reason;
	return input.value;
}

/** TCP packets are not PCM chunks: fill one bounded block before queuing DMA. */
export async function readStationChunk(socket: PcmReader, clock: () => i64): Promise<Buffer> {
	const deadline = clock() + 10000000;
	const first = await socket.read(4096, 10000);
	if (first.length > 4096) throw new Error('PCM relay exceeded its read limit');
	if (first.length === 0 || first.length === 4096) return first;
	const block = Buffer.alloc(4096);
	first.copy(block);
	let bytes = first.length;
	while (bytes < block.length) {
		const remainingMs = int((deadline - clock() + 999) / 1000);
		if (remainingMs <= 0) throw new Error('PCM relay chunk deadline exceeded');
		const part = await socket.read(block.length - bytes, remainingMs);
		if (part.length === 0) break;
		if (part.length > block.length - bytes) throw new Error('PCM relay exceeded its read limit');
		part.copy(block, bytes);
		bytes += part.length;
	}
	if (bytes % 2 !== 0) throw new Error('PCM relay ended during a sample');
	return block.subarray(0, bytes);
}
