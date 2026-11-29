# Application entry points and hardware declarations: package v2

Status: experimental desktop implementation. This extends [package v1](package-v1.md) with an explicit startup function, optional GUI, hardware declarations, logging, and simulated GPIO. Native ESP32 firmware, electrical peripherals, and display drivers are not implemented by the desktop runtime.

Entries without features introduced in later formats retain this encoding. [Package v3](package-v3.md) adds UART resources, [package v4](package-v4.md) adds exceptions/Error values and error-level logging, [package v5](package-v5.md) adds embedded images, [package v6](package-v6.md) adds typed visibility/Progress bindings, and [package v7](package-v7.md) adds serial data events and immutable buffers. [Package v8](package-v8.md) adds external image descriptors; [package v9](package-v9.md) adds source-function calls and native GPIO bindings. The current host accepts all nine versions without changing older binary encodings. Snapshots include `serial`/`serialTx` (empty for v1/v2), aligned `logLevels`, `faulted`, `failure`, and `assets` (empty before v5); v4 documents the common panic-snapshot lifecycle. V6 properties leave older widget record shapes unchanged.

## Header and common payload

The header remains 16 bytes with the same length, CRC-32/ISO-HDLC, little-endian encoding, strict UTF-8, and 1 MiB total package bound as v1. A v2 package uses ASCII `UVM2`, format version `2`, and native ABI `2`. Magic, version, and ABI must agree. The reader retains support for `UVM1`/version `1`/ABI `1`.

The first six payload sections are exactly the v1 constant, state, function, widget, binding, and event tables. Their reference validation and allocation limits remain in force. The v2 widget table may be empty; when nonempty it still requires one root View at index 0 and earlier View parents for all other widgets. An empty widget table requires empty binding and event tables.

After the six tables, append the following fields in this exact order. Trailing bytes remain invalid.

| Field | Encoding and constraints |
| --- | --- |
| Startup function | u16 function index; required and valid, including for a GUI-only application |
| Target | string: u32 byte length followed by UTF-8 |
| Chip | string |
| Board revision | string |
| Buses | u16 count, maximum 16, followed by records below |
| GPIO resources | u16 count, maximum 64, followed by records below |
| Display present | u8 exactly 0 or 1 |
| Display | Present only when the previous field is 1; record below |

The common 65,536-byte individual-string and 4 MiB decoded-string limits include metadata strings. Descriptors are data; the host does not execute a configuration module or TypeScript source.

## Bus records

Each bus occupies 12 bytes:

| Field | Encoding |
| --- | --- |
| Kind | u8: 0 = SPI, 1 = I²C |
| Port | u8 controller number |
| Pin A | u16: SPI SCK or I²C SDA |
| Pin B | u16: SPI MOSI or I²C SCL |
| Pin C | u16: SPI MISO; 65535 means omitted. Must be 65535 for I²C. |
| Frequency | u32 Hz: SPI requires 0 here; I²C requires 1..1,000,000. |

SPI device frequency is specified by the display connection, not the bus declaration. SPI controller ports are 2 or 3; I²C ports are 0 or 1 for the current profiles. Duplicate declarations of the same `(kind, port)` are invalid. Multiple consumers may reference one already-declared bus; constructing another declaration for its controller is not sharing it.

## GPIO records

Each GPIO resource occupies 5 bytes:

| Field | Encoding |
| --- | --- |
| Pin | u16 physical GPIO number |
| Direction | u8: 0 = input, 1 = output |
| Initial level | u8 exactly 0 or 1 |
| Pull | u8: 0 = none, 1 = up, 2 = down |

Inputs start true for pull-up and false otherwise; the encoded initial level must agree. Outputs require pull = none and may start at either level. These are simulation defaults, not measured electrical levels. Resource indices are zero-based record positions and are distinct from physical pin numbers.

## Display record

The record begins with driver string, u16 logical width, u16 logical height, and u8 connection kind. A display must be present if and only if widgets are present.

- Kind 0: virtual connection; no more fields. Allowed only with the desktop target.
- Kind 1: SPI connection: u16 bus index, u16 CS pin, u16 DC pin, u16 reset pin, u32 device frequency in Hz, u8 SPI mode. CS and reset may be 65535; DC is required. The referenced bus must be SPI. Frequency is 1..80,000,000 and mode is 0..3.
- Kind 2: I²C connection: u16 bus index, u8 device address, u16 reset pin. Reset may be 65535. The referenced bus must be I²C; address is 0x08..0x77.

