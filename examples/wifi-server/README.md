# ESP32-S3 Wi-Fi web server

This example renders the initial HTML on the ESP32, then uses a small browser script to update device state through JSON APIs without reloading the page. `app.jsx` compiles through `.uvm` and LLVM AOT along with the server and SDK modules. `public/dashboard.js` runs in the browser and updates the existing DOM; it requires no framework. Without JavaScript, the ordinary GPIO form still works through a POST and redirect.

| File | Purpose |
| --- | --- |
| [main.ts](main.ts) | Wi-Fi startup, GPIO setup, and server startup |
| [routes.ts](routes.ts) | Middleware, request handlers, and current device data |
| [app.jsx](app.jsx) | HTML document and dashboard layout |
| [components/metric.jsx](components/metric.jsx) | Reusable HTML component |
| [config.ts](config.ts) | AP/station settings |
| [public/dashboard.js](public/dashboard.js) | Browser state, API requests, pending/error display, and polling |
| [public/](public/) | Original JavaScript, CSS, and SVG bytes packaged for streaming |

## Try it on desktop

From the repository root, install dependencies/toolchains as described in the [main README](../../readme.md), then run:

```powershell
npm run sim:wifi-server
```

Open **http://127.0.0.1:8080/**. Desktop Wi-Fi is explicitly simulated; HTTP uses real host sockets. The LED is a simulated GPIO output. Clicking its button sends an explicit desired state to `/api/led`, then updates the lamp and button after the device confirms it. Status refreshes use `/api/status`; neither action downloads the whole page again. Turn JavaScript off to try the original form-and-redirect fallback. Ctrl+C stops the host.

The script builds for `desktop`, packages the public files externally, and runs the Rust headless host. The headless protocol prints application console output in its snapshots. A port-in-use error means another process already owns 8080; stop that process or change the desktop port in `main.ts`.

## Build ESP32-S3 firmware

```powershell
npm run setup:firmware
npm run build:wifi-server
```

The generated files are in `out/wifi-server-device/`, including `firmware.bin`, the individual flash images, and the firmware manifest. The build uses the `uvm-esp32s3-reference` hardware profile and LLVM AOT. It does not upload anything.

Upload explicitly using the configured device port:

```powershell
npm run upload:wifi-server
```

The current package script selects `COM45`. If your port changes, update that script or invoke `tools/upload-firmware.mjs` directly with `--directory out/wifi-server-device --port YOUR_PORT`; do not append a second `--port` to the existing script. The directory-based uploader reads the flash manifest and includes the external resource partition; uploading only the application image would omit those files.

The default device creates **SilicTS-Demo**, password **silicts-demo**, and serves port 80. Join that network, then open the address printed in the USB console (normally `http://192.168.4.1/`). This password is a public example value. Do not commit private router credentials.

For station mode, edit `settings` in `config.ts` to select `mode: 'station'` and supply the router SSID/password locally. To keep private settings out of version control, copy it to ignored `config.local.ts` and change the import in `main.ts` to `./config.local`. The connection attempt has a 15-second timeout. Compiled credentials are still present in the firmware.

The station connection in `main.ts` selects `powerSave: 'none'` to avoid modem-sleep wake delays for interactive HTTP requests. This uses more energy than the SDK default, `'minimum'`; choose that default for applications that favor power savings. It does not remove SSR computation time or other network delays. AP behavior is unchanged, and desktop simulation does not modify the computer's Wi-Fi settings.

The reference `STATUS_LED` is **GPIO7**. Connect a suitable LED and resistor according to the reference wiring; this example does not assume a particular development board's built-in LED. Verify the module, pins, flash configuration, and wiring before hardware testing. Desktop results and a successful firmware link do not establish physical radio or GPIO behavior.

## Resource storage

Default example commands use external raw resources:

```powershell
node tools/silicts.mjs build examples/wifi-server/main.ts --target uvm-esp32s3-reference --public-dir examples/wifi-server/public --assets external -o out/wifi-server.uvm
```

Use `--assets embedded` for a single package containing the same original bytes. External files are generated under `out/assets/`, content-addressed and integrity checked. Firmware builds pack the declared files into the assets partition; desktop AOT builds copy them beside the native executable. Runtime reads are bounded, and a response awaits each chunk's network write. The whole resource set is not loaded into RAM.

`response.file('/styles.css')` serves an exact packaged route. It does not read source directories or arbitrary device filesystem paths at runtime.

## Browser state and API updates

The initial page includes `<script src="/dashboard.js" defer></script>`. The script starts with the GPIO state already rendered in HTML, then keeps a small browser state object and updates text, CSS classes, and accessibility attributes. There is no React runtime, component hydration, or second rendering engine on the ESP32.

Only one API request runs at a time. During a request, the LED control is disabled; its confirmed value remains visible until a valid response arrives. Status polls wait five seconds after the previous request finishes, pause while the page is hidden, and back off to at most 60 seconds after failures. Each request has a 15-second browser timeout. A failed LED command is **not automatically retried**: the next request reads status to reconcile a response that may have been lost. The refresh link also requests JSON when JavaScript is active.

```js
// Browser request: setting the same value twice does not toggle it twice.
await fetch('/api/led', {
	method: 'POST',
	headers: { 'content-type': 'application/json' },
	body: JSON.stringify({ led: true }),
});
```

The command must contain exactly one Boolean `led` property, use `application/json`, and fit in 128 bytes. A successful response is `{"led":true}` or `{"led":false}`. Invalid data leaves GPIO unchanged. This avoids full SSR work for interactions; it does not eliminate the initial page-rendering cost.

## Routes

| Method/path | Behavior |
| --- | --- |
| GET `/` | Render current GPIO state, uptime, network address, request count |
| POST `/led` | Accept `action=toggle` URL-encoded form, change output, redirect |
| GET `/api/status` | Return current state as JSON |
| POST `/api/led` | Validate `{"led":boolean}`, set GPIO, return confirmed state without redirect |
| GET `/styles.css`, `/mark.svg`, `/dashboard.js` | Stream packaged original bytes |
| HEAD for a GET route | Send response headers without body bytes |

The first milestone is HTTP only: no WebSockets, TLS, login/session system, hydration, or application thread SDK. See the [networking guide](../../docs/networking-guide.md), [SSR guide](../../docs/ssr-guide.md), and [implementation plan](../../docs/networking-and-ssr-plan.md).

## Checks

If Wi-Fi reports `ESP_ERR_NO_MEM` while creating its task, rebuild with the current networking memory profile using `npm run build:wifi-server`, then upload the output directory again. The profile uses the reference module's PSRAM for eligible allocations and reserves internal SRAM for native tasks and DMA. See [Wi-Fi startup and RAM](../../docs/firmware-guide.md#wi-fi-startup-and-ram) for the diagnostic log fields and board requirements.

```powershell
npm run test:network
```

The tests exercise real localhost requests, malformed framing, bounded bodies, concurrent handlers, escaped SSR, form and JSON GPIO changes, and embedded/external resource delivery. A browser-state test uses a fake DOM and controlled fetch/timers to check duplicate requests, failures, timeouts, polling, and stale replies. Actual LLVM tests run when LLVM is installed; set `UVM_REQUIRE_LLVM=1` to require it. Flashing and physical board validation remain separate, explicit actions.
