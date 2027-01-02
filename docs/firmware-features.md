# Firmware feature selection

The firmware builder selects optional platform groups from the verified `.uvm`
package. A board profile having a display or Wi-Fi hardware does not enable those
features by itself. No additional command-line switches are needed.

| Package uses | Firmware includes |
| --- | --- |
| No application display and no networking bindings | Runtime, console, system services and selected peripherals; no LVGL or SilicTS networking adapter |
| A display created for the application | LVGL renderer, selected font assets and controls, the selected panel driver and ESP-IDF LCD support |
| Physical touch attached to the display | Selected touch adapter and its Rust setup/polling/cleanup; display-only builds omit them |
| Linked Wi-Fi, network-info, TCP or UDP operations | Native async network adapter and its ESP-IDF Wi-Fi/lwIP dependencies; no HTTP server |
| Linked HTTP server operations (`@silicts/http` listeners and requests) or WebSocket upgrades | ESP-IDF HTTP server, its request parser and the SilicTS request adapter |
| TLS streams | ESP-TLS and mbedTLS, with certificate validity checks enabled |
| An HTTPS listener (`@silicts/https`) | The HTTP server group above plus the ESP-IDF HTTPS server and TLS |
| WebSocket upgrade/transport | WebSocket transport and SHA-1/base64 handshake helpers; HTTPS dependencies only when secure transport is also used |
| Linked `@silicts/fs` operations | Filesystem worker and FATFS; flash/SDMMC/SD SPI backends selected from board drive metadata, independently of GUI and networking |
| Linked `@silicts/audio` operations | Audio worker, the selected I2S codec adapter and its pinned native dependencies; no GUI, filesystem or networking implied |
| Linked `@silicts/thread` native operations | Explicit worker runtime, synchronization and ESP32 pthread/FreeRTOS bridge; no GUI, networking or filesystem implied |
| Installed native libraries | Only the linked libraries' generated wrappers, sources, and recipe dependencies |
| `--usb-dfu-on-boot enable` | USB DFU/TinyUSB support, independently of display or networking |

Headless builds use the ESP32-S3 Cargo crate without its `gui` feature. The
generated ESP-IDF component omits LVGL sources, bundled renderer fonts, panel and
touch sources, and its direct `esp_lcd` dependency. It also skips the LVGL source
setup check. The firmware host does not create a renderer, initialize a display,
or poll physical touch. Console output, timers, GPIO and other non-display APIs
continue working.

Display selection uses the resolved package configuration, including board
defaults: ILI9341 firmware omits the ST7789 factory, and ST7789 firmware omits the
ILI9341 adapter. FT6336G is included only when selected. Explicitly absent touch
stays absent even on a board with a built-in sensor. Native libraries may independently require another
panel factory.

