// SilicTS music player. The full-screen stage uses the demo's bottom link
// for navigation, leaving the space above the title free of tab chrome.
import { View, Button, Image, state } from '@silicts/ui';
import type { State } from '@silicts/ui';
import { Player } from './screens/player';
import { Playlist } from './screens/playlist';
import { width, height, waveHeight, footerHeight, pageHeight, paper, ink, muted } from './layout';
import waveTop from './assets/wave_top.png';
import waveBottom from './assets/wave_bottom.png';
import regularFont from './assets/fonts/DejaVuSans.ttf';
import boldFont from './assets/fonts/Montserrat-Bold.ttf';

export interface MusicProps {
	playing: State<boolean>;
	trackRequest: State<number>;
	stepRequest: State<number>;
	seekRequest: State<number>;
	title: State<string>;
	artist: State<string>;
	detail: State<string>;
	cover: State<number>;
	position: State<number>;
	elapsed: State<string>;
	duration: State<string>;
	seekable: State<boolean>;
	volume: State<number>;
	status: State<string>;
	slot0: State<string>; slot1: State<string>; slot2: State<string>;
	slot3: State<string>; slot4: State<string>; slot5: State<string>;
}

export function MusicApp(props: MusicProps) {
	const library = state(false);
	return (
		<View style={{ width: width, height: height, backgroundColor: paper, color: ink,
			fontFamily: { normal: regularFont, bold: boldFont }, fontSize: 12 }}>
			<Image source={waveTop} fit="stretch" style={{ width: width, height: waveHeight }} />
			<View visible={!library.value} style={{ width: width, height: pageHeight }}>
				<Player playing={props.playing} stepRequest={props.stepRequest} seekRequest={props.seekRequest}
					title={props.title} artist={props.artist} detail={props.detail} cover={props.cover}
					position={props.position} elapsed={props.elapsed} seekable={props.seekable} status={props.status} />
			</View>
			<View visible={library.value} style={{ width: width, height: pageHeight }}>
				<Playlist playing={props.playing} trackRequest={props.trackRequest}
					volume={props.volume} status={props.status} duration={props.duration}
					slot0={props.slot0} slot1={props.slot1} slot2={props.slot2}
					slot3={props.slot3} slot4={props.slot4} slot5={props.slot5} />
			</View>
			<View style={{ width: width, height: footerHeight, alignItems: 'center', justifyContent: 'center' }}>
				<Button onClick={() => library.value = !library.value}
					style={{ width: 120, height: 24, padding: 0, backgroundColor: paper, color: muted, fontSize: 12 }}>
					{library.value ? 'NOW PLAYING' : 'ALL TRACKS'}
				</Button>
				<View style={{ width: 17, height: 2, backgroundColor: muted }} />
			</View>
			<Image source={waveBottom} fit="stretch" style={{ width: width, height: waveHeight }} />
		</View>
	);
}
