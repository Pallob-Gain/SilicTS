// SilicTS native record arguments. Project license not selected.
import { timer } from '@silicts/system';

interface Sample { temperature: f32; humidity: f32 }
function calculate(sample: Sample): f32 {
	return sample.temperature * sample.humidity;
}
function combine(sample: Sample, scale: f32): f32 {
	const value = sample.temperature * sample.humidity;
	return value + scale * sample.temperature;
}
function measure(round: number) {
	const s: Sample = { temperature: f32(1), humidity: f32(2) };
	let product: f32 = f32(0);
	const start = timer.getMicroseconds();
	for (let i = 0; i < 1024; i++) {
		s.temperature = f32(i);
		product += calculate(s);
	}
	const middle = timer.getMicroseconds();
	let weighted: f32 = f32(0);
	for (let i = 0; i < 1024; i++) {
		s.temperature = f32(i);
		weighted += combine(s, f32(1));
	}
	const end = timer.getMicroseconds();
	console.log('LAYOUT', round, middle - start, end - middle, Number(product), Number(weighted));
}
for (let r = 0; r < 13; r++) measure(r);
console.log('LAYOUT_DONE');
