// SilicTS video playback from an SD card. Project license not selected.
import { View, Text, render, state } from '@silicts/ui';
import { Video } from '@silicts/widgets';
import { createVideoRef, type VideoSurface } from '@silicts/video';
import { playVideoFile } from '@silicts/video/file';
import { createDisplay } from '@silicts/display';
import * as fs from '@silicts/fs/promises';

const video = createVideoRef();
const message = state('Opening /sd/video');
const detail = state('Insert a FAT card before startup');

function App() {
	return (
		<View style={{ width: 320, height: 240, backgroundColor: '#000000' }}>
			<View visible={message.value !== ''} style={{ width: 320, height: 240, padding: 20, gap: 10, justifyContent: 'center', backgroundColor: '#0d1927' }}>
				<Text style={{ fontSize: 12, color: '#63cced' }}>SilicTS   /   SD VIDEO</Text>
				<Text style={{ fontSize: 20, color: '#ffffff' }}>{message.value}</Text>
				<Text style={{ fontSize: 14, color: '#bbcbdb' }}>{detail.value}</Text>
			</View>
			<View visible={message.value === ''} style={{ width: 320, height: 240 }}>
				<Video ref={video} width={320} height={240} />
			</View>
		</View>
	);
}

async function run(surface: VideoSurface): Promise<void> {
	await fs.mount('sd');
	try {
		const folder = await fs.opendir('/sd/video');
		let found = 0;
		let played = 0;
		for await (const entry of folder) {
			if (!entry.isFile()) continue;
			const name = entry.name.toLowerCase();
			const mp4 = name.endsWith('.mp4');
			if (!mp4 && !name.endsWith('.mjpeg') && !name.endsWith('.mjpg')) continue;
			found++;
			const path = '/sd/video/' + entry.name;
			console.log('Opening', path);
			message.value = '';
			try {
				const frames = await playVideoFile(surface, path);
				if (frames === 0) throw new Error('Empty video');
				console.log('Played', frames, 'frames from', path);
				played++;
			} catch (error) {
				if (error instanceof fs.FsError) console.error('Skipped', path, error.code, error.message);
				else if (error instanceof Error) console.error('Skipped', path, error.message);
				else throw error;
			}
		}
		console.log('Videos played:', played, 'of', found);
		if (played === 0) {
			message.value = found === 0 ? 'No videos found' : 'No playable videos';
			detail.value = found === 0 ? 'Put MP4 or MJPEG files in /video' : 'Check the serial log for details';
		}
	} finally {
		await fs.unmount('sd');
	}
}

render(App, { display: createDisplay() });
try {
	await run(video.current!);
} catch (error) {
	message.value = 'Cannot open SD video';
	if (error instanceof fs.FsError) detail.value = error.code + ' ' + error.message;
	else if (error instanceof Error) detail.value = error.message;
	else throw error;
	console.error(message.value, detail.value);
}
