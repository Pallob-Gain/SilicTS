// SilicTS cooperative computation and watchdog handover. Project license not selected.
import { scheduler, watchdog } from '@silicts/system';

const wdt = watchdog.start({ timeoutMs: 2000 });
let sum = 0;
for (let i = 0; i < 1000000; i++) {
	sum += i;
	if (i % 10000 === 0) {
		scheduler.yield();
		wdt.feed();
	}
}
wdt.stop();
console.log('Sum:', sum);
console.log('Application watchdog stopped');
