# ESP32-S3 Wi-Fi web server

This example renders the initial HTML on the ESP32, then uses a small browser script to receive pushed WebSocket status and send acknowledged GPIO commands without reloading the page. Status uses HTTP when the WebSocket is disconnected. `src/app.jsx` compiles through `.uvm` and LLVM AOT along with the server and SDK modules. `public/dashboard.js` runs in the browser and updates the existing DOM; it requires no framework. Without JavaScript, the ordinary GPIO form still works through a POST and redirect.

| File | Purpose |
| --- | --- |
| [main.ts](src/main.ts) | Wi-Fi startup, GPIO setup, and server startup |
| [routes.ts](src/routes.ts) | Middleware, request handlers, and current device data |
| [live.ts](src/live.ts) | Serialized WebSocket pushes/acknowledgements with Origin/Host checks and connection cleanup |
| [app.jsx](src/app.jsx) | HTML document and dashboard layout |
| [components/metric.jsx](src/components/metric.jsx) | Reusable HTML component |
| [config.example.ts](config.example.ts) | Template for ignored local `config.ts` AP/station settings |
| [public/dashboard.js](public/dashboard.js) | Browser state, WebSocket/HTTP status, GPIO requests, pending/error display, and polling |
| [public/](public/) | Original JavaScript, CSS, and SVG bytes packaged for streaming |

## Try it on desktop

