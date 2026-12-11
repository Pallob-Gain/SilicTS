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
stays absent even on a board with a built-in sensor; older packages retain their
implicit onboard-touch rules. Native libraries may independently require another
panel factory.

The builder reads the complete verified widget inventory without executing the
application. Hidden controls and inactive tabs remain included. Advanced LVGL
controls are enabled only when needed, with dependencies such as Calendar's
dropdown/buttonmatrix and TextInput's optional keyboard. Generated
`project/main/uvm_lvgl_widgets.h` and matching renderer guards control compilation.
The simulator keeps all supported controls. Basic arc/bar/button/image/label/slider
support remains shared. New UVM27 GUI packages select font assets through inherited
`style.fontFamily`; only referenced faces are packaged, and `--assets external`
stores them in the asset partition. The existing regular/bold defaults are selected
when no root custom family is supplied. Legacy builtin font arrays are omitted from
new firmware; the small native symbol fallback remains. See [font assets](font-assets-guide.md).

When a GUI app imports native libraries, the builder conservatively keeps all
supported LVGL controls: current native recipes do not describe their internal
LVGL usage. `guiWidgets.nativeLibraries` records this fallback. An installed but
unused library does not trigger it, and a headless native app still omits LVGL.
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

Audio follows the same reachability rule. `defaultAudio` on a board alone adds no audio worker, codec or I2S dependency. The initial ES8311 adapter uses native DMA chunks and hardware volume; its explicit C-only declaration also keeps C++ exceptions/RTTI disabled in audio-only builds. The build verifies the selected driver fingerprint and output ELF symbols. See [audio](audio-guide.md).

Unused thread imports do not select threading. Linked thread operations enable
the shared thread engine, even if the application only uses one primitive.
Worker stacks use internal RAM and are calculated from target stack-frame data
and bounded runtime reserves. `thread-stacks.json` records the calculation and
`firmware.json.threadStacks` records the selected plan. See the
[thread guide](thread-guide.md#automatic-stack-allocation) for its assumptions.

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
  "networkSelection": { "version": 2, "tcp": false, "httpServer": true },
  "platformComponents": ["driver", "esp_wifi", "esp_http_server"]
}
```

`platformComponents` above is abbreviated. The real array lists direct ESP-IDF
component requirements; it is not a list of every transitive linked component.
`networkApis` records the API families actually requested, while `network` selects
the shared networking group. `networkSelection` records the native transports
pruned within that group: `tcp` for the direct TCP adapter and, from version 2,
`httpServer` for the ESP-IDF HTTP server. HTTP and WebSocket clients are TypeScript
over TCP or TLS streams, so they never select the server. The generated `project/main/CMakeLists.txt`, resolved
`build/project_description.json`, and `build/uvm_firmware.map` provide further build
and linker evidence. `nativeLibraries` records selected third-party libraries.

`node tools/verify-firmware.mjs OUTPUT_DIRECTORY` compares this feature report with
the verified package and checks the corresponding linked renderer/network bridge
symbols. A version-2 `networkSelection` without `httpServer` must link no
`httpd_*` symbol (unless a project native library may link the server itself), and
one with it must link `httpd_start`; version-1 manifests always linked the server. New manifests also record `guiWidgets` with the selected widget kinds
and LVGL components. Verification rejects missing selected or unexpectedly linked
panel, touch and advanced-control constructors, allowing independent native-library
requirements. Older manifest schemas remain supported without retroactively
requiring their binaries to omit drivers. The uploader runs the same artifact
verification before flashing.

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
native library exempts these absence checks. GPIO, UART and SPI/I2C remain shared base platform capabilities.

ESP-IDF also supplies shared system components and transitive dependencies. Some
SDK dependency archives may still compile even though their unused functions are
discarded during final linking. Driver selection is verified in the linked
firmware, not inferred from the build log alone. Old manifests remain accepted
without retroactively requiring the new omissions.

These rules apply to both LLVM AOT and interpreted firmware (`--mode vm`).
Rebuilding the same output directory regenerates its configuration when selected
features change. Firmware builds do not upload to hardware; a successful build
and link do not establish physical display, radio or timing behavior.
