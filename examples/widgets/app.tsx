// SilicTS TSX port of the LVGL Widgets demo structure. See THIRD_PARTY_NOTICES.md.
import { View, state } from '@silicts/ui';
import { TabView, Tab } from '@silicts/widgets';
import { Profile } from './screens/profile';
import { Analytics } from './screens/analytics';
import { Shop } from './screens/shop';
import { width, height, blue, ink, background } from './layout';

export function App() {
	const tab = state(0);
	return (
		<View style={{ width: width, height: height, backgroundColor: background, color: ink, fontSize: 14 }}>
			<TabView selected={tab.value} onChange={value => tab.value = value} style={{ width: width, height: height, color: blue, backgroundColor: background }}>
				<Tab title="Profile"><Profile /></Tab>
				<Tab title="Analytics"><Analytics /></Tab>
				<Tab title="Shop"><Shop /></Tab>
			</TabView>
		</View>
	);
}
