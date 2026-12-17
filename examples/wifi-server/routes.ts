// SilicTS dashboard routes and device data. Project license not selected.
import { createApp } from '@silicts/web';
import { decode } from '@silicts/json';
import type { App as WebApp } from '@silicts/web';
import type { GpioOutput } from '@silicts/hardware';
import type { InterfaceInfo } from '@silicts/net';
import { timer } from '@silicts/system';
import { App } from './app.jsx';
import { statusChannel } from './live';

export interface DashboardProps {
	name: string; board: string; address: string; mode: string; simulated: boolean;
	led: boolean; pin: int; uptime: i64; requests: int;
}

function controlRoutes(app: WebApp, led: GpioOutput): void {
	app.post('/api/led', async (request, response) => {
		if ((request.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase() !== 'application/json') {
			await response.status(415).text('Expected application/json'); return;
		}
		if (Number(request.headers['content-length'] ?? '0') > 128) {
			await response.status(413).text('LED command exceeds 128 bytes'); return;
		}
		const command = decode<{ led: boolean }>(await request.bytes(), { unknownFields: 'reject' });
		if (!command.ok) {
			await response.status(400).text('Expected a single boolean led property'); return;
		}
		const desired = command.value.led;
		// Setting an explicit value makes a repeated request safe to retry.
		led.write(desired);
		await response.json({ led: led.read() });
	});
	app.post('/led', async (request, response) => {
		const form = await request.form();
		if (form.action !== 'toggle') { await response.status(400).text('Expected action=toggle'); return; }
		led.write(!led.read());
		await response.redirect('/');
	});
	app.get('/styles.css', async (request, response) => { await response.file('/styles.css'); });
	app.get('/mark.svg', async (request, response) => { await response.file('/mark.svg'); });
	app.get('/dashboard.js', async (request, response) => { await response.file('/dashboard.js'); });
}

export function createDashboard(led: GpioOutput, network: InterfaceInfo, board: string, pin: int): WebApp {
	const app = createApp();
	let requests: int = 0;
	app.use(async (request, response, next) => {
		requests++;
		response.setHeader('x-content-type-options', 'nosniff');
		response.setHeader('cache-control', 'no-store');
		await next();
	});
	app.get('/', async (request, response) => {
		await response.render<DashboardProps>(App, {
			name: 'SilicTS device', board, address: network.address,
			mode: network.simulated ? 'Desktop Wi-Fi simulation' : network.mode === 'ap' ? 'Wi-Fi access point' : 'Wi-Fi station',
			simulated: network.simulated, led: led.read(), pin,
			uptime: timer.getMicroseconds() / 1000000, requests,
		});
	});
	app.get('/api/status', async (request, response) => {
		await response.json({ led: led.read(), uptimeUs: f64(timer.getMicroseconds()), requests: f64(requests), address: network.address, simulated: network.simulated });
	});
	controlRoutes(app, led);
	statusChannel(app, led, network, () => requests);
	return app;
}
