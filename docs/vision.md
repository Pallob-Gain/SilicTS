# SilicTS

**A TypeScript/TSX platform for native embedded applications and desktop simulation.**

The goal is to write embedded applications in TypeScript and optional TSX, compile them through the portable `.uvm` intermediate format to native machine code, and test them in the desktop simulator. uVM remains the name of the bytecode format and interpreter. Applications can use a native reactive interface or perform display-free computation and hardware work.

> **Project status:** The experimental platform includes a restricted TypeScript/TSX compiler, verified UVM1 through UVM13 packages, a Rust interpreter, LLVM AOT, a GTK4 simulator, and ESP32-S3 reference firmware. UVM13 adds ordinary records/arrays, source-library parameter and module forms, classes with modern decorators, and Promise chaining/combinators. The shared LVGL renderer draws retained widgets and lazy image assets in the desktop and device hosts. Generated native bindings support a documented subset of C/C++ APIs and an Arduino TFT_eSPI recipe. GPIO edge callbacks, ADC, PWM/LEDC, MCPWM, PCNT, RMT, UART, and display drivers are implemented for the reference firmware; actual wiring, display orientation, memory peaks, and performance still require a chosen board. The simulator includes GPIO/peripheral/wiring/serial inspectors, console output, native PTY/COM-pair transports, and exception panic/reset. The 800x480 Smart Hub exercises five retained screens. Desktop tests and successful firmware links do not establish physical hardware behavior.

Use the [repository README](../readme.md) for current commands, [package v1](spec/package-v1.md) for shared instruction semantics, [package v2](spec/package-v2.md) for startup/hardware contracts, [package v3](spec/package-v3.md) for UART resources and callbacks, [package v4](spec/package-v4.md) for exceptions and panic diagnostics, [package v5](spec/package-v5.md) for embedded images, and [package v6](spec/package-v6.md) for retained visibility and Progress. This document retains the longer-term goals and identifies proposals separately from implemented behavior.

## Vision

LLVM AOT lowers a verified `.uvm` package into native functions linked with shared Rust runtime services. Desktop executables and ESP-IDF reference firmware have separate build commands. See the [AOT guide](aot-guide.md), [firmware guide](../platforms/esp32s3/README.md), and [native ABI](spec/aot-abi-v2.md). The interpreter remains available for portable packages; native executables are specific to their target ABI. LVGL renders both desktop and firmware displays. Native library installation and supported C/C++ signature discovery generate bindings without library-specific compiler branches. Physical validation and performance measurements still require a chosen board.

SilicTS aims to bring the developer experience of modern web application frameworks to resource-constrained embedded devices. Desktop execution and an ESP32-S3 reference firmware build are implemented. Other microcontrollers and desktop backends remain longer-term targets for the shared runtime and bytecode format.

The application should be independently deployable from the native firmware. Developers should be able to update application logic and interfaces without rebuilding the entire firmware image.

Independent application transfer remains a deployment goal. The current firmware embeds the interpreted or AOT application at build time, so either mode currently requires rebuilding its firmware image after application changes. Native AOT additionally requires a new link; dynamic native loading is not implemented.

## Design goals

- Compile a practical subset of TypeScript and TSX into a compact, versioned bytecode format.
- Execute application logic inside a lightweight, isolated virtual machine.
- Provide React-inspired components, JSX, reactive state, event handlers and reusable UI elements.
- Update only affected UI properties or subtrees using fine-grained reactive dependencies rather than a virtual DOM.
- Render native widgets directly on embedded displays, including touchscreen support.
- Expose hardware peripherals through a controlled native API.
- Keep memory usage, execution overhead and scheduling behavior measurable and predictable.
- Support application updates independently of the base firmware and enable desktop development and testing.

## Architecture

The implemented path separates application startup from optional presentation:

```text
main.ts + local TS/TSX/PNG imports + selected target profile
    -> TypeScript checking and SilicTS lowering
    -> Versioned instructions + startup + optional widgets/assets + hardware declarations
    -> Rust verification and execution
       -> interpreter or LLVM native functions with shared runtime services
       -> bounded logs/errors, simulated or physical GPIO, UART RX/TX/callbacks
       -> optional widgets rendered by shared LVGL for GTK or ESP-IDF
```

