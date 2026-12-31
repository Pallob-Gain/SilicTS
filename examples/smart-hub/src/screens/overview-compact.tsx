// SilicTS compact Smart Hub dashboard. Project license not selected.
import { View, Text, Button, Image } from '@silicts/ui';
import type { HubState } from '../types';
import { contentWidth, contentHeight, halfWidth, gap, portrait, overviewHeroHeight, overviewCardHeight } from '../layout';
import evIcon from '../../assets/ev.png';
import homeIcon from '../../assets/home.png';
import energyIcon from '../../assets/energy.png';
import climateIcon from '../../assets/climate.png';
import weatherIcon from '../../assets/weather.png';

type Props = Pick<HubState, 'page' | 'charging' | 'battery' | 'lights' | 'locked' | 'temperature' | 'eco'>;

export function OverviewCompact(props: Props) {
	return <View style={{ width: contentWidth, height: contentHeight, gap: gap }}>
		<View style={{ width: contentWidth, height: overviewHeroHeight, flexDirection: 'row', alignItems: 'center', gap: 6, padding: 4, borderRadius: 4, backgroundColor: '#30221c' }}>
			<Text style={{ width: 92, fontSize: portrait ? 32 : 22 }}>09:37</Text>
			<Image source={weatherIcon} style={{ width: portrait ? 32 : 24, height: portrait ? 32 : 24 }} />
			<View style={{ width: contentWidth - 112 - (portrait ? 32 : 24), gap: 2 }}>
				<Text style={{ fontSize: 11, color: '#e99873' }}>16° · Cloudy</Text>
				<View visible={portrait}><Text style={{ fontSize: 11, color: '#91d7ba' }}>Solar 3.4 kW</Text></View>
			</View>
		</View>
		<View style={{ width: contentWidth, height: overviewCardHeight, flexDirection: 'row', gap: gap }}>
			<View style={{ width: halfWidth, height: overviewCardHeight, padding: 4, gap: 3, borderRadius: 4, justifyContent: 'center', backgroundColor: '#47291f' }}>
				<View style={{ width: halfWidth - 8, height: 16, flexDirection: 'row', gap: 4, alignItems: 'center' }}>
					<Image source={evIcon} style={{ width: 16, height: 16 }} />
					<Text style={{ width: halfWidth - 28, fontSize: 11 }}>{props.battery.value}% · {props.charging.value ? 'Charging' : 'Ready'}</Text>
				</View>
				<Button onClick={() => props.page.value = 1} style={{ width: halfWidth - 8, height: 36, padding: 4, fontSize: 11, borderRadius: 4, backgroundColor: '#70402b' }}>{portrait ? 'Manage\ncharging →' : 'Manage charging →'}</Button>
			</View>
			<View style={{ width: halfWidth, height: overviewCardHeight, padding: 4, gap: 3, borderRadius: 4, justifyContent: 'center', backgroundColor: '#3d3026' }}>
				<View style={{ width: halfWidth - 8, height: 16, flexDirection: 'row', gap: 4, alignItems: 'center' }}>
					<Image source={homeIcon} style={{ width: 16, height: 16 }} />
					<Text style={{ width: halfWidth - 28, fontSize: 11 }}>{props.locked.value ? 'Door locked' : 'Door open'}</Text>
				</View>
				<Button onClick={() => props.page.value = 2} style={{ width: halfWidth - 8, height: 36, padding: 4, fontSize: 11, borderRadius: 4, backgroundColor: '#5d4a36' }}>Your devices →</Button>
			</View>
		</View>
		<View style={{ width: contentWidth, height: overviewCardHeight, flexDirection: 'row', gap: gap }}>
			<View style={{ width: halfWidth, height: overviewCardHeight, padding: 4, gap: 3, borderRadius: 4, justifyContent: 'center', backgroundColor: '#253c34' }}>
				<View style={{ width: halfWidth - 8, height: 16, flexDirection: 'row', gap: 4, alignItems: 'center' }}>
					<Image source={energyIcon} style={{ width: 16, height: 16 }} />
					<Text style={{ width: halfWidth - 28, fontSize: 11 }}>73% solar</Text>
				</View>
				<Button onClick={() => props.page.value = 3} style={{ width: halfWidth - 8, height: 36, padding: 4, fontSize: 11, borderRadius: 4, backgroundColor: '#365c4b' }}>Energy insights →</Button>
			</View>
			<View style={{ width: halfWidth, height: overviewCardHeight, padding: 4, gap: 3, borderRadius: 4, justifyContent: 'center', backgroundColor: '#3b2e43' }}>
				<View style={{ width: halfWidth - 8, height: 16, flexDirection: 'row', gap: 4, alignItems: 'center' }}>
					<Image source={climateIcon} style={{ width: 16, height: 16 }} />
					<Text style={{ width: halfWidth - 28, fontSize: 11 }}>{f32(props.temperature.value) / 10}° · {props.eco.value ? 'Eco' : 'Comfort'}</Text>
				</View>
				<Button onClick={() => props.page.value = 4} style={{ width: halfWidth - 8, height: 36, padding: 4, fontSize: 11, borderRadius: 4, backgroundColor: '#604568' }}>{portrait ? 'Find your\ncomfort →' : 'Find your comfort →'}</Button>
			</View>
		</View>
	</View>;
}
