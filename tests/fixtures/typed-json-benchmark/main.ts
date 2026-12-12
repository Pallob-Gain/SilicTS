// SilicTS isolated typed JSON telemetry benchmark. Project license not selected.
import { scheduler, timer } from '@silicts/system';

interface Reading {
	id: u64;
	seq: number;
	zone: string;
	online: boolean;
	temperature: number;
	humidity: number;
	rssi: number;
	battery: number;
}

// Identical readings. Only the order or the encoding of the zone differs.
const ordered = '{"id":9007199254740993,"seq":718,"zone":"Room 2 / East","online":true,"temperature":22.75,"humidity":49,"rssi":-67,"battery":93}';
const reordered = '{"zone":"Room 2 / East","humidity":49,"battery":93,"id":9007199254740993,"online":true,"seq":718,"rssi":-67,"temperature":22.75}';
const escaped = '{"id":9007199254740993,"seq":718,"zone":"Room 2 \\/ \\u0045ast","online":true,"temperature":22.75,"humidity":49,"rssi":-67,"battery":93}';

// Pass text as a parameter to exercise the decoder, avoiding literal folding.
function measure(round: number, scenario: string, text: string): void {
	const count = 64;
	const retained = JSON.parse<Reading>(text);
	retained.seq = 0;
	let latest = JSON.parse<Reading>(text);
	const start = timer.getMicroseconds();
	for (let i = 0; i < count; i++) latest = JSON.parse<Reading>(text);
	const elapsed = timer.getMicroseconds() - start;

	if (retained.seq !== 0 || latest.seq !== 718 || latest.id !== u64('9007199254740993') ||
		latest.zone !== 'Room 2 / East' || !latest.online || latest.temperature !== 22.75 ||
		latest.humidity !== 49 || latest.rssi !== -67 || latest.battery !== 93) {
		throw new Error('Invalid telemetry decode: ' + scenario);
	}
	console.log('JSON_BENCH', round, scenario, 'bytes', text.length, 'count', count, 'us', elapsed);
	scheduler.yield();
}

for (let round = 0; round < 4; round++) {
	measure(round, 'ordered', ordered);
	measure(round, 'reordered', reordered);
	measure(round, 'escaped', escaped);
}
console.log('JSON_BENCH_DONE');