The builder reads the complete verified widget inventory without executing the
application. Hidden controls and inactive tabs remain included. Advanced LVGL
controls are enabled only when needed, with dependencies such as Calendar's
dropdown/buttonmatrix and TextInput's optional keyboard. Generated
`project/main/uvm_lvgl_widgets.h` and matching renderer guards control compilation.
The simulator keeps all supported controls. The firmware shares the label
implementation. Buttons are needed by Button and TabView, images by Image
and Video. Canvas drawing can use image primitives without the image widget.
`lv_bar` is linked only for a Progress
bar or a Slider, `lv_slider` only for a Slider, and `lv_arc` only for a Progress
ring or a Gauge; the verified description records each Progress `variant`. The
plan's `nativeControls` flag is true when the package has a native control
(TextInput, Switch, Checkbox, Dropdown, Calendar, Chart, Gauge, ScrollView,
TabView, Tab, Canvas or Video). Only then does the renderer link its
configuration decoder (the `native-controls` feature of `uvm-lvgl`, on by
default for desktop hosts); firmware without it rejects such widgets at mount.
Firmware `lv_conf.h` omits LVGL's L8, AL88 and I1 blend targets and grid layout,
which no SilicTS surface, asset or layout uses, unless a linked native library
declares that it needs them (`platformNeeds`; see
[platform needs](native-libraries-guide.md#platform-needs)). A library that
declares nothing keeps all four, because it may include LVGL headers. The plan's
`lvglNeededBy` names the libraries behind each one that is kept (L8 also keeps
AL88, which LVGL uses to recolor and transform L8 images). Desktop hosts keep
LVGL's defaults. The Gauge label joins its two strings without printf-style
formatting. New UVM27 GUI packages select font assets through inherited
`style.fontFamily`; only referenced faces are packaged, and `--assets external`
stores them in the asset partition. The existing regular/bold defaults are selected
when no root custom family is supplied. Legacy builtin font arrays are omitted from
new firmware; the small native symbol fallback remains. See [font assets](font-assets-guide.md).

A text field enables the on-screen keyboard by default. Set `keyboard={false}`
on every `TextInput` to omit it when no native library requests it. The builder
removes the private keyboard state too. A control may require another control's
class without its constructor, as Slider does for Bar. Verification checks
both class descriptors and constructors, including classes rooted by a theme.

A native library can request additional controls with `--platform-needs`.
An explicit `none` adds no controls. A linked library without a declaration
keeps all optional widgets in a GUI build. An installed but unused library
adds nothing. A headless native app still omits the SilicTS LVGL renderer.
SDK native libraries (ids starting with `silicts-`, such as the WebSocket
client's framer) never trigger this or the other native-library exemptions
below: they use no LVGL, drivers, codecs, Arduino, C++ exceptions or RTTI, so
firmware keeps its exact component selection and symbol checks while one is
linked.

A direct drawing library such as TFT_eSPI remains a native-library dependency;
it does not imply use of the SilicTS LVGL renderer. Native dependencies can bring
their own graphics or networking requirements, and those requirements must remain
available. Installing a library alone does not select it: the linked native import
table determines which library recipes are built.

Unused networking imports and uncalled helpers do not select networking. Executed
module initialization does. Selection is conservative: a retained call inside a
constant-false branch can still select the group because that branch is not yet
eliminated by the compiler.

Filesystem imports follow the same selection rule. Declaring `drives` in a board
profile alone does not add FATFS, storage partitions or driver pin claims. When
filesystem calls are linked, all configured drives are retained because mount
names may be computed at runtime. Mounting remains explicit and never formats a
drive automatically. The generated partition table can describe a writable flash
volume, but normal firmware uploads contain no storage image. See the
[filesystem guide](filesystem-guide.md) for paths, limits and provisioning.

Audio follows the same reachability rule. `defaultAudio` on a board alone adds no audio worker, codec or I2S dependency. The portable ES8311 driver controls hardware volume through the I²C HAL. The I²S HAL handles native DMA transfers. The selected C sources allow audio-only builds to omit C++ exceptions and RTTI. The build verifies the selected driver fingerprint and output ELF symbols. See [audio](audio-guide.md).

Fixed firmware with a known set of callers also specializes individual
operations. `audioSelection` and `storageSelection` in `firmware.json` record
the reachable worker requests. Verification recomputes the selections and
checks the generated configuration. The builder retains the full worker for
VM firmware, unknown operation versions, Arduino or a linked library that
might issue requests directly.

- A playback-only ES8311 build can omit microphone capture. The driver keeps
  the transmitter required for the shared I2S clock. Recompile existing
  ES8311 packages from source after a change to that driver's fingerprint.
- Filesystem metadata queries can omit the open-file table. A file handle
  needs path tracking only for reachable rename, unlink or directory removal.
  The worker retains cleanup and cancellation for acquired resources.
  Dynamic file flags, mount names and FatFs internals can keep shared code.
- The native registry contains only imported functions. Object cleanup can
  still need a destructor even when the public disposal method is never called.

Unused thread imports do not select threading. Linked thread operations enable
the shared thread engine, even if the application only uses one primitive.
Worker stacks use internal RAM and are calculated from target stack-frame data
and bounded runtime reserves. `thread-stacks.json` records the calculation and
`firmware.json.threadStacks` records the selected plan. See the
[thread guide](thread-guide.md#automatic-stack-allocation) for its assumptions.

## Owner-turn paths

Every owner turn of fixed AOT firmware polls asynchronous completions and
flushes reactive bindings, and every external callback (a widget event, a GPIO
interrupt, UART `onData`/`onReadable`) enters through one event path. The
verified package's description counts what can use each (`ownerTurn`: bindings,
callbacks, and asynchronous or thread imports), and the builder links only the
paths with a nonzero count:

| `firmware.json` `ownerTurn` | Cargo feature when `false` | Omitted |
| --- | --- | --- |
| `nativeAsync` | `fixed-no-native-async` | Operation table, completion queue, Promise settlement, owned completion data, the platform provider methods (start, cancel, poll), the loader's asynchronous binding lookup and the built-in network/filesystem/audio/video binding tables. Any native library keeps it, since a library may register asynchronous bindings |
| `bindings` | `fixed-no-bindings` | Binding evaluation in each flush (canvas publication stays) |
| `events` | `fixed-no-events` | The event-callback path; with `bindings` also false, widget value conversion |
| `instructionCount` | `fixed-no-instruction-count` | Instruction counting, which only test-mode snapshots and profiling read; any build that reads console input keeps it |

The fixed loader rejects a package that would need an omitted path, before
execution. VM builds and descriptions without the counts keep every path. Verification re-derives the selection from the package and checks the
linked image: gated paths must be absent (`evaluate_bindings`, `event_arguments`,
and any `uvm_runtime::native_async::` or `native_async_*` code other than the
mount identities `ManagedHandle`, `NativeHandle` and the mount counter) and
present when selected, `uvm_aot_account` stores the
count exactly when `instructionCount` is true, the checkpoint and
`poll_system` read the cancellation/watchdog word without an `__atomic_load_*`
call, and the owner loop computes its sleep without `__udivti3`.

## Math helpers

Fixed AOT firmware links each group of `Math` and number-parsing helpers only
when the verified package calls a selector of that group. Each group is its own
out-of-line function, so `verify-firmware` checks it by its Rust name:

| Group | Selectors | Cargo feature when unused | Linked function |
| --- | --- | --- | --- |
| rounding | `floor`, `ceil`, `round`, `trunc` | `fixed-no-math-rounding` | `math_rounding` |
| sqrt | `sqrt` | `fixed-no-math-sqrt` | `math_sqrt` |
| trig | `sin`, `cos` | `fixed-no-math-trig` | `math_trig` |
| tan | `tan` | `fixed-no-math-tan` | `math_tan` |
| log | `log` | `fixed-no-math-log` | `math_log` |
| exp | `exp` | `fixed-no-math-exp` | `math_exp` |
| parse-int | `parseInt` | `fixed-no-math-parse-int` | `math_parse_int` |
| parse-float | `parseFloat` | `fixed-no-math-parse-float` | `math_parse_float` |

`abs`, `min`, `max`, `sign`, `clz32`, `pow` and `imul` stay in the shared `math`
helper. A package that uses no selector at all omits that helper too
(`fixed-no-math`). The fixed loader rejects an omitted selector before
execution. VM builds and the desktop runtime keep every group.

## Absent configuration sections

A fixed package stores its assets, web resources, storage drives, fonts, audio
configuration, peripherals, widgets, touch and display orientation in their own
sections. When the verified package leaves a section empty, the builder selects
`fixed-no-<section>` and the fixed loader links a stub instead of the reader.
The stub accepts only the empty encoding (zero counts, or the absent marker) and
fails the load for anything else:

| `firmware.json` `fixedSections.omitted` | Omitted when the description has | Reader checked by `verify-firmware` |
| --- | --- | --- |
| `assets` | no image assets and no image references | `Assets::read` |
| `resources` | no web resources | `read_table` |
| `storage` | no drives | `storage_config::read` |
| `fonts` | no font faces and no widgets | `Fonts::read` |
| `audio-config` | no audio configuration | `audio::Config::read` |
| `peripherals` | no peripherals and no GPIO interrupts | `peripherals::read` |
| `widget-records` | no widgets | `StyleRecord::new`, `validate_tree` |
| `touch` | no touch controller | `read_touch`, `read_touch_orientation` |
| `display-orientation` | no display | `read_display_orientation` |

The counts come from `uvm-aot --describe` (`fixedSections`). `verify-firmware`
re-derives the list, compares it with the manifest and checks that each omitted
reader is absent and each retained reader is present. VM builds and the
desktop runtime always link every reader.

## Font faces

GUI packages carry only the font faces a style can select. A family's bold face
is packaged only when a static style sets `fontWeight: 'bold'` or a reactive
style computes `fontWeight` (description `fontSelection.bold`). The builder and
`verify-firmware` require the package's font table to hold exactly the referenced
normal faces plus, with `bold`, their bold faces, and record the result in
`firmware.json` `fontSelection`. Older packages that still carry an unused face
must be rebuilt from source. See [font assets](font-assets-guide.md).

## Build paths

Firmware strings carry virtual roots instead of build-machine directories:
`silicts` (repository), `cargo` (Cargo registry sources), `cargo-home` and
`rust` (standard library sources) for Rust, and `silicts` for SilicTS C files.
The Rust runtime is compiled with `--remap-path-prefix` for each root, and the
generated ESP-IDF project uses `-ffile-prefix-map` for C/C++ macros and debug information.
The builder stages Rust sources in a cached workspace so Cargo identifies dependencies
by the same relative paths across installations. ESP-IDF uses reproducible build
metadata and a fixed project version of `1`. Firmware debug information names TypeScript
files by stable index and basename under `silicts-ts`. The local source map retains the
original filenames for `silicts debug`.
`firmware.json` `debug.pathPrefixes` lists the roots; `verify-firmware` rejects an
image containing the repository, `CARGO_HOME`, Rust sysroot, `IDF_PATH` or
compiler directory and requires the `silicts` root as a positive control.
`silicts debug` maps the roots back to local paths.

## Inspect the build

The build prints whether GUI, networking, filesystem and audio are enabled. The generated
`firmware.json` records, for example:

```json
{
  "features": {
    "gui": false,
    "displayDriver": null,
    "touchDriver": null,
    "network": true,
    "networkApis": ["http", "wifi"],
    "filesystem": false,
    "filesystemDrivers": [],
    "threading": false
  },
  "guiWidgets": null,
  "networkSelection": { "version": 4, "tcp": false, "httpServer": true, "tlsServer": false, "httpsServer": false, "ipv6": false, "ipv6NeededBy": [], "softAp": false, "softApNeededBy": [] },
  "nativeLibraryNeeds": [],
  "platformComponents": ["driver", "esp_wifi", "esp_http_server"]
}
```

`platformComponents` above is abbreviated. The real array lists direct ESP-IDF
component requirements; it is not a list of every transitive linked component.
`networkApis` records the API families actually requested, while `network` selects
the shared networking group. `networkSelection` records the native transports
pruned within that group: `tcp` for the direct TCP adapter and
`httpServer` for the ESP-IDF HTTP server. HTTP and WebSocket clients are TypeScript
over TCP or TLS streams, so they never select the server.
`tlsServer` (a linked `tls.listen`, `tls.accept` or `tls.httpListen`)
selects mbedTLS's server role (`sdkconfig.tls-server.defaults`); TLS clients get a
client-only mbedTLS. `httpsServer` (`tls.httpListen`) selects `esp_https_server`.
The SDK network API is IPv4-only, so lwIP is built without IPv6
(`sdkconfig.ipv4-only.defaults`, `CONFIG_LWIP_IPV6=n`) and `ipv6` is false. A
linked native library that declares `lwip-ipv6`, or declares no platform needs,
keeps lwIP's IPv6; `ipv6NeededBy` lists those libraries. `softAp` is true when the
package links `silicts.wifi.startAccessPoint` or a library in `softApNeededBy`
declares `wifi-softap` (or declares nothing). Every other image is built with
`sdkconfig.station-only.defaults` (`CONFIG_ESP_WIFI_SOFTAP_SUPPORT=n` and
`CONFIG_LWIP_DHCPS=n`), so the Wi-Fi driver and wpa_supplicant omit the access
point and lwIP omits its DHCP server. `nativeLibraryNeeds`
records each linked library's declaration (`declared: false` when it has none,
which counts as needing every platform feature). The generated `project/main/CMakeLists.txt`, resolved
`build/project_description.json`, and `build/uvm_firmware.map` provide further build
and linker evidence. `nativeLibraries` records selected third-party libraries.

`node tools/verify-firmware.mjs OUTPUT_DIRECTORY` compares this feature report with
the verified package and checks the corresponding linked renderer/network bridge
symbols. A `networkSelection` without `httpServer` must link no
`httpd_*` symbol (unless a project native library may link the server itself), and
one with it must link `httpd_start`.
It must link `ip4_input`, and `ip6_input` and `nd6_tmr` exactly
when `ipv6` is set, `hostap_init` and `dhcps_start` exactly when `softAp` is set,
`mbedtls_ssl_handshake_server_step` exactly when `tlsServer` is set (when TLS is
linked), `httpd_ssl_start` exactly when `httpsServer` is set, and a `wifi_events`
queue of one-byte state codes (at most 64 bytes in `nm -S`); the resolved
`sdkconfig.json` must agree. The C++ runtime policy (`cxxRuntime`) turns exceptions and
RTTI off when no selected driver needs them, no native library or Arduino is
linked and Canvas2D is unused (ThorVG has no declaration yet). A driver needs
neither when its `esp32s3` sources are all C (the built-in ILI9341, ST7789,
GC9A01, FT6336G and CST816S drivers, whose manifests and identities stay
unchanged) or when it declares `cxxRuntime: {exceptions: false, rtti: false}`
(ES8311); an explicit declaration overrides the source-derived value. With exceptions off, verification rejects a
linked `__gxx_personality_v0` or `_Unwind_RaiseException`. Manifests also record `guiWidgets` with the selected widget kinds
and LVGL components. Verification rejects missing selected or unexpectedly linked
panel, touch and advanced-control constructors (including `lv_arc_create`,
`lv_bar_create` and `lv_slider_create`), allowing independent native-library
requirements. For the `guiWidgets` plan it also requires the RGB565 blend
target and flex layout, requires the blend targets and `lv_grid_init` that
`lvglNeededBy` keeps and rejects the others, rejects (without project native
libraries) `lv_label_set_text_fmt`, and checks that the renderer's
control decoder (`ControlConfig::decode`, `controls::validate`, `Data::new`) is
linked exactly when `nativeControls` is set. A firmware manifest must carry every
selection record the builder writes, at its current version: `ownerTurn`, `fixedSections`, `debug.pathPrefixes`,
`cycleCollector`, `entryScratch`, `nativeData`, `cxxRuntime`, `packageValidation`
(version 3 for AOT, 2 for VM), `guiWidgets` (version 2 or `null`), the feature,
console, font, decoder, storage, `memory`, `flashSizeMiB` and `hardware` records,
and, when the verified package selects them, `ownerJobs`, `ioSelection`, `networkSelection`
(version 3) and `fontSelection`. Verification rejects a missing or older record
instead of skipping the link proof it carries; rebuild such firmware. The uploader
runs the same artifact verification before flashing.

## Conditions of omitted code

Only the chip build leaves runtime code out, so a host build never shows an
item that is missing for some feature list. The condition of an item must hold
wherever one of its uses remains.

- `tests/runtime-conditions.test.mjs` compares the condition of each definition
  in the runtime, the renderer and the platform crate with the conditions of its
  uses. It covers every combination of features, takes about two seconds and
  needs no Rust toolchain. It compares names, not types.
- `tests/firmware-runtime-check.test.mjs` compiles the runtime for a few small
  feature lists. It uses the ESP compiler, or the host compiler with the chip's
  conditions if the ESP tools are missing. `UVM_RUNTIME_CHECK=host` selects the
  host compiler.

`firmwareCargoSelection` in `tools/firmware-features.mjs` returns the complete
feature list of a package.

## Current granularity

GUI and networking are independently optional. A display-only application does
not pull in the SilicTS networking adapter. A server without a display does not
pull in LVGL. TLS and WebSocket additions are selected from their linked native
operations; plain HTTP does not imply TLS. `@silicts/https` is a separate entry point
so importing the ordinary HTTP server cannot retain a dormant TLS branch.
UDP adapter code is also guarded by its linked imports, although it adds no IDF
dependency beyond the base network group. The ESP-IDF HTTP server
(`esp_http_server`, `http_parser`, the SilicTS request adapter, per-resource request
state and the server's sdkconfig limits) is selected only by linked HTTP server
operations, WebSocket upgrades of their requests, or an HTTPS listener
(`silicts.tls.httpListen`); `esp_https_server` additionally needs that HTTPS
listener. A Wi-Fi, TCP, UDP or TLS client therefore links no server. An operation of
a group the builder did not select fails as an unknown network operation; a
verified package never links one. Wi-Fi and the network-info operations are always
part of the network group.

Filesystem support is selected separately. Without linked filesystem operations,
the firmware omits the SilicTS storage worker and its FATFS requirement. When
selected, all board-declared drives are retained, with adapter branches enabled
for their flash, SDMMC or SD SPI backends. ESP-IDF's FATFS component has shared
wear-levelling and SD dependencies; `filesystemDrivers` describes enabled SilicTS
backends, not complete removal of every other transitive IDF component. A native
library can also independently require FATFS.

Both currently supported ESP32-S3 board profiles require octal PSRAM. Its
`esp_psram` component is retained even for headless builds, and the builder and
uploader verify that resolved Kconfig enables PSRAM allocation. Otherwise IDF can
silently omit the settings when selecting minimal components, causing package
loading to exhaust internal RAM before networking starts.

`features.peripheralDrivers` records the independently selected ADC, LEDC, MCPWM,
PCNT, RMT and GPIO-interrupt adapters. PCNT encoders select PCNT; paired encoder
generation selects RMT. Board defaults alone do not initialize these peripherals.
LEDC is additionally selected for a linked brightness operation on the onboard
display. Full-brightness startup uses GPIO and does not require LEDC.

The builder guards the C implementations and requests their direct ESP-IDF
components only when selected. Tiny unsupported-operation bridge stubs preserve
the Rust platform ABI. Verification checks that unselected IDF peripheral factory
symbols are absent from the final ELF. Native libraries retain their previous IDF
header access and can independently link drivers; the presence of a project
native library exempts these absence checks. The independent `ioSelection`
check still enforces the application bridges when every library rules out
direct I/O. A display, touch or audio driver can keep its physical bus even
when the application never calls a general-purpose transfer function.

ESP-IDF also supplies shared system components and transitive dependencies. Some
SDK dependency archives may still compile even though their unused functions are
discarded during final linking. Driver selection is verified in the linked
firmware, not inferred from the build log alone.

These rules apply to both LLVM AOT and interpreted firmware (`--mode vm`).
Rebuilding the same output directory regenerates its configuration when selected
features change. Firmware builds do not upload to hardware; a successful build
and link do not establish physical display, radio or timing behavior.
