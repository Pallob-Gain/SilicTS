// SilicTS original Smart Hub showcase, inspired by LVGL's Smart Hub demo.
// No LVGL source or artwork is included. Project license not yet selected.
import { View, Text, Image } from '@silicts/ui';
import type { HubState } from '../types';
import { wide, contentWidth, headerHeight } from '../layout';
import homeIcon from '../../assets/home.png';

type Props = Pick<HubState, 'page'>;

export function Header(props: Props) {
	return (
		<View style={{ width: contentWidth, height: headerHeight, flexDirection: 'row', alignItems: 'center', gap: wide ? 12 : 6 }}>
			<Image source={homeIcon} style={{ width: wide ? 24 : 18, height: wide ? 24 : 18 }} />
			<Text style={{ width: wide ? 160 : 100, fontSize: wide ? 18 : 14, fontWeight: 'bold' }}>H E A R T H</Text>
			<Text style={{ width: wide ? 152 : contentWidth - 130, fontSize: wide ? 11 : 10, color: '#e99873' }}>{props.page.value === 0 ? 'SMART HUB' : props.page.value === 1 ? 'EV CHARGING' : props.page.value === 2 ? 'SMART HOME' : props.page.value === 3 ? 'SMART METER' : 'CLIMATE CONTROL'}</Text>
			<View visible={wide} style={{ width: wide ? contentWidth - 372 : 0, height: headerHeight, flexDirection: 'row', alignItems: 'center', gap: 12 }}>
				<View style={{ width: wide ? contentWidth - 690 : 0, height: 1 }} />
				<Text style={{ width: 170, fontSize: 11, color: '#baa99d', textAlign: 'right' }}>WEDNESDAY, 1 AUGUST</Text>
				<Text style={{ width: 124, fontSize: 11, color: '#91d7ba', textAlign: 'right' }}>● Connected</Text>
			</View>
		</View>
	);
}
