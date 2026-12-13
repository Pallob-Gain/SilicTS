// SilicTS wide telemetry benchmark. Project license not selected.
import { scheduler, timer } from '@silicts/system';

interface Reading {
	id: u64;
	location?: string;
	seq: number;
	zone: string;
	online: boolean;
	temperature: number;
	altitude?: number;
	humidity: number;
	rssi: number;
	battery: number;
	voltage: number;
	alarm?: boolean;
	current: number;
	pressure: number;
	lux: number;
	vibration: number;
	co2: number;
	quality?: string;
	door: boolean;
	fan: number;
	uptime: number;
	source: string;
}

// Identical input, iteration count and clock boundaries. Force the complete
// object to escape only after timing. Change the sequence between rounds.
function measure(round: number, text: string, seq: number) {
	let full = JSON.parse<Reading>(text);
	let subset = JSON.parse<Reading>(text);
	let single = JSON.parse<Reading>(text).seq;
	const start = timer.getMicroseconds();
	for (let i = 0; i < 64; i++) full = JSON.parse<Reading>(text);
	const t1 = timer.getMicroseconds();
	for (let i = 0; i < 64; i++) subset = JSON.parse<Reading>(text);
	const t2 = timer.getMicroseconds();
	for (let i = 0; i < 64; i++) single = JSON.parse<Reading>(text).seq;
	const t3 = timer.getMicroseconds();
	for (let i = 0; i < 64; i++) JSON.parse<Reading>(text);
	const t4 = timer.getMicroseconds();
	if (Object.keys(full).length !== 22 || full.seq !== seq || subset.seq !== seq ||
		subset.temperature !== 22.75 || single !== seq) throw new Error('JSON projection mismatch');
	console.log('JSON_SELECT', round, t1 - start, t2 - t1, t3 - t2, t4 - t3);
	scheduler.yield();
}

for (let round = 0; round < 6; round++) {
	const seq = 718 + round;
	measure(round, '{"id":9007199254740993,"location":"L2","seq":' + seq + ',"zone":"East","online":true,"temperature":22.75,"altitude":70,"humidity":49,"rssi":-67,"battery":93,"voltage":3.75,"alarm":false,"current":12,"pressure":1003,"lux":150,"vibration":0.125,"co2":813,"quality":"good","door":false,"fan":2,"uptime":9001,"source":"sensor"}', seq);
}
