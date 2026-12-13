// SilicTS ES3C28P mixed SDK link audit. Build only. Project license not selected.
import { gpio } from '@silicts/hardware';
import { setBrightness } from '@silicts/display';
import { open } from '@silicts/audio';
import { info } from '@silicts/wifi';
import { readdir } from '@silicts/fs/promises';

// Only GPIO is live. No credentials, network association or storage writes.
const pin = gpio.input({ pin: 2 });

class Instrument {
	private title = 'SILICTS_MIXED_TITLE_ALIVE_D73B30';
	private notes = 'SILICTS_MIXED_NOTES_UNUSED_CC249A';
	label() { return this.title; }
	read() { return 'SILICTS_MIXED_BASE_SHADOWED_DCEE92'; }
	diagnostics() { return 'SILICTS_MIXED_BASE_UNUSED_2BE124'; }
}
class Digital extends Instrument {
	override read() { return 'SILICTS_MIXED_MIDDLE_SHADOWED_BA766F'; }
	override diagnostics() { return super.diagnostics() + 'SILICTS_MIXED_OVERRIDE_UNUSED_FED11C'; }
}
class Input extends Digital {
	override read() { return 'SILICTS_MIXED_GPIO_ALIVE_27ED97'; }
}
class Inactive extends Digital {
	override read() { return 'SILICTS_MIXED_LEAF_UNUSED_812F11'; }
}

async function unusedServices() {
	setBrightness(60);
	await open({ sampleRate: 16000 });
	await info();
	await readdir('/flash');
	console.log('SILICTS_MIXED_SERVICES_UNUSED_5CD477');
}

const sensor: Instrument = new Input();
console.log(sensor.label(), sensor.read(), pin.read());
if (false) {
	console.log(new Inactive().read(), sensor.diagnostics());
	await unusedServices();
}
