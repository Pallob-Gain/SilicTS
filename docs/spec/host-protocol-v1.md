# SilicTS host protocol v1

<!-- SilicTS documentation. Project license not yet selected. -->

Testers exchange typed binary frames with the runtime across a process or
console boundary. No side encodes or parses JSON. Frames are used only by:

- the headless runtime (`uvm-runtime PACKAGE`) and LLVM AOT executables;
- `--test-mode` firmware consoles.

In-process hosts use no frames. The GTK simulator's VM worker hands the owned
typed `protocol::Snapshot` (`Runtime::snapshot`) to the window thread, which
mounts `Snapshot::widget_views` exactly as firmware mounts `host_widgets`. The
window sends typed actions: control input (`HostInput`), serial bytes, bench
controls (`SimulatedInput`: GPIO level, ADC, PCNT, encoder edges, loopback
wires) and typed reset/dispose.

Production firmware reads no console input. It delivers touch, serial and
widget input to the runtime directly, and links neither a console reader, the
text command parser nor the frame encoder; `tools/verify-firmware.mjs` checks
all three. Profiling builds (`--profile` or `UVM_TOUCH_PROFILE=1`) read
`profile`, `profile reset`, `reset`, `dispose` and `reboot` and handle them as
typed calls, without frames.

Producer: `runtime/src/protocol.rs` (`Runtime::snapshot` captures the typed
snapshot; `Snapshot::encode`, `snapshot_payload`, `snapshot_frame`,
`command_frame`, `assets_frame` write it). Rust decoder:
`protocol::Snapshot::decode`. JavaScript decoder: `tools/protocol.mjs`
(`FrameReader`, `decodeOutput`, `replyLines`).

## Frames

All integers are little-endian.

| Field | Size | Meaning |
| --- | --- | --- |
| magic | 2 | `00 55` |
| type | u8 | frame type (below) |
| length | u32 | payload length, at most 64 MiB |
| payload | length | type-specific |
| crc | u32 | CRC-32 of type, length and payload (the package CRC-32) |

The leading NUL never occurs in console text. Test-mode firmware can therefore
interleave frames with ordinary UTF-8 log lines on one console. Readers treat
bytes outside frames as text lines. On a CRC mismatch a reader skips the magic
and resynchronizes. Firmware writes frames straight to the console driver,
bypassing newline translation.

| Type | Name | Payload |
| --- | --- | --- |
| 1 | SNAPSHOT | snapshot (below) |
| 2 | ERROR | UTF-8 message |
| 3 | ASSET | asset data for `asset ID` |
| 4 | ASSETS | asset data for `assets` |
| 5 | BENCHMARK | benchmark header, then a snapshot |

## Field encodings

- `count`: u16.
- `name`: u16 byte length, then UTF-8.
- `text` and `bytes`: u32 length, then the content.
- `f32` and `f64`: IEEE little-endian.
- `id`: u16. `0xFFFF` means none.

### Scalars

Scalars begin with a u8 tag:

| Tag | Value |
| --- | --- |
| 0 | null |
| 1 | false |
| 2 | true |
| 3 | number: f64 |
| 4 | string: text |
| 5 | primitive: kind u8, bits u64 (exact native numeric value) |
| 6 | chart: series u8; per series, points u16 then f64 per point |
| 7 | canvas: first sequence u64, commands u16; per command opcode u32, flags u32, eight f32 arguments, color u32 |

States use tags 0–5. Values other than scalars report as a string. Chart and
canvas appear only as control values.

The JavaScript decoder keeps `value` numeric for tag 5. For an integer
outside JavaScript's safe integer range, the state or widget also has an
`exactInteger` decimal string. Use `BigInt(item.exactInteger)` when present
to recover every bit. This adds no bytes to the wire format.

## Snapshot

Static package metadata is not repeated: application wiring, assets and fonts
come from the package itself (`uvm-runtime PACKAGE --describe`, or the package
reader in process). The payload fields are, in order:

1. `version` u8 = 1.
2. `flags` u8: bit 0 disposed, bit 1 faulted.
3. States: `count`; per state `name`, then a scalar.
4. Widgets: `count`. A widget's ID is its index. Per widget:
   - `kind` u8: View, Text, Button, Image, Progress, Slider, TextInput, Switch,
     Checkbox, Dropdown, Calendar, Chart, Gauge, ScrollView, TabView, Tab,
     Canvas, Video (0–17).
   - `parent` id.
   - `text`.
   - Style: u8 length, then the UVM37 style record (see
     [package v37](package-v37.md)), including any reactive style writes.
   - `styleRevision` u32. It changes whenever a reactive binding rewrites the
     style, so a renderer re-decodes the style only when this number changes.
   - `flags` u8:
     - 1: visibility is present
     - 2: visible
     - 4: enabled
     - 8: clickable
     - 16: font
     - 32: progress
     - 64: image
     - 128: control
   - These fields follow in flag order, each only when its flag is set:
     - font: family u8.
     - progress: variant u8 (0 bar, 1 ring; sliders report their value here),
       then value f64.
     - image: asset u16, fit u8.
     - control: configuration u16 length and record bytes, then a scalar value.
