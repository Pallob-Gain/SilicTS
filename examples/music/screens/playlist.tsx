// SilicTS music library: a fixed mixer strip above the scrollable track rows.
import { View, Text, Button, Slider } from '@silicts/ui';
import type { State } from '@silicts/ui';
import { ScrollView } from '@silicts/widgets';
import { browseWake, controlWake } from '../control-wake';
import { width, pageHeight, inset, listWidth, paper, ink, muted, accent, pearl, trackColor } from '../layout';

interface Selection {
	playing: State<boolean>;
	trackRequest: State<i32>;
}

export interface PlaylistProps extends Selection {
	volume: State<u8>;
	status: State<string>;
	duration: State<string>;
	slots: State<string>[];
	page: State<int>;
	pageRequest: State<int>;
	more: State<boolean>;
}

function TrackRow(props: Selection & { key: int; index: int; label: State<string>; pageRequest: State<int> }) {
	return (
		<View visible={props.label.value !== ''} style={{ width: listWidth, height: 33, backgroundColor: pearl }}>
			<Button enabled={props.pageRequest.value === 0} onClick={() => { props.trackRequest.value = i32(props.index); props.playing.value = true; controlWake.notify(); }}
				style={{ width: listWidth, height: 32, padding: 6, backgroundColor: paper, color: ink, textAlign: 'left', fontSize: 14 }}>{props.label.value}</Button>
		</View>
	);
}

export function Playlist(props: PlaylistProps) {
	return (
		<View style={{ width: width, height: pageHeight, alignItems: 'center' }}>
			<View style={{ width: listWidth, height: 32, flexDirection: 'row', alignItems: 'center' }}>
				<Text style={{ width: listWidth - 120, fontSize: 16, fontWeight: 'bold' }}>All tracks · {props.page.value + 1}</Text>
				<Button enabled={props.page.value > 0 && props.pageRequest.value === 0 && props.trackRequest.value < 0}
					style={{ width: 60, height: 30, padding: 4, fontSize: 13, color: accent, backgroundColor: paper }}
					onClick={() => { props.pageRequest.value = -1; browseWake.notify(); }}>Prev</Button>
				<Button enabled={props.more.value && props.pageRequest.value === 0 && props.trackRequest.value < 0}
					style={{ width: 60, height: 30, padding: 4, fontSize: 13, color: accent, backgroundColor: paper }}
					onClick={() => { props.pageRequest.value = 1; browseWake.notify(); }}>Next</Button>
			</View>
			<View style={{ width: listWidth, height: 26, flexDirection: 'row', alignItems: 'center', gap: 6 }}>
				<Text style={{ width: 54, fontSize: 12, color: muted }}>Volume</Text>
				<Slider value={int(props.volume.value)} onChange={value => { props.volume.value = u8(value); controlWake.notify(); }}
					style={{ width: listWidth - 104, height: 26, color: accent, backgroundColor: trackColor }} />
				<Text style={{ width: 38, fontSize: 12, color: muted, textAlign: 'right' }}>{props.volume.value + '%'}</Text>
			</View>
			<View style={{ width: listWidth, height: 22, flexDirection: 'row' }}>
				<Text style={{ width: listWidth - 60, fontSize: 11, color: muted }}>{props.pageRequest.value !== 0 ? 'Reading folder…' : props.status.value}</Text>
				<Text style={{ width: 60, fontSize: 11, color: muted, textAlign: 'right' }}>{props.duration.value}</Text>
			</View>
			<ScrollView style={{ width: width, height: pageHeight - 80, padding: inset, backgroundColor: paper }}>
				{props.slots.map((slot, index) => (
					<TrackRow key={index} index={index} label={slot} trackRequest={props.trackRequest}
						playing={props.playing} pageRequest={props.pageRequest} />
				))}
			</ScrollView>
		</View>
	);
}
