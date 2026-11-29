// SilicTS executable JSON helpers. Project license not selected.
import { fileURLToPath } from 'node:url';

export const SDK_MODULES = Object.freeze({
	'@uvm/json': fileURLToPath(new URL('./index.ts', import.meta.url)),
});
