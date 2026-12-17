// SilicTS native LVGL charts and gauges; values are demonstration data.
import { View, Text, Button, state } from '@silicts/ui';
import { ScrollView, Chart, Gauge } from '@silicts/widgets';
import { width, pageHeight, contentWidth, half, inside, wide, padding, gap, blue, ink, muted, border } from '../layout';

export function Analytics() {
	const sample = state<f32>(40);
	return (
		<ScrollView style={{ width: width, height: pageHeight, padding: padding, gap: gap, color: ink }}>
			<View style={{ width: contentWidth, flexDirection: wide ? 'row' : 'column', gap: gap }}>
				<View style={{ width: half, padding: padding, gap: 10, backgroundColor: '#ffffff', borderRadius: 12, borderWidth: 1, borderColor: border }}>
					<Text style={{ fontSize: 20, fontWeight: 'bold' }}>Unique visitors</Text>
					<Text style={{ fontSize: 13, color: muted }}>This year / monthly</Text>
					<Chart minimum={0} maximum={100} series={[{ name: 'Visitors', color: '#2196f3', points: [12, 28, 21, 45, 37, 59, 46, 72, 63, 78, 68, 40] }]}
						data={[[12, 28, 21, 45, 37, 59, 46, 72, 63, 78, 68, sample.value]]} style={{ width: inside, height: 170, color: blue }} />
					<Text style={{ fontSize: 12, color: muted }}>Jan       Apr       Jul       Oct       Dec</Text>
				</View>
				<View style={{ width: half, padding: padding, gap: 10, backgroundColor: '#ffffff', borderRadius: 12, borderWidth: 1, borderColor: border }}>
					<Text style={{ fontSize: 20, fontWeight: 'bold' }}>Revenue</Text>
					<Text style={{ fontSize: 13, color: muted }}>Current year and previous year</Text>
					<Chart variant="bar" minimum={0} maximum={100} series={[
						{ name: 'Current', color: '#2196f3', points: [32, 45, 39, 54, 65, 48, 72, 61, 80, 68, 88, 96] },
						{ name: 'Previous', color: '#ef5350', points: [24, 32, 26, 40, 46, 38, 56, 50, 61, 53, 70, 76] },
					]} style={{ width: inside, height: 170 }} />
					<Text style={{ fontSize: 12, color: muted }}>I    II    III    IV    V    VI    ...    XII</Text>
				</View>
			</View>
			<View style={{ width: contentWidth, padding: padding, gap: 12, backgroundColor: '#ffffff', borderRadius: 12, borderWidth: 1, borderColor: border }}>
				<Text style={{ fontSize: 20, fontWeight: 'bold' }}>Monthly target</Text>
				<View style={{ width: contentWidth - padding * 2, flexDirection: wide ? 'row' : 'column', gap: gap, alignItems: 'center' }}>
					<Gauge value={sample.value} label="Sessions" style={{ width: 150, height: 150, color: blue }} />
						<Gauge value={72} label="Completed" style={{ width: 150, height: 150, color: '#ef5350' }} />
						<Gauge value={sample.value + 20} maximum={120} label="Network speed" style={{ width: 150, height: 150, color: '#43a047' }} />
				</View>
				<Button onClick={() => sample.value = sample.value >= 90 ? 20 : sample.value + 10} style={{ width: 190, height: 36, padding: 8, backgroundColor: blue, color: '#ffffff', borderRadius: 6 }}>Update sample data</Button>
				<Text style={{ fontSize: 12, color: muted }}>Demo values; no network connection required.</Text>
			</View>
		</ScrollView>
	);
}
