// SilicTS Studio Light. MIT licensed. Use as src/app.tsx in the Touch Counter template.
// silicts new studio-light --target uvm-esp32s3-reference --template touch-counter
import { adc, pwm } from '@silicts/hardware';
import { target } from '@silicts/target';
import { Button, Progress, Text, View, state } from '@silicts/ui';

const warmKnob = adc.open({ pin: target.pins.GPIO1, attenuationDb: 12 });
const coolKnob = adc.open({ pin: target.pins.GPIO2, attenuationDb: 12 });
const warmLed = pwm.open({ pin: target.pins.GPIO6, channel: 0, frequencyHz: 1000, resolutionBits: 10, initialDuty: 0 });
const coolLed = pwm.open({ pin: target.pins.GPIO7, channel: 1, frequencyHz: 1000, resolutionBits: 10, initialDuty: 0 });

const on = state(true);
const warm = state<u8>(0);
const cool = state<u8>(0);

function percent(raw: u16): u8 {
	return u8((i32(raw) * 100 + 2047) / 4095);
}

// Each virtual knob supplies a 12-bit sample. Only write outputs when a level changes.
function updateLight(): void {
	const a = on.value ? percent(warmKnob.read()) : u8(0);
	const b = on.value ? percent(coolKnob.read()) : u8(0);
	if (warm.value === a && cool.value === b) return;
	warm.value = a;
	cool.value = b;
	warmLed.setDuty(f32(a) / 100);
	coolLed.setDuty(f32(b) / 100);
	console.log(`Warm GPIO6  ${a}%    Cool GPIO7  ${b}%`);
}

console.log('Studio light ready. Adjust GPIO1 and GPIO2 in Peripherals.');
setInterval(updateLight, 100);

export function App() {
	return (
		<View style={{ flex: 1, padding: 14, gap: 12, backgroundColor: '#101723', color: '#f1f6ff' }}>
			<View style={{ flexDirection: 'row', alignItems: 'center', height: 28, gap: 6 }}>
				<Text style={{ width: 240, fontSize: 21, fontWeight: 'bold' }}>Studio light</Text>
				<View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: on.value ? '#aff2b2' : '#758394' }} />
				<Text style={{ fontSize: 14 }}>{on.value ? 'On' : 'Off'}</Text>
			</View>
			<View style={{ flexDirection: 'row', height: 116, gap: 10 }}>
				<View style={{ width: 141, height: 116, alignItems: 'center', justifyContent: 'center', gap: 9,
					borderRadius: 14, backgroundColor: '#332a27' }}>
					<Progress variant="ring" value={warm.value}
						style={{ width: 62, height: 62, color: '#ffbd70', backgroundColor: '#58443b' }} />
					<Text style={{ color: '#ffce95', fontSize: 16, fontWeight: 'bold' }}>Warm white</Text>
				</View>
				<View style={{ width: 141, height: 116, alignItems: 'center', justifyContent: 'center', gap: 9,
					borderRadius: 14, backgroundColor: '#192e46' }}>
					<Progress variant="ring" value={cool.value}
						style={{ width: 62, height: 62, color: '#75ceff', backgroundColor: '#2c4969' }} />
					<Text style={{ color: '#a3dbff', fontSize: 16, fontWeight: 'bold' }}>Cool white</Text>
				</View>
			</View>
			<Button style={{ width: 292, height: 44, borderRadius: 12, fontSize: 16, fontWeight: 'bold',
				backgroundColor: '#bfe9b1', color: '#183326' }} onClick={() => {
				on.value = !on.value;
				updateLight();
			}}>{on.value ? 'Turn off' : 'Turn on'}</Button>
		</View>
	);
}
