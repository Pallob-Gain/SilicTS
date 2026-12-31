// SilicTS music player. The full-screen stage uses the demo's bottom link
// for navigation, leaving the space above the title free of tab chrome.
import { View, Button, Image } from '@silicts/ui';
import type { State } from '@silicts/ui';
import { cancelSpectrum } from './canvas';
import { controlWake, playerWake } from './control-wake';
import { Player } from './screens/player';
import { Playlist } from './screens/playlist';
import { width, height, waveHeight, footerHeight, pageHeight, paper, ink, muted } from './layout';
import waveTop from '../assets/wave_top.png';
import waveBottom from '../assets/wave_bottom.png';
import regularFont from '../assets/fonts/DejaVuSans.ttf';
import boldFont from '../assets/fonts/Montserrat-Bold.ttf';

export interface MusicProps {
	library: State<boolean>;
	playing: State<boolean>;
	trackRequest: State<i32>;
	stepRequest: State<i32>;
	seekRequest: State<i32>;
	title: State<string>;
	artist: State<string>;
	detail: State<string>;
	cover: State<u8>;
	position: State<u8>;
	elapsed: State<string>;
	duration: State<string>;
	seekable: State<boolean>;
	volume: State<u8>;
	status: State<string>;
	slots: State<string>[];
	page: State<int>;
	pageRequest: State<int>;
	more: State<boolean>;
}

export function MusicApp(props: MusicProps) {
	return (
		<View style={{ width: width, height: height, backgroundColor: paper, color: ink,
			fontFamily: { normal: regularFont, bold: boldFont }, fontSize: 12 }}>
			<Image source={waveTop} fit="stretch" style={{ width: width, height: waveHeight }} />
			<View visible={!props.library.value} style={{ width: width, height: pageHeight }}>
				<Player playing={props.playing} stepRequest={props.stepRequest} seekRequest={props.seekRequest}
					title={props.title} artist={props.artist} detail={props.detail} cover={props.cover}
					position={props.position} elapsed={props.elapsed} seekable={props.seekable} status={props.status} />
			</View>
			<View visible={props.library.value} style={{ width: width, height: pageHeight }}>
				<Playlist playing={props.playing} trackRequest={props.trackRequest}
					volume={props.volume} status={props.status} duration={props.duration}
					slots={props.slots} page={props.page} pageRequest={props.pageRequest} more={props.more} />
			</View>
			<View style={{ width: width, height: footerHeight, alignItems: 'center', justifyContent: 'center' }}>
				<Button onClick={() => {
					props.library.value = !props.library.value;
					if (props.library.value) { cancelSpectrum(); controlWake.notify(); }
					else playerWake.notify();
				}}
					style={{ width: 120, height: 24, padding: 0, backgroundColor: paper, color: muted, fontSize: 12 }}>
					{props.library.value ? 'NOW PLAYING' : 'ALL TRACKS'}
				</Button>
				<View style={{ width: 17, height: 2, backgroundColor: muted }} />
			</View>
			<Image source={waveBottom} fit="stretch" style={{ width: width, height: waveHeight }} />
		</View>
	);
}
