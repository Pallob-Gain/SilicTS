# ESP32-S3 Wi-Fi web server

This example renders the initial HTML on the ESP32, then uses a small browser script to read status through WebSocket messages and set GPIO through a JSON API without reloading the page. Status uses HTTP when the WebSocket is disconnected. `app.jsx` compiles through `.uvm` and LLVM AOT along with the server and SDK modules. `public/dashboard.js` runs in the browser and updates the existing DOM; it requires no framework. Without JavaScript, the ordinary GPIO form still works through a POST and redirect.

| File | Purpose |
| --- | --- |
| [main.ts](main.ts) | Wi-Fi startup, GPIO setup, and server startup |
| [routes.ts](routes.ts) | Middleware, request handlers, and current device data |
| [live.ts](live.ts) | WebSocket status requests with Origin/Host checks and connection cleanup |
| [app.jsx](app.jsx) | HTML document and dashboard layout |
| [components/metric.jsx](components/metric.jsx) | Reusable HTML component |
| [config.example.ts](config.example.ts) | Template for ignored local `config.ts` AP/station settings |
| [public/dashboard.js](public/dashboard.js) | Browser state, WebSocket/HTTP status, GPIO requests, pending/error display, and polling |
| [public/](public/) | Original JavaScript, CSS, and SVG bytes packaged for streaming |

## Try it on desktop

