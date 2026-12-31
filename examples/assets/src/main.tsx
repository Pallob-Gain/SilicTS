// SilicTS embedded PNG image/icon example. Project license not yet selected.
import { createDisplay } from '@silicts/display';
import { createTouch } from '@silicts/touch';
import { View, Text, Image, Button, state, render } from '@silicts/ui';
import chip from '../assets/chip.png';
import landscape from '../assets/landscape.png';

const touch = createTouch({});
const display = createDisplay({ width: 320, height: 240, touch });

function AssetDemo() {
	const count = state(0);
	return (
		<View style={{ flex: 1, padding: 16, gap: 10, backgroundColor: '#101820', color: '#eaf2f7' }}>
			<View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
				<Image source={chip} style={{ width: 40 }} />
				<Text style={{ fontSize: 24 }}>Embedded images</Text>
			</View>
			<View style={{ flexDirection: 'row', gap: 12 }}>
				<Image source={landscape} fit="contain" style={{ width: 80, height: 64, backgroundColor: '#243342' }} />
				<Image source={landscape} fit="cover" style={{ width: 80, height: 64 }} />
				<Image source={landscape} fit="stretch" style={{ width: 80, height: 64 }} />
			</View>
			<Text>Contain · Cover · Stretch</Text>
			<Button onClick={() => count.value++}>Clicks: {count.value}</Button>
		</View>
	);
}

console.log('Images loaded from the compiled package');
render(AssetDemo, { display });
