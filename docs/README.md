# SilicTS documentation

For a current checklist of implemented, partial, and missing features, see the [feature implementation tracker](feature-status.md). It separates TypeScript/JavaScript support from platform capabilities and records restrictions, evidence, and how to update each status.

Recent native work is tracked in [implementation milestones](native-evolution-plan.md),
[packed numeric storage](packed-memory-guide.md), [source compatibility](language-compatibility-guide.md),
[debugging and profiling](debugging-and-profiling.md), and [memory stability](memory-stability.md).

SilicTS compiles a restricted TypeScript/TSX application into a verified `.uvm` package for a Rust desktop interpreter or LLVM native execution. Display support is optional; LVGL images use embedded/external pixels and a bounded image cache. Target profiles and physical GPIO/UART/peripherals are separate from desktop simulation. Application networking supplies Wi-Fi, TCP, HTTP routing, request-time HTML JSX rendering, and raw resource streaming, plus bounded UDP, verified TLS streams, HTTPS and WebSocket servers; see the [networking guide](networking-guide.md) and [protocol guide](network-protocols-guide.md). Desktop uses real sockets and explicitly simulated Wi-Fi. UART COM/PTY transports remain independent. Explicit throws, supported rejections, catch/finally, and bounded panic/reset behavior retain their existing policies. ESP32-S3 firmware links against ESP-IDF; physical board validation and embedded performance measurements remain separate.

## Build and use applications

Use `node tools/silicts.mjs` and `@silicts/*` in new applications. The original `tools/uvm.mjs` CLI and `@uvm/*` SDK imports remain supported aliases. uVM still names the bytecode format/interpreter, with unchanged `.uvm` packages, format versions, native ABI identifiers, Rust crate names, and target/environment configuration.

`tools/silicts.mjs` owns the CLI implementation; `tools/uvm.mjs` imports it as a compatibility wrapper.

