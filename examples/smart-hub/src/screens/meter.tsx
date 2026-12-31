// SilicTS original Smart Hub showcase, inspired by LVGL's Smart Hub demo.
// No LVGL source or artwork is included. Project license not yet selected.
import { View, Text, Button, Image, Progress } from '@silicts/ui';
import type { HubState } from '../types';
import { wide, contentWidth, contentHeight } from '../layout';
import { MeterCompact } from './meter-compact';
import todayChart from '../../assets/today.png';
import weekChart from '../../assets/week.png';

type Props = Pick<HubState, 'page' | 'period'>;

function MeterWide(props: Props) {
	return (
		<View style={{ width: contentWidth, height: contentHeight, gap: 12 }}>
			<View style={{ width: 760, height: 42, flexDirection: 'row', alignItems: 'center', gap: 16 }}>
				<Button onClick={() => props.page.value = 0} style={{ width: 100, height: 32, fontSize: 12, borderRadius: 9, backgroundColor: '#342720' }}>← Overview</Button>
				<Text style={{ fontSize: 28 }}>Energy, in balance</Text>
				<Button onClick={() => props.period.value = 0} style={{ width: 72, height: 30, fontSize: 12, borderRadius: 9, backgroundColor: '#365c4b' }}>Today</Button>
				<Button onClick={() => props.period.value = 1} style={{ width: 82, height: 30, fontSize: 12, borderRadius: 9, backgroundColor: '#365c4b' }}>This week</Button>
			</View>
			<View style={{ width: 760, flexDirection: 'row', gap: 14 }}>
				<View style={{ width: 224, height: 296, padding: 18, borderRadius: 16, gap: 10, backgroundColor: '#273c33' }}>
					<Text style={{ fontSize: 12, color: '#b5d0bf' }}>SELF-POWERED</Text>
					<Text style={{ fontSize: 40, color: '#a1e1bd' }}>{props.period.value === 0 ? '73%' : '68%'}</Text>
					<Progress value={props.period.value === 0 ? 73 : 68} style={{ width: 188, height: 10, color: '#9ce0b8', backgroundColor: '#456453' }} />
					<Text style={{ fontSize: 12, color: '#b5d0bf' }}>Solar energy used at home</Text>
					<Text style={{ fontSize: 30 }}>{props.period.value === 0 ? '12.56' : '90.28'} kWh</Text>
					<Text style={{ fontSize: 12, color: '#b5d0bf' }}>{props.period.value === 0 ? 'Produced today' : 'Produced this week'}</Text>
					<Text style={{ fontSize: 12, color: '#91d7ba' }}>More solar. Less from the grid.</Text>
				</View>
				<View style={{ width: 522, height: 296, padding: 18, borderRadius: 16, gap: 8, backgroundColor: '#302722' }}>
					<Text style={{ fontSize: 17, fontWeight: 'bold' }}>{props.period.value === 0 ? 'Today’s energy flow' : 'This week’s energy flow'}</Text>
					<Text style={{ fontSize: 11, color: '#baa99d' }}>GREEN: SOLAR SURPLUS     CORAL: GRID IMPORT</Text>
					<View visible={props.period.value === 0}><Image source={todayChart} style={{ width: 486, height: 118 }} /></View>
					<View visible={props.period.value === 1}><Image source={weekChart} style={{ width: 486, height: 118 }} /></View>
					<Text style={{ fontSize: 11, color: '#baa99d' }}>{props.period.value === 0 ? '00:00                         12:00                         24:00' : 'MON        TUE        WED        THU        FRI        SAT        SUN'}</Text>
					<View style={{ flexDirection: 'row', gap: 28 }}>
						<View style={{ width: 226, gap: 3 }}><Text style={{ fontSize: 12, color: '#baa99d' }}>Home consumption</Text><Text style={{ fontSize: 23 }}>{props.period.value === 0 ? '8.4 kWh' : '62.3 kWh'}</Text></View>
						<View style={{ width: 210, gap: 3 }}><Text style={{ fontSize: 12, color: '#baa99d' }}>Energy cost</Text><Text style={{ fontSize: 23, color: '#e99873' }}>{props.period.value === 0 ? '$2.84' : '$18.72'}</Text></View>
					</View>
				</View>
			</View>
		</View>
	);
}

export function Meter(props: Props) {
	return <View visible={props.page.value === 3} style={{ width: contentWidth, height: contentHeight }}>
		<View visible={wide} style={{ width: contentWidth, height: contentHeight }}>
			<MeterWide page={props.page} period={props.period} />
		</View>
		<View visible={!wide} style={{ width: contentWidth, height: contentHeight }}>
			<MeterCompact page={props.page} period={props.period} />
		</View>
	</View>;
}
