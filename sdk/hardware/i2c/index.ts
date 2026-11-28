// uVM I2C source facade. Project license not yet selected.
import { open } from './native';

export type { I2cOptions } from './native';
export type { I2cBus } from '../types';
export { open };
export const i2c = { open };