For firmware, start with [firmware toolchain setup in the main README](../readme.md#set-up-the-firmware-toolchain). The automatic Windows x64 setup downloads pinned ESP-IDF, Rust, LLVM, and Xtensa tools into the repository cache; the first firmware build uses `--setup` to fetch its dependencies.

First-time renderer setup is `python platforms/lvgl/setup.py`, which fetches and verifies the pinned LVGL source in the repository cache. The simulator remains Rust; Python is only a dependency setup tool.

The LLVM AOT path compiles verified packages into native desktop executables or reference ESP32-S3 firmware using the same runtime semantics and limits. The GTK simulator uses the interpreter and renders application widgets through LVGL. ESP-IDF firmware uses physical GPIO/UART drivers and the shared LVGL renderer. Installed C/C++ libraries use generated bindings and an explicit target-specific link step.

| Document | Contents |
| --- | --- |
| [Project quick start](../readme.md) | Setup, example commands, checks, and repository layout |
| [Canvas drawing through refs](canvas-guide.md) | Persistent native Canvas2D, lifecycle, bounds, and supported drawing methods |
| [Native library milestone](native-library-milestone.md) | Packed records, native call specialization, packed callbacks, iterators/generators, RegExp strings and measured validation status |
| [Feature implementation tracker](feature-status.md) | Implemented, partial, and not-yet-implemented language, runtime, UI, and platform features |
| [Application guide](application-guide.md) | Entry points, imports, optional displays, interactive GPIO, console logging, CLI usage, and migration from direct TSX builds |
| [Display and touch setup](display-touch-guide.md) | Display rotation, attached touch, board defaults, explicit FT6336G wiring, and package/source compatibility |
| [Board references and native drivers](board-and-driver-guide.md) | Custom JSON boards, independently packaged drivers, frozen configuration, and native build selection |
| [Board/driver device validation](board-driver-validation.md) | Hosyond transfer benchmarks, external-package proof, artifact sizes, and unused-feature checks |
| [Native widgets](widgets-guide.md) | Reusable native controls, keyboard, tabs, scrolling, charts, bounded events, and the TSX Widgets demo |
| [Font assets](font-assets-guide.md) | Imported and inherited TrueType families, default faces, external storage and native flash mapping |
| [UVM27 font metadata](spec/package-v27.md) | Font faces, family references, validation and owner lifetimes |
| [UVM19 package and protocol](spec/package-v19.md) | Native widget descriptors, typed input events, controlled values, enabled controls, and chart construction purity |
| [UVM20 touch calibration](spec/package-v20.md) | Independent touch axis swapping and mirroring, board defaults, and compatible package validation |
| [Buffered I2S audio](audio-guide.md) | ES3C28P ES8311 recording/playback, selected native codecs, PCM bounds and simulator behavior |
| [UVM28 audio metadata](spec/package-v28.md) | Audio configuration, I2S board policy and native handle contract |
| [Filesystem and board drives](filesystem-guide.md) | Promise-based file operations, flash/SD/eMMC descriptions, confined simulator volumes, bounds and explicit formatting |
| [UVM21 storage metadata](spec/package-v21.md) | Serialized drive descriptions, native handles, validation and backward compatibility |
| [Firmware feature selection](firmware-features.md) | How GUI and networking dependencies are included or omitted from compiled firmware |
| [Firmware size investigation](firmware-size-audit.md) | Measured retained drivers/fonts/runtime code, current omissions, and the plan for finer capability selection |
| [Modules and executable SDK code](modules-guide.md) | Named helpers, SDK source, module-owned resource/default/callback definitions, native bindings, and shared call limits |
| [Writing source libraries](libraries-guide.md) | Runtime objects/arrays, generic functions, source module initialization, standard library subset, and memory policy |
| [Loose equality](loose-equality.md) | Supported `==`/`!=` coercion, strict equality, object hooks and native feature selection |
| [Exact BigInt values](bigint-guide.md) | Global arbitrary-width integer syntax, arithmetic, conversions, bounds and thread copies |
| [Build-time regular expressions](regexp-guide.md) | Static patterns, native `test`/`exec`, string matching/replacement/splitting, cursor semantics and bounded work |
| [Collections, control flow, and request parsing](collections-guide.md) | Switch, labelled exits, for-of/for-in/for-await-of, bounded Map/Set, built-in iterators, and recoverable JSON input |
| [Classes and modern decorators](classes-guide.md) | Instances, inheritance, private members, accessors, decorators, initializer ordering, and compatibility boundaries |
| [SPI/I2C source libraries](bus-libraries-guide.md) | Reusable opaque bus handles, bounded transfers, TMP102 driver, and simulated replies |
| [LLVM AOT compilation](aot-guide.md) | Native desktop executables, LLVM toolchain selection, interpreter comparison, benchmarks, and the optional Xtensa object/link probe |
| [Native firmware performance](native-performance.md) | Physical ESP32-S3 loop timings, matched C++ arithmetic comparisons, methodology and limits |
| [Native data-path optimization](native-pipeline-optimization.md) | Guarded field/packed reads, typed metadata, isolated SSR snapshots, owner wakeups and measured ESP32-S3 results |
| [Global native numeric types](numeric-types.md) | Fixed-width integers, wrapping arithmetic, f32/f64, exact values and checked conversions |
| [Packed native memory](packed-memory-guide.md) | Contiguous numeric arrays, exact 64-bit byte fields, aliases/copies and thread transfers |
| [Native implementation milestones](native-evolution-plan.md) | Packed storage/bindings, calls and map performance, debugging, compatibility and cycle reclamation |
| [ESP32-S3 firmware](firmware-guide.md) | ELF and flash image builds, reference wiring, physical GPIO/UART, ST7789 display and USB console |
| [LVGL renderer](../platforms/lvgl/README.md) | Shared widget rendering, bounded image residency, desktop framebuffer and partial RGB565 output |
| [Native libraries](native-libraries-guide.md) | Arduino installation, Clang signature discovery, generated wrappers, targets and ownership |
| [Native binding walkthrough](native-binding-walkthrough.md) | Bind and run the C++ example; generated files, LLVM linking, ABI call flow, and import troubleshooting |
| [Native-library ABI v1](spec/native-library-abi-v1.md) | Trusted registry, borrowed arguments, copied results, errors and per-mount disposal |
| [Native-library ABI v2](spec/native-library-abi-v2.md) | Exact-width C/C++ integers and floating bits with compatible legacy bindings |
| [Smart Hub showcase](smart-hub-guide.md) | Five-screen 800Ã—480 dashboard, simulated controls, retained visibility, progress, and rounded styles |
| [Application errors and recovery](error-handling.md) | Restricted throw/catch/finally and Error values, `console.error`, cleanup ordering, fatal traps, visible panic diagnostics, and reset |
| [Execution, yielding, and watchdogs](system-guide.md) | Unlimited default execution, optional budgets, cooperative yielding, cancellable hosts, and application/automatic watchdog handover |
| [Async, timers, and clocks](async-guide.md) | Async/await, Promise executors, captured variables, timer cancellation, Date, and monotonic microseconds |
| [Real threads](thread-guide.md) | Explicit OS/FreeRTOS workers, independent async schedulers, synchronized values, bounded queues and automatic stack sizing |
| [UVM23 real-thread capabilities](spec/package-v23.md) | Trusted thread operations, owned transfers, mount identities and backward compatibility |
| [GPIO and peripheral workbench](gpios-guide.md) | Digital I/O, runtime pin modes, interrupts, ADC, LEDC/PWM, MCPWM, PCNT, RMT, simulator controls and reference wiring |
| [Quadrature encoders](encoder-guide.md) | Signed PCNT position, synchronized RMT A/B generation, explicit simulator loopback and selected firmware drivers |
| [UVM22 encoder resources](spec/package-v22.md) | Two-pin resource metadata, shared PCNT/RMT capacity and compatible native operations |
| [Buffers and binary data](buffer-guide.md) | ArrayBuffer storage, typed arrays, DataView, Buffer text/packet operations, sharing, copying, UART/native access, and bounds |
| [Native JPEG and MJPEG](video-guide.md) | Ref-owned video surfaces, native ESP32-S3 software decoding, bounded streaming and frame ownership |
| [Images and asset storage](assets-guide.md) | PNG imports, embedded/external builds, Image sizing, lazy loading, and cache limits |
| [Serial and PuTTY guide](serial-guide.md) | UART source API, Windows COM pairs, native Linux PTYs, driver setup, and optional explicit TCP |
| [Hardware configuration](../hardware/README.md) | Custom reference wiring, chip/board descriptions, buses, validation, and profile changes |
| [Hosyond ES3C28P display/touch](../examples/display/README.md) | N16R8 profile, ILI9341 RGB565 display, FT6336G single-touch clicks, wiring, console selection and physical validation |
| [Desktop simulator](../platforms/desktop-rust/README.md) | Runtime/GPIO/Wiring/Serial inspector tabs, bottom Console pane, desktop transports, preview overrides, native layout, and smoke tests |
| [Renderer contract](../gui/README.md) | Renderer responsibilities and separation from bytecode execution |

## Implement the platform

| Document | Contents |
| --- | --- |
| [AOT native ABI v8](spec/aot-abi-v8.md) | Packed scalar records, bounded native call chains and generator continuations |
| [UVM35 animation frames](spec/package-v35.md) | `requestAnimationFrame` timer mode, frame scheduling and host frame pacing |
| [UVM36 panel-format images](spec/package-v36.md) | `UVMa` magic, compile-time RGB565/RGB565A8 image assets for board targets |
| [UVM37 compiled widget records](spec/package-v37.md) | `UVMb` magic, binary widget styles and native configuration, typed reactive style bindings, no JSON in any host |
| [Host protocol v1](spec/host-protocol-v1.md) | Binary CRC-framed snapshots, replies and console commands of the headless runtime and test-mode firmware; the simulator's typed in-process hand-off |
| [UVM34 native libraries](spec/package-v34.md) | Packed records/callbacks, custom iterators, generators and RegExp string APIs |
| [AOT native ABI v7](spec/aot-abi-v7.md) | Guarded scalar field and packed-read results, native continuation after failed guards, exact boundaries and strict budgets |
| [AOT native ABI v6](spec/aot-abi-v6.md) | Historical compact-record field-call contract retained by v7 |
| [In-memory object layouts](object-layout-guide.md) | Shared field layouts, reference identity, native access, JSON boundaries and current limits |
| [AOT native ABI v5](spec/aot-abi-v5.md) | Verified scalar calls and callback adapters, retaining exact primitive boundaries, bounded checkpoints and strict budgets |
| [UVM33 BigInt and RegExp](spec/package-v33.md) | Exact integer constants, precompiled matching programs, value operations and independent firmware selection |
| [UVM32 loose equality](spec/package-v32.md) | Primitive/object coercion operations, explicit null prototypes and compatible strict equality |
| [UVM31 JPEG video](spec/package-v31.md) | Ref-owned native RGB565 surfaces, bounded async JPEG submission and buffer leases |
| [UVM30 Canvas refs](spec/package-v30.md) | Persistent native bitmap commands, sequence acknowledgement, and captured UI callbacks |
| [UVM29 Canvas control](spec/package-v29.md) | Bounded native drawing-command widget, container composition and value limits |
| [UVM24 native numeric values](spec/package-v24.md) | Exact numeric constants, typed arithmetic instructions, validation and backward compatibility |
| [UVM25 packed numeric memory](spec/package-v25.md) | Packed views and exact primitive byte read/write operations |
| [Native asynchronous operations](native-async-guide.md) | Trusted async imports, owned completions, Promise settlement, cancellation, limits, and provider integration |
| [Networking SDK](networking-guide.md) | Wi-Fi AP/station lifecycle, TCP sockets, HTTP routing/middleware, bounded responses, native ownership, and current limits |
| [DNS and hostnames](dns-guide.md) | Bounded IPv4 lookup, TCP/TLS hostname connections, deadlines, cancellation, and TLS peer identity |
| [Outbound HTTP and HTTPS](http-client-guide.md) | Separate client entry points, bounded requests, streamed responses, verified TLS, deadlines and cleanup |
| [WebSockets, UDP and TLS](network-protocols-guide.md) | Bounded WebSocket servers, IPv4 datagrams, verified TLS streams, HTTPS/WSS, certificate/time setup and network measurements |
| [Server-side HTML rendering](ssr-guide.md) | Marked JSX/TSX, request data, escaped streaming HTML, components, lazy lists, and raw resource integration |
| [Networking and SSR milestone](networking-and-ssr-plan.md) | Architecture, implemented M1â€“M5 scope, remaining protocol extensions, and the separate application-thread design |
| [UVM17 display orientation](spec/package-v17.md) | Rotation, panel calibration, logical geometry, display-owned touch attachment, and older-package compatibility |
| [UVM18 sliders and brightness](spec/package-v18.md) | Numeric slider callbacks, pointer dragging, display backlight control, and simulator brightness |
| [UVM16 display and touch](spec/package-v16.md) | Explicit touch metadata, independent resource ownership, and compatibility with implicit touch in older packages |
| [UVM15 capabilities and resources](spec/package-v15.md) | Opaque dynamic network handles and indexed embedded/external raw web files |
| [UVM14 collections and async imports](spec/package-v14.md) | Bounded collection/iterator operations and trusted asynchronous native registries |
| [UVM13 values and calls](spec/package-v13.md) | Distinct undefined, objects/arrays, prototypes/classes, receiver/rest calls, Promise reactions, verification, and bounded ownership |
| [UVM12 package and protocol](spec/package-v12.md) | Peripheral resources, opaque native handles, GPIO edge callbacks and simulation commands |
| [UVM11 package and protocol](spec/package-v11.md) | Managed binary storage/views and verified buffer operations |
| [UVM10 package and protocol](spec/package-v10.md) | Resumable functions, closures, Promise jobs, timers, and clock operations |
| [UVM9 package and protocol](spec/package-v9.md) | Callable metadata, ordinary calls, opaque GPIO handles, versioned native imports, and transitive binding verification |
| [UVM8 package and protocol](spec/package-v8.md) | External asset manifests, streaming package reads, single-asset access, and cache bounds |
| [UVM7 package and protocol](spec/package-v7.md) | Serial `onData` callbacks, immutable byte buffers, and direct event delivery |
| [UVM6 package and protocol](spec/package-v6.md) | Boolean View visibility, numeric Progress bindings, retained page/input semantics, and typed updates |
| [UVM5 package and protocol](spec/package-v5.md) | RGBA8 assets, Image references, package bounds, and read-only asset transfer |
| [UVM4 package and protocol](spec/package-v4.md) | Exception handlers, Error instructions, log severity, shared panic snapshots, and recovery |
| [UVM3 package and protocol](spec/package-v3.md) | UART records, serial instructions, bounded RX/TX, readable callbacks, and protocol fields |
| [UVM2 package and protocol](spec/package-v2.md) | Entry-point startup, target resources, logging, GPIO, and inspection before UART/exception/image extensions |
| [UVM1 package and protocol](spec/package-v1.md) | Original package layout and shared scalar execution semantics (direct-TSX packages are no longer produced or read) |
| [Entry and hardware decision](decisions/0002-entry-and-hardware.md) | Current architecture and implementation boundaries |
| [SDK modules and native bindings decision](decisions/0009-sdk-modules-and-native-bindings.md) | Executable TypeScript library code, trusted native declarations, and incremental SDK migration |
| [SDK resource definitions decision](decisions/0010-sdk-resource-definitions.md) | Module-owned configuration/defaults, generic resource registration, and UART operation/callback metadata |
| [LLVM AOT decision](decisions/0011-llvm-aot.md) | Native LLVM control flow, shared runtime semantics and reference ownership, explicit exception status, and host-first validation |
| [Firmware, LVGL and native libraries decision](decisions/0012-firmware-lvgl-and-native-libraries.md) | Shared renderer, ESP-IDF host, trusted generated native bindings, and physical validation boundaries |
| [UART and transport decision](decisions/0003-uart-and-desktop-transports.md) | VM event ownership, desktop serial endpoints, format compatibility, and driver boundary |
| [Application exception decision](decisions/0004-application-exceptions.md) | Catchable throws, fatal VM limits, bounded failure diagnostics, and host cleanup |
| [Embedded image decision](decisions/0005-embedded-image-assets.md) | Single-file assets, compile-time decoding, renderer ownership, and future device formats |
| [Rust simulator decision](decisions/0006-rust-desktop-host.md) | In-process VM execution and Python migration; original egui UI superseded |
| [GTK4 simulator decision](decisions/0008-gtk4-desktop-host.md) | GTK4 controls and native dependencies; historical Cairo/Pango canvas superseded by shared LVGL |
| [Asset storage decision](decisions/0007-asset-storage-and-cache.md) | Embedded/external storage independent of bounded image residency |
| [Original desktop decision](decisions/0001-desktop-prototype.md) | Historical first milestone and its continuing design choices |
| [Project vision](vision.md) | Long-term goals, current progress, and remaining hardware/runtime milestones |

The package specifications describe implemented contracts. The vision document labels future work separately. The custom `uvm-esp32s3-reference` profile supplies example wiring while the actual hardware is undecided; it does not identify a connected board.
