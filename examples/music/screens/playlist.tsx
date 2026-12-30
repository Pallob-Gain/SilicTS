// SilicTS music library: a fixed mixer strip above the scrollable track rows.
import { View, Text, Button, Slider } from '@silicts/ui';
import type { State } from '@silicts/ui';
import { ScrollView } from '@silicts/widgets';
import { controlWake } from '../control-wake';
import { width, pageHeight, directoryLimit, inset, listWidth, paper, ink, muted, accent, pearl, trackColor } from '../layout';

interface Selection {
	playing: State<boolean>;
	trackRequest: State<i32>;
}

export interface PlaylistProps extends Selection {
	volume: State<u8>;
	status: State<string>;
	duration: State<string>;
	slots: State<string>[];
	extraSlots: State<string>[];
}

function TrackRow(props: Selection & { key:int, index: int; label: State<string> }) {
	return (
		<View visible={props.label.value !== ''} style={{ width: listWidth, height: 33, backgroundColor: pearl }}>
			<Button onClick={() => { props.trackRequest.value = i32(props.index); props.playing.value = true; controlWake.notify(); }}
				style={{ width: listWidth, height: 32, padding: 6, backgroundColor: paper, color: ink, textAlign: 'left', fontSize: 14 }}>{props.label.value}</Button>
		</View>
	);
}

export function Playlist(props: PlaylistProps) {
	return (
		<View style={{ width: width, height: pageHeight, alignItems: 'center' }}>
			<View style={{ width: listWidth, height: 32, flexDirection: 'row', alignItems: 'center' }}>
				<Text style={{ width: listWidth - 68, fontSize: 18, fontWeight: 'bold' }}>All tracks</Text>
				<Text style={{ width: 68, fontSize: 12, color: muted, textAlign: 'right' }}>{props.duration.value}</Text>
			</View>
			<View style={{ width: listWidth, height: 26, flexDirection: 'row', alignItems: 'center', gap: 6 }}>
				<Text style={{ width: 54, fontSize: 12, color: muted }}>Volume</Text>
				<Slider value={int(props.volume.value)} onChange={value => { props.volume.value = u8(value); controlWake.notify(); }}
					style={{ width: listWidth - 104, height: 26, color: accent, backgroundColor: trackColor }} />
				<Text style={{ width: 38, fontSize: 12, color: muted, textAlign: 'right' }}>{props.volume.value + '%'}</Text>
			</View>
			<Text style={{ width: listWidth, height: 22, fontSize: 11, color: muted }}>{props.status.value}</Text>
			<ScrollView style={{ width: width, height: pageHeight - 80, padding: inset, backgroundColor: paper }}>
				{props.slots.map((slot, index) => (
					<TrackRow key={index} index={index} label={slot} trackRequest={props.trackRequest} playing={props.playing} />
				))}
				{props.extraSlots.map((slot, index) => (
					<TrackRow key={directoryLimit + index} index={directoryLimit + index} label={slot} trackRequest={props.trackRequest} playing={props.playing} />
				))}
			</ScrollView>
		</View>
	);
}
