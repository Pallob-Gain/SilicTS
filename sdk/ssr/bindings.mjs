// SilicTS streaming HTML modules. Project license not selected.
import { fileURLToPath } from 'node:url';
export const SDK_MODULES = Object.freeze({
	'@uvm/ssr': fileURLToPath(new URL('./index.ts', import.meta.url)),
	'@uvm/ssr/jsx-runtime': fileURLToPath(new URL('./jsx-runtime.d.ts', import.meta.url)),
});
