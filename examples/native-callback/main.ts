// SilicTS synchronous native callbacks. Project license not selected.
import { twice, visitSamples } from '@silicts-libs/native-callback';

function demo(step: i32): void {
	// C++ uses the first callback result as the input to the second call.
	const result = twice(10, (value: i32): i32 => {
		console.log('Transform input:', value);
		return value + step;
	});
	console.log('Result:', result);

	// A void callback can update a local variable captured from TypeScript.
	let total: i32 = 0;
	visitSamples((sample: i32): void => {
		total += sample;
	});
	console.log('Sample total:', total);
}

demo(3);
