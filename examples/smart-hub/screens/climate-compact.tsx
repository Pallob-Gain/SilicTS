// SilicTS compact Smart Hub climate controls. Project license not selected.
import { View, Text, Button, Progress } from '@silicts/ui';
import type { HubState } from '../types';
import { Navigation } from '../components/navigation';
import { contentWidth, contentHeight, bodyHeight, gap, portrait } from '../layout';

type Props = Pick<HubState, 'page' | 'temperature' | 'eco'>;

export function ClimateCompact(props: Props) {
	return <View style={{ width: contentWidth, height: contentHeight, gap: gap }}>
		<Navigation page={props.page} title="Climate" />
		<View style={{ width: contentWidth, height: bodyHeight, padding: 6, borderRadius: 6, gap: 6, justifyContent: 'center', backgroundColor: '#344c40' }}>
			<Text style={{ width: contentWidth - 12, height: 14, fontSize: 11, color: '#b5d0bf' }}>Living room · target 18–28°C</Text>
			<View style={{ width: contentWidth - 12, height: 52, flexDirection: 'row', alignItems: 'center', gap: 6 }}>
				<Button onClick={() => { if (props.temperature.value > 180) props.temperature.value -= 5; }} style={{ width: 44, height: 44, padding: 4, fontSize: 24, borderRadius: 8, backgroundColor: '#4e715b' }}>−</Button>
				<Text style={{ width: contentWidth - 112, fontSize: portrait ? 36 : 32, textAlign: 'center' }}>{f32(props.temperature.value) / 10}°</Text>
				<Button onClick={() => { if (props.temperature.value < 280) props.temperature.value += 5; }} style={{ width: 44, height: 44, padding: 4, fontSize: 24, borderRadius: 8, backgroundColor: '#4e715b' }}>+</Button>
			</View>
			<Progress value={f32(props.temperature.value - 180)} style={{ width: contentWidth - 12, height: 6, color: '#bbde9b', backgroundColor: '#526b58' }} />
			<Button onClick={() => { props.eco.value = !props.eco.value; console.log('Eco mode', props.eco.value); }} style={{ width: contentWidth - 12, height: 32, padding: 4, borderRadius: 4, fontSize: 12, backgroundColor: '#684f80' }}>{props.eco.value ? 'Switch to comfort mode' : 'Switch to eco mode'}</Button>
			<View visible={portrait}><Text style={{ fontSize: 11, color: '#b5d0bf' }}>Outside 16° · Humidity 42%</Text></View>
		</View>
	</View>;
}
