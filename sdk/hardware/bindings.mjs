// uVM hardware SDK contribution assembly. Project license not yet selected.
import { fileURLToPath } from 'node:url';
import * as gpio from './gpio.bindings.mjs';
import * as spi from './spi/bindings.mjs';
import * as i2c from './i2c/bindings.mjs';
import * as uart from './uart/bindings.mjs';
import * as peripherals from './peripherals/bindings.mjs';

const modules = [gpio, spi, i2c, uart, peripherals];
const collect = key => Object.freeze(modules.flatMap(module => module[key] ?? []));
export const SDK_MODULES = Object.freeze({ '@uvm/hardware': fileURLToPath(new URL('./index.ts', import.meta.url)) });
export const NATIVE_BINDINGS = collect('NATIVE_BINDINGS');
export const RESOURCE_BINDINGS = collect('RESOURCE_BINDINGS');
export const STATIC_METHOD_BINDINGS = collect('STATIC_METHOD_BINDINGS');
export const STATIC_CALLBACK_BINDINGS = collect('STATIC_CALLBACK_BINDINGS');
