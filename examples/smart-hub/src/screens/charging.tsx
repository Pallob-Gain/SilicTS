// SilicTS original Smart Hub showcase, inspired by LVGL's Smart Hub demo.
// No LVGL source or artwork is included. Project license not yet selected.
import { View, Text, Button, Image, Progress } from '@silicts/ui';
import type { HubState } from '../types';
import { wide, contentWidth, contentHeight } from '../layout';
import { ChargingCompact } from './charging-compact';
import evIcon from '../../assets/ev.png';

type Props = Pick<HubState, 'page' | 'charging' | 'battery' | 'sessionMinutes' | 'deliveredWh'>;

function ChargingWide(props: Props) {
	return (
		<View style={{ width: contentWidth, height: contentHeight, gap: 12 }}>
			<View style={{ width: 760, height: 42, flexDirection: 'row', alignItems: 'center', gap: 16 }}>
				<Button onClick={() => props.page.value = 0} style={{ width: 100, height: 32, fontSize: 12, borderRadius: 9, backgroundColor: '#342720' }}>← Overview</Button>
				<Text style={{ fontSize: 28 }}>EV charging</Text>
				<Text style={{ fontSize: 12, color: '#baa99d' }}>A full battery. A lighter footprint.</Text>
			</View>
			<View style={{ width: 760, flexDirection: 'row', gap: 14 }}>
				<View style={{ width: 220, height: 296, padding: 18, borderRadius: 16, gap: 10, backgroundColor: '#30221c' }}>
					<Text style={{ fontSize: 11, color: '#d2b6a2' }}>YOUR ELECTRIC DRIVE</Text>
					<Image source={evIcon} style={{ width: 48, height: 48 }} />
					<Text style={{ fontSize: 34 }}>{props.battery.value * 4} km</Text>
					<Text style={{ fontSize: 12, color: '#baa99d' }}>Estimated range</Text>
					<Text style={{ fontSize: 24, color: '#91d7ba' }}>$244 saved</Text>
					<Text style={{ fontSize: 12, color: '#baa99d' }}>Compared with fuel this month</Text>
					<Text style={{ fontSize: 12, color: '#d2b6a2' }}>Home charger · 7.2 kW</Text>
				</View>
				<View style={{ width: 306, height: 296, padding: 16, borderRadius: 16, gap: 10, alignItems: 'center', backgroundColor: '#68438b' }}>
					<Text style={{ fontSize: 14, fontWeight: 'bold' }}>{props.charging.value ? 'Charging your next adventure' : props.battery.value === 100 ? 'Ready for the road' : 'Ready when you are'}</Text>
					<Progress value={f32(props.battery.value)} variant="ring" style={{ width: 138, height: 138, color: '#f0d5ff', backgroundColor: '#8c62ad' }} />
					<Button onClick={() => {
						if (props.battery.value < 100) props.charging.value = !props.charging.value;
						console.log(props.charging.value ? 'Charging started' : 'Charging paused or complete');
					}} style={{ width: 250, height: 35, fontSize: 13, fontWeight: 'bold', borderRadius: 10, backgroundColor: '#eedbff', color: '#4e3167' }}>{props.charging.value ? 'Pause charging' : props.battery.value === 100 ? 'Fully charged' : 'Start charging'}</Button>
					<Text style={{ fontSize: 11, color: '#ddc4ed' }}>Battery state is retained between screens</Text>
				</View>
				<View style={{ width: 206, height: 296, padding: 16, borderRadius: 16, gap: 10, backgroundColor: '#34262c' }}>
					<Text style={{ fontSize: 11, color: '#d4b6c6' }}>THIS SESSION</Text>
					<Text style={{ fontSize: 28 }}>{f32(props.deliveredWh.value) / 1000} kWh</Text>
					<Text style={{ fontSize: 12, color: '#baa99d' }}>Energy delivered</Text>
					<Text style={{ fontSize: 25 }}>{props.sessionMinutes.value} min</Text>
					<Text style={{ fontSize: 12, color: '#baa99d' }}>Simulated charging time</Text>
					<Button onClick={() => {
						if (props.charging.value && props.battery.value < 100) {
							props.battery.value = props.battery.value + 5;
							if (props.battery.value >= 100) { props.battery.value = 100; props.charging.value = false; }
							props.deliveredWh.value += 1800;
							props.sessionMinutes.value += 15;
							console.log('Advanced charging by 15 simulated minutes');
						} else { console.log('Start charging before advancing the demo'); }
					}} style={{ width: 174, height: 35, fontSize: 12, borderRadius: 10, backgroundColor: '#654354' }}>Advance 15 min →</Button>
					<Text style={{ fontSize: 11, color: '#d4b6c6' }}>You control the demo clock</Text>
				</View>
			</View>
		</View>
	);
}

export function Charging(props: Props) {
	return <View visible={props.page.value === 1} style={{ width: contentWidth, height: contentHeight }}>
		<View visible={wide} style={{ width: contentWidth, height: contentHeight }}>
			<ChargingWide page={props.page} charging={props.charging} battery={props.battery} sessionMinutes={props.sessionMinutes} deliveredWh={props.deliveredWh} />
		</View>
		<View visible={!wide} style={{ width: contentWidth, height: contentHeight }}>
			<ChargingCompact page={props.page} charging={props.charging} battery={props.battery} sessionMinutes={props.sessionMinutes} deliveredWh={props.deliveredWh} />
		</View>
	</View>;
}
