// SilicTS original Smart Hub showcase, inspired by LVGL's Smart Hub demo.
// No LVGL source or artwork is included. Project license not yet selected.
import { View, Text, Image } from '@silicts/ui';
import type { HubState } from '../types';
import homeIcon from '../assets/home.png';

type Props = Pick<HubState, 'page'>;

export function Header(props: Props) {
	return (
		<View style={{ width: 760, height: 32, flexDirection: 'row', alignItems: 'center', gap: 12 }}>
			<Image source={homeIcon} style={{ width: 24, height: 24 }} />
			<Text style={{ width: 160, fontSize: 18, fontWeight: 'bold' }}>H E A R T H</Text>
			<Text style={{ width: 152, fontSize: 11, color: '#e99873' }}>{props.page.value === 0 ? 'SMART HUB' : props.page.value === 1 ? 'EV CHARGING' : props.page.value === 2 ? 'SMART HOME' : props.page.value === 3 ? 'SMART METER' : 'CLIMATE CONTROL'}</Text>
			<View style={{ width: 70, height: 1 }} />
			<Text style={{ width: 170, fontSize: 11, color: '#baa99d', textAlign: 'right' }}>WEDNESDAY, 1 AUGUST</Text>
			<Text style={{ width: 124, fontSize: 11, color: '#91d7ba', textAlign: 'right' }}>● Connected</Text>
		</View>
	);
}
