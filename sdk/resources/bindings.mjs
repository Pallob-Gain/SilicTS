// SilicTS raw resource declarations. Project license not selected.
import { fileURLToPath } from 'node:url';
const source = fileURLToPath(new URL('./native.d.ts', import.meta.url));
export const SDK_MODULES = Object.freeze({ '@uvm/resources': fileURLToPath(new URL('./index.ts', import.meta.url)) });
export const NATIVE_BINDINGS = Object.freeze([
	{ source, export: 'info', id: 'uvm.resource.info', version: 1, minimumVersion: 15, parameters: ['string'], result: 'string', effect: 'resource' },
	{ source, export: 'read', id: 'uvm.resource.read', version: 2, minimumVersion: 15, parameters: ['number', 'number', 'number'], result: 'buffer', effect: 'resource' },
]);
