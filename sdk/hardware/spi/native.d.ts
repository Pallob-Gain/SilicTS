// uVM SPI declaration identity. Project license not yet selected.
import type { SpiBus, SerialBuffer } from '../types';

export interface SpiOptions {
	port: 'SPI2' | 'SPI3';
	pins: { sck: u8; mosi: u8; miso?: u8 };
}

/** Open one SPI bus at compile time. Set SCK and MOSI, and include MISO for input. Share the handle between devices on this controller. */
export function open(options: SpiOptions): SpiBus;
/** Trusted runtime transfer; the bus remains an opaque capability. */
export function transfer(bus: SpiBus, data: SerialBuffer | ArrayBuffer | ArrayBufferView, frequencyHz: u32, mode: 0 | 1 | 2 | 3): SerialBuffer | null;
