// SilicTS original Smart Hub showcase, inspired by LVGL's Smart Hub demo.
// No LVGL source or artwork is included. Project license not yet selected.
import { View, Text, Button, Image } from '@silicts/ui';
import type { HubState } from '../types';
import { wide, contentWidth, contentHeight } from '../layout';
import { HomeCompact } from './home-compact';
import homeIcon from '../../assets/home.png';
import energyIcon from '../../assets/energy.png';
import climateIcon from '../../assets/climate.png';

type Props = Pick<HubState, 'page' | 'lights' | 'locked' | 'music' | 'temperature' | 'eco'>;

function HomeWide(props: Props) {
	return (
		<View style={{ width: contentWidth, height: contentHeight, gap: 12 }}>
			<View style={{ width: 760, height: 42, flexDirection: 'row', alignItems: 'center', gap: 16 }}>
				<Button onClick={() => props.page.value = 0} style={{ width: 100, height: 32, fontSize: 12, borderRadius: 9, backgroundColor: '#342720' }}>← Overview</Button>
				<Text style={{ fontSize: 28 }}>Your home, connected</Text>
			</View>
			<View style={{ width: 760, flexDirection: 'row', gap: 12 }}>
				<View style={{ width: 181, height: 280, padding: 16, borderRadius: 16, gap: 13, backgroundColor: '#28594b' }}>
					<Image source={climateIcon} style={{ width: 36, height: 36 }} />
					<Text style={{ fontSize: 16, fontWeight: 'bold' }}>Living room</Text>
					<Text style={{ fontSize: 38 }}>{f32(props.temperature.value) / 10}°</Text>
					<Text style={{ fontSize: 12, color: '#acd8c7' }}>{props.eco.value ? 'Eco heating is active' : 'Comfort mode is active'}</Text>
					<Text style={{ fontSize: 12, color: '#acd8c7' }}>16° outdoors</Text>
					<Button onClick={() => props.page.value = 4} style={{ width: 149, height: 34, fontSize: 12, borderRadius: 9, backgroundColor: '#3e8169' }}>Adjust climate →</Button>
				</View>
				<View style={{ width: 181, height: 280, padding: 16, borderRadius: 16, gap: 13, backgroundColor: '#594323' }}>
					<Image source={energyIcon} style={{ width: 36, height: 36 }} />
					<Text style={{ fontSize: 16, fontWeight: 'bold' }}>Ambient lights</Text>
					<Text style={{ fontSize: 38 }}>{props.lights.value ? 'On' : 'Off'}</Text>
					<Text style={{ fontSize: 12, color: '#decca6' }}>A warmer welcome</Text>
					<Text style={{ fontSize: 12, color: '#decca6' }}>{props.lights.value ? '3 rooms illuminated' : 'All rooms switched off'}</Text>
					<Button onClick={() => { props.lights.value = !props.lights.value; console.log('Lights', props.lights.value); }} style={{ width: 149, height: 34, fontSize: 12, borderRadius: 9, backgroundColor: '#8b6935' }}>{props.lights.value ? 'Turn lights off' : 'Turn lights on'}</Button>
				</View>
				<View style={{ width: 181, height: 280, padding: 16, borderRadius: 16, gap: 13, backgroundColor: '#49302b' }}>
					<Image source={homeIcon} style={{ width: 36, height: 36 }} />
					<Text style={{ fontSize: 16, fontWeight: 'bold' }}>Front door</Text>
					<Text style={{ fontSize: 29 }}>{props.locked.value ? 'Locked' : 'Unlocked'}</Text>
					<Text style={{ fontSize: 12, color: '#d8b4a6' }}>A little peace of mind</Text>
					<Text style={{ fontSize: 12, color: '#d8b4a6' }}>{props.locked.value ? 'Your home is secure' : 'Ready to welcome you'}</Text>
					<Button onClick={() => { props.locked.value = !props.locked.value; console.log('Door locked', props.locked.value); }} style={{ width: 149, height: 34, fontSize: 12, borderRadius: 9, backgroundColor: '#76473a' }}>{props.locked.value ? 'Unlock door' : 'Lock door'}</Button>
				</View>
				<View style={{ width: 181, height: 280, padding: 16, borderRadius: 16, gap: 13, backgroundColor: '#3b304d' }}>
					<Text style={{ fontSize: 32, color: '#e4ccf4' }}>♫</Text>
					<Text style={{ fontSize: 16, fontWeight: 'bold' }}>Evening radio</Text>
					<Text style={{ fontSize: 28 }}>{props.music.value ? 'Playing' : 'Paused'}</Text>
					<Text style={{ fontSize: 12, color: '#c9b6dc' }}>Slow mornings</Text>
					<Text style={{ fontSize: 12, color: '#c9b6dc' }}>Simulated music control</Text>
					<Button onClick={() => { props.music.value = !props.music.value; console.log('Music control', props.music.value); }} style={{ width: 149, height: 34, fontSize: 12, borderRadius: 9, backgroundColor: '#634b7e' }}>{props.music.value ? 'Pause music' : 'Play music'}</Button>
				</View>
			</View>
		</View>
	);
}

export function Home(props: Props) {
	return <View visible={props.page.value === 2} style={{ width: contentWidth, height: contentHeight }}>
		<View visible={wide} style={{ width: contentWidth, height: contentHeight }}>
			<HomeWide page={props.page} lights={props.lights} locked={props.locked} music={props.music} temperature={props.temperature} eco={props.eco} />
		</View>
		<View visible={!wide} style={{ width: contentWidth, height: contentHeight }}>
			<HomeCompact page={props.page} lights={props.lights} locked={props.locked} music={props.music} temperature={props.temperature} eco={props.eco} />
		</View>
	</View>;
}
