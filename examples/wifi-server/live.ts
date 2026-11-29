// SilicTS bounded browser status channel. Project license not selected.
import type { App } from '@silicts/web';
import type { GpioOutput } from '@silicts/hardware';
import type { InterfaceInfo } from '@silicts/net';
import { timer } from '@silicts/system';
import { upgrade } from '@silicts/websocket';

export function statusChannel(app: App, led: GpioOutput, network: InterfaceInfo, requests: () => number): void {
	app.get('/ws', async (request, response) => {
		// Browser access is limited to the origin serving this dashboard.
		const origin = request.headers.origin ?? '';
		const host = request.headers.host ?? '';
		if (host.length === 0 || (origin !== 'http://' + host && origin !== 'https://' + host)) {
			await response.status(403).text('WebSocket origin is not allowed'); return;
		}
		const socket = await upgrade(request, response, { origins: [origin], maxMessageBytes: 256 });
		try {
			while (!socket.closed) {
				const message = await socket.receive(0);
				if (message === null) break;
				if (message.type !== 'text' || message.data !== 'status') {
					await socket.close(1008, 'Expected status'); break;
				}
				await socket.send(JSON.stringify({ led: led.read(), uptimeUs: timer.getMicroseconds(),
					requests: requests(), address: network.address, simulated: network.simulated }));
			}
		} finally { await socket.terminate(); }
	});
}