The implemented execution paths share package verification, runtime services, and rendering:

```mermaid
flowchart TD
    A[TypeScript / TSX application] --> B[Compiler]
    B --> C[Verified package and resources]
    C --> D[Rust interpreter]
    C --> L[LLVM AOT functions]
    D <--> E[Shared runtime and reactive state]
    L <--> E
    E --> F[Shared LVGL renderer]
    E <--> H[Platform GPIO / UART / native libraries]
    F --> G[GTK4 desktop preview]
    F --> I[ESP-IDF partial RGB565 display]
    H --> J[Desktop simulation or ESP32-S3 drivers]
```

| Subsystem | Implemented behavior | Future work |
| --- | --- | --- |
| Compiler | TypeScript parser/checker, static module and resource analysis, AST lowering to uVM instructions | Optimizing IR and a broader supported language |
| LLVM AOT | Verified packages to LLVM IR, native numeric arithmetic, proven scalar call specialization, ESP-IDF firmware and device measurements | Broader call specialization and lower managed indexing/allocation costs |
| Virtual machine | Rust register interpreter with supported scalar/managed values, ordinary objects/arrays, bounded cycle collection, explicit throw/catch/finally, bounded storage, verification and optional instruction budgets | Complete heap accounting, incremental collection, production scheduling, and broader value semantics |
| Reactive engine | Compiled text/visibility/Progress bindings, runtime state-read tracking, one deduplicated flush after an event | Dynamic component ownership, structural updates and broader scheduling |
| GUI | Retained TSX controls and native LVGL widgets, bounded images, RGB565 strip output and calibrated physical touch | More controller families, widgets and animation APIs |
| Hardware integration | Typed chip/board descriptions, validated wiring, GPIO/peripheral APIs, UART COM/PTY transports, bounded SPI/I2C transfers with explicit simulated responses, and reference ESP-IDF adapters | Dynamic resource creation, more device drivers, and physical board validation |
| Scheduling | Optional instruction budgets, yielding, cancellable execution, watchdog handover, async/await, Promise reactions and array combinators, timers, supported Date operations, and monotonic microseconds | Production real-time policy, custom thenables/Promise subclasses, and broader Date APIs |
| Development tools | Build/inspect/run, LLVM AOT and firmware commands; native library add/bind; TypeScript declarations and host inspectors | Device deployment, debugger and editor extension |

The compiler runs on the desktop. A lightweight on-device compiler and browser-accessible editor can be considered later; running the full Microsoft TypeScript compiler on the MCU is not an initial goal.

## Example application

The current entry point declares resources and explicitly mounts a component. This `main.ts` uses the custom reference profile's default SPI display wiring when compiled with `--target uvm-esp32s3-reference`:

```ts
import { createDisplay } from "@silicts/display";
import { render } from "@silicts/ui";
import { App } from "./app";

const display = createDisplay({ driver: "st7789", width: 320, height: 240 });
render(App, { display });
```

An explicit `connection` can reference a bus opened with `spi.open(...)` or `i2c.open(...)` and specify controller pins and display control pins/address. Connections must match the selected driver. The same static bus declarations support [general transfer APIs and reusable source drivers](bus-libraries-guide.md). The [counter entry](../examples/counter/src/main.ts) demonstrates explicit SPI wiring through `target.pins` aliases. A virtual desktop display is demonstrated by [the desktop entry](../examples/desktop/src/main.ts).

The imported `app.tsx` uses the implemented signal API:

```tsx
import { state } from "@silicts/core";
import { View, Text, Button } from "@silicts/ui";

export function App() {
    const count = state(0);

    return (
        <View style={{
            flex: 1,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: "#101010"
        }}>
            <Text style={{ fontSize: 32 }}>
                Counter: {count.value}
            </Text>
            <Text>Double: {count.value * 2}</Text>
            <Button onClick={() => count.value++}>Increase</Button>
            <Button onClick={() => count.value--}>Decrease</Button>
            <Button onClick={() => count.value = 0}>Reset</Button>
        </View>
    );
}
```

When `count.value` changes, the runtime reevaluates the two dependent text bindings. The component does not execute again, and the retained widget tree remains in place. The native GUI backend handles layout and drawing. The legacy `state` export from `@silicts/ui` remains available; `@silicts/core` also supports state in display-free programs.

