// SilicTS Touch Counter. Starter code under MIT. See LICENSE-SilicTS.txt.
import { Button, Text, View, state } from '@silicts/ui';

export function App() {
	const taps = state(0);
	return (
		<View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12,
			backgroundColor: '#0d1c29', color: '#f5faff' }}>
			<Text style={{ fontSize: 20, color: '#9fc4da' }}>Touch Counter</Text>
			<Text style={{ fontSize: 48, fontWeight: 'bold' }}>{taps.value}</Text>
			<View style={{ flexDirection: 'row', gap: 8, width: 184, height: 44 }}>
				<Button onClick={() => taps.value++} style={{ width: 100, height: 44, borderRadius: 12,
					fontSize: 15, fontWeight: 'bold', backgroundColor: '#62e6c2', color: '#0d1c29' }}>Tap here</Button>
				<Button onClick={() => taps.value = 0} style={{ width: 76, height: 44, borderRadius: 12,
					fontSize: 15, backgroundColor: '#28455b', color: '#f5faff' }}>Reset</Button>
			</View>
		</View>
	);
}
