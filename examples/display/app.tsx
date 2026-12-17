// SilicTS physical display and touch check. Project license not yet selected.
import { View, Text, Button, Slider, state } from '@silicts/ui';
import { setBrightness } from '@silicts/display';
import { target } from '@silicts/target';
import { display } from './display';

export function App() {
	const taps = state(0);
	const brightness = state(100);
	return (
		<View style={{ flex: 1, padding: 12, gap: 6, backgroundColor: '#101820', color: '#ffffff' }}>
			<View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, height: 26 }}>
				<Text style={{ fontSize: 22 }}>SilicTS</Text>
				<Text style={{ fontSize: 12 }}>{target.chip}</Text>
			</View>
			<View style={{ width: 296, flexDirection: 'row', gap: 8, height: 12 }}>
				<View style={{ flex: 1, height: 12, backgroundColor: '#ff0000' }} />
				<View style={{ flex: 1, height: 12, backgroundColor: '#00ff00' }} />
				<View style={{ flex: 1, height: 12, backgroundColor: '#0000ff' }} />
			</View>
			<Text style={{ fontSize: 18 }}>Touch count: {taps.value}</Text>
			<View style={{ width: 296, flexDirection: 'row', gap: 8, height: 36 }}>
				<Button style={{ flex: 1, height: 36, padding: 6, fontSize: 14 }} onClick={() => {
					taps.value++;
					console.log(`Touch count: ${taps.value}`);
				}}>Tap here</Button>
				<Button style={{ flex: 1, height: 36, padding: 6, fontSize: 14 }} onClick={() =>{
					taps.value = 0;
					console.log(`Touch Count Reset`);
				}}>Reset count</Button>
			</View>
			<Text style={{ fontSize: 14 }}>Brightness: {brightness.value}%</Text>
			<Slider value={brightness.value} style={{ width: 296, height: 24, color: '#36baf2', backgroundColor: '#284050' }}
				onChange={value => {
					setBrightness(f32(value));
					brightness.value = value;
					console.log(`Brightness set to: ${value}%`);
				}} />
			<Text style={{ fontSize: 12 }}>{display.getWidth()} x {display.getHeight()} / RGB565 / {display.getRotation()} deg</Text>
		</View>
	);
}
