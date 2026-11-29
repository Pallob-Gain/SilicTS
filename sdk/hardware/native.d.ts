// uVM GPIO native contracts. Project license not yet selected.
import type { GpioInput, GpioOutput, GpioMode } from './types';

export interface GpioInputOptions {
	pin: number;
	pull?: 'none' | 'up' | 'down';
	/** @deprecated Trigger for legacy onChange only; use attachInterrupt(handler, trigger). */
	edge?: 'rising' | 'falling' | 'both';
	debounceMs?: number;
}
export interface GpioOutputOptions { pin: number; initial?: boolean }

/** Static resource declarations: options must be known during compilation. */
export function input(options: GpioInputOptions): GpioInput;
export function output(options: GpioOutputOptions): GpioOutput;

/** Runtime operations linked by the SDK native binding catalog. */
export function gpioRead(pin: GpioInput): boolean;
export function gpioWrite(pin: GpioInput, value: boolean): void;
export function gpioSetMode(pin: GpioInput, mode: GpioMode): void;
export function gpioGetMode(pin: GpioInput): GpioMode;
export function gpioRemoveInterrupt(pin: GpioInput): void;
