// uVM SPI source facade. Project license not yet selected.
import { open, transfer } from './native';

export type { SpiOptions } from './native';
export type { SpiBus } from '../types';
export { open };
export const spi = { open, transfer };