From the repository root, install dependencies/toolchains as described in the [main README](../../readme.md). If `config.ts` is absent, create it from the template using the [configuration step below](#build-esp32-s3-firmware); desktop mode does not connect to that router. Then run:

```powershell
npm run sim:wifi-server
```

Open **http://127.0.0.1:8080/**. Desktop Wi-Fi is explicitly simulated; HTTP and WebSockets use real host sockets. The LED is a simulated GPIO output. Clicking its button sends an explicit desired state to `/api/led`, then updates the lamp and button after the device confirms it. Status refreshes send `status` over `/ws` when connected, or use `/api/status` while disconnected; neither action downloads the whole page again. Turn JavaScript off to try the original form-and-redirect fallback. Ctrl+C stops the host.

The script builds for `desktop`, packages the public files externally, and runs the Rust headless host. The headless protocol prints application console output in its snapshots. A port-in-use error means another process already owns 8080; stop that process or change the desktop port in `main.ts`.

## Build ESP32-S3 firmware

Create `config.ts` from the template if it does not exist, then edit its `settings` locally:

```powershell
if (!(Test-Path examples/wifi-server/config.ts)) { Copy-Item examples/wifi-server/config.example.ts examples/wifi-server/config.ts }
```

The template selects `mode: 'station'` with placeholder router credentials. Replace them with your router's SSID/password. `config.ts` is ignored by Git; compiled credentials are still present in firmware. Station startup waits up to 15 seconds and prints the address assigned by the router. For a hotspot instead, select `mode: 'ap'` and choose its SSID/password; join that network and open the printed address, normally `http://192.168.4.1/`. The example serves port 80 on the device.

The checked-in `config.d.ts` supplies editor types when local settings are absent;
it contains no executable defaults. Builds still need `config.ts`. Automated
dashboard tests use the public template instead of reading your private settings.

For the **Hosyond ES3C28P** connected to **COM46**:

```powershell
npm run setup:firmware
npm run build:wifi-server:hosyond
npm run upload:wifi-server:hosyond
```

The build uses `hosyond-esp32s3-2.8cap`, LLVM AOT and the native USB console. Output is in `out/wifi-server-hosyond-device/`, including `firmware.bin`, individual flash images and the manifest. Open the serial monitor on COM46 to read the URL. This application renders HTML for the browser; it creates no local display, so the firmware omits LVGL/display/touch support even on this display board. Build and upload are separate commands.

The custom reference profile remains available through `npm run build:wifi-server` and `npm run upload:wifi-server`, using `out/wifi-server-device/`, the default UART console, and COM45. For a different port, invoke the generic uploader with the matching output directory:

```powershell
npm run upload:binary -- --directory out/wifi-server-hosyond-device --port YOUR_PORT
```

Do not append a second `--port` to an upload script that already supplies one. The directory-based uploader reads the flash manifest and includes the external resource partition; uploading only the application image would omit those files.

The station connection in `main.ts` selects `powerSave: 'none'` to avoid modem-sleep wake delays for interactive HTTP requests. This uses more energy than the SDK default, `'minimum'`; choose that default for applications that favor power savings. It does not remove SSR computation time or other network delays. AP behavior is unchanged, and desktop simulation does not modify the computer's Wi-Fi settings.

The example selects **GPIO2 on Hosyond** and **GPIO7 on the reference/desktop profiles**. Connect an external LED with a suitable series resistor to the selected output; neither choice implies an onboard LED. The console prints the selected pin. Desktop results and a successful firmware link do not establish physical radio or GPIO behavior.

## Resource storage

Default example commands use external raw resources:

```powershell
node tools/silicts.mjs build examples/wifi-server/main.ts --target uvm-esp32s3-reference --public-dir examples/wifi-server/public --assets external -o out/wifi-server.uvm
```

Use `--assets embedded` for a single package containing the same original bytes. External files are generated under `out/assets/`, content-addressed and integrity checked. Firmware builds pack the declared files into the assets partition; desktop AOT builds copy them beside the native executable. Runtime reads are bounded, and a response awaits each chunk's network write. The whole resource set is not loaded into RAM.

`response.file('/styles.css')` serves an exact packaged route. It does not read source directories or arbitrary device filesystem paths at runtime.

## Browser state and API updates

The initial page includes `<script src="/dashboard.js" defer></script>`. The script starts with the GPIO state already rendered in HTML, then keeps a small browser state object and updates text, CSS classes, and accessibility attributes. There is no React runtime, component hydration, or second rendering engine on the ESP32.

Only one status or GPIO request runs at a time. During a request, the LED control is disabled; its confirmed value remains visible until a valid response arrives. Status polls wait five seconds after the previous request finishes, pause while the page is hidden, and back off to at most 60 seconds after failures. Each request has a 15-second browser timeout. A failed LED command is **not automatically retried**: the next request reads status to reconcile a response that may have been lost. The refresh link also requests current status when JavaScript is active.

The browser opens `/ws` and reuses it for status requests once connected. The route checks the browser Origin against the request Host and accepts only the text message `status`, with a 256-byte message limit. It returns the same JSON fields as `/api/status`. There is no unsolicited push stream: the browser still controls the polling cadence. An unopened or disconnected channel uses HTTP; a failed in-flight status request is reported, then a later poll reconnects or uses HTTP. Hidden pages and page teardown close the channel. GPIO writes always use the idempotent HTTP endpoint below.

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
| GET `/ws` with WebSocket upgrade | Origin/Host-checked status channel: send `status`, receive JSON |
| POST `/api/led` | Validate `{"led":boolean}`, set GPIO, return confirmed state without redirect |
| GET `/styles.css`, `/mark.svg`, `/dashboard.js` | Stream packaged original bytes |
| HEAD for a GET route | Send response headers without body bytes |

This example starts plain HTTP and WebSockets. The SDK also supplies optional TLS streams and HTTPS/WSS listeners, but this example does not configure certificates or an HTTPS listener. There is no login/session system, hydration, or application thread SDK. See the [protocol guide](../../docs/network-protocols-guide.md), [networking guide](../../docs/networking-guide.md), [SSR guide](../../docs/ssr-guide.md), and [implementation plan](../../docs/networking-and-ssr-plan.md).

## Checks

If Wi-Fi reports `ESP_ERR_NO_MEM` while creating its task, rebuild using the command for the selected board, then upload its output directory again. The networking profile uses PSRAM for eligible allocations and reserves internal SRAM for native tasks and DMA. See [Wi-Fi startup and RAM](../../docs/firmware-guide.md#wi-fi-startup-and-ram) for the diagnostic log fields and board requirements.

```powershell
npm run test:network
```

The tests exercise real localhost requests, malformed framing, bounded bodies, concurrent handlers, escaped SSR, form and JSON GPIO changes, and embedded/external resource delivery. A browser-state test uses a fake DOM and controlled fetch/timers to check duplicate requests, failures, timeouts, polling, and stale replies. Actual LLVM tests run when LLVM is installed; set `UVM_REQUIRE_LLVM=1` to require it. Flashing and physical board validation remain separate, explicit actions.

To compare request latency on a running board without rebuilding or uploading:

```powershell
npm run bench:web -- --url http://DEVICE_IP/ --samples 5 --output out/web-timing.json
```

The report separates API, initial SSR document and static-file timings. The [SSR producer benchmark](../../docs/ssr-guide.md#measuring-the-producer) excludes network and flash costs; desktop producer timings are not device latency measurements.
