// SilicTS bounded UDP echo on desktop or an ESP32 Wi-Fi interface. No license selected.
import * as wifi from '@silicts/wifi';
import { bind } from '@silicts/udp';
import { settings } from '../wifi-server/config';

const network = settings.mode === 'station'
	? await wifi.connect({ ssid: settings.ssid, password: settings.password, timeoutMs: 15000, powerSave: 'none' })
	: await wifi.startAccessPoint({ ssid: settings.ssid, password: settings.password });
const socket = await bind({ host: network.simulated ? '127.0.0.1' : '0.0.0.0', port: 9001 });
console.log('UDP echo:', network.address, (await socket.info()).port);
try {
	while (true) {
		const packet = await socket.receive(4096, 0);
		if (packet.truncated) {
			console.log('Discarding oversized UDP datagram from', packet.address, packet.port);
			continue;
		}
		await socket.send(packet.data, { address: packet.address, port: packet.port });
		console.log('UDP echoed', packet.data.length, 'bytes');
	}
} finally { await socket.close(); }
