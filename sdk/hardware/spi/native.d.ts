// uVM SPI declaration identity. Project license not yet selected.
import type { SpiBus } from '../types';

export interface SpiOptions {
	port: 'SPI2' | 'SPI3';
	pins: { sck: number; mosi: number; miso?: number };
}

/** Static resource setup linked to this module's trusted build definition. */
export function open(options: SpiOptions): SpiBus;
