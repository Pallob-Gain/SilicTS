// SilicTS compact Smart Hub charger. Project license not selected.
import { View, Text, Button, Progress } from '@silicts/ui';
import type { HubState } from '../types';
import { Navigation } from '../components/navigation';
import { contentWidth, contentHeight, bodyHeight, gap, portrait, halfWidth } from '../layout';

type Props = Pick<HubState, 'page' | 'charging' | 'battery' | 'sessionMinutes' | 'deliveredWh'>;

export function ChargingCompact(props: Props) {
	return <View style={{ width: contentWidth, height: contentHeight, gap: gap }}>
		<Navigation page={props.page} title="EV charging" />
		<View style={{ width: contentWidth, height: bodyHeight, padding: 8, borderRadius: 8, gap: 6, justifyContent: 'center', backgroundColor: '#49305e' }}>
			<View style={{ width: contentWidth - 16, height: portrait ? 64 : 48, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
				<Progress value={f32(props.battery.value)} variant="ring" style={{ width: portrait ? 64 : 48, height: portrait ? 64 : 48, color: '#f0d5ff', backgroundColor: '#8c62ad' }} />
				<View style={{ width: contentWidth - 24 - (portrait ? 64 : 48), gap: 4 }}>
					<Text style={{ fontSize: 14, fontWeight: 'bold' }}>{props.charging.value ? 'Charging' : props.battery.value === 100 ? 'Fully charged' : 'Ready to charge'}</Text>
					<Text style={{ fontSize: 12, color: '#ddc4ed' }}>{props.battery.value * 4} km range</Text>
				</View>
			</View>
			<View style={{ width: contentWidth - 16, height: 18, flexDirection: 'row', gap: 6 }}>
				<Text style={{ width: halfWidth - 8, fontSize: 12 }}>{f32(props.deliveredWh.value) / 1000} kWh</Text>
				<Text style={{ width: halfWidth - 8, fontSize: 12 }}>{props.sessionMinutes.value} min</Text>
			</View>
			<View style={{ width: contentWidth - 16, height: 36, flexDirection: 'row', gap: 6 }}>
				<Button onClick={() => {
					if (props.battery.value < 100) props.charging.value = !props.charging.value;
					console.log(props.charging.value ? 'Charging started' : 'Charging paused or complete');
				}} style={{ width: halfWidth - 8, height: 36, padding: 4, borderRadius: 4, fontSize: 11, backgroundColor: '#eedbff', color: '#4e3167' }}>{props.charging.value ? 'Pause charging' : props.battery.value === 100 ? 'Fully charged' : 'Start charging'}</Button>
				<Button onClick={() => {
					if (props.charging.value && props.battery.value < 100) {
						props.battery.value += 5;
						if (props.battery.value >= 100) { props.battery.value = 100; props.charging.value = false; }
						props.deliveredWh.value += 1800;
						props.sessionMinutes.value += 15;
						console.log('Advanced charging by 15 simulated minutes');
					} else { console.log('Start charging before advancing the demo'); }
				}} style={{ width: halfWidth - 8, height: 36, padding: 4, borderRadius: 4, fontSize: 11, backgroundColor: '#654354' }}>{portrait ? 'Advance 15\nmin →' : 'Advance 15 min →'}</Button>
			</View>
			<View visible={portrait}><Text style={{ fontSize: 11, color: '#ddc4ed' }}>Home charger · 7.2 kW</Text></View>
		</View>
	</View>;
}
