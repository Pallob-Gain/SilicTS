// uVM UART source facade. Project license not yet selected.
import { open, read, write } from './native';

export type { UartOptions } from './native';
export type { Uart, SerialBuffer } from '../types';
export { open };
export const uart = { open, read, write };
