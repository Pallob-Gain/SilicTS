# Package v30: Canvas2D and captured UI callbacks

UVM30 uses magic `UVMU` with numeric/minimum version 30. It retains the UVM29 binary section layout. Packages without these features retain their previous version selection.

## Persistent Canvas descriptor

Widget kind 16 accepts a native descriptor `{ "mode": "2d", "capacity": 256, "width": 160, "height": 160 }`. Mode distinguishes persistent drawing from UVM29 retained eight-number rows. No chart/data binding is allowed for a context Canvas. Capacity is 1..1024; dimensions are 1..1024, with at most 524288 pixels per surface and 1048576 pixels in the package. General and fixed-builder validation enforce the same metadata contract.

Trusted native imports (version 1):

- `silicts.canvas.acquire(widget)`: mount-bound opaque handle, kind19; only a configured context Canvas is valid.
- `silicts.canvas.mounted(handle)`: whether that owner/mount still contains the surface.
- `silicts.canvas.command(handle, opcode, a, b, c, d, e, f, g, h, color, flags)`: append a validated fixed record.

Native records are repr(C), 44 bytes: opcode u32, flags u32, eight f32 arguments and RGB color u32. Unused fields are zero. Inputs are finite and bounded; runtime guards protect aggregate queued storage, path/state/clip limits and composed transforms. Drawing is effectful and cannot run inside pure bindings. Handles cannot cross thread owners.

Opcodes 0..30 are beginPath, closePath, moveTo, lineTo, quadraticCurveTo, bezierCurveTo, arc, ellipse, rect, fill, stroke, fillRect, strokeRect, clearRect, save, restore, setTransform, transform, resetTransform, fillStyle, strokeStyle, globalAlpha, lineWidth, lineCap, lineJoin, miterLimit, clip, reset, translate, rotate, scale. Arc/ellipse flag is counterclockwise; fill/clip flag is evenodd; cap/join flags select the documented enum. Paint color is 0xRRGGBB and argument0 is opacity.

Owner-boundary publication exposes a borrowed `{first_sequence,commands}` prefix. Rendering must preserve persistent pixels and apply each sequence once; hosts acknowledge only a successfully applied prefix. JSON simulator snapshots carry `firstSequence` and structured command records. Snapshot reads alone do not consume drawing. Reset/dispose retire capabilities and pending commands before resource reuse. Native callback/render threads never execute application code.

## Captured widget callbacks

`silicts.ui.bindEvent(widget, callable)` version1 binds a verified lexical closure to the widget's existing declared event function. The function identity must match the event table, captures must match its callable metadata, and the remaining event arity is zero for buttons or one for typed native controls. Dynamic receivers and rest event arguments are rejected. Dispatch uses the ordinary interpreter/LLVM call path with captured cells followed by owned event arguments. Reset/disposal release these owner-local captures; they are GC roots while bound. Older callback layouts and capture-free event behavior remain supported.

The Canvas renderer and command validator are selected only when used. This format adds no browser/React dependency and does not execute JavaScript source at runtime.
