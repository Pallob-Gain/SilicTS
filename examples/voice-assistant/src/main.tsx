// SilicTS voice assistant: a desk-robot face that holds a spoken conversation
// with OpenAI's GPT-Live model. Project license not selected.
// Tap the face to call the robot and tap again to hang up. Speech streams to
// the model as it is recorded and the answer streams back as speech: no text
// step in between. Copy config.example.ts to config.ts and add an API key first.
import { render, state, View, Text, Button } from '@silicts/ui';
import { Canvas } from '@silicts/widgets';
import { display } from './display';
import { width, height, faceWidth, faceHeight, statusHeight, screen, muted } from './layout';
import { faceRef, startFace } from './face';
import { startVoice, tap } from './voice';

const status = state('Waking up...');

function App() {
	return (
		<View style={{ width: width, height: height, backgroundColor: screen, alignItems: 'center', justifyContent: 'center', gap: 6 }}>
			<Canvas ref={faceRef} capacity={1024} style={{ width: faceWidth, height: faceHeight }}>
				<Button onClick={() => tap()} style={{ width: faceWidth, height: faceHeight, backgroundColor: 'transparent', borderWidth: 0 }} />
			</Canvas>
			<Text style={{ width: width - 16, height: statusHeight, fontSize: 12, color: muted, textAlign: 'center' }}>{status.value}</Text>
		</View>
	);
}

render(App, { display });
startFace();
// The voice loop stays on this main owner thread, which alone may use the audio
// device and the display. Network replies arrive on the same owner.
startVoice(text => { status.value = text; });
