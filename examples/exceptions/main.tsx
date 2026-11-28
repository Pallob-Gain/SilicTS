// SilicTS exception handling example. Project license not yet selected.
import { state } from '@silicts/core';
import { createDisplay } from '@silicts/display';
import { View, Text, Button, render } from '@silicts/ui';

const display = createDisplay({ driver: 'virtual', width: 320, height: 240 });

function ExceptionDemo() {
	const status = state('Ready');
	return (
		<View style={{ flex: 1, padding: 16, gap: 8, backgroundColor: '#101820', color: '#eaf2f7' }}>
			<Text style={{ fontSize: 24 }}>Error handling</Text>
			<Text>{status.value}</Text>
			<Button onClick={() => {
				try {
					throw new Error('A recoverable problem');
				} catch (error) {
					console.error(error);
					if (error instanceof Error) {
						status.value = error.message;
					}
				} finally {
					console.log('Caught-error cleanup complete');
				}
			}}>Catch an error</Button>
			<Button onClick={() => {
				try {
					console.log('About to throw an uncaught error');
					throw new Error('An uncaught problem');
				} finally {
					console.log('Uncaught-error cleanup complete');
				}
			}}>Throw uncaught error</Button>
		</View>
	);
}

console.log('Error handling demo ready');
render(ExceptionDemo, { display });