The currently recognized drivers and validation bounds are:

| Driver | Connections | Dimensions |
| --- | --- | --- |
| `virtual` | Virtual, desktop target only | Each axis 1..4096 |
| `st7789` | SPI, or virtual on desktop | Each axis 1..320; at least one axis no greater than 240 |
| `ili9341` | SPI, or virtual on desktop | Exactly 240×320 or 320×240 |
| `ssd1306` | I²C, or virtual on desktop | Width 128; height 32 or 64 |

Recognizing a driver declaration does not install or invoke a physical driver. These records describe the application target; actual firmware must advertise and enforce its implemented drivers before device execution is supported.

## Target and pin validation

This milestone recognizes these exact tuples:

| Target | Chip | Revision | Usable GPIO policy |
| --- | --- | --- | --- |
| `desktop` | `desktop` | `1` | 0..63 |
| `uvm-esp32s3-reference` | `esp32s3` | `1` | 0..21 and 38..48, excluding reserved 0, 3, 19, 20, 45 and 46 |
| `hosyond-esp32s3-2.8cap` | `esp32s3` | `1` | 1, 2, 3, 9..18, 21, 38..48; native USB19/20 and BOOT0 remain reserved |

Hosyond onboard ILI9341 wiring (SPI2 SCK12/MOSI11/MISO13/CS10/DC46, no reset GPIO) also claims backlight45 and FT6336G SDA16/SCL15/reset18/interrupt17 plus I2C0. These are fixed board-policy resources, independently checked by the compiler and package verifier. They activate only when the complete onboard display wiring matches; no additional binary fields are introduced. Older verifier builds that do not know the new board/driver reject them explicitly. Firmware also checks that the package target matches its compiled board identity.

The ESP32 profile is a custom reference configuration assuming an ESP32-S3-WROOM-1 N8R8 module; it does not identify the user's actual board. It also excludes pins 35..37 reserved for that PSRAM configuration. The reference display wiring uses SPI port 2, SCK 12, MOSI 11, CS 10, DC 9, and reset 8. Reference aliases are STATUS_LED = 7, BUTTON = 6, I2C_SDA = 4, and I2C_SCL = 5. The compiler resolves aliases/default wiring to explicit numbers before encoding. These profiles are conservative project policies, not a universal ESP32 GPIO table. Other boards, revisions, or module variants require their own reviewed profiles.

Every used bus signal, GPIO resource, and display control pin must be available in the selected profile. A pin cannot be claimed by two resources, including two signals on the same bus. A display's reference to an existing bus does not claim its signals again. Optional-pin sentinels are accepted only in fields explicitly marked optional.

Validation cannot establish actual wiring, electrical compatibility, physical display presence, or timing. The desktop host simulates the declared resources regardless of whether the declared target is desktop or ESP32-S3. It does not prove compatibility with ESP32 firmware.

## Additional instructions

The 8-byte instruction encoding and register verifier remain unchanged. These opcodes are introduced in v2 and remain available in v3/v4; they are invalid in v1:

| Opcode | Name | Operands and behavior |
| --- | --- | --- |
| 18 | LOG | Append the display conversion of r[a] to the command's log list. b and c must be 0. |
| 19 | GPIO_WRITE | Set output GPIO resource b from boolean r[a]. c must be 0. |
| 20 | GPIO_READ | Set r[a] to the boolean shadow level of GPIO resource b. c must be 0. |

The verifier checks resource references, unused operands, and definite register initialization. GPIO_WRITE requires an output resource, even if an instruction is unreachable. Execution rejects non-boolean writes. GPIO_READ may read an input or output resource; it reads the simulated shadow value and performs no physical I/O.

Binding functions reject all three native opcodes, as well as STORE_STATE. GPIO does not yet provide reactive subscriptions or interrupt callbacks.

LOG is bounded to 256 entries and 65,536 aggregate UTF-8 bytes per command. Exceeding either limit faults the application. Logs also count toward the existing live-string content limit. Logs are protocol data and are never interleaved as raw lines on stdout.

### Source logging API

