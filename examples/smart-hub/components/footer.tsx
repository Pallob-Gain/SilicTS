// SilicTS original Smart Hub showcase, inspired by LVGL's Smart Hub demo.
// No LVGL source or artwork is included. Project license not yet selected.
import { View, Text } from '@silicts/ui';
import type { HubState } from '../types';

type Props = Pick<HubState, 'charging' | 'locked'>;

export function Footer(props: Props) {
	return (
		<View style={{ width: 760, height: 20, flexDirection: 'row', gap: 10, alignItems: 'center' }}>
			<Text style={{ width: 160, fontSize: 10, color: '#d3976d' }}>● DEMO HOME</Text>
			<Text style={{ width: 240, fontSize: 10, color: '#9d897c' }}>{props.charging.value ? 'Vehicle charging · solar available' : props.locked.value ? 'All systems ready · door secured' : 'Front door is unlocked'}</Text>
			<View style={{ width: 70, height: 1 }} />
			<Text style={{ width: 260, fontSize: 10, color: '#9d897c', textAlign: 'right' }}>Simulated readings · explore at your pace</Text>
		</View>
	);
}
