// SilicTS shared input root and unwinding probe. Project license not selected.
import { timer } from '@silicts/system';

interface Item { count: number }

function choose(read: Item, selected: Item) {
	if (read.count === 0) throw new Error('retry');
	return selected;
}

function work(round: number, input: Item) {
	let result = input;
	let caught = 0;
	const start = timer.getMicroseconds();
	for (let i = 0; i < 1024; i++) {
		try {
			result = choose(input, input);
		} catch (error) {
			caught++;
			input.count = round + 1;
		}
	}
	const elapsed = timer.getMicroseconds() - start;
	// Both aliases must still see the write. A copied record fails the identity check.
	result.count++;
	const checksum = result === input ? input.count : -1;
	console.log('REF_SHARED', round, elapsed, caught, checksum);
}

for (let i = 0; i < 13; i++) work(i, { count: 0 });
console.log('REF_SHARED_DONE');
