// SilicTS Touch Counter. Project license not selected.
import { Button, Text, View, state } from '@silicts/ui';

export function App() {
	const taps = state(0);
	return (
		<View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12,
			backgroundColor: '#0d1c29', color: '#f5faff' }}>
			<Text style={{ fontSize: 20, color: '#9fc4da' }}>Touch Counter</Text>
			<Text style={{ fontSize: 64, fontWeight: 'bold' }}>{taps.value}</Text>
			<View style={{ flexDirection: 'row', gap: 12, width: 280, height: 56 }}>
				<Button onClick={() => taps.value++} style={{ width: 172, height: 56, borderRadius: 12,
					fontSize: 18, fontWeight: 'bold', backgroundColor: '#62e6c2', color: '#0d1c29' }}>Tap here</Button>
				<Button onClick={() => taps.value = 0} style={{ width: 96, height: 56, borderRadius: 12,
					fontSize: 18, backgroundColor: '#28455b', color: '#f5faff' }}>Reset</Button>
			</View>
		</View>
	);
}
