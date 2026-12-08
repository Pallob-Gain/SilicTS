# Canvas drawing through refs

SilicTS exposes a persistent native drawing surface through `@silicts/canvas` and the reusable `Canvas` widget. The simulator executes the same application bytecode; firmware compiles the drawing calls through LLVM and rasterizes paths in native code. This is a Canvas2D subset, not a browser DOM or React runtime.

```tsx
import { createCanvasRef } from '@silicts/canvas';
import { Canvas } from '@silicts/widgets';
import { View, Button, render } from '@silicts/ui';
import { createDisplay } from '@silicts/display';

const drawing = createCanvasRef();
function App() {
	return <View>
		<Canvas ref={drawing} width={160} height={100} />
		<Button onClick={() => {
			const ctx = drawing.current?.getContext('2d');
			if (ctx) {
				ctx.clearRect(0, 0, 160, 100);
				ctx.fillStyle = '#8673ff';
				ctx.fillRect(10, 10, 60, 30);
			}
		}}>Draw</Button>
	</View>;
}
const display = createDisplay();
render(App, { display });
```

Declare refs as module-level constants using `createCanvasRef()` or `createRef<CanvasElement>()`. Import that ref into other modules or pass it through a static component prop. Each ref attaches to exactly one Canvas. `current` is null before `render`, then exposes readonly `width`, `height` and `getContext('2d')`; repeated calls return the same context. Hiding a page retains its canvas. Reset creates a fresh ref/context, and stale native handles cannot draw after disposal. Component-local hooks, callback refs and DOM queries are not implemented.

`width` and `height` describe the immutable bitmap. When omitted, they come from the static style dimensions, then default to 160×160. Style dimensions may independently scale its presentation without changing stored coordinates. Child widgets, such as an album `Image`, draw above the bitmap. A Canvas with a ref cannot also use the older `data` property.

## Supported operations

- Rectangles: `clearRect`, `fillRect`, `strokeRect`, `rect`, `roundRect` (one scalar radius).
- Paths: `beginPath`, `closePath`, `moveTo`, `lineTo`, `quadraticCurveTo`, `bezierCurveTo`, `arc`, `ellipse`, `fill`, `stroke`, `clip`.
- Transformations: `translate`, `rotate`, `scale`, `transform`, six-number `setTransform`, `resetTransform`.
- Drawing state: `save`, `restore`, `reset`, `fillStyle`, `strokeStyle`, `globalAlpha`, `lineWidth`, `lineCap`, `lineJoin`, `miterLimit`.
- Lifecycle: `context.canvas`, `isContextLost()`.
- SilicTS batching extension: `strokeLines(segments: Float32Array)`, with packed `x1, y1, x2, y2` groups for 1..256 independent segments. It begins a new path and strokes using the current style, transform and clip. The complete batch is validated before queuing; invalid data leaves the queue unchanged. Reuse the array for animations: one native submission copies its coordinates into the reserved command queue, with no retained reference to mutable application memory.

Angles use radians. Paths support `nonzero` and `evenodd` fill rules. Colors accept #RGB/#RGBA/#RRGGBB/#RRGGBBAA, numeric comma-separated rgb()/rgba(), transparent, and a small named palette (black, white, red, green, blue, yellow, cyan/aqua, magenta/fuchsia, gray/grey, orange, purple). Unsupported colors and invalid bounded arguments fail explicitly; this subset does not reproduce the browser's silent handling of every invalid setter.

Text measurement/drawing, gradients, patterns, arbitrary compositing modes, shadows, dashed strokes, `Path2D`, hit testing and pixel read/write APIs are not exposed yet. Use `Text` and `Image` children for the existing font/image asset pipeline. There is no runtime font loading or per-pixel TypeScript drawing loop.

## Performance and memory

The SDK sends fixed-size native command records, not reactive nested arrays or JSON. Trusted SDK binding metadata lowers common context methods directly to native command submission, avoiding intermediate SDK calls; stateful operations retain their SDK logic. These context operations are fixed readonly SDK methods rather than replaceable application hooks. Contexts are nominal native capabilities: obtain one through `getContext('2d')`, and retain its identity. Structural implementations and object-spread copies cannot be used as a `CanvasRenderingContext2D`. A wrapper should hold a context and delegate to it instead of implementing or spreading the context interface. The nominal identity is type-only and adds no firmware storage or runtime checks. An owner-thread update publishes a bounded batch; the renderer applies new sequence numbers once, retains the bitmap, and acknowledges commands only after successful rasterization. Touch, scrolling and unrelated redraws reuse the pixels without replaying application drawing. Native ThorVG path rasterization is selected only for context Canvas; SVG/Lottie file loaders are disabled. Non-Canvas firmware omits this runtime and rasterizer support.

A Canvas that is hidden, or inside a hidden `View`, draws nothing. Its commands are still accepted and acknowledged, and state and path commands (colours, line style, transforms, `save`/`restore`, clip and the current path) still apply, so drawing continues from the same state when it is shown again. Pixel operations (`fill`, `stroke`, the rectangle operations and the bitmap clear of `reset`) are skipped: the bitmap keeps what it showed when it was hidden, so redraw it after showing it. The application's own cost of issuing the commands remains; a page that animates only while visible saves that too. Assigning `fillStyle` or `strokeStyle` the colour the context already uses, from its last assignment or from `restore`/`reset`, sends nothing; a new context sends its first colours even when they equal the default black.

The ARGB8888 bitmap costs `width × height × 4` bytes. A 146×146 surface takes 85,264 bytes (about 83 KiB), independent of its child images. Each dimension is 1..1024; the per-surface limit is 524,288 pixels and the aggregate package limit is 1,048,576 pixels. These limits are not a guarantee that the target has enough free memory. Clipping/partial clearing and native rasterization can need temporary storage.

`capacity` is the pending command budget (default 256, maximum 1024); each command is 44 bytes. All canvases share a 128 KiB command budget. Path, transform and saved-state stacks are bounded. Build checks validate static dimensions; live checks preserve handle lifetime and command safety. Split very large drawings across owner turns rather than generating an unbounded command stream. The previous UVM29 retained `data` drawing API remains supported for older packages.

Animate with `requestAnimationFrame` rather than `setTimeout`. On the board a frame starts only after the display transfers of the previous one have finished, at most 60 times a second, so drawing follows the screen instead of piling up behind it. Move by the elapsed time the callback receives, not by a fixed step per frame. See the [async guide](async-guide.md).

See [Music](../examples/music/README.md) for an animation drawn with a ref while PCM or compressed playback runs on native audio workers. Its coarse amplitude windows are intentionally limited to 32 sample reads per visual update; they are not an FFT.