Signals expose live values; this is not React's state snapshot model. The API is implemented but experimental, and is not a promise of production API stability.

A display-free `main.ts` can instead use startup computation and simulated hardware:

```ts
import { gpio } from "@silicts/hardware";
import { target } from "@silicts/target";

const led = gpio.output({ pin: target.pins.STATUS_LED, initial: false });
led.write(true);
console.log(led.read());
```

This example uses the reference target's alias and emits no display or widgets. By default, the CLI runs its package without a GUI; `run --gui` opens a native host inspector without adding an application display. Global `console.log(...values)` and `console.error(...values)` require no import and record bounded diagnostics for supported values in the `logs` array with aligned severity metadata. UVM13 includes object/array summaries; it does not add recursive object inspection. Resource setup is static entry-level configuration: the compiler emits declarations, the platform host configures simulated or physical resources before startup, and reset/dispose manage their lifetime. Dynamic resource creation is not supported.

The [peripheral example](../examples/peripherals/src/main.tsx) keeps a local component beside its entry-level GPIO handles. The simulator can change an input's virtual level, then an application button executes bytecode to read it, drive an output, update text, and log the result. That example has no GPIO edge subscription. Applications can register onChange explicitly; the [GPIO workbench](gpios-guide.md) demonstrates interrupts, ADC, LEDC/PWM, MCPWM, PCNT and RMT. Applications can explicitly schedule polling with the implemented [timer APIs](async-guide.md). The Wiring tab shows compiled SPI/I2C/display declarations. General bus simulations consume explicitly queued replies through the [headless protocol or Rust injection APIs](bus-libraries-guide.md); there is no GTK bus-response editor yet.

UART is an implemented byte-oriented event source: `uart.open` declares a controller and pins, `onData(buffer => { ... })` delivers each received byte chunk directly, and `write(...)` sends a received buffer, byte, or UTF-8 string. Immutable buffers support length, numeric indexing, and UTF-8/hex conversion. Legacy `onReadable`/`read()` FIFO behavior remains supported. The [serial guide](serial-guide.md) explains native Linux/POSIX PTYs, Windows COM pairs, and optional explicit TCP connections. These transports do not provide embedded UART drivers or reproduce electrical timing.

Application code can catch explicit throws, inspect immutable Error names/messages, and use `console.error` without stopping execution. Finally blocks run after normal completion, explicit throws/rethrows, and callback returns, with the usual return/throw override behavior. Uncaught throws and fatal VM traps release resources and produce visible panic diagnostics with a reset path. Static configuration errors and runtime limits remain outside application catch/finally handling. See [application errors and recovery](error-handling.md) for the exact subset and example.

PNG images and icons use relative default imports and static `<Image source={asset} />` widgets. The compiler emits referenced pixels (RGBA8 for desktop builds, the RGB565 panel format for board targets, see [package v36](spec/package-v36.md)) inside the `.uvm` file or as adjacent compiled assets, so execution never depends on source PNG folders. Shared LVGL implements image sizing, contain/cover/stretch, transparency, and bounded residency. Firmware can read external pixels from its asset partition. Generic application file access, imported fonts/audio, animation, and compressed asset formats remain future work; see the [assets guide](assets-guide.md).

The [Smart Hub example](smart-hub-guide.md) combines these features in a five-screen 800×480 interface: Overview, EV charging, Smart Home, Smart Meter, and Climate. Boolean non-root View visibility retains pages and their state while hiding their layout/input; Progress receives finite percentages from the VM. Static rounded cards, bold text, and alignment provide the dashboard appearance. All readings and controls are fixtures or explicit simulated actions: there is no physical device control, wall-clock charging, audio playback, or added timer.

## Compiler

Implemented compilation pipeline:

```text
main.ts + supported local imports + target profile
    -> TypeScript parser and semantic checking
    -> Static configuration, module and supported-subset validation
    -> Startup, binding, handler and reachable helper instruction generation
    -> Normalized hardware metadata and compile-time PNG decoding
    -> The version required by used features, including UVM13 ordinary source libraries
```