From the repository root, install dependencies/toolchains as described in the [main README](../../readme.md). If `config.ts` is absent, create it from the template using the [configuration step below](#build-esp32-s3-firmware); desktop mode does not connect to that router. Then run:

```powershell
npm run sim:wifi-server
```

Open **http://127.0.0.1:8080/**. Desktop Wi-Fi is explicitly simulated; HTTP and WebSockets use real host sockets. The LED is a simulated GPIO output. Clicking its button sends an explicit desired state and command ID over `/ws`, then updates the lamp and button after the matching acknowledgement. A disconnected channel uses `/api/led` instead. Initial and periodic status arrive over WebSocket; manual refresh sends `status`, or uses `/api/status` while disconnected. None of these actions downloads the whole page again. Turn JavaScript off to try the original form-and-redirect fallback. Ctrl+C stops the host.

The script builds for `desktop`, packages the public files externally, and runs the Rust headless host. The headless protocol prints application console output in its snapshots. A port-in-use error means another process already owns 8080; stop that process or change the desktop port in `src/main.ts`.

## Build ESP32-S3 firmware

Create `config.ts` from the template if it does not exist, then edit its `settings` locally:

```powershell
if (!(Test-Path examples/wifi-server/config.ts)) { Copy-Item examples/wifi-server/config.example.ts examples/wifi-server/config.ts }
```

The template selects `mode: 'station'` with placeholder router credentials. Replace them with your router's SSID/password. `config.ts` is ignored by Git; compiled credentials are still present in firmware. Station startup waits up to 15 seconds, retrying failed association attempts with a short capped backoff inside that limit, and prints the address assigned by the router. For a hotspot instead, select `mode: 'ap'` and choose its SSID/password; join that network and open the printed address, normally `http://192.168.4.1/`. The example serves port 80 on the device.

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

The station connection in `src/main.ts` selects `powerSave: 'none'` to avoid modem-sleep wake delays for interactive HTTP requests. This uses more energy than the SDK default, `'minimum'`; choose that default for applications that favor power savings. It does not remove SSR computation time or other network delays. AP behavior is unchanged, and desktop simulation does not modify the computer's Wi-Fi settings.

The example selects **GPIO2 on Hosyond** and **GPIO7 on the reference/desktop profiles**. Connect an external LED with a suitable series resistor to the selected output; neither choice implies an onboard LED. The console prints the selected pin. Desktop results and a successful firmware link do not establish physical radio or GPIO behavior.

## Resource storage

Default example commands use external raw resources:

```powershell
node tools/silicts.mjs build examples/wifi-server/src/main.ts --target uvm-esp32s3-reference --public-dir examples/wifi-server/public --assets external -o out/wifi-server.uvm
```

Use `--assets embedded` for a single package containing the same original bytes. External files are generated under `out/assets/`, content-addressed and integrity checked. Firmware builds pack the declared files into the assets partition; desktop AOT builds copy them beside the native executable. Runtime reads are bounded, and a response awaits each chunk's network write. The whole resource set is not loaded into RAM.

`response.file('/styles.css')` serves an exact packaged route. It does not read source directories or arbitrary device filesystem paths at runtime.

## Browser state and API updates

The initial page includes `<script src="/dashboard.js" defer></script>`. The script starts with the GPIO state already rendered in HTML, then keeps a small browser state object and updates text, CSS classes, and accessibility attributes. There is no React runtime, component hydration, or second rendering engine on the ESP32.

Only one browser status or GPIO command runs at a time. During a command, the LED control is disabled; a pushed status can update the confirmed state, but only the matching command acknowledgement finishes that command. A lost acknowledgement is **not automatically replayed**. HTTP fallback polls wait five seconds after the previous request finishes, pause while hidden, and back off to at most 60 seconds after failures. Each browser request has a 15-second timeout.

The browser opens `/ws`. The route checks Origin against Host, sends an initial `{type: "status", ...}` snapshot, and schedules another five seconds after each periodic send completes. A text `status` request also returns a snapshot. LED commands use `{type: "led", id, led}` with a positive safe-integer ID and Boolean desired state; the reply is `{type: "ack", id, ...}` with the current status. Commands are limited to 256 bytes and reject unknown fields, malformed JSON and invalid values without changing GPIO.

The server serializes periodic snapshots and command acknowledgements, awaiting each command response before reading the next command. A self-scheduled push cannot pile up during a slow send; each send has a five-second deadline. Disconnect cleanup clears the push timer and releases the transport. The browser closes a channel that has not supplied a valid snapshot for 15 seconds, then reconnects with HTTP fallback. Hidden pages and page teardown close the channel. HTTP GPIO writes remain available through the idempotent endpoint below.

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
| GET `/ws` with WebSocket upgrade | Origin/Host-checked pushed status, manual `status`, and acknowledged LED commands |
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

## Socket diagnostics

Expected short WebSocket receive waits (`EAGAIN` / errno 11) are retried quietly by the ESP32 plaintext adapter. They mean no bytes are available yet. A local shutdown also suppresses the resulting `ENOTCONN` cleanup warning; the same error on a live connection remains visible. A peer that resets or closes its connection (errno 104 `ECONNRESET`, or `EPIPE`) has simply disconnected: a cancelled request, a refresh, a closed tab or a phone going to sleep. Sends and receives log it at debug level, hidden at the default `info` level; build the firmware with `--core-debug-level debug` to see each one, along with ESP-IDF's own debug output. Every other transport failure still warns. The dashboard avoids causing resets itself: when a WebSocket update supersedes an HTTP status read, or the page is hidden, it lets the read finish and ignores the reply, because aborting a response that is still arriving makes the browser reset the connection. Only a page that is being left aborts. A pending WebSocket writer gets the next turn after an active receive finishes, so idle reads cannot starve status pushes or acknowledgements. HTTPS retains its own TLS receive callback and retry semantics.

## Wi-Fi association timeouts

`Association refused temporarily` means the router deferred association. ESP-IDF handles its advertised comeback delay; if that attempt then fails, SilicTS retries within the original startup deadline. This happens before the HTTP/WebSocket server starts. The password-length/authmode warning is informational and does not establish a bad password. If retries still time out, inspect the reported disconnect reason and router logs; the ESP32 cannot force a router to accept it. The example keeps its 15-second limit; `wifi.connect({ ..., timeoutMs: 30000 })` allows a longer startup window if your network requires it (maximum 60000 ms).
