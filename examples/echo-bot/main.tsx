// SilicTS echo bot: a cute desk-robot face that listens through the board
// microphone and repeats what it heard.
// The screen is the robot's face; tap it to make the robot giggle.
import { render, state, View, Text, Button } from '@silicts/ui';
import { Canvas } from '@silicts/widgets';
import { display } from './display';
import { width, height, faceWidth, faceHeight, statusHeight, screen, muted } from './layout';
import { faceRef, startFace } from './face';
import { startVoice, pet } from './voice';

const status = state('Waking up...');

function App() {
	return (
		<View style={{ width: width, height: height, backgroundColor: screen, alignItems: 'center', justifyContent: 'center', gap: 6 }}>
			<Canvas ref={faceRef} capacity={1024} style={{ width: faceWidth, height: faceHeight }}>
				<Button onClick={() => pet()} style={{ width: faceWidth, height: faceHeight, backgroundColor: 'transparent', borderWidth: 0 }} />
			</Canvas>
			<Text style={{ width: width, height: statusHeight, fontSize: 12, color: muted, textAlign: 'center' }}>{status.value}</Text>
		</View>
	);
}

render(App, { display });
startFace();
// The voice loop stays on this main owner thread: only it may use the audio
// device and the display. It starts the ear, a worker thread on the other CPU
// core that analyzes every microphone block (worker.ts).
startVoice(text => { status.value = text; });
