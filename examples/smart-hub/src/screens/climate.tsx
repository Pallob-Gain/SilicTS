// SilicTS original Smart Hub showcase, inspired by LVGL's Smart Hub demo.
// No LVGL source or artwork is included. Project license not yet selected.
import { View, Text, Button, Image, Progress } from '@silicts/ui';
import type { HubState } from '../types';
import { wide, contentWidth, contentHeight } from '../layout';
import { ClimateCompact } from './climate-compact';
import climateIcon from '../../assets/climate.png';

type Props = Pick<HubState, 'page' | 'temperature' | 'eco'>;

function ClimateWide(props: Props) {
	return (
		<View style={{ width: contentWidth, height: contentHeight, gap: 12 }}>
			<View style={{ width: 760, height: 42, flexDirection: 'row', alignItems: 'center', gap: 16 }}>
				<Button onClick={() => props.page.value = 0} style={{ width: 100, height: 32, fontSize: 12, borderRadius: 9, backgroundColor: '#342720' }}>← Overview</Button>
				<Text style={{ fontSize: 28 }}>Make yourself comfortable</Text>
			</View>
			<View style={{ width: 760, flexDirection: 'row', gap: 14 }}>
				<View style={{ width: 430, height: 296, padding: 22, borderRadius: 18, gap: 12, alignItems: 'center', backgroundColor: '#344c40' }}>
					<Text style={{ fontSize: 12, color: '#b5d0bf' }}>LIVING ROOM · TARGET TEMPERATURE</Text>
					<View style={{ flexDirection: 'row', alignItems: 'center', gap: 22 }}>
						<Button onClick={() => { if (props.temperature.value > 180) props.temperature.value -= 5; }} style={{ width: 48, height: 48, fontSize: 25, borderRadius: 24, backgroundColor: '#4e715b' }}>−</Button>
						<Text style={{ width: 190, height: 90, fontSize: 64, textAlign: 'center' }}>{f32(props.temperature.value) / 10}°</Text>
						<Button onClick={() => { if (props.temperature.value < 280) props.temperature.value += 5; }} style={{ width: 48, height: 48, fontSize: 25, borderRadius: 24, backgroundColor: '#4e715b' }}>+</Button>
					</View>
					<Progress value={f32(props.temperature.value - 180)} style={{ width: 342, height: 10, color: '#bbde9b', backgroundColor: '#526b58' }} />
					<Text style={{ fontSize: 12, color: '#b5d0bf' }}>18°                         COMFORT RANGE                         28°</Text>
					<Text style={{ fontSize: 15 }}>{props.eco.value ? 'Gentle warmth. Thoughtful energy use.' : 'Your comfort comes first.'}</Text>
					<Text style={{ fontSize: 11, color: '#b5d0bf' }}>Adjusts in 0.5° steps</Text>
				</View>
				<View style={{ width: 316, height: 296, padding: 20, borderRadius: 18, gap: 14, backgroundColor: '#342a3e' }}>
					<Image source={climateIcon} style={{ width: 42, height: 42 }} />
					<Text style={{ fontSize: 23 }}>{props.eco.value ? 'Eco mode enabled' : 'Comfort mode enabled'}</Text>
					<Text style={{ fontSize: 12, color: '#c8b6d0' }}>Make the room feel right for you.</Text>
					<Text style={{ fontSize: 12, color: '#c8b6d0' }}>Outside: 16° · Humidity: 42%</Text>
					<Button onClick={() => { props.eco.value = !props.eco.value; console.log('Eco mode', props.eco.value); }} style={{ width: 276, height: 38, fontSize: 13, fontWeight: 'bold', borderRadius: 11, backgroundColor: '#684f80' }}>{props.eco.value ? 'Switch to comfort mode' : 'Switch to eco mode'}</Button>
				</View>
			</View>
		</View>
	);
}

export function Climate(props: Props) {
	return <View visible={props.page.value === 4} style={{ width: contentWidth, height: contentHeight }}>
		<View visible={wide} style={{ width: contentWidth, height: contentHeight }}>
			<ClimateWide page={props.page} temperature={props.temperature} eco={props.eco} />
		</View>
		<View visible={!wide} style={{ width: contentWidth, height: contentHeight }}>
			<ClimateCompact page={props.page} temperature={props.temperature} eco={props.eco} />
		</View>
	</View>;
}
