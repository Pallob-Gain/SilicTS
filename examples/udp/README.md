# UDP echo

The example receives one bounded IPv4 datagram and sends the same bytes back to
its sender, including empty datagrams. Oversized datagrams are discarded. It uses
its own Wi-Fi configuration in `config.ts`. Desktop Wi-Fi is simulated while UDP
uses real loopback sockets. If you used the previous shared Wi-Fi Server settings,
set your network details in the UDP project before deploying to a board.

For a fresh checkout, copy `examples/udp/config.example.ts` to
`examples/udp/config.ts` and choose station or access-point settings before
building. The local configuration is ignored by Git; keep Wi-Fi credentials there.

```powershell
npm run sim:udp
```

From another terminal, send a message with Node:

```js
// Save as a .mjs file and run with node. Change host to the ESP32's printed IP.
import dgram from 'node:dgram';
const socket = dgram.createSocket('udp4');
const timeout = setTimeout(() => { socket.close(); console.error('No reply'); }, 5000);
socket.on('message', bytes => { clearTimeout(timeout); console.log(bytes.toString()); socket.close(); });
socket.send(Buffer.from('hello SilicTS'), 9001, '127.0.0.1');
```

For the Hosyond board connected to COM46:

```powershell
npm run build:udp
npm run upload:udp
```

UDP preserves datagram boundaries but does not guarantee delivery or ordering.
The current SDK supports unicast IPv4 and a maximum 4096-byte datagram; multicast,
broadcast configuration, and IPv6 are outside this implementation. Socket timeout,
close, disposal, and reset use the same owned asynchronous lifecycle as TCP.
