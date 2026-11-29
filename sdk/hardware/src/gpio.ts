// uVM executable GPIO library. Project license not yet selected.
import type { GpioInput, GpioOutput } from '../types';
import { gpioRead, gpioWrite, gpioRemoveInterrupt } from '../native';

export function read(pin: GpioInput): boolean {
	return gpioRead(pin);
}

export function write(pin: GpioOutput, value: boolean): void {
	gpioWrite(pin, value);
}

export function toggle(pin: GpioOutput): void {
	pin.write(!pin.read());
}

/** Disable a pin's interrupt, including callbacks waiting in the event queue. */
export function removeInterrupt(pin: GpioInput): void {
	gpioRemoveInterrupt(pin);
}
