// SilicTS ES3C28P typed telemetry probe. Project license not selected.
import { scheduler, timer } from '@silicts/system';
import { beginWindow, endWindow, externalPeak } from '@silicts-libs/json-probe';

interface Packet {
	id: u64;
	seq: number;
	channel: string;
	temperature: number;
	samples: string;
}

// A repeated 24-byte base64 sensor frame. Escaped slashes keep the large
// wire payload above 16 KiB and the decoded text below 16 KiB.
function measure(round: number, blocks: number): void {
	const samples = 'A/8C/wH/BP8D//8B/w//AQD/An8D//8A'.repeat(blocks);
	const wire = 'A\\/8C\\/wH\\/BP8D\\/\\/8B\\/w\\/\\/AQD\\/An8D\\/\\/8A'.repeat(blocks);
	const text = '{"id":9007199254740993,"seq":718,"channel":"vibration","temperature":22.75,"samples":"' + wire + '"}';
	const count = 4;
	const retained = JSON.parse<Packet>(text);
	retained.seq = 0;
	let latest = JSON.parse<Packet>(text);
	const started = timer.getMicroseconds();
	for (let i = 0; i < count; i++) latest = JSON.parse<Packet>(text);
	const elapsed = timer.getMicroseconds() - started;
	if (latest.seq !== 718 || latest.samples !== samples) throw new Error('Timed decode failed');

	// Measure the same input separately. Keep all logging outside the window.
	const region = beginWindow(text);
	for (let i = 0; i < count; i++) latest = JSON.parse<Packet>(text);
	const internalBytes = endWindow();
	const psramBytes = externalPeak();
	if (retained.seq !== 0 || retained.samples !== samples || latest.samples !== samples ||
		latest.id !== u64('9007199254740993') || latest.seq !== 718 ||
		latest.channel !== 'vibration' || latest.temperature !== 22.75) throw new Error('Invalid telemetry or alias');
	console.log('JSON_REGION', round, 'region', region, 'bytes', text.length, 'count', count, 'us', elapsed);
	console.log('JSON_HEAP', round, 'internal', internalBytes, 'psram', psramBytes);
	if (region !== (blocks === 1 ? 1 : 2)) throw new Error('Unexpected telemetry input placement');
	scheduler.yield();
}

for (let round = 0; round < 4; round++) {
	measure(round, 1);
	measure(round, 432);
}
console.log('JSON_REGION_DONE');
