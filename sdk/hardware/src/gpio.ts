// uVM executable GPIO library. Project license not yet selected.
import type { GpioInput, GpioMode } from '../types';
import { gpioRead, gpioWrite, gpioSetMode, gpioGetMode, gpioRemoveInterrupt } from '../native';

export function read(pin: GpioInput): boolean {
	return gpioRead(pin);
}

export function write(pin: GpioInput, value: boolean): void {
	gpioWrite(pin, value);
}

export function toggle(pin: GpioInput): void {
	pin.write(!pin.read());
}

export function setMode(pin: GpioInput, mode: GpioMode): void {
	gpioSetMode(pin, mode);
}

export function getMode(pin: GpioInput): GpioMode {
	return gpioGetMode(pin);
}

/** Disable a pin's interrupt, including callbacks waiting in the event queue. */
export function removeInterrupt(pin: GpioInput): void {
	gpioRemoveInterrupt(pin);
}
