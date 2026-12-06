// SilicTS collections and control flow example. Project license not selected.
// Runs headlessly in the desktop simulator or the ESP32-S3 firmware runtime.

const readings = new Map<string, number>([
	['temperature', 23],
	['humidity', 48],
	['light', 71],
]);
const enabled = new Set(['temperature', 'humidity']);

function report(readings: Map<string, number>, enabled: Set<string>): void {
	for (const [sensor, value] of readings) {
		if (!enabled.has(sensor)) continue;
		switch (sensor) {
			case 'temperature':
				console.log('Temperature:', value, 'C');
				break;
			case 'humidity':
				console.log('Humidity:', value, '%');
				break;
			default:
				console.log('Sensor:', sensor, value);
		}
	}
}
report(readings, enabled);

// Sets remove duplicates; iteration follows insertion order.
enabled.add('light');
enabled.add('temperature');
console.log('Enabled sensors:', [...enabled].join(', '));

// Existing built-in iterators can be consumed a step at a time.
function listSensors(readings: Map<string, number>): void {
	const iterator = readings.keys();
	const first = iterator.next();
	if (!first.done) console.log('First sensor:', first.value);
	for (const sensor of iterator) console.log('Remaining sensor:', sensor);
}
listSensors(readings);

// for...in visits enumerable property names. for...of visits iterable values.
const settings = { sampleMs: 250, retries: 3 };
for (const key in settings) console.log('Setting:', key);

async function sample(readings: Map<string, number>): Promise<void> {
	const snapshots: (() => number)[] = [];
	for (const value of readings.values()) {
		snapshots.push(() => value);
		try {
			await Promise.resolve();
			console.log('Sample:', value);
		} finally {
			console.log('Sample complete');
		}
	}
	console.log('Captured values:', snapshots[0](), snapshots[1](), snapshots[2]());
}

await sample(readings);

// for-await resolves values from a supported synchronous iterable. It creates
// no thread; a labelled exit still runs finally before leaving this loop.
async function pendingReadings(): Promise<void> {
	readings: for await (const value of [Promise.resolve(-1), Promise.resolve(24), Promise.resolve(105)]) {
		try {
			if (value < 0) continue readings;
			console.log('Resolved reading:', value);
			if (value > 100) break readings;
		} finally {
			console.log('Reading handled');
		}
	}
}
await pendingReadings();
