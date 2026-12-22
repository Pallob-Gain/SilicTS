// SilicTS station-only Wi-Fi firmware check. Project license not selected.
// The credentials are placeholders. Build and inspect it; never flash it.
import * as wifi from '@silicts/wifi';

const network = await wifi.connect({ ssid: 'placeholder-network', password: 'placeholder-password', timeoutMs: 5000 });
console.log(network.mode, network.connected);
await wifi.stop();