The current executable subset includes numbers, booleans, strings, null, distinct UVM13 undefined values, local variables, supported control flow, scalar state, typed bindings, event handlers, logging, GPIO read/write, and UART callbacks. Ordinary synchronous/async functions support optional/default/rest parameters, binding patterns, generic signatures, and overload declarations with an implementation. Named/default imports, namespace member references, re-exports, and supported JavaScript source resolve through the module graph. Modules initialize once in dependency order, including supported top-level effects; only reachable helper bodies are emitted. Restricted Error values and explicit throw/catch/finally work across helper calls; finally lowers to existing instructions and handlers. Hardware configuration remains static; widget styles are compiled records whose state-dependent values update through typed reactive bindings. One root component may supply a static JSX tree.

Named child components with state/static scalar props expand at compile time into the retained tree. Dynamic component props and structural JSX changes remain future work. UVM10 introduced supported function values, lexical closures, async/await, Promise executors, timers, and Date. UVM13 adds Promise reactions and array combinators; the [async guide](async-guide.md) separates implemented APIs from broader JavaScript compatibility. UVM11 introduced fixed ArrayBuffers, nine numeric typed arrays, DataView, and a mutable Buffer subset; see the [buffer guide](buffer-guide.md). UVM13 adds bounded ordinary records/arrays, core string/Math/JSON operations, and [user classes with modern decorators](classes-guide.md). The [source-library guide](libraries-guide.md) describes supported operations, source-package resolution, and limits. Arbitrary npm/Node/browser compatibility is not implied.

Helpers can exchange supported managed values and opaque hardware handles; nonscalar values cannot enter scalar state. Resource creation remains static at entry top level. Handler captures of scalar state are lowered to stable state IDs. Pure binding helpers track callee state reads and reject transitive side effects, including access to mutable collections and getters. Supported loops and labelled statements preserve `break`/`continue` targets and finalizers for exited protected regions. `for...in`, `for...of`, and bounded `for await...of` adaptation of built-in iterables are documented in the [collections guide](collections-guide.md). Unsupported syntax, including generator functions and custom Symbol iterator protocols, is rejected rather than passed to a JavaScript engine. Full JavaScript/TypeScript compatibility is not claimed.

The GPIO SDK's `read`, `write`, and `toggle` functions are ordinary TypeScript source compiled into the application. Trusted native declarations connect read/write to the VM's GPIO operations; opaque handles cannot be fabricated from application object shapes. SPI/I2C/UART/display configuration and UART operation/callback signatures now belong to their SDK modules, resolved by a generic binding registry. UI and language primitives retain dedicated lowering. See [modules and executable SDK code](modules-guide.md) for this incremental boundary.

The frontend reuses TypeScript and the current lowering backend is JavaScript. A separate optimizing IR or Rust compiler backend would be a future design change, not an existing subsystem.

## Virtual machine

A Rust register VM is implemented with runtime checks on tagged scalar and managed values, including bounded ordinary records/arrays and class state. Numbers use f64; UVM13 bitwise operations apply JavaScript's 32-bit conversions without introducing separate integer storage types. The production instruction set remains open to comparison with other runtime designs using representative benchmarks.

UVM1 through UVM9 use fixed 8-byte instructions, constant-pool references, and separate function and widget tables. UVM2 adds explicit startup and bounded LOG/GPIO_WRITE/GPIO_READ instructions; UVM3 adds UART descriptors, readable callback references, and SERIAL_READ/SERIAL_WRITE. UVM4 adds an exception-handler table and Error/THROW/LOG_ERROR instructions. UVM5 appends RGBA8 assets and Image references; UVM6 adds typed property bindings and Progress descriptors. UVM7 adds data-event buffers; UVM8 adds external asset manifests. UVM9 appends callable and versioned native-import tables with CALL, GPIO_HANDLE, and NATIVE_CALL instructions. Calls allow at most 32 arguments and 32 active frames including the root frame, sharing execution/allocation budgets. Explicit throws propagate to callers; fatal traps bypass application handlers. Older feature sets retain their existing encodings. UVM24 adds [global native numeric types](numeric-types.md) with wrapping integer arithmetic and checked conversions; UVM25 adds [packed numeric storage](packed-memory-guide.md). Ordinary TypeScript `number` remains binary64. Compact 32-bit instruction words remain a proposal.

