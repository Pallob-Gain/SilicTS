// SilicTS BME280 raw sample example. MIT, see LICENSE.
import type { I2cBus } from '@silicts/hardware';

export interface RawSample {
	pressure: int;
	temperature: int;
	humidity: int;
}

/** Uncompensated measurements from registers 0xF7 through 0xFE. */
export function decodeRaw(bytes: Uint8Array): RawSample {
	if (bytes.length !== 8) throw new Error('Expected eight BME280 data bytes');
	return {
		pressure: (bytes[0] << 12) | (bytes[1] << 4) | (bytes[2] >> 4),
		temperature: (bytes[3] << 12) | (bytes[4] << 4) | (bytes[5] >> 4),
		humidity: (bytes[6] << 8) | bytes[7],
	};
}

/** The caller owns the bus and configures the sensor before sampling. */
export function readRaw(bus: I2cBus, address: u8): RawSample {
	const bytes = bus.writeRead(address, new Uint8Array([0xf7]), 8);
	if (bytes === null) throw new Error('BME280 read failed');
	if (bytes.length !== 8) throw new Error('Incomplete BME280 read');
	const sample = new Uint8Array(8);
	for (let i = 0; i < 8; i++) sample[i] = bytes[i];
	return decodeRaw(sample);
}
