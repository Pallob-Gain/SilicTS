# SilicTS package v35

UVM35 uses magic `UVMZ` and numeric format/minimum reader version 35. It retains
the v34 sections and adds one timer mode for animation frames. A program selects
v35 only when it calls `requestAnimationFrame` or `cancelAnimationFrame`; other
programs keep their previous formats.

## Timer operation

Opcode 46 (`SET_TIMER`) keeps its operands: result register, callback register,
and in operand c a register in bits 0–15 and a mode in bits 16–31.

| Mode | Meaning | Since |
| --- | --- | --- |
| 0 | Timeout; the register holds the delay | v10 |
| 1 | Interval; the register holds the period | v10 |
| 2 | Animation frame; the register must be valid, its value is ignored | v35 |

Package validation rejects mode 2 in packages older than v35 and any other mode in
every version. The LLVM lowering accepts modes 0–2 and relies on that package
check. `cancelAnimationFrame` uses opcode 47 (`CLEAR_TIMER`) unchanged.

## Scheduling

An animation frame callback is a timer in the same bounded table: the limit of 65,535
active timers counts timeouts, intervals and frames together, and identities come
from the same counter. As with `clearTimeout` and `clearInterval`, any of the
three clear functions cancels any of the three kinds.

A frame callback waits for the host, not for a deadline. When the host starts a
frame, every frame callback requested so far becomes due with that frame's time:
monotonic milliseconds, the clock behind `timer.getMicroseconds()`. They run in
the same host poll, in request order, each followed by its microtask checkpoint,
before the host renders. Callbacks requested during a frame wait for the next
one. A callback with no parameter ignores the time argument.

Frame callbacks run on the runtime owner like every other callback. They do not
feed a watchdog and cannot interrupt running synchronous code. A request that
only waits for a frame does not keep a headless host alive: frames come only
from a host that renders. Reset, disposal and panic release them with the other
timers.

## Hosts

| Host | When a frame starts |
| --- | --- |
| ESP32-S3 firmware | A renderer is mounted, callbacks are waiting, the previous frame's display transfers have finished, and at least 16,667 µs have passed since the last frame (at most 60 per second) |
| GTK simulator | Callbacks are waiting and at least 16,667 µs have passed since the last frame |
| Headless runtime | Each `frame` console command, for tests |

The firmware owner loop shortens its wait to the time left until the next frame
while callbacks are waiting. Because the frame waits for the display to finish,
a slow screen lowers the frame rate instead of queuing frames.

See the [async guide](../async-guide.md) for the source API and the
[Canvas guide](../canvas-guide.md) for animation.
