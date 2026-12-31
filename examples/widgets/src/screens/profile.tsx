// SilicTS native controls in the LVGL-inspired Profile page. Project license not selected.
import { View, Text, Button, Image, Slider, state } from '@silicts/ui';
import { ScrollView, TextInput, Dropdown, Calendar, Switch } from '@silicts/widgets';
import avatar from '../../assets/avatar.png';
import { width, pageHeight, contentWidth, half, inside, wide, padding, gap, font, blue, ink, muted, border } from '../layout';

export function Profile() {
	const name = state('Elena Smith');
	const password = state('lvgl');
	const gender = state(1);
	const birthday = state('1990-07-15');
	const experience = state(55);
	const team = state(true);
	const working = state(false);
	const loggedIn = state(true);
	return (
		<ScrollView style={{ width: width, height: pageHeight, padding: padding, gap: gap, color: ink }}>
			<View style={{ width: contentWidth, height: wide ? 182 : 250, padding: padding, gap: gap, borderWidth: 1, borderColor: border, borderRadius: 12, backgroundColor: '#ffffff', flexDirection: wide ? 'row' : 'column' }}>
				<View style={{ width: wide ? 118 : contentWidth - padding * 2, height: wide ? 145 : 72, flexDirection: 'row', gap: 12 }}>
					<Image source={avatar} style={{ width: wide ? 112 : 72, height: wide ? 108 : 70 }} />
					<View visible={!wide} style={{ width: contentWidth - padding * 2 - 84, gap: 6 }}>
						<Text style={{ fontSize: 20, fontWeight: 'bold' }}>{name.value}</Text>
						<Text style={{ fontSize: 12, color: muted }}>Your profile</Text>
					</View>
				</View>
				<View style={{ width: wide ? contentWidth - 166 : contentWidth - padding * 2, gap: 8 }}>
					<View visible={wide}><Text style={{ fontSize: 24, fontWeight: 'bold' }}>{name.value}</Text></View>
					<Text style={{ fontSize: font }}>This is a short description of me.</Text>
					<Text style={{ fontSize: font, color: muted }}>example@example.com</Text>
					<Text style={{ fontSize: font, color: muted }}>+00 123 456 789</Text>
					<View style={{ flexDirection: 'row', gap: 10 }}>
						<Button onClick={() => loggedIn.value = !loggedIn.value} style={{ width: 104, height: 34, padding: 6, color: '#ffffff', backgroundColor: blue, borderRadius: 6 }}>{loggedIn.value ? 'Log out' : 'Log in'}</Button>
						<Button enabled={false} style={{ width: 104, height: 34, padding: 6, color: muted, backgroundColor: '#e8edf2', borderRadius: 6 }}>Invite</Button>
					</View>
				</View>
			</View>
			<View style={{ width: contentWidth, flexDirection: wide ? 'row' : 'column', gap: gap }}>
				<View style={{ width: half, padding: padding, gap: 10, borderWidth: 1, borderColor: border, borderRadius: 12, backgroundColor: '#ffffff' }}>
					<Text style={{ fontSize: 20, fontWeight: 'bold' }}>Your profile</Text>
					<Text style={{ fontSize: font }}>User name</Text>
					<TextInput value={name.value} placeholder="User name" maxLength={32} keyboard="auto" onChange={value => name.value = value} style={{ width: inside, height: 38, fontSize: font, color: ink }} />
					<Text style={{ fontSize: font }}>Password</Text>
					<TextInput value={password.value} placeholder="Password" password={true} maxLength={32} onChange={value => password.value = value} style={{ width: inside, height: 38, fontSize: font, color: ink }} />
					<Text style={{ fontSize: font }}>Gender</Text>
					<Dropdown options={['Male', 'Female', 'Other']} selected={gender.value} onChange={value => gender.value = value} style={{ width: inside, height: 38, fontSize: font, color: ink }} />
					<Text style={{ fontSize: font }}>Birthday: {birthday.value}</Text>
					<Calendar value={birthday.value} onChange={value => birthday.value = value} style={{ width: inside, height: 245, color: blue, fontSize: 12 }} />
				</View>
				<View style={{ width: half, padding: padding, gap: 16, borderWidth: 1, borderColor: border, borderRadius: 12, backgroundColor: '#ffffff' }}>
					<Text style={{ fontSize: 20, fontWeight: 'bold' }}>Your skills</Text>
					<Text style={{ fontSize: font }}>Experience: {experience.value}%</Text>
					<Slider value={experience.value} onChange={value => experience.value = value} style={{ width: inside, height: 26, color: blue, backgroundColor: '#e4eaf0' }} />
					<View style={{ width: inside, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
						<Text style={{ width: inside - 60, fontSize: font }}>Team player</Text>
						<Switch checked={team.value} onChange={value => team.value = value} style={{ color: blue }} />
					</View>
					<View style={{ width: inside, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
						<Text style={{ width: inside - 60, fontSize: font }}>Hard-working</Text>
						<Switch checked={working.value} onChange={value => working.value = value} style={{ color: blue }} />
					</View>
					<Text style={{ fontSize: 12, color: muted }}>Changes are kept while switching tabs.</Text>
				</View>
			</View>
		</ScrollView>
	);
}
