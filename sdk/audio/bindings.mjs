// SilicTS selected asynchronous audio bindings. Project license not selected.
import { fileURLToPath } from 'node:url';
const source = name => fileURLToPath(new URL(name, import.meta.url));
const handles = [{ source: source('./types.ts'), type: 'NativeAudioHandle', kind: 'audioHandle' }];
export const SDK_MODULES = Object.freeze({ '@uvm/audio': source('./index.ts') });
const definitions = [
	['audioOpen', 'open', ['number', 'number', 'number'], 'audioHandle'],
	['audioRead', 'read', ['audioHandle', 'number', 'number'], 'buffer'],
	['audioWrite', 'write', ['audioHandle', 'buffer', 'number'], 'number'],
	['audioVolume', 'volume', ['audioHandle', 'number'], 'void'],
	['audioClose', 'close', ['audioHandle'], 'void'],
];
export const NATIVE_BINDINGS = Object.freeze(definitions.map(([name, id, parameters, result]) => ({
	source: source('./native.d.ts'), export: name, id: 'silicts.audio.' + id, version: 1,
	minimumVersion: 28, parameters, result, asynchronous: true, effect: 'audio', handles, hardware: ['audio'],
})));
