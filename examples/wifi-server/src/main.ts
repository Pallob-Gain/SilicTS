// SilicTS ESP32 SSR dashboard. Project license not selected.
import { gpio } from '@silicts/hardware';
import { target } from '@silicts/target';
import * as wifi from '@silicts/wifi';
import { createDashboard } from './routes';
import { settings } from '../config';

// Use an exposed output on Hosyond; neither pin implies an onboard LED.
const statusLedPin = target.id === 'hosyond-esp32s3-2.8cap' ? target.pins.GPIO2 : 7;
const led = gpio.output({ pin: statusLedPin, initial: false });
const network = settings.mode === 'station'
	? await wifi.connect({ ssid: settings.ssid, password: settings.password, timeoutMs: 15000, powerSave: 'none' })
	: await wifi.startAccessPoint({ ssid: settings.ssid, password: settings.password });
const app = createDashboard(led, network, target.id, statusLedPin);

const server = await app.listen({ host: network.simulated ? '127.0.0.1' : '0.0.0.0', port: network.simulated ? 8080 : 80 });
const address = await server.info();
console.log('SilicTS SSR dashboard:', 'http://' + network.address + ':' + address.port + '/');
console.log('Network:', network.simulated ? 'simulated Wi-Fi, real host sockets' : network.mode, 'GPIO', statusLedPin);
