// SilicTS compact Smart Hub navigation. Project license not selected.
import { View, Text, Button, type State } from '@silicts/ui';
import { contentWidth, navigationHeight, gap } from '../layout';

export function Navigation(props: { page: State<number>; title: string }) {
	return <View style={{ width: contentWidth, height: navigationHeight, flexDirection: 'row', alignItems: 'center', gap: gap }}>
		<Button onClick={() => props.page.value = 0} style={{ width: 88, height: navigationHeight, padding: 4, borderRadius: 4, fontSize: 11, backgroundColor: '#342720' }}>← Overview</Button>
		<Text style={{ width: contentWidth - 88 - gap, fontSize: 14, fontWeight: 'bold' }}>{props.title}</Text>
	</View>;
}
