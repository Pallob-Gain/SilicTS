// uVM GPIO native contracts. Project license not yet selected.
import type { GpioInput, GpioOutput, GpioMode } from './types';

export interface GpioInputOptions {
	pin: u8;
	pull?: 'none' | 'up' | 'down';
	/** @deprecated Trigger for legacy onChange only; use attachInterrupt(handler, trigger). */
	edge?: 'rising' | 'falling' | 'both';
	debounceMs?: int;
}
export interface GpioOutputOptions { pin: u8; initial?: boolean }

/** Claim one input at compile time. Choose a board pin with the requested pull and interrupt capabilities. */
export function input(options: GpioInputOptions): GpioInput;
/**
 * Claim one output at compile time. Use a free exposed GPIO and set initial to choose the startup level.
 * @example
 * ```ts
 * import { gpio } from '@silicts/hardware';
 * import { target } from '@silicts/target';
 * const led = gpio.output({ pin: target.pins.GPIO2, initial: false });
 * led.write(true);
 * ```
 */
export function output(options: GpioOutputOptions): GpioOutput;

/** Runtime operations linked by the SDK native binding catalog. */
export function gpioRead(pin: GpioInput): boolean;
export function gpioWrite(pin: GpioInput, value: boolean): void;
export function gpioSetMode(pin: GpioInput, mode: GpioMode): void;
export function gpioGetMode(pin: GpioInput): GpioMode;
export function gpioRemoveInterrupt(pin: GpioInput): void;
