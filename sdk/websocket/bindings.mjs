// SilicTS @silicts/websocket native library catalog. Project license not selected.
import { fileURLToPath } from 'node:url';

// The client's frame builder: C++ bound with `silicts bind --sdk` (see native/).
export const NATIVE_LIBRARIES = Object.freeze([fileURLToPath(new URL('./native/binding.json', import.meta.url))]);
