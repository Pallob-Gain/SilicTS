// uVM SPI declaration identity. Project license not yet selected.
import type { SpiBus, SerialBuffer } from '../types';

export interface SpiOptions {
	port: 'SPI2' | 'SPI3';
	pins: { sck: number; mosi: number; miso?: number };
}

/** Static resource setup linked to this module's trusted build definition. */
export function open(options: SpiOptions): SpiBus;
/** Trusted runtime transfer; the bus remains an opaque capability. */
export function transfer(bus: SpiBus, data: SerialBuffer | ArrayBuffer | ArrayBufferView, frequencyHz: number, mode: 0 | 1 | 2 | 3): SerialBuffer | null;
