// SilicTS compact Smart Hub energy dashboard. Project license not selected.
import { View, Text, Button, Image } from '@silicts/ui';
import type { HubState } from '../types';
import { Navigation } from '../components/navigation';
import { contentWidth, contentHeight, chartHeight, gap, halfWidth } from '../layout';
import todayChart from '../../assets/today.png';
import weekChart from '../../assets/week.png';

type Props = Pick<HubState, 'page' | 'period'>;

export function MeterCompact(props: Props) {
	return <View style={{ width: contentWidth, height: contentHeight, gap: gap }}>
		<Navigation page={props.page} title="Smart Meter" />
		<View style={{ width: contentWidth, height: 28, flexDirection: 'row', gap: gap }}>
			<Button onClick={() => props.period.value = 0} style={{ width: halfWidth, height: 28, padding: 4, borderRadius: 4, fontSize: 12, backgroundColor: '#365c4b' }}>Today</Button>
			<Button onClick={() => props.period.value = 1} style={{ width: halfWidth, height: 28, padding: 4, borderRadius: 4, fontSize: 12, backgroundColor: '#365c4b' }}>This week</Button>
		</View>
		<Text style={{ width: contentWidth, height: 18, fontSize: 11, color: '#a1e1bd' }}>{props.period.value === 0 ? 'Solar 12.56 kWh · 73% self-powered' : 'Solar 90.28 kWh · 68% self-powered'}</Text>
		<View visible={props.period.value === 0} style={{ width: contentWidth, height: chartHeight }}><Image source={todayChart} fit="stretch" style={{ width: contentWidth, height: chartHeight }} /></View>
		<View visible={props.period.value === 1} style={{ width: contentWidth, height: chartHeight }}><Image source={weekChart} fit="stretch" style={{ width: contentWidth, height: chartHeight }} /></View>
		<View style={{ width: contentWidth, height: 18, flexDirection: 'row', gap: gap }}>
			<Text style={{ width: halfWidth, fontSize: 11 }}>{props.period.value === 0 ? 'Used 8.4 kWh' : 'Used 62.3 kWh'}</Text>
			<Text style={{ width: halfWidth, fontSize: 11, color: '#e99873' }}>{props.period.value === 0 ? 'Cost $2.84' : 'Cost $18.72'}</Text>
		</View>
	</View>;
}
