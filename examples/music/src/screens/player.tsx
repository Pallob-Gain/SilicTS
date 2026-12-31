// SilicTS player stage. Only transport and seek write to the playback states;
// the four outline pictograms and the small outer transport icons are artwork.
// The album photo sits inside a native Canvas that draws the live spectrum
// ring: forty broad radial bars whose lengths follow the engine's band levels.
import { View, Text, Button, Image, Slider } from '@silicts/ui';
import type { State } from '@silicts/ui';
import { Canvas } from '@silicts/widgets';
import { spectrum } from '../canvas';
import { controlWake } from '../control-wake';
import { width, pageHeight, leftWidth, artColumn, artSize, paper, ink, muted, accent, pearl, trackColor } from '../layout';
import photo0 from '../../assets/photo_0.png';
import photo1 from '../../assets/photo_1.png';
import photo2 from '../../assets/photo_2.png';
import heart from '../../assets/icn_heart.png';
import chart from '../../assets/icn_chart.png';
import download from '../../assets/icn_download.png';
import chat from '../../assets/icn_chat.png';
import shuffle from '../../assets/btn_rnd.png';
import loop from '../../assets/btn_loop.png';

export interface PlayerProps {
	playing: State<boolean>;
	stepRequest: State<i32>;
	seekRequest: State<i32>;
	title: State<string>;
	artist: State<string>;
	detail: State<string>;
	cover: State<u8>;
	position: State<u8>;
	elapsed: State<string>;
	seekable: State<boolean>;
	status: State<string>;
}

export function Player(props: PlayerProps) {
	return (
		<View style={{ width: width, height: pageHeight, flexDirection: 'row' }}>
			<View style={{ width: leftWidth, height: pageHeight, justifyContent: 'center' }}>
				<Text style={{ width: leftWidth, height: 22, fontSize: 14, fontWeight: 'bold', textAlign: 'center' }}>{props.title.value}</Text>
				<Text style={{ width: leftWidth, height: 16, fontSize: 12, textAlign: 'center' }}>{props.artist.value}</Text>
				<Text style={{ width: leftWidth, height: 15, fontSize: 11, color: muted, textAlign: 'center' }}>{props.detail.value}</Text>
				<View style={{ width: leftWidth, height: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 11 }}>
					<Image source={heart} style={{ width: 24, height: 24 }} />
					<Image source={chart} style={{ width: 24, height: 24 }} />
					<Image source={download} style={{ width: 24, height: 24 }} />
					<Image source={chat} style={{ width: 24, height: 24 }} />
				</View>
				<View style={{ width: leftWidth, height: 55, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 5 }}>
					<Image source={shuffle} style={{ width: 16, height: 16 }} />
					<Button onClick={() => { props.stepRequest.value = -1; props.playing.value = true; controlWake.notify(); }}
						style={{ width: 28, height: 28, padding: 0, borderRadius: 14, borderWidth: 1, borderColor: pearl, backgroundColor: paper, color: ink, fontSize: 11 }}>▏◀</Button>
					<Button onClick={() => { props.playing.value = !props.playing.value; controlWake.notify(); }}
						style={{ width: 48, height: 48, padding: 0, borderRadius: 24, borderWidth: 2, borderColor: '#ded8ff', backgroundColor: accent, color: paper, fontSize: 22 }}>{props.playing.value ? '▮▮' : '▶'}</Button>
					<Button onClick={() => { props.stepRequest.value = 1; props.playing.value = true; controlWake.notify(); }}
						style={{ width: 28, height: 28, padding: 0, borderRadius: 14, borderWidth: 1, borderColor: pearl, backgroundColor: paper, color: ink, fontSize: 11 }}>▶▕</Button>
					<Image source={loop} style={{ width: 16, height: 16 }} />
				</View>
				<View style={{ width: leftWidth, height: 24, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 5 }}>
					<Slider value={int(props.position.value)} enabled={props.seekable.value}
						onChange={value => { props.position.value = u8(value); props.seekRequest.value = i32(value); controlWake.notify(); }}
						style={{ width: leftWidth - 47, height: 14, color: accent, backgroundColor: trackColor }} />
					<Text style={{ width: 32, height: 20, fontSize: 12, color: muted }}>{props.elapsed.value}</Text>
				</View>
			</View>
			<View style={{ width: artColumn, height: pageHeight, alignItems: 'center', justifyContent: 'center' }}>
				<Canvas ref={spectrum} style={{ width: artSize, height: artSize, alignItems: 'center', justifyContent: 'center' }}>
					<View visible={props.cover.value === 0} style={{ width: 112, height: 112, backgroundColor: 'transparent' }}><Image source={photo0} style={{ width: 112, height: 112, backgroundColor: 'transparent' }} /></View>
					<View visible={props.cover.value === 1} style={{ width: 112, height: 112, backgroundColor: 'transparent' }}><Image source={photo1} style={{ width: 112, height: 112, backgroundColor: 'transparent' }} /></View>
					<View visible={props.cover.value === 2} style={{ width: 112, height: 112, backgroundColor: 'transparent' }}><Image source={photo2} style={{ width: 112, height: 112, backgroundColor: 'transparent' }} /></View>
				</Canvas>
				<View visible={!props.playing.value && props.status.value !== 'Ready — press ▶'} style={{ width: artColumn, height: 18 }}>
					<Text style={{ width: artColumn, height: 18, fontSize: 11, color: muted, textAlign: 'center' }}>{props.status.value}</Text>
				</View>
			</View>
		</View>
	);
}
