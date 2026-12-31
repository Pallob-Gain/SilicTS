// SilicTS 240x240 round-panel controls. Project license not yet selected.
import { View, Text, Button, Slider, state } from '@silicts/ui';
import { setBrightness } from '@silicts/display';

export function App() {
	const taps = state(0);
	const brightness = state(100);
	return (
		<View style={{ width: 240, height: 240, padding: 38, gap: 5, backgroundColor: '#101820', color: '#ffffff' }}>
			<Text style={{ fontSize: 20, textAlign: 'center' }}>SilicTS</Text>
			<View style={{ width: 164, height: 8, flexDirection: 'row', gap: 4 }}>
				<View style={{ flex: 1, height: 8, backgroundColor: '#ff0000' }} />
				<View style={{ flex: 1, height: 8, backgroundColor: '#00ff00' }} />
				<View style={{ flex: 1, height: 8, backgroundColor: '#0000ff' }} />
			</View>
			<Text style={{ fontSize: 14, textAlign: 'center' }}>Touches: {taps.value}</Text>
			<View style={{ width: 164, height: 32, flexDirection: 'row', gap: 6 }}>
				<Button style={{ flex: 1, height: 32, fontSize: 14 }} onClick={() => { taps.value++; }}>Tap</Button>
				<Button style={{ flex: 1, height: 32, fontSize: 14 }} onClick={() => { taps.value = 0; }}>Reset</Button>
			</View>
			<Text style={{ fontSize: 12 }}>Brightness: {brightness.value}%</Text>
			<Slider value={brightness.value} style={{ width: 164, height: 20, color: '#36baf2', backgroundColor: '#284050' }}
				onChange={value => { setBrightness(f32(value)); brightness.value = value; }} />
			<Text style={{ fontSize: 10, textAlign: 'center' }}>240 x 240 / RGB565</Text>
		</View>
	);
}
