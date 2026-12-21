// SilicTS ref-owned music visualization: the spectrum ring of the LVGL music demo.
// Project license not selected. Amplitude envelopes, not frequency-domain FFT.
// Twenty bars per half ring (mirrored), raised-cosine band spreading, rotation by
// quiet frames and bass hits, and amplitude colour, as in the demo's spectrum.
// Adapted from the MIT-licensed lv_demo_music_main.c; see THIRD_PARTY_NOTICES.md.
import {createCanvasRef} from '@silicts/canvas';
import type {CanvasRenderingContext2D} from '@silicts/canvas';
import {artSize} from './layout';
export const spectrum = createCanvasRef();
interface SpectrumData {
	context: CanvasRenderingContext2D | null;
	dark: Float32Array; light: Float32Array;
	darkPoints: PackedArray<f32>; lightPoints: PackedArray<f32>;
	baselineDark: Float32Array; baselineLight: Float32Array;
	work: Float32Array; workPoints: PackedArray<f32>;
	dx: PackedArray<f32>; dy: PackedArray<f32>;
	epoch: u32;
	currentLevels: Float32Array | null;
	packedLevels: PackedArray<f32> | null;
}
// Animation tables and the demo's rotation counters, separate from the drawing buffers.
interface SpectrumMotion {
	target: PackedArray<f32>; bucket: PackedArray<f32>; counts: PackedArray<f32>;
	offsets: PackedArray<i32>;
	radius: PackedArray<f32>; taper: PackedArray<f32>;
	frame: i32; barRot: i32; barOfs: i32; bassCnt: i32; lastBass: i32;
}
// Bar centres sit 4.5 degrees beside the vertical axis, nine degrees apart, clockwise from the top.
function directions(sine: boolean): PackedArray<f32> {
	const values = new PackedArray<f32>(40);
	for (let bar: i32 = 0; bar < 40; bar++) {
		const angle: f32 = (4.5 + 9 * f32(bar)) * 0.017453292519943295;
		values[bar] = sine ? f32(Math.sin(angle)) : f32(-Math.cos(angle));
	}
	return values;
}
// Raised-cosine weights for the four spectrum bands spread across 20, 8, 4 and 2 bars.
function createTaper(): PackedArray<f32> {
	const taper = new PackedArray<f32>(34);
	let start: i32 = 0;
	for (let band: i32 = 0; band < 4; band++) {
		const width: i32 = band === 0 ? 20 : band === 1 ? 8 : band === 2 ? 4 : 2;
		for (let step: i32 = 0; step < width; step++) {
			const angle: f32 = (f32(step) * 360 / width + 180) * 0.017453292519943295;
			taper[start + step] = f32((180 + 180 * Math.cos(angle)) / 512);
		}
		start += width;
	}
	return taper;
}
function initialize(darkPoints: PackedArray<f32>, lightPoints: PackedArray<f32>, dx: PackedArray<f32>, dy: PackedArray<f32>): void {
	// Bar roots start under the 56 px cover edge; the rest ring ends two pixels outside it.
	const center: f32 = f32(artSize / 2), root: f32 = f32(52), rest: f32 = f32(58);
	for (let index: i32 = 0; index < 40; index++) {
		const vx: f32 = f32(dx[index]), vy: f32 = f32(dy[index]);
		const offset: i32 = (index / 2) * 4;
		const output = index % 2 === 0 ? darkPoints : lightPoints;
		output[offset] = center + vx * root;
		output[offset + 1] = center + vy * root;
		output[offset + 2] = center + vx * rest;
		output[offset + 3] = center + vy * rest;
	}
}
function createData(): SpectrumData {
	const dx = directions(true), dy = directions(false);
	const dark = new Float32Array(80), light = new Float32Array(80);
	const darkPoints = new PackedArray<f32>(dark.buffer), lightPoints = new PackedArray<f32>(light.buffer);
	initialize(darkPoints, lightPoints, dx, dy);
	// Scratch segments grouped by colour: one stroke batch per colour keeps the
	// per-frame Canvas command count near the original two-batch cost.
	const work = new Float32Array(160);
	const workPoints = new PackedArray<f32>(work.buffer);
	// Canvas receives standard views; native f32 geometry shares their bytes.
	return { context: null, dark, light, darkPoints, lightPoints, dx, dy, work, workPoints,
		baselineDark: new Float32Array(dark), baselineLight: new Float32Array(light),
		epoch: u32(0), currentLevels: null, packedLevels: null };
}
function createMotion(): SpectrumMotion {
	return { target: new PackedArray<f32>(40), bucket: new PackedArray<f32>(40), counts: new PackedArray<f32>(4),
		// The demo's shuffle table (first ten entries, each already reduced modulo 20).
		offsets: new PackedArray<i32>([14, 5, 13, 11, 12, 7, 6, 1, 12, 7]),
		radius: new PackedArray<f32>(20), taper: createTaper(),
		frame: 0, barRot: 0, barOfs: 0, bassCnt: 0, lastBass: -1000 };
}
// One factory call also keeps application startup below the register limit.
const data = createData();
const motion = createMotion();
// Attaches the 2d context once; the previous frame stays on screen until the next is drawn.
function ensureContext(): boolean {
	if (data.context !== null) return true;
	const canvas = spectrum.current;
	if (canvas === null) return false;
	const context = canvas.getContext('2d');
	if (context === null) return false;
	context.lineWidth = 7;
	context.lineCap = 'butt';
	data.context = context;
	return true;
}
// Replaces the previous frame in one synchronous batch (clear, then the colour strokes),
// so the renderer never presents an empty canvas between frames.
function submit(): void {
	if (!ensureContext()) return;
	const context = data.context;
	if (context === null) return;
	context.clearRect(0, 0, f32(artSize), f32(artSize));
	packBuckets();
	const counts = motion.counts;
	let cursor: i32 = 0;
	for (let bucket: i32 = 0; bucket < 4; bucket++) {
		const floats: i32 = i32(counts[bucket]) * 4;
		if (floats > 0) {
			context.strokeStyle = bucketColor(bucket);
			context.strokeLines(new Float32Array(data.work.buffer, cursor * 4, floats));
			cursor += floats;
		}
	}
}
// Counting sort of the 40 bars by colour bucket (0 pale .. 3 blue) into the scratch buffer.
function packBuckets(): void {
	const buckets = motion.bucket, counts = motion.counts;
	let n0: i32 = 0, n1: i32 = 0, n2: i32 = 0;
	for (let index: i32 = 0; index < 40; index++) {
		const id: f32 = f32(buckets[index]);
		if (id < f32(1)) n0++;
		else if (id < f32(2)) n1++;
		else if (id < f32(3)) n2++;
	}
	counts[0] = f32(n0); counts[1] = f32(n1); counts[2] = f32(n2); counts[3] = f32(40 - n0 - n1 - n2);
	placeBuckets(n0 * 4, (n0 + n1) * 4, (n0 + n1 + n2) * 4);
}
function placeBuckets(start1: i32, start2: i32, start3: i32): void {
	const buckets = motion.bucket, work = data.workPoints;
	const darkPoints = data.darkPoints, lightPoints = data.lightPoints;
	let p0: i32 = 0, p1: i32 = start1, p2: i32 = start2, p3: i32 = start3;
	for (let index: i32 = 0; index < 40; index++) {
		const source = index % 2 === 0 ? darkPoints : lightPoints;
		const offset: i32 = (index / 2) * 4;
		const id: f32 = f32(buckets[index]);
		let at: i32 = p3;
		if (id < f32(1)) { at = p0; p0 += 4; }
		else if (id < f32(2)) { at = p1; p1 += 4; }
		else if (id < f32(3)) { at = p2; p2 += 4; }
		else p3 += 4;
		work[at] = source[offset];
		work[at + 1] = source[offset + 1];
		work[at + 2] = source[offset + 2];
		work[at + 3] = source[offset + 3];
	}
}
function bucketColor(bucket: i32): string {
	if (bucket === 0) return '#e9dbfc';
	if (bucket === 1) return '#bebffa';
	return bucket === 2 ? '#9aa6f8' : '#6f8af6';
}
// Restores the silence geometry in the live buffers and clears amplitudes.
function restoreRest(): void {
	for (let index: i32 = 0; index < 80; index++) {
		data.dark[index] = data.baselineDark[index];
		data.light[index] = data.baselineLight[index];
	}
	motion.bucket.fill(f32(0));
}
/** Yield between ten-bar chunks (old frame stays visible), then replace it in one batch. */
export async function drawSpectrum(levels: Float32Array): Promise<void> {
	const epoch = data.epoch + 1;
	data.epoch = epoch;
	if (!ensureContext()) return;
	prepareGeometry(levels);
	const center: f32 = f32(artSize / 2);
	for (let start: i32 = 0; start < 40; start += 10) {
		updateGeometry(start, start + 10, center);
		if (start < 30) {
			// A timer boundary permits input and native audio completions to run.
			await new Promise<void>(resolve => setTimeout(resolve, 0));
			if (data.epoch !== epoch) return;
		}
	}
	submit();
}
function prepareGeometry(levels: Float32Array): void {
	// Retain only the newest input view, including its byte offset and length.
	if (data.currentLevels !== levels) {
		data.packedLevels = new PackedArray<f32>(levels.buffer as ArrayBuffer, levels.byteOffset, levels.length);
		data.currentLevels = levels;
	}
	const input = data.packedLevels;
	if (input === null) return;
	// Eight time-window amplitudes stand in for the demo's four spectrum bands.
	let sum: f32 = f32(0), peak: f32 = f32(0), low: f32 = f32(0);
	for (let band: i32 = 0; band < 8; band++) {
		const level: f32 = f32(input[band]);
		sum += level;
		if (level > peak) peak = level;
		if (band < 4) low += level;
	}
	const bass: f32 = sum * f32(.03125);
	advance(bass);
	accumulate(bass, low * f32(.145), peak * f32(.76), (sum - low) * f32(.14));
	assign();
}
// Per-frame rotation: quiet frames rotate the ring, strong bass hits (at least six
// frames apart, every second hit) jump to another shuffled offset.
function advance(bass: f32): void {
	motion.frame++;
	if (motion.frame > 1000000) { motion.frame = 21; motion.lastBass = 0; }
	if (bass > f32(12) && motion.frame - motion.lastBass > 5) {
		motion.lastBass = motion.frame;
		motion.bassCnt++;
		if (motion.bassCnt >= 2) { motion.bassCnt = 0; motion.barOfs = (motion.barOfs + 1) % 10; }
	}
	if (bass < f32(4)) motion.barRot = (motion.barRot + 1) % 20;
}
function addBand(band: i32, width: i32, tableStart: i32, amplitude: f32): void {
	const radius = motion.radius, taper = motion.taper;
	for (let step: i32 = 0; step < width; step++) {
		const slot: i32 = (band * 5 - width / 2 + step + 20) % 20;
		radius[slot] = f32(radius[slot]) + amplitude * f32(taper[tableStart + step]);
	}
}
function accumulate(bass: f32, low: f32, mid: f32, high: f32): void {
	motion.radius.fill(f32(0));
	addBand(0, 20, 0, bass);
	addBand(1, 8, 20, low);
	addBand(2, 4, 28, mid);
	addBand(3, 2, 32, high);
}
// Maps the 20 radii onto 40 mirrored bars; the first twenty frames blend two shuffles.
function assign(): void {
	const radius = motion.radius, target = motion.target, offsets = motion.offsets;
	const blend: f32 = motion.frame < 20 ? f32(motion.frame) : f32(20);
	const first: i32 = motion.barRot + offsets[motion.barOfs];
	const second: i32 = motion.barRot + offsets[(motion.barOfs + 1) % 10];
	for (let bar: i32 = 0; bar < 40; bar++) {
		const slot: i32 = bar >= 20 ? bar - 20 : 19 - bar;
		const a: f32 = f32(radius[(slot + first) % 20]);
		const b: f32 = f32(radius[(slot + second) % 20]);
		target[bar] = (b * blend + a * (f32(20) - blend)) * f32(.05);
	}
}
function updateGeometry(startBar: i32, endBar: i32, center: f32): void {
	updateSide(data.darkPoints, 0, startBar, endBar, center);
	updateSide(data.lightPoints, 1, startBar, endBar, center);
}
// Demo colour ramp (#e9dbfc to #6f8af6) over the bar's extension beyond the rest ring:
// bucket 0 below 5.6, 1 below 11, 2 below 16.4, otherwise 3. Even bars live in the dark
// buffer and odd bars in the light one, so a pair shares one four-float offset.
function updateSide(points: PackedArray<f32>, parity: i32, startBar: i32, endBar: i32, center: f32): void {
	const target = motion.target, bucket = motion.bucket, dx = data.dx, dy = data.dy;
	const rest: f32 = f32(58), limit: f32 = center - f32(1);
	// Full-scale spectrum energy (about 53 demo pixels) fills the room left around the cover.
	const scale: f32 = (limit - rest) * f32(.01887);
	for (let pair: i32 = startBar / 2; pair < endBar / 2; pair++) {
		const index: i32 = pair * 2 + parity, offset: i32 = pair * 4;
		const value: f32 = f32(target[index]);
		let outer: f32 = rest + value * scale;
		if (outer > limit) outer = limit;
		points[offset + 2] = center + f32(dx[index]) * outer;
		points[offset + 3] = center + f32(dy[index]) * outer;
		bucket[index] = value < f32(5.6) ? f32(0) : value < f32(11) ? f32(1) : value < f32(16.4) ? f32(2) : f32(3);
	}
}
/** Cancel geometry that yielded to navigation without submitting a hidden frame. */
export function cancelSpectrum(): void {
	data.epoch++;
}
export function clearSpectrum(): void {
	data.epoch++;
	motion.frame = 0;
	restoreRest();
	submit();
}
