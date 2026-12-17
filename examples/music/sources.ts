// SilicTS music player audio sources: bounded WAV header parsing and a
// time-domain spectrum helper. Helpers exchange only scalars, records, and
// bounded buffers; all PCM is pre-rendered or streamed — the application
// never synthesizes audio per sample (far too slow for the MCU hot path).

export interface WavInfo {
	ok: boolean;
	reason: string;
	sampleRate: u32;
	dataOffset: usize;
	dataBytes: usize;
}

function hasTag(header: Buffer, offset: int, a: int, b: int, c: int, d: int): boolean {
	return header[offset] === a && header[offset + 1] === b
		&& header[offset + 2] === c && header[offset + 3] === d;
}

function invalidWav(reason: string): WavInfo {
	return { ok: false, reason, sampleRate: 0, dataOffset: 0, dataBytes: 0 };
}

function fmtProblem(header: Buffer, offset: int, size: u32): string {
	if (size < 16 || offset + 24 > header.length) return 'truncated fmt chunk';
	const rate = header.readUInt32LE(offset + 12);
	if (header.readUInt16LE(offset + 8) !== 1 || header.readUInt16LE(offset + 22) !== 16) return 'requires uncompressed 16-bit PCM';
	if (header.readUInt16LE(offset + 10) !== 1) return 'requires mono audio';
	if (header.readUInt16LE(offset + 20) !== 2 || header.readUInt32LE(offset + 16) !== rate * 2) return 'invalid PCM byte alignment';
	if (rate !== 8000 && rate !== 16000 && rate !== 32000 && rate !== 44100 && rate !== 48000) return 'unsupported sample rate';
	return '';
}

/**
 * Parse the beginning of a RIFF/WAVE file. The player requires uncompressed
 * signed 16-bit little-endian mono PCM at a codec-supported sample rate, with
 * the data chunk inside the first 512 bytes.
 */
export function parseWav(header: Buffer): WavInfo {
	if (header.length < 44
		|| !hasTag(header, 0, 0x52, 0x49, 0x46, 0x46)
		|| !hasTag(header, 8, 0x57, 0x41, 0x56, 0x45)) return invalidWav('not a RIFF/WAVE file');
	let offset = 12;
	let sampleRate: u32 = 0;
	let formatOk = false;
	while (offset + 8 <= header.length) {
		const size = header.readUInt32LE(offset + 4);
		if (hasTag(header, offset, 0x66, 0x6d, 0x74, 0x20)) {
			const problem = fmtProblem(header, offset, size);
			if (problem !== '') return invalidWav(problem);
			sampleRate = u32(header.readUInt32LE(offset + 12));
			formatOk = true;
		} else if (hasTag(header, offset, 0x64, 0x61, 0x74, 0x61)) {
			if (!formatOk) return invalidWav('data chunk before fmt chunk');
			if (size < 2) return invalidWav('empty data chunk');
			if (size % 2 !== 0) return invalidWav('incomplete PCM sample');
			return { ok: true, reason: '', sampleRate, dataOffset: usize(offset + 8), dataBytes: usize(size) };
		}
		// The untrusted chunk size can span the full u32 range. Prove the next
		// chunk starts in this header before narrowing it to a signed index.
		if (size >= u32(header.length - offset - 8)) break;
		offset += 8 + int(size) + int(size % 2);
	}
	return invalidWav('no data chunk in the first 512 bytes');
}

/**
 * Coarse amplitude windows (not FFT): fill 1..8 caller-owned levels with at
 * most four PCM reads each. Supported MCU and simulator targets are little
 * endian, so an aligned Int16Array view reads PCM without sample conversion.
 */
export function spectrumBands(chunk: Buffer, levels: Float32Array): void {
	if (levels.length < 1 || levels.length > 8 || chunk.length > 4096 || chunk.length % 2 !== 0)
		throw new Error('Amplitude analysis requires 1..8 levels and at most 4096 whole PCM sample bytes');
	// Playback chunks are aligned. Preserve the helper's behavior for a caller
	// supplying an odd-offset subarray without imposing a copy on normal frames.
	if (chunk.byteOffset % 2 !== 0) {
		const aligned = Buffer.alloc(chunk.length);
		chunk.copy(aligned);
		chunk = aligned;
	}
	const samples: i32 = i32(chunk.length) / 2;
	const pcm = new Int16Array(chunk.buffer, chunk.byteOffset, samples);
	const bands: i32 = i32(levels.length);
	const slice: i32 = samples / bands;
	const step: i32 = slice >= 4 ? slice / 4 : 1;
	for (let band: i32 = 0; band < bands; band++) {
		let sum: i32 = 0;
		let count: i32 = 0;
		const start: i32 = band * slice;
		const end: i32 = start + slice;
		for (let index: i32 = start; index < end && count < 4; index += step) {
			const sample: i32 = i32(pcm[index]);
			sum += sample < 0 ? -sample : sample;
			count++;
		}
		// Constant divisors stay on the native integer path, including short chunks.
		const level: i32 = count === 4 ? sum / 640 : count === 3 ? sum / 480 : count === 2 ? sum / 320 : sum / 160;
		levels[band] = f32(level > 100 ? 100 : level);
	}
}
