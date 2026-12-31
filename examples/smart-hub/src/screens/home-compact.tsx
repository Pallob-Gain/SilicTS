// SilicTS compact Smart Hub device controls. Project license not selected.
import { View, Text, Button, Image } from '@silicts/ui';
import type { HubState } from '../types';
import { Navigation } from '../components/navigation';
import { contentWidth, contentHeight, halfWidth, compactCardHeight, gap } from '../layout';
import homeIcon from '../../assets/home.png';
import energyIcon from '../../assets/energy.png';
import climateIcon from '../../assets/climate.png';

type Props = Pick<HubState, 'page' | 'lights' | 'locked' | 'music' | 'temperature' | 'eco'>;

export function HomeCompact(props: Props) {
	return <View style={{ width: contentWidth, height: contentHeight, gap: gap }}>
		<Navigation page={props.page} title="Smart Home" />
		<View style={{ width: contentWidth, height: compactCardHeight, flexDirection: 'row', gap: gap }}>
			<View style={{ width: halfWidth, height: compactCardHeight, padding: 4, gap: 4, borderRadius: 4, justifyContent: 'center', backgroundColor: '#28594b' }}>
				<View style={{ width: halfWidth - 8, height: 18, flexDirection: 'row', alignItems: 'center', gap: 4 }}>
					<Image source={climateIcon} style={{ width: 18, height: 18 }} />
					<Text style={{ width: halfWidth - 30, fontSize: 11 }}>{f32(props.temperature.value) / 10}° · {props.eco.value ? 'Eco' : 'Comfort'}</Text>
				</View>
				<Button onClick={() => props.page.value = 4} style={{ width: halfWidth - 8, height: 36, padding: 4, borderRadius: 4, fontSize: 11, backgroundColor: '#3e8169' }}>Adjust climate →</Button>
			</View>
			<View style={{ width: halfWidth, height: compactCardHeight, padding: 4, gap: 4, borderRadius: 4, justifyContent: 'center', backgroundColor: '#594323' }}>
				<View style={{ width: halfWidth - 8, height: 18, flexDirection: 'row', alignItems: 'center', gap: 4 }}>
					<Image source={energyIcon} style={{ width: 18, height: 18 }} />
					<Text style={{ width: halfWidth - 30, fontSize: 11 }}>{props.lights.value ? 'Lights on' : 'Lights off'}</Text>
				</View>
				<Button onClick={() => { props.lights.value = !props.lights.value; console.log('Lights', props.lights.value); }} style={{ width: halfWidth - 8, height: 36, padding: 4, borderRadius: 4, fontSize: 11, backgroundColor: '#8b6935' }}>{props.lights.value ? 'Turn lights off' : 'Turn lights on'}</Button>
			</View>
		</View>
		<View style={{ width: contentWidth, height: compactCardHeight, flexDirection: 'row', gap: gap }}>
			<View style={{ width: halfWidth, height: compactCardHeight, padding: 4, gap: 4, borderRadius: 4, justifyContent: 'center', backgroundColor: '#49302b' }}>
				<View style={{ width: halfWidth - 8, height: 18, flexDirection: 'row', alignItems: 'center', gap: 4 }}>
					<Image source={homeIcon} style={{ width: 18, height: 18 }} />
					<Text style={{ width: halfWidth - 30, fontSize: 11 }}>{props.locked.value ? 'Door locked' : 'Door open'}</Text>
				</View>
				<Button onClick={() => { props.locked.value = !props.locked.value; console.log('Door locked', props.locked.value); }} style={{ width: halfWidth - 8, height: 36, padding: 4, borderRadius: 4, fontSize: 11, backgroundColor: '#76473a' }}>{props.locked.value ? 'Unlock door' : 'Lock door'}</Button>
			</View>
			<View style={{ width: halfWidth, height: compactCardHeight, padding: 4, gap: 4, borderRadius: 4, justifyContent: 'center', backgroundColor: '#3b304d' }}>
				<View style={{ width: halfWidth - 8, height: 18, flexDirection: 'row', alignItems: 'center', gap: 4 }}>
					<Text style={{ width: 18, fontSize: 16 }}>♫</Text>
					<Text style={{ width: halfWidth - 30, fontSize: 11 }}>{props.music.value ? 'Playing' : 'Paused'}</Text>
				</View>
				<Button onClick={() => { props.music.value = !props.music.value; console.log('Music control', props.music.value); }} style={{ width: halfWidth - 8, height: 36, padding: 4, borderRadius: 4, fontSize: 11, backgroundColor: '#634b7e' }}>{props.music.value ? 'Pause music' : 'Play music'}</Button>
			</View>
		</View>
	</View>;
}
