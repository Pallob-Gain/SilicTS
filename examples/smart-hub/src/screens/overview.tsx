// SilicTS original Smart Hub showcase, inspired by LVGL's Smart Hub demo.
// No LVGL source or artwork is included. Project license not yet selected.
import { View, Text, Button, Image } from '@silicts/ui';
import type { HubState } from '../types';
import { wide, contentWidth, contentHeight } from '../layout';
import { OverviewCompact } from './overview-compact';
import evIcon from '../../assets/ev.png';
import homeIcon from '../../assets/home.png';
import energyIcon from '../../assets/energy.png';
import climateIcon from '../../assets/climate.png';
import weatherIcon from '../../assets/weather.png';

type Props = Pick<HubState, 'page' | 'charging' | 'battery' | 'lights' | 'locked' | 'temperature' | 'eco'>;

function OverviewWide(props: Props) {
	return (
		<View style={{ width: contentWidth, height: contentHeight, gap: 14 }}>
			<View style={{ width: 760, height: 164, flexDirection: 'row', alignItems: 'center', gap: 24, padding: 20, borderRadius: 18, backgroundColor: '#30221c' }}>
				<View style={{ width: 344, gap: 5 }}>
					<Text style={{ fontSize: 12, color: '#d1b7a6' }}>A LITTLE MORE COMFORT. A LITTLE LESS ENERGY.</Text>
					<Text style={{ fontSize: 58 }}>09:37</Text>
					<Text style={{ fontSize: 15, color: '#e99873' }}>Good morning. Your home is in balance.</Text>
				</View>
				<Image source={weatherIcon} style={{ width: 72, height: 72 }} />
				<View style={{ width: 106, gap: 3 }}>
					<Text style={{ fontSize: 44 }}>16°</Text>
					<Text style={{ fontSize: 12, color: '#c9b3a5' }}>Partly cloudy</Text>
					<Text style={{ fontSize: 11, color: '#9b8576' }}>H: 19°   L: 10°</Text>
				</View>
				<View style={{ width: 126, gap: 7 }}>
					<Text style={{ fontSize: 11, color: '#c9b3a5' }}>SOLAR NOW</Text>
					<Text style={{ fontSize: 27, color: '#91d7ba' }}>3.4 kW</Text>
					<Text style={{ fontSize: 11, color: '#c9b3a5' }}>Powering your day</Text>
				</View>
			</View>
			<View style={{ width: 760, flexDirection: 'row', gap: 12 }}>
				<View style={{ width: 181, height: 172, padding: 14, gap: 7, borderRadius: 14, backgroundColor: '#47291f' }}>
					<Image source={evIcon} style={{ width: 32, height: 32 }} />
					<Text style={{ fontSize: 18, fontWeight: 'bold' }}>EV charging</Text>
					<Text style={{ fontSize: 12, color: '#dcb6a0' }}>{props.battery.value}% · {props.charging.value ? 'Charging' : 'Ready to plug in'}</Text>
					<Button onClick={() => props.page.value = 1} style={{ width: 153, height: 33, fontSize: 12, padding: 5, borderRadius: 9, backgroundColor: '#70402b', color: '#fff5eb' }}>Manage charging →</Button>
				</View>
				<View style={{ width: 181, height: 172, padding: 14, gap: 7, borderRadius: 14, backgroundColor: '#3d3026' }}>
					<Image source={homeIcon} style={{ width: 32, height: 32 }} />
					<Text style={{ fontSize: 18, fontWeight: 'bold' }}>Smart home</Text>
					<Text style={{ fontSize: 12, color: '#cfc1ae' }}>{props.locked.value ? 'Door locked' : 'Door unlocked'} · {props.lights.value ? 'Lights on' : 'Lights off'}</Text>
					<Button onClick={() => props.page.value = 2} style={{ width: 153, height: 33, fontSize: 12, padding: 5, borderRadius: 9, backgroundColor: '#5d4a36', color: '#fff5eb' }}>Your devices →</Button>
				</View>
				<View style={{ width: 181, height: 172, padding: 14, gap: 7, borderRadius: 14, backgroundColor: '#253c34' }}>
					<Image source={energyIcon} style={{ width: 32, height: 32 }} />
					<Text style={{ fontSize: 18, fontWeight: 'bold' }}>Smart meter</Text>
					<Text style={{ fontSize: 12, color: '#a7c9b9' }}>73% self-powered today</Text>
					<Button onClick={() => props.page.value = 3} style={{ width: 153, height: 33, fontSize: 12, padding: 5, borderRadius: 9, backgroundColor: '#365c4b', color: '#fff5eb' }}>Energy insights →</Button>
				</View>
				<View style={{ width: 181, height: 172, padding: 14, gap: 7, borderRadius: 14, backgroundColor: '#3b2e43' }}>
					<Image source={climateIcon} style={{ width: 32, height: 32 }} />
					<Text style={{ fontSize: 18, fontWeight: 'bold' }}>Climate</Text>
					<Text style={{ fontSize: 12, color: '#c8b6d0' }}>{f32(props.temperature.value) / 10}° inside · {props.eco.value ? 'Eco mode' : 'Comfort mode'}</Text>
					<Button onClick={() => props.page.value = 4} style={{ width: 153, height: 33, fontSize: 12, padding: 5, borderRadius: 9, backgroundColor: '#604568', color: '#fff5eb' }}>Find your comfort →</Button>
				</View>
			</View>
		</View>
	);
}

export function Overview(props: Props) {
	return <View visible={props.page.value === 0} style={{ width: contentWidth, height: contentHeight }}>
		<View visible={wide} style={{ width: contentWidth, height: contentHeight }}>
			<OverviewWide page={props.page} charging={props.charging} battery={props.battery} lights={props.lights} locked={props.locked} temperature={props.temperature} eco={props.eco} />
		</View>
		<View visible={!wide} style={{ width: contentWidth, height: contentHeight }}>
			<OverviewCompact page={props.page} charging={props.charging} battery={props.battery} lights={props.lights} locked={props.locked} temperature={props.temperature} eco={props.eco} />
		</View>
	</View>;
}
