// SilicTS executable SDK and local module example. Project license not yet selected.
import { gpio } from '@silicts/hardware';
import { createDisplay } from '@silicts/display';
import { createTouch } from '@silicts/touch';
import { View, Text, Button, render, state } from '@silicts/ui';
import { label, toggleAndRead } from './logic';

const led = gpio.output({ pin: 7, initial: false });
const touch = createTouch({});
const display = createDisplay({ width: 320, height: 240, touch });
const changes = state(0);
const high = state(false);

function ModulesDemo() {
	return (
		<View style={{ flex: 1, padding: 16, gap: 12, backgroundColor: '#101820', color: '#eaf2f7' }}>
			<Text style={{ fontSize: 24 }}>GPIO7: {high.value ? 'HIGH' : 'LOW'}</Text>
			<Text>{label(changes.value)}</Text>
			<Button onClick={() => {
				high.value = toggleAndRead(led);
				changes.value++;
				console.log('GPIO7:', high.value, label(changes.value));
			}}>Toggle LED</Button>
		</View>
	);
}

console.log('Local helpers and SDK toggle execute as bytecode in the VM.');
render(ModulesDemo, { display });