UVM10 through UVM13 retain the eight-byte instruction layout. UVM10 adds resumable async functions and managed scheduling; UVM11 adds binary-memory operations; UVM12 adds GPIO/peripheral descriptors. [UVM13](spec/package-v13.md) adds undefined constants, receiver/rest metadata, ordinary value operations, receiver-aware calls, and Promise reaction operations. Classes, inheritance, accessors, and modern decorators lower to ordinary functions and those shared value operations. Interpreter and LLVM AOT use the same bounded runtime implementations.

An implemented state update has the following symbolic shape; constant and state names below stand for table indices:

```asm
LOAD_STATE R0, count
CONST R1, one
ADD R2, R0, R1
STORE_STATE R2, count
RETURN R2
```

`STORE_STATE` records changed state. After an event completes, the runtime reevaluates affected bindings once and sends changed text properties. Initial state and widgets come from package tables. The authoritative instruction encoding is in the package specifications, not this symbolic example.

### Runtime safety and memory management

Implemented checks include package versions/CRC, instruction/reference and exception-handler verification, definite register initialization, value-type checks, optional per-command instruction budgets, bounded managed values/strings/logs/images, hardware resource validation, and whole-application cleanup. Explicit throws and supported Promise rejections use application catch/finally handling; fatal VM traps and resource limits release resources independently and require reset. Panic diagnostics have an independent bound so log exhaustion cannot hide the reason. CRC is not authentication. Managed payload, asset-byte, and native image-cache bounds are not complete accounting of every host allocation, and the desktop interpreter is not a security-audited embedded sandbox.

