// SilicTS music library: a fixed mixer strip above the scrollable track rows.
import { View, Text, Button, Slider } from '@silicts/ui';
import type { State } from '@silicts/ui';
import { ScrollView } from '@silicts/widgets';
import { controlWake } from '../control-wake';
import { width, pageHeight, inset, listWidth, paper, ink, muted, accent, pearl, trackColor } from '../layout';

interface Selection {
	playing: State<boolean>;
	trackRequest: State<number>;
}

export interface PlaylistProps extends Selection {
	volume: State<number>;
	status: State<string>;
	duration: State<string>;
	slot0: State<string>; slot1: State<string>; slot2: State<string>;
	slot3: State<string>; slot4: State<string>; slot5: State<string>;
}

function TrackRow(props: Selection & { index: number; label: State<string> }) {
	return (
		<View visible={props.label.value !== ''} style={{ width: listWidth, height: 33 }}>
			<Button onClick={() => { props.trackRequest.value = props.index; props.playing.value = true; controlWake.notify(); }}
				style={{ width: listWidth, height: 32, padding: 6, backgroundColor: paper, color: ink, textAlign: 'left', fontSize: 14 }}>{props.label.value}</Button>
			<View style={{ width: listWidth, height: 1, backgroundColor: pearl }} />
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
				<Slider value={props.volume.value} onChange={value => { props.volume.value = value; controlWake.notify(); }}
					style={{ width: listWidth - 104, height: 16, color: accent, backgroundColor: trackColor }} />
				<Text style={{ width: 38, fontSize: 12, color: muted, textAlign: 'right' }}>{props.volume.value + '%'}</Text>
			</View>
			<Text style={{ width: listWidth, height: 22, fontSize: 11, color: muted }}>{props.status.value}</Text>
			<ScrollView style={{ width: width, height: pageHeight - 80, padding: inset, backgroundColor: paper }}>
				<TrackRow index={0} label={props.slot0} trackRequest={props.trackRequest} playing={props.playing} />
				<TrackRow index={1} label={props.slot1} trackRequest={props.trackRequest} playing={props.playing} />
				<TrackRow index={2} label={props.slot2} trackRequest={props.trackRequest} playing={props.playing} />
				<TrackRow index={3} label={props.slot3} trackRequest={props.trackRequest} playing={props.playing} />
				<TrackRow index={4} label={props.slot4} trackRequest={props.trackRequest} playing={props.playing} />
				<TrackRow index={5} label={props.slot5} trackRequest={props.trackRequest} playing={props.playing} />
			</ScrollView>
		</View>
	);
}