5. Updates since the previous command: `count`; per update a widget id and a u8
   code. The codes are 0 text, 1 visible, 2 value, 3 enabled, 4 control,
   5 style.
6. Metrics: instructions u64, bindings evaluated u32, subscriptions u32.
7. Display brightness f64. NaN means no brightness control.
8. GPIO: `count`; per pin: pin u16, mode u8, value u8. The modes are input,
   input-pullup, input-pulldown, output and output-open-drain (0–4).
9. Logs: `count`; per entry: level u8 (log, info, warn, error, debug), then
   `text`.
10. Serial: `count`; per UART: port u8, RX pending u32, TX `bytes`. TX is
    output since the previous snapshot.
11. Failure: u8 presence. When present: kind `name`, error name `name`, message
    `text`, function `name`, pc u32, phase `name`.
12. Peripherals: `count`; per resource: kind u8, pin u16, second pin id. The
    kinds and their trailing fields are:
    - 0 ADC: raw u16.
    - 1 LEDC and 3 MCPWM: duty f64.
    - 2 PCNT: count i32.
    - 4 RMT: transmissions u64, symbols u32, duration µs f64.
    - 5 encoder: count i32, overflow u8.
    - 6 encoder generator: running u8, direction i32, frequency u32,
      transmissions u64, duration µs f64.
13. Simulated wires: `count`; per wire: output pin u16, input pin u16.

The decoder rejects truncated payloads, unknown tags or kinds, and trailing
bytes.

## Asset replies

ASSET and ASSETS frames carry `count` entries. Each entry is:

- id u16;
- format u8: 0 RGBA8, 1 RGB565, 2 RGB565A8;
- width u16 and height u16;
- storage u8: 0 embedded, 1 external, followed for external assets by the
  sidecar path `name` and its CRC-32 u32;
- the pixel `bytes`.

`assets` fails when all pixels together exceed 4 MiB. Request one ID at a time
instead.

## Benchmark replies

A `--benchmark` run replies with one BENCHMARK frame. Its payload is:

1. backend `name`;
2. iterations u64;
3. warmup u64;
4. elapsed nanoseconds u64;
5. instructions u64;
6. the final snapshot payload.

## Console commands

A command is one text line. Each command except `quit` produces exactly one
reply frame: a SNAPSHOT, ASSET or ASSETS frame, or an ERROR frame. Invalid
commands do not execute application code.

| Command | Effect |
| --- | --- |
| `snapshot` | report the current state |
| `click ID` | Button press |
| `change ID VALUE` | Slider percentage 0..100 |
| `input ID true` or `input ID false` | Boolean control value |
| `input ID NUMBER` | numeric control value |
| `input ID text REST` | text value: the rest of the line, verbatim |
| `input ID hex UTF8HEX` | text value as UTF-8 hex, for leading or trailing spaces and control characters |
| `gpio PIN 0\|1` | input pin level |
| `serial PORT HEX` | bytes received on a UART |
| `touch X Y` | logical touch point (firmware test mode) |
| `assets` or `asset ID` | asset data |
| `reset` | remount the application |
| `dispose` | release the application |
| `quit` | exit, with no reply |

Simulator peripheral injection (`adc PIN RAW`, `pcnt PIN COUNT`, `wire OUT IN`,
`unwire OUT`, `encoder-wire`, `encoder-unwire`) uses the same reply rules.

### Test-mode firmware

`--test-mode` firmware accepts `snapshot`, `click`, `change`, `input`, `touch`,
`serial`, `reset`, `dispose`, `reboot`, `profile` and `profile reset`. It does not encode a snapshot after
every command. Only these produce a frame:

- `snapshot` replies with a SNAPSHOT frame;
- a rejected or unknown command replies with an ERROR frame;
- `profile` and `profile reset` print diagnostic text lines and send no frame;
- other commands apply the input and refresh the display without a reply.

Testers send `snapshot` when they need state. Application logs and diagnostics
remain ordinary text lines between frames.

Frames bypass stdio line-ending conversion. On the USB Serial/JTAG console they
are written in 2 KiB chunks, because the driver refuses any single write larger
than its 4 KiB TX buffer. If the host stops reading for one second, the rest of
that frame is dropped rather than stalling the application. Testers detect a
truncated frame from its length and CRC.

## Tools

`silicts run --headless` decodes each frame and prints it as one JSON line, for
people only. The runtime never emits that JSON. Tests use `decodeOutput` for a
whole output buffer, or `replyLines(stream)` for streaming replies, and get the
same object shape: `style` and `config` are decoded from their records.