UVM2 source uses global `console.log(...values)` without an import. Supported arguments are scalar strings, numbers, booleans, and null. The compiler evaluates arguments once in source order, converts each with the shared scalar display conversion, and joins their text with a single space. Each call emits one log entry; zero arguments emit an empty string. Format-placeholder substitution and object inspection are unsupported. Calls may appear in startup or event handlers, but not reactive bindings. `console.error` and Error-value formatting require v4; they do not extend the v2 binary encoding.

This API lowers to the existing CONST/TEXT/ADD operations and one LOG instruction. It introduces no new opcode, binary format version, native ABI, or protocol field. The LOG limits above and existing instruction/produced-string limits still apply; messages appear in the snapshot's `logs` array.

## Startup and lifecycle

On initial load and reset:

1. Verify the complete package before running instructions.
2. Allocate initial scalar state, widgets, bindings, and simulated GPIO levels.
3. Execute the declared startup function once; its return value is ignored.
4. Evaluate all initial text bindings against the resulting state.
5. Emit one snapshot including startup logs and final resource levels.

Startup and initial binding evaluation share the same per-command instruction budget. Cyclic startup code is structurally valid but cannot run past that budget. Startup execution failures produce a faulted panic snapshot in the current host, with metadata retained for reset; they do not produce healthy application state. Reset reruns startup; an ordinary snapshot does not. A headless application may have no widgets, display, states, bindings, or events, but still requires a valid startup function.

Dispose and execution faults release simulated GPIO levels, subscriptions, widgets, and state. The current panic snapshot retains bounded logs already produced by the failing command and records the failure separately; ordinary disposal clears pending output. Immutable package metadata remains available for reset. Execution faults require reset before further application execution. See [v4 lifecycle](package-v4.md#panic-snapshots-and-lifecycle) for the shared diagnostic protocol.

## Desktop protocol additions

`uvm-runtime PACKAGE --inspect` verifies the package and emits one JSON object with `type: "package"` and the same `application` metadata as snapshots (null for v1), then exits. It never mounts the application, invokes startup, or allocates simulated peripheral resources. A CLI can use this to select GUI or headless execution without executing startup twice. Normal execution remains `uvm-runtime PACKAGE [--budget N]`.

Existing commands retain their meaning. New command:

```text
gpio PIN 0
gpio PIN 1
```

PIN is a physical GPIO number, not a resource index. The command accepts only a declared input pin on a mounted, healthy application. It updates its shadow level, runs no application instructions, and returns a snapshot. It does not generate an interrupt or reevaluate bindings. Attempts to drive output pins, undeclared pins, disposed applications, or faulted applications return errors.

The desktop GPIO panel uses this command and shows only acknowledged levels; output levels are read-only. A later application `click` can read the changed input and run handler bytecode. The CLI's `--gui` option can open the inspector for a display-free package, but it adds no display, startup invocation, opcode, or protocol command. Wiring inspection and local console history likewise do not change the binary or runtime protocol contract.

Every success snapshot adds three fields, including for v1:

```json
{
  "application": {
    "target": "desktop",
    "chip": "desktop",
    "revision": "1",
    "buses": [],
    "gpios": [
      {"pin": 2, "direction": "output", "initial": false, "pull": "none"}
    ],
    "display": null
  },
  "gpio": [{"id": 0, "pin": 2, "direction": "output", "value": true}],
  "logs": ["Application started"]
}
```

`application` is null for v1. For v2 it contains the immutable target and resource descriptors, including after disposal. `gpio` reports active resource levels and becomes empty after disposal. `logs` contains only messages produced during the current command; snapshot, GPIO injection and dispose return an empty list. Reset returns the new startup logs.

Bus JSON shapes:

```json
{"kind":"spi","port":2,"pins":{"sck":12,"mosi":11,"miso":null},"frequencyHz":0}
{"kind":"i2c","port":0,"pins":{"sda":8,"scl":9},"frequencyHz":400000}
```

Display JSON has `driver`, `width`, `height`, and `connection`. A virtual connection is null. Physical connection shapes are:

```json
{"kind":"spi","bus":0,"cs":10,"dc":13,"reset":null,"frequencyHz":20000000,"mode":0}
{"kind":"i2c","bus":0,"address":60,"reset":null}
```

Pin numbers in these examples illustrate the encoding; they are not wiring instructions for a particular device. Renderer controls may preview declared dimensions but must not silently rewrite a package's deployment target or hardware plan.
