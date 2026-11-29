# Firmware feature selection

The firmware builder selects optional platform groups from the verified `.uvm`
package. A board profile having a display or Wi-Fi hardware does not enable those
features by itself. No additional command-line switches are needed.

| Package uses | Firmware includes |
| --- | --- |
| No application display and no networking bindings | Runtime, console, system services and shared peripheral support; no LVGL or SilicTS networking adapter |
| A display created for the application | LVGL Rust renderer, native LVGL controls/fonts, physical panel and touch adapters, and ESP-IDF LCD support |
| Linked Wi-Fi, network-info, TCP, UDP or HTTP operations | Native async network adapter and its ESP-IDF Wi-Fi/lwIP/HTTP dependencies |
| TLS streams or HTTPS | ESP-TLS, HTTPS server and mbedTLS, with certificate validity checks enabled |
| WebSocket upgrade/transport | WebSocket transport and SHA-1/base64 handshake helpers; HTTPS dependencies only when secure transport is also used |
| Linked `@silicts/fs` operations | Filesystem worker and FATFS; flash/SDMMC/SD SPI backends selected from board drive metadata, independently of GUI and networking |
| Installed native libraries | Only the linked libraries' generated wrappers, sources, and recipe dependencies |
| `--usb-dfu-on-boot enable` | USB DFU/TinyUSB support, independently of display or networking |

Headless builds use the ESP32-S3 Cargo crate without its `gui` feature. The
generated ESP-IDF component omits LVGL sources, bundled renderer fonts, panel and
touch sources, and its direct `esp_lcd` dependency. It also skips the LVGL source
setup check. The firmware host does not create a renderer, initialize a display,
or poll physical touch. Console output, timers, GPIO and other non-display APIs
continue working.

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

## Inspect the build

The build prints whether GUI and networking are enabled. The generated
`firmware.json` records, for example:

```json
{
  "features": {
    "gui": false,
    "network": true,
    "networkApis": ["http", "wifi"],
    "filesystem": false,
    "filesystemDrivers": []
  },
  "platformComponents": ["driver", "esp_wifi", "esp_http_server"]
}
```

`platformComponents` above is abbreviated. The real array lists direct ESP-IDF
component requirements; it is not a list of every transitive linked component.
`networkApis` records the API families actually requested, while `network` selects
the shared networking group. The generated `project/main/CMakeLists.txt`, resolved
`build/project_description.json`, and `build/uvm_firmware.map` provide further build
and linker evidence. `nativeLibraries` records selected third-party libraries.

`node tools/verify-firmware.mjs OUTPUT_DIRECTORY` compares this feature report with
the verified package and checks the corresponding linked renderer/network bridge
symbols. The uploader runs the same artifact verification before flashing.

## Current granularity

GUI and networking are independently optional. A display-only application does
not pull in the SilicTS networking adapter. A server without a display does not
pull in LVGL. TLS and WebSocket additions are selected from their linked native
operations; plain HTTP does not imply TLS. `@silicts/https` is a separate entry point
so importing the ordinary HTTP server cannot retain a dormant TLS branch.
UDP adapter code is also guarded by its linked imports, although it adds no IDF
dependency beyond the base network group. Wi-Fi, TCP and HTTP currently share one
adapter and dependency set; choosing only TCP does not yet remove its HTTP and
Wi-Fi implementation. The `networkApis` list does not claim otherwise.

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

GPIO, UART, SPI/I2C, ADC, LEDC, MCPWM, PCNT and RMT currently share the platform
HAL. Unused resources are not initialized, but each peripheral family is not yet
independently omitted from compilation. ESP-IDF also supplies shared system
components and transitive dependencies. Linker section removal can reduce unused
code, but should not be treated as proof that an entire driver was excluded.

These rules apply to both LLVM AOT and interpreted firmware (`--mode vm`).
Rebuilding the same output directory regenerates its configuration when selected
features change. Firmware builds do not upload to hardware; a successful build
and link do not establish physical display, radio or timing behavior.
