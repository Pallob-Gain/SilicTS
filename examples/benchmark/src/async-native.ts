// SilicTS offline native completion diagnostic. Project license not selected.
import { info } from '@silicts/net';
import { timer } from '@silicts/system';

// One local interface snapshot per request. No Wi-Fi start, DNS, sockets or
// credentials. The first request includes worker and network stack startup.
// The gap between requests and all checks and logging are outside the timer.
let round = 0;
async function sample(): Promise<void> {
	round++;
	const start = timer.getMicroseconds();
	const snapshot = await info();
	const elapsed = timer.getMicroseconds() - start;
	if (snapshot.connected) throw new Error('Expected an offline interface');
	console.log('BENCH ' + round + ' async-native-rt-us ' + elapsed);
	if (round < 27) setTimeout(sample, 60);
}

await sample();
