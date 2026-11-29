// SilicTS original Smart Hub showcase, inspired by LVGL's Smart Hub demo.
// No LVGL source or artwork is included. Project license not yet selected.
import { View, Text } from '@silicts/ui';
import type { HubState } from '../types';
import { wide, contentWidth, footerHeight } from '../layout';

type Props = Pick<HubState, 'charging' | 'locked'>;

export function Footer(props: Props) {
	return (
		<View style={{ width: contentWidth, height: footerHeight }}>
			<View visible={wide} style={{ width: contentWidth, height: footerHeight, flexDirection: 'row', gap: 10, alignItems: 'center' }}>
				<Text style={{ width: 160, fontSize: 10, color: '#d3976d' }}>● DEMO HOME</Text>
				<Text style={{ width: 240, fontSize: 10, color: '#9d897c' }}>{props.charging.value ? 'Vehicle charging · solar available' : props.locked.value ? 'All systems ready · door secured' : 'Front door is unlocked'}</Text>
				<View style={{ width: wide ? contentWidth - 690 : 0, height: 1 }} />
				<Text style={{ width: 260, fontSize: 10, color: '#9d897c', textAlign: 'right' }}>Simulated readings · explore at your pace</Text>
			</View>
			<View visible={!wide} style={{ width: contentWidth, height: footerHeight, flexDirection: 'row', gap: 6, alignItems: 'center' }}>
				<Text style={{ width: 70, fontSize: 10, color: '#d3976d' }}>DEMO HOME</Text>
				<Text style={{ width: contentWidth - 76, fontSize: 10, color: '#9d897c', textAlign: 'right' }}>{props.charging.value ? 'Charging · solar available' : props.locked.value ? 'Ready · door secured' : 'Front door unlocked'}</Text>
			</View>
		</View>
	);
}