Ordinary containers, class state, and binary memory use bounded reference-counted storage. Acyclic references release normally; a bounded owner-thread collector also reclaims unreachable managed cycles. Oversized or borrowed graphs defer collection, and unresolved Promise-adoption obligations remain rooted. Reset, disposal and panic cleanup sever deferred graphs. See [memory stability](memory-stability.md) and the [library guide](libraries-guide.md#ownership-and-limits) for current quotas and ownership rules.

Production design must extend those checks to:

- Maintain verification as new instructions, dynamic objects and native resources are introduced.
- Keep native resources behind validated handles and per-application capabilities.
- Enforce instruction budgets, memory quotas, execution time limits and bounded native calls; yield cooperatively to the scheduler.
- Design explicit ownership and cleanup for components, subscriptions, event handlers, closures and native resources.
- Evaluate incremental collection and arenas where lifetime boundaries justify them; preserve current reference-counted ownership, bounded cycle collection and quotas during that work.
- Handle invalid bytecode, allocation failure and application faults without compromising native control tasks.
- Treat application packages as untrusted unless verified; production deployment should support integrity/authenticity checks and rollback.

## Reactive GUI framework

SilicTS should draw inspiration from React's component syntax, SolidJS's fine-grained reactivity and Svelte's compile-time optimizations, without requiring those frameworks at runtime.

The implementation compiles binding expressions and records their state reads during execution, including conditional expressions that change dependencies. Events batch writes before a deduplicated binding flush for text, Boolean View visibility, and numeric Progress values. Hidden pages retain bindings/subscriptions and continue to receive relevant updates; navigation does not rerun startup. Reset/dispose release whole-application subscriptions. Compile-time dependency optimization, dynamic component ownership, structural conditional branches and keyed lists remain design work with their own lifecycle rules.

### GUI features

| Implemented renderer scope | Later capabilities |
| --- | --- |
| View, Text, Button, static Image, ring/bar Progress | Additional native widgets |
| Scalar state, retained screens, and named child components with state/static scalar props | Dynamic component props, slots, and general routing |
| Native button click events | Physical touch, charts and richer input widgets |
| Basic flex layout, static rounded borders/font styles, bundled LVGL fonts, and PNG images | Grid, application font imports, shadows, gradients, animations and transitions |
| Conditional text and retained View visibility | Structural conditional rendering, lazy mounting and reactive keyed lists |
| Retained widget updates and whole-app reset | Async/await, hot reload and debugger |

A full HTML/CSS engine, DOM and browser are explicitly outside the initial scope.

### Renderer abstraction

The Rust GTK4 host links the portable VM and presents completed LVGL pixels. Shared Rust scene code validates snapshots, preserves uVM layout, maintains stable hit-test IDs, and requests only clipped-visible image assets. The native bridge creates real LVGL objects, labels, buttons, images, bars, and arcs. GTK owns host controls and inspectors; Cairo only blits the application framebuffer. The firmware host stages partial RGB565 flushes in PSRAM for a native display task, with no full framebuffer in the shared renderer.

The implemented `uvm_lvgl::Renderer` accepts asset metadata, `sync(&snapshot)`, and `render(width, height, enabled, load_asset, flush_pixels)`. Hosts choose `PixelFormat::Bgra8888` or `PixelFormat::Rgb565`, and use `hit_test(x, y)` to forward stable Button IDs to the VM. An image LRU budget, 32-row draw buffer, bounded font combinations, serialized LVGL calls, and reset/disposal cleanup define the current resource boundary. These limits are not a total process heap quota.

See [the shared renderer](../platforms/lvgl/README.md) for setup, native ABI, memory accounting, and tests, and [the integration decision](decisions/0012-firmware-lvgl-and-native-libraries.md) for host and library ownership.

## ESP32-S3 integration

The implemented `uvm-esp32s3-reference` target is a custom description assuming a WROOM-1-N8R8 module and example external display wiring. It does not identify the user's eventual board. Its TypeScript chip/board files describe pin capabilities, exposed/reserved pins and aliases. The compiler resolves those into package metadata, and the desktop runtime checks the supported profile again. A declared capability such as ADC or interrupts does not provide an executable API for it.

The desktop host simulates GPIO, transports UART bytes, and previews the declared display. The reference ESP-IDF host configures physical GPIO/UART, supports bounded general SPI/I2C transactions, and drives ST7789 through SPI using LVGL RGB565 strips. The firmware command builds native ELF/application/merged flash images; it does not flash a connected device. Physical touch drivers remain unsupported. Target selection fixes the package's hardware description; resizing its desktop preview or choosing a COM endpoint does not retarget the package. Simulated bus replies test application behavior without claiming electrical timing or device presence.

The following considerations guide validation and expansion of the reference hardware port:

The ESP32-S3 is the first hardware target. It has two CPU cores running up to 240 MHz and 512 KiB of internal SRAM, of which only a portion is available to application code. An 8 MiB or 16 MiB PSRAM variant is preferred for GUI development; actual module capacity must be verified.

Keep latency-sensitive VM structures, stacks and native control buffers in internal SRAM where appropriate. Place large GUI resources, application heaps and framebuffers in PSRAM or flash where supported by the display driver and access pattern.

### Display memory

For an RGB565 full-screen framebuffer:

```text
Memory in bytes = width × height × 2 × number of framebuffers
```

| Resolution | Single buffer | Double buffer |
| --- | ---: | ---: |
| 320 × 240 | 150 KiB | 300 KiB |
| 480 × 320 | 300 KiB | 600 KiB |
| 480 × 480 | 450 KiB | 900 KiB |
| 800 × 480 | 750 KiB | 1,500 KiB |
| 1024 × 600 | 1,200 KiB | 2,400 KiB |

These are exact framebuffer sizes, not total runtime memory requirements. The reference ST7789 path uses a 32-row partial buffer: 20,480 bytes at 320-pixel-wide RGB565. Continuous RGB scanout on other display interfaces may still require full framebuffers. Benchmark PSRAM bandwidth, DMA/cache contention, redraw latency and actual frame rate on the selected display hardware.

### Real-time control

Native firmware should own time-critical peripherals and control loops, such as motor control, encoder processing and PID. Application bytecode should interact with those services through bounded APIs and FreeRTOS queues rather than execute safety-critical control directly. VM and native tasks may be assigned to different cores where beneficial, but core pinning alone does not guarantee hard real-time performance.

## Application deployment

Implemented desktop workflow, from the repository root:

```bash
node tools/silicts.mjs targets
node tools/silicts.mjs build examples/counter/src/main.ts --target uvm-esp32s3-reference -o out/counter.uvm
node tools/silicts.mjs inspect out/counter.uvm
node tools/silicts.mjs run out/counter.uvm

node tools/silicts.mjs build examples/headless/src/main.ts --target uvm-esp32s3-reference -o out/headless.uvm
node tools/silicts.mjs run out/headless.uvm
node tools/silicts.mjs run out/headless.uvm --gui

npm run build:peripherals
node tools/silicts.mjs run out/peripherals.uvm

npm run build:serial
node tools/silicts.mjs run out/serial.uvm

npm run build:exceptions
node tools/silicts.mjs run out/exceptions.uvm

npm run build:assets
node tools/silicts.mjs run out/assets.uvm

npm run sim:smart-hub
```

`inspect` validates metadata without executing startup. `run` opens the native GUI for display or UART packages; display-free packages without UARTs print their startup snapshot and exit without a window. `--gui` explicitly opens the host inspector; `--headless` prints snapshots and exits even for a UART package. GUI modes use the native Rust simulator; COM access is handled directly by Rust. Startup executes once on mount and again on reset. `--target` is a build selection, while preview sizes and serial endpoints are host settings. Legacy direct `App.tsx` compilation remains available as UVM1 without `--target`.

The `firmware` command builds an ESP-IDF image with an embedded VM or AOT application and a separate external-asset partition. Manual flashing uses ESP-IDF tooling and the generated flash arguments after board/wiring selection. Independent package transfer, atomic activation, authentication, recovery and rollback remain production deployment work; no `deploy` command implements them today.

## Repository structure

```text
SilicTS/
  compiler/           # TypeScript frontend, analysis, bytecode generation
  aot/                # Verified packages to LLVM native functions
  runtime/            # Shared verifier, VM/AOT services and reactivity
  gui/                # Renderer contract
  hardware/           # Chip/board descriptions and validation catalog
  platforms/
    desktop-rust/     # GTK4 simulator with in-process VM and LVGL preview
    lvgl/             # Shared retained renderer and native LVGL bridge
    esp32s3/          # Reference ESP-IDF firmware host and drivers
    desktop/          # Archived Python/Tk host
  sdk/                # Executable SDK modules and native/resource catalogs
  tools/              # Build, inspect, run, AOT, firmware and library commands
  examples/           # UI, peripherals, UART, native libraries and LLVM AOT
  tests/              # Compiler/runtime/native/renderer integration tests
  docs/               # Architecture, binary specifications and decisions
  reference/moddable/ # Preserved upstream SDK; not linked into SilicTS
  readme.md
```

The implemented reference ESP32-S3 host lives under `platforms/esp32s3/`. Additional device targets and desktop/WebAssembly backends depend on resources and backend support. Portable instructions do not imply that every target supplies the same hardware capabilities. Profile changes must keep compiler catalogs, runtime validation and the package contract aligned.

## Development roadmap

| Milestone | Status | Acceptance boundary |
| --- | --- | --- |
| Prototype contracts | Implemented, experimental | UVM1 through UVM13 value/resource/asset/property/serial/call/async semantics, verification, desktop protocol and explicit limitations are documented. |
| Desktop VM and reactivity | Implemented | Arithmetic/control flow, event handlers, helper calls, supported lexical closures, async tasks, timers, transitive dependency replacement, shared budgets, and reset/disposal have tests. |
| Executable SDK modules and resource definitions | Implemented | Named synchronous helpers, static namespaces, opaque GPIO parameters/returns, and source SDK read/write/toggle compile to UVM9. All current hardware/display setup and UART operations/callbacks use SDK-owned definitions; UI and language primitives retain dedicated lowering. |
| Ordinary source libraries and classes | Implemented subset | UVM13 records/arrays, supported parameter/module forms, core library operations, Promise reactions/combinators, classes/inheritance/accessors, private members, and modern decorators. Source-only package resolution does not imply arbitrary npm compatibility; unsupported forms are diagnosed. |
| Compiler and native GUI | Implemented | Compile the TSX counter to a package; retain native widgets and update dependent text after clicks. |
| Entry and hardware declarations | Implemented | Compile `.ts`/`.tsx` entries, local imports and optional display; validate target/wiring; run startup logs and simulated GPIO; inspect without executing startup. |
| Interactive peripheral inspection | Implemented | Set virtual inputs, run a button handler that updates outputs/text/logs, inspect read-only wiring, and reset; optional host GUI for display-free packages. |
| Desktop serial events | Implemented | Compile UART configuration and readable callbacks, bound RX/TX, and exchange bytes through native Linux/POSIX PTYs or existing Windows COM pairs (TCP only by explicit selection); GPIO edge callbacks are implemented separately in UVM12; the reference firmware has embedded GPIO/UART and peripheral drivers. |
| Application error recovery | Implemented | Catch explicit throws; run finally on normal completion, explicit throws/rethrows, and callback returns; log errors without stopping; preserve bounded diagnostics, close resources, and offer reset after uncaught exceptions or fatal VM traps. Fatal traps bypass application catch/finally; source stacks remain unsupported. |
| Embedded image assets | Implemented | Compile referenced static PNGs into embedded or adjacent external resources (RGBA8 on desktop, RGB565/RGB565A8 for board targets), stream package validation, and load clipped-visible images into a bounded LRU image cache. Render fit/transparency and release cached images on reset/panic/disposal. Other asset types and compressed storage formats remain future work; display output supports RGB565. |
| Retained dashboard UI | Implemented | Five-screen 800×480 Smart Hub, strict Boolean visibility and numeric Progress, hidden-input rejection, rounded static styling, retained state/images, and complete reset. All device readings and actions remain simulated. |
| LLVM AOT and reference firmware | Implemented, physical validation pending | Build native LLVM functions into ESP-IDF firmware with GPIO/UART/ST7789 drivers and shared LVGL rendering; select a board and validate wiring, memory and behavior before hardware claims. |
| Native library bindings | Implemented subset | Generate typed modules and bounded wrappers for supported C/C++ signatures; install the Arduino TFT_eSPI recipe. Unsupported ownership, callbacks and overloads require adapters. |
| Production profiling and expansion | Future | Measure device memory, latency, native task timing and display performance before expanding APIs, deployment and recovery guarantees. |

Track internal SRAM and PSRAM peaks, firmware flash footprint, application package size, instruction throughput, event-to-visible-update latency, display frame rate and native task timing. No performance or hardware-support claims should be treated as verified until measured on the actual implementation.

## References and prior art

- [React](https://react.dev/) — component-based developer experience and JSX.
- [SolidJS](https://www.solidjs.com/) — fine-grained reactive dependency tracking.
- [Svelte](https://svelte.dev/) — compiler-driven UI optimization.
- [LVGL](https://lvgl.io/) — native embedded GUI framework.
- [ESP-IDF](https://docs.espressif.com/projects/esp-idf/en/latest/esp32s3/) — ESP32-S3 development framework.
- [Moddable SDK](https://www.moddable.com/) — embedded JavaScript execution and native GUI (Piu).
- [AssemblyScript](https://www.assemblyscript.org/) — statically typed TypeScript-like compilation.
- [QuickJS-NG](https://github.com/quickjs-ng/quickjs) and [WAMR](https://github.com/bytecodealliance/wasm-micro-runtime) — alternative runtime designs to evaluate.

## Development guidance for Codex and contributors

The current [README](../readme.md), [contributor instructions](../AGENTS.md), package specifications, [entry/hardware decision](decisions/0002-entry-and-hardware.md), [UART decision](decisions/0003-uart-and-desktop-transports.md), [exception decision](decisions/0004-application-exceptions.md), and [asset decision](decisions/0005-embedded-image-assets.md) describe implemented behavior. This vision covers longer-term TypeScript-to-bytecode execution on ESP32, optional hardware work and a reactive native GUI. Proposed production choices should not be mistaken for existing APIs.

Before extending the implementation:

1. Inspect the existing repository and identify any implemented functionality.
2. Independently evaluate this architecture, including compiler frontend options, custom bytecode versus WebAssembly or existing VMs, state semantics and rendering alternatives.
3. Document unresolved decisions and trade-offs, and propose a phased implementation plan with concrete tests. Do not silently finalize major architectural choices.
4. Preserve the working desktop examples and add a small end-to-end demonstration for each new capability before expanding its scope.
5. Maintain architecture documents and an `AGENTS.md` file as decisions are approved. Distinguish implemented features, measured results and future plans.

The counter and display-free desktop demonstrations are implemented. The next device milestone is to reproduce a supported workload on actual ESP32-S3 hardware and report measured limits separately from simulator results.

## License

Not yet selected.
