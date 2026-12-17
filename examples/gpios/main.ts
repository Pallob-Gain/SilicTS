// SilicTS GPIO and peripheral workbench. Project license not yet selected.
// Reference wiring and simulator instructions: docs/gpios-guide.md.
// GPIO8 is a logic-level motor-driver input, never a direct motor connection.
import { gpio, adc, pwm, ledc, pcnt, mcpwm, rmt } from '@silicts/hardware';
import { target } from '@silicts/target';
import { state } from '@silicts/core';

// Digital input/output. A button connects GPIO6 to GND; its pull-up keeps it high.
const status = gpio.output({ pin: target.pins.STATUS_LED, initial: false });
const button = gpio.input({ pin: target.pins.BUTTON, pull: 'up', debounceMs: 30 });

// Potentiometer wiper on ADC1/GPIO1. ADC reads are raw 12-bit counts, not voltage.
const potentiometer = adc.open({ pin: target.pins.GPIO1, attenuationDb: 12 });

// pwm is the portable name for this LEDC-backed PWM implementation.
const output = pwm.open({ pin: target.pins.GPIO4, channel: 0, frequencyHz: 1000, resolutionBits: 10, initialDuty: 0 });
const backlight = ledc.open({ pin: target.pins.GPIO5, channel: 1, frequencyHz: 5000, resolutionBits: 10, initialDuty: 0 });

// Single-output MCPWM. The motor stays disabled until the button is pressed.
const motor = mcpwm.open({ pin: target.pins.GPIO8, frequencyHz: 20000, initialDuty: 0 });

// On hardware, connect GPIO16 -> GPIO15 to count the RMT pulses below.
// In the simulator, use Peripherals -> RMT -> Connect loopback instead.
const counter = pcnt.open({ pin: target.pins.GPIO15, filterNs: 1000 });
const transmitter = rmt.open({ pin: target.pins.GPIO16, resolutionHz: 1000000 });

const enabled = state(false);
const presses = state(0);
const previousAdc = state(-1);
const previousCount = state(-1);

function sampleAndUpdate(): void {
	const raw = potentiometer.read();
	const duty = f32(raw) / 4095;
	output.setDuty(duty);
	backlight.setDuty(duty);
	// Limit this demonstration to 25% motor duty; 0 means disabled.
	motor.setDuty(enabled.value ? duty * 0.25 : 0);
	if (raw !== previousAdc.value) {
		console.log('ADC:', raw, '/ 4095; PWM duty:', output.readDuty(), '; backlight:', backlight.readDuty());
		previousAdc.value = raw;
	}
	const pulses = counter.read();
	if (pulses !== previousCount.value) {
		console.log('PCNT rising edges:', pulses);
		previousCount.value = pulses;
	}
}

function sendBurst(): void {
	// At 1 MHz, each tick is 1 microsecond: eight 500 us HIGH / 500 us LOW pulses.
	const symbols = new Uint32Array(8);
	symbols.fill(rmt.symbol(true, 500, false, 500));
	transmitter.transmit(symbols);
	console.log('RMT: sent 8 pulses on GPIO16; connect GPIO16 to GPIO15 to count them');
}

button.attachInterrupt((high) => {
	console.log('GPIO interrupt: button is', high ? 'released' : 'pressed');
	if (!high) {
		presses.value++;
		enabled.value = !enabled.value;
		status.write(enabled.value);
		if (enabled.value) {
			counter.clear();
			sendBurst();
		}
		sampleAndUpdate();
		console.log('Button presses:', presses.value, '; motor enabled:', enabled.value, '; motor duty:', motor.readDuty());
	}
}, 'both');

// Call button.removeInterrupt() when this input should stop generating callbacks.
// The input remains readable. Reset restores its declared interrupt.

console.log('GPIO workbench: LED7, button6, ADC1, PWM4, LEDC5, MCPWM8, PCNT15, RMT16');
console.log('Press/release GPIO6 to toggle the motor enable and send a pulse burst');
console.log('Change ADC input to adjust PWM/backlight; motor duty is limited to 25%');
sampleAndUpdate();
setInterval(sampleAndUpdate, 250);
