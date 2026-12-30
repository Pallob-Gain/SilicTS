// SilicTS synchronous native callbacks. Project license not selected.
import { twice, visitSamples } from '@silicts-libs/native-callback';

// No captures. C++ feeds the first result (13) back into the same function.
const result = twice(10, (value: i32): i32 => value + 3);
console.log('Result:', result);

function sumSamples(): i32 {
	// C++ sees an ordinary function pointer. SilicTS keeps this local alive.
	let total: i32 = 0;
	visitSamples((sample: i32): void => {
		total += sample;
	});
	return total;
}

console.log('Sample total:', sumSamples());
