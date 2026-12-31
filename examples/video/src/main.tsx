// SilicTS baseline JPEG/MJPEG native decode and RGB565 display benchmark.
// Project license not selected. Generated test artwork belongs to this example.
import { View, render } from '@silicts/ui';
import { Video } from '@silicts/widgets';
import { createVideoRef } from '@silicts/video';
import { playMjpeg } from '@silicts/video/mjpeg';
import { createDisplay } from '@silicts/display';
import { info, read } from '@silicts/resources';
import { timer } from '@silicts/system';
const ref = createVideoRef();
function App() { return <View style={{width:320,height:240}}><Video ref={ref} width={320} height={240}/></View>; }
const display = createDisplay();
render(App, { display });
const resource = info('/demo.mjpeg');
if (resource === null) throw new Error('Missing /demo.mjpeg public resource');
let offset = 0;
const source = { async read(bytes: int): Promise<Buffer> { const chunk = read(resource.id, offset, bytes); offset += chunk.length; return chunk; } };
console.log('Native MJPEG fixture started');
const start = timer.getMicroseconds();
const frames = await playMjpeg(ref.current!, source, 24);
const elapsed = timer.getMicroseconds() - start;
console.log('Native JPEG frames:', frames, 'elapsed us:', elapsed, 'fps:', f32(frames) * 1000000 / f32(elapsed));
