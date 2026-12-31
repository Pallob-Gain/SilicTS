// SilicTS reusable application helpers. Project license not yet selected.
import { toggle, type GpioOutput } from '@silicts/hardware';

export function label(changes: int): string {
	return 'Changes: ' + changes;
}

export function toggleAndRead(pin: GpioOutput): boolean {
	toggle(pin);
	return pin.read();
}
