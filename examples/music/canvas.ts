// SilicTS ref-owned music visualization; forty broad radial bars like LVGL Music.
// Project license not selected. Amplitude envelopes, not frequency-domain FFT.
import {createCanvasRef} from '@silicts/canvas';
import type {CanvasRenderingContext2D} from '@silicts/canvas';
import {artSize} from './layout';
export const spectrum = createCanvasRef();
interface SpectrumData {
	context: CanvasRenderingContext2D | null;
	dark: Float32Array; light: Float32Array;
	darkPoints: PackedArray<f32>; lightPoints: PackedArray<f32>;
	baselineDark: Float32Array; baselineLight: Float32Array;
	smooth: PackedArray<f32>; silence: Float32Array;
	dx: PackedArray<f32>; dy: PackedArray<f32>;
	epoch: number;
	currentLevels: Float32Array | null;
	packedLevels: PackedArray<f32> | null;
}
function createData(): SpectrumData {
	function dxValues(): PackedArray<f32> { return new PackedArray<f32>([0.0000000, 0.1564345, 0.3090170, 0.4539905, 0.5877853, 0.7071068, 0.8090170, 0.8910065, 0.9510565, 0.9876883, 1.0000000, 0.9876883, 0.9510565, 0.8910065, 0.8090170, 0.7071068, 0.5877853, 0.4539905, 0.3090170, 0.1564345, 0.0000000, -0.1564345, -0.3090170, -0.4539905, -0.5877853, -0.7071068, -0.8090170, -0.8910065, -0.9510565, -0.9876883, -1.0000000, -0.9876883, -0.9510565, -0.8910065, -0.8090170, -0.7071068, -0.5877853, -0.4539905, -0.3090170, -0.1564345]); }
	function dyValues(): PackedArray<f32> { return new PackedArray<f32>([-1.0000000, -0.9876883, -0.9510565, -0.8910065, -0.8090170, -0.7071068, -0.5877853, -0.4539905, -0.3090170, -0.1564345, -0.0000000, 0.1564345, 0.3090170, 0.4539905, 0.5877853, 0.7071068, 0.8090170, 0.8910065, 0.9510565, 0.9876883, 1.0000000, 0.9876883, 0.9510565, 0.8910065, 0.8090170, 0.7071068, 0.5877853, 0.4539905, 0.3090170, 0.1564345, 0.0000000, -0.1564345, -0.3090170, -0.4539905, -0.5877853, -0.7071068, -0.8090170, -0.8910065, -0.9510565, -0.9876883]); }
	const dx = dxValues(), dy = dyValues();
	function initialize(darkPoints: PackedArray<f32>, lightPoints: PackedArray<f32>): void {
		const center: f32 = f32(artSize / 2), inner: f32 = center - f32(17), outer: f32 = inner + f32(3);
		// All invariant endpoints and the complete silence frame are initialized once.
		for (let index: i32 = 0; index < 40; index++) {
			const vx: f32 = f32(dx[index]), vy: f32 = f32(dy[index]);
			const offset: i32 = (index / 2) * 4;
			const output = index % 2 === 0 ? darkPoints : lightPoints;
			output[offset] = center + vx * inner;
			output[offset + 1] = center + vy * inner;
			output[offset + 2] = center + vx * outer;
			output[offset + 3] = center + vy * outer;
		}
	}
	const dark = new Float32Array(80), light = new Float32Array(80);
	const darkPoints = new PackedArray<f32>(dark.buffer), lightPoints = new PackedArray<f32>(light.buffer);
	initialize(darkPoints, lightPoints);
	// Canvas receives standard views; native f32 geometry shares their bytes.
	return { context: null, dark, light, darkPoints, lightPoints, dx, dy, smooth: new PackedArray<f32>(8),
		baselineDark: new Float32Array(dark), baselineLight: new Float32Array(light),
		silence: new Float32Array(8), epoch: 0, currentLevels: null, packedLevels: null };
}
// One factory call also keeps application startup below the register limit.
const data = createData();
function submit(dark: Float32Array | null, light: Float32Array | null): void {
	let context = data.context;
	if (context === null) {
		const canvas = spectrum.current;
		if (canvas === null) return;
		context = canvas.getContext('2d');
		data.context = context;
		if (context === null) return;
		context.lineWidth = 6;
		context.lineCap = 'butt';
	}
	if (dark === null || light === null) return;
	context.clearRect(0, 0, artSize, artSize);
	context.strokeStyle = '#8b80f8'; context.strokeLines(dark);
	context.strokeStyle = '#b6acf9'; context.strokeLines(light);
}
/** Yield between ten-bar chunks, then publish one complete Canvas frame. */
export async function drawSpectrum(levels: Float32Array): Promise<void> {
	const epoch = data.epoch + 1;
	data.epoch = epoch;
	submit(null, null);
	if (data.context === null) return;
	prepareGeometry(levels);
	const center: f32 = f32(artSize / 2), inner: f32 = center - f32(17);
	for (let band: i32 = 0; band < 8; band += 2) {
		updateGeometry(band, band + 2, center, inner);
		if (band < 6) {
			// A timer boundary permits input and native audio completions to run.
			await new Promise<void>(resolve => setTimeout(resolve, 0));
			if (data.epoch !== epoch) return;
		}
	}
	submit(data.dark, data.light);
}
function prepareGeometry(levels: Float32Array): void {
	// Retain only the newest input view, including its byte offset and length.
	if (data.currentLevels !== levels) {
		data.packedLevels = new PackedArray<f32>(levels.buffer as ArrayBuffer, levels.byteOffset, levels.length);
		data.currentLevels = levels;
	}
	const input = data.packedLevels;
	if (input === null) return;
	const smooth = data.smooth;
	// Smoothing is linear: apply it to eight bands before interpolating forty
	// bars, avoiding thirty-two repeated history reads/writes and calculations.
	for (let band: i32 = 0; band < 8; band++) {
		const previous: f32 = f32(smooth[band]);
		smooth[band] = previous + (f32(input[band]) - previous) * f32(.35);
	}
}
function updateGeometry(startBand: i32, endBand: i32, center: f32, inner: f32): void {
	const smooth = data.smooth, darkPoints = data.darkPoints, lightPoints = data.lightPoints;
	const dx = data.dx, dy = data.dy;
	for (let band: i32 = startBand; band < endBand; band++) {
		const first: f32 = f32(smooth[band]);
		const next: f32 = f32(smooth[(band + 1) % 8]);
		const start: i32 = band * 5;
		for (let part: i32 = 0; part < 5; part++) {
			const index: i32 = start + part;
			const mix: f32 = f32(part) * f32(.2);
			const value: f32 = first * (f32(1) - mix) + next * mix;
			const outer: f32 = inner + f32(3) + value * f32(.12);
			const vx: f32 = f32(dx[index]), vy: f32 = f32(dy[index]);
			const offset: i32 = (index / 2) * 4;
			const output = index % 2 === 0 ? darkPoints : lightPoints;
			output[offset + 2] = center + vx * outer;
			output[offset + 3] = center + vy * outer;
		}
	}
}
export function clearSpectrum(): void {
	data.epoch++;
	data.smooth.fill(f32(0));
	submit(data.baselineDark, data.baselineLight);
}
