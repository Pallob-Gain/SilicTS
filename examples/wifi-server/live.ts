// SilicTS bounded browser status channel. Project license not selected.
import type { App } from '@silicts/web';
import type { GpioOutput } from '@silicts/hardware';
import type { InterfaceInfo } from '@silicts/net';
import { timer } from '@silicts/system';
import { tryParse } from '@silicts/json';
import { upgrade } from '@silicts/websocket';
import type { WebSocket } from '@silicts/websocket';

interface LedCommand { type: string; id: number; led: boolean }
function ledCommand(text: string): LedCommand | null {
	const parsed = tryParse(text);
	const value = parsed.value;
	if (!parsed.ok || value === null || typeof value !== 'object' || Array.isArray(value)
		|| Object.keys(value).length !== 3) return null;
	const command = value as unknown as LedCommand;
	if (command.type !== 'led' || typeof command.led !== 'boolean' || typeof command.id !== 'number'
		|| !Number.isFinite(command.id) || command.id % 1 !== 0 || command.id < 1 || command.id > 9007199254740991) return null;
	return command;
}

class StatusChannel {
	private stopped = false;
	private alarm = 0;
	private pending: Promise<void> = Promise.resolve();
	constructor(private socket: WebSocket, private led: GpioOutput,
		private network: InterfaceInfo, private requests: () => number) {}
	private async write(previous: Promise<void>, type: string, id: number): Promise<void> {
		await previous;
		if (this.stopped || this.socket.closed) return;
		await this.socket.send(JSON.stringify({ type, id, led: this.led.read(), uptimeUs: timer.getMicroseconds(),
			requests: this.requests(), address: this.network.address, simulated: this.network.simulated }), 5000);
	}
	// One reader and one self-scheduled push can queue at most two writes.
	// Always await a command acknowledgement; never replay a lost command.
	send(type = 'status', id = 0): Promise<void> {
		const next = this.write(this.pending, type, id);
		this.pending = next.catch(() => {});
		return next;
	}
	private schedule(): void {
		if (!this.stopped && !this.socket.closed) this.alarm = setTimeout(() => { this.push(); }, 5000);
	}
	private async push(): Promise<void> {
		this.alarm = 0;
		try { await this.send(); this.schedule(); }
		catch (_) { await this.stop(); }
	}
	async start(): Promise<void> { await this.send(); this.schedule(); }
	async run(): Promise<void> {
		try {
			await this.start();
			while (!this.socket.closed) {
				const message = await this.socket.receive(0);
				if (message === null) break;
				if (message.type !== 'text') { await this.socket.close(1008, 'Expected text command'); break; }
				if (message.data === 'status') { await this.send(); continue; }
				const command = ledCommand(message.data);
				if (command === null) { await this.socket.close(1008, 'Invalid LED command'); break; }
				// Absolute state is safe to repeat; each response acknowledges its command ID.
				this.led.write(command.led);
				await this.send('ack', command.id);
			}
		} finally { await this.stop(); }
	}
	async stop(): Promise<void> {
		this.stopped = true;
		clearTimeout(this.alarm); this.alarm = 0;
		await this.socket.terminate();
		await this.pending;
	}
}

export function statusChannel(app: App, led: GpioOutput, network: InterfaceInfo, requests: () => number): void {
	app.get('/ws', async (request, response) => {
		// Browser access is limited to the origin serving this dashboard.
		const origin = request.headers.origin ?? '';
		const host = request.headers.host ?? '';
		if (host.length === 0 || (origin !== 'http://' + host && origin !== 'https://' + host)) {
			await response.status(403).text('WebSocket origin is not allowed'); return;
		}
		const socket = await upgrade(request, response, { origins: [origin], maxMessageBytes: 256 });
		const channel = new StatusChannel(socket, led, network, requests);
		await channel.run();
	});
}
