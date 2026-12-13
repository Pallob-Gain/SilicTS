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

// Drive one schema with a full object, four absent optionals and a
// permutation of those same 18 keys. Construct the wire value per round.
function measure(round: number, scenario: string, text: string, keys: string, complete: boolean) {
	const retained = JSON.parse<Reading>(text);
	retained.seq = 0;
	let last = JSON.parse<Reading>(text);
	const start = timer.getMicroseconds();
	for (let i = 0; i < 64; i++) last = JSON.parse<Reading>(text);
	const elapsed = timer.getMicroseconds() - start;

	if (last === retained || retained.seq !== 0 || last.seq !== 718 + round ||
		last.id !== u64('9007199254740993') || last.zone !== 'East' || !last.online ||
		last.temperature !== 22.75 || last.humidity !== 49 || last.rssi !== -67 ||
		last.battery !== 93 || last.voltage !== 3.75 || last.current !== 12 ||
		last.pressure !== 1003 || last.lux !== 150 || last.vibration !== 0.125 ||
		last.co2 !== 813 || last.door || last.fan !== 2 || last.uptime !== 9001 ||
		last.source !== 'sensor' || Object.keys(last).join(',') !== keys) {
		throw new Error('Unexpected telemetry or key order in ' + scenario);
	}
	if (complete) {
		if (last.location !== 'L2' || last.altitude !== 70 || last.alarm !== false || last.quality !== 'good')
			throw new Error('Optional field changed');
	} else if (last.location !== undefined || last.altitude !== undefined ||
		last.alarm !== undefined || last.quality !== undefined) {
		throw new Error('Omitted field became visible');
	}
	console.log('MIXED_JSON', round, scenario, elapsed);
	scheduler.yield();
}

for (let round = 0; round < 4; round++) {
	const seq = 718 + round;
	measure(round, 'full',
		'{"id":9007199254740993,"location":"L2","seq":' + seq + ',"zone":"East","online":true,"temperature":22.75,"altitude":70,"humidity":49,"rssi":-67,"battery":93,"voltage":3.75,"alarm":false,"current":12,"pressure":1003,"lux":150,"vibration":0.125,"co2":813,"quality":"good","door":false,"fan":2,"uptime":9001,"source":"sensor"}',
		'id,location,seq,zone,online,temperature,altitude,humidity,rssi,battery,voltage,alarm,current,pressure,lux,vibration,co2,quality,door,fan,uptime,source', true);
	measure(round, 'partial',
		'{"id":9007199254740993,"seq":' + seq + ',"zone":"East","online":true,"temperature":22.75,"humidity":49,"rssi":-67,"battery":93,"voltage":3.75,"current":12,"pressure":1003,"lux":150,"vibration":0.125,"co2":813,"door":false,"fan":2,"uptime":9001,"source":"sensor"}',
		'id,seq,zone,online,temperature,humidity,rssi,battery,voltage,current,pressure,lux,vibration,co2,door,fan,uptime,source', false);
	measure(round, 'permuted',
		'{"source":"sensor","uptime":9001,"fan":2,"door":false,"co2":813,"vibration":0.125,"lux":150,"pressure":1003,"current":12,"voltage":3.75,"battery":93,"rssi":-67,"humidity":49,"temperature":22.75,"online":true,"zone":"East","seq":' + seq + ',"id":9007199254740993}',
		'source,uptime,fan,door,co2,vibration,lux,pressure,current,voltage,battery,rssi,humidity,temperature,online,zone,seq,id', false);
}
console.log('MIXED_JSON_DONE');
