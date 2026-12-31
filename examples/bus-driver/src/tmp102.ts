// SilicTS source-library example. Project license not yet selected.
import type { I2cBus } from '@silicts/hardware';

/** TMP102 normal (12-bit) mode, signed temperature in degrees Celsius. */
export function readTemperature(bus: I2cBus, address: u8): f32 {
	const register = new Uint8Array([0]);
	const bytes = bus.writeRead(address, register, 2);
	if (bytes === null) throw new Error('TMP102 did not acknowledge the temperature read');
	let raw = ((bytes[0] << 8) | bytes[1]) >> 4;
	if ((raw & 0x800) !== 0) raw -= 4096;
	return f32(raw) / 16;
}
