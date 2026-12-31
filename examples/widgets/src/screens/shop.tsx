// SilicTS LVGL-inspired Shop page with native checkboxes. Project license not selected.
import { View, Text, Image, state } from '@silicts/ui';
import { ScrollView, Chart, Checkbox } from '@silicts/widgets';
import clothes from '../../assets/clothes.png';
import { width, pageHeight, contentWidth, half, inside, wide, padding, gap, blue, ink, muted, border } from '../layout';

export function Shop() {
	const purchased = state(true);
	const connection = state(false);
	const subscriber = state(true);
	const message = state(false);
	return (
		<ScrollView style={{ width: width, height: pageHeight, padding: padding, gap: gap, color: ink }}>
			<View style={{ width: contentWidth, padding: padding, gap: 10, backgroundColor: '#ffffff', borderWidth: 1, borderColor: border, borderRadius: 12 }}>
				<Text style={{ fontSize: 20, fontWeight: 'bold' }}>Monthly sales</Text>
				<Text style={{ fontSize: 26, color: blue }}>$ 12,426</Text>
				<Text style={{ fontSize: 13, color: muted }}>+ 12.8% compared to last month</Text>
				<Chart variant="bar" maximum={100} series={[{ name: 'Sales', color: '#2196f3', points: [30, 42, 36, 60, 48, 72, 54, 78, 66, 90, 76, 96] }]} style={{ width: contentWidth - padding * 2, height: 130 }} />
			</View>
			<View style={{ width: contentWidth, flexDirection: wide ? 'row' : 'column', gap: gap }}>
				<View style={{ width: half, padding: padding, gap: 14, backgroundColor: '#ffffff', borderWidth: 1, borderColor: border, borderRadius: 12 }}>
					<Text style={{ fontSize: 20, fontWeight: 'bold' }}>Top products</Text>
					<View style={{ width: inside, flexDirection: 'row', gap: 12, alignItems: 'center' }}>
						<Image source={clothes} style={{ width: 56, height: 56 }} />
						<View style={{ gap: 6 }}><Text style={{ fontSize: 16 }}>Blue T-shirt</Text><Text style={{ color: muted, fontSize: 14 }}>$ 29.99</Text></View>
					</View>
					<View style={{ width: inside, height: 1, backgroundColor: border }} />
					<View style={{ width: inside, flexDirection: 'row', gap: 12, alignItems: 'center' }}>
						<Image source={clothes} style={{ width: 56, height: 56 }} />
						<View style={{ gap: 6 }}><Text style={{ fontSize: 16 }}>Summer collection</Text><Text style={{ color: muted, fontSize: 14 }}>$ 39.99</Text></View>
					</View>
				</View>
				<View style={{ width: half, padding: padding, gap: 14, backgroundColor: '#ffffff', borderWidth: 1, borderColor: border, borderRadius: 12 }}>
					<Text style={{ fontSize: 20, fontWeight: 'bold' }}>Notifications</Text>
					<Checkbox label="Item purchased" checked={purchased.value} onChange={value => purchased.value = value} style={{ width: inside, color: blue }} />
					<Checkbox label="New connection" checked={connection.value} onChange={value => connection.value = value} style={{ width: inside, color: blue }} />
					<Checkbox label="New subscriber" checked={subscriber.value} onChange={value => subscriber.value = value} style={{ width: inside, color: blue }} />
					<Checkbox label="New message" checked={message.value} onChange={value => message.value = value} style={{ width: inside, color: blue }} />
					<Checkbox label="Milestone reached" checked={true} enabled={false} style={{ width: inside, color: blue }} />
				</View>
			</View>
		</ScrollView>
	);
}
