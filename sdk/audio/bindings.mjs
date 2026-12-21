// SilicTS selected asynchronous audio bindings. Project license not selected.
import { fileURLToPath } from 'node:url';
const source = name => fileURLToPath(new URL(name, import.meta.url));
const handles = [{ source: source('./types.ts'), type: 'NativeAudioHandle', kind: 'audioHandle' }];
export const SDK_MODULES = Object.freeze({ '@uvm/audio': source('./index.ts'), '@uvm/audio/mp3': source('./mp3.ts'), '@uvm/audio/aac': source('./aac.ts') });
const definitions = [
	['mp3Open', 'mp3.open', ['number'], 'audioHandle'],
	['aacOpen', 'aac.open', ['number'], 'audioHandle'],
	['encodedWrite', 'encoded.write', ['audioHandle', 'buffer', 'number'], 'number'],
	['encodedFinish', 'encoded.finish', ['audioHandle', 'number'], 'void'],
	['encodedInfo', 'encoded.info', ['audioHandle'], 'value'],
	['encodedPause', 'encoded.pause', ['audioHandle', 'boolean'], 'void'],
	['audioOpen', 'open', ['number', 'number', 'number'], 'audioHandle'],
	['audioStreamOpen', 'stream.open', ['number', 'number', 'number'], 'audioHandle'],
	['audioRead', 'read', ['audioHandle', 'number', 'number'], 'buffer'],
	['audioWrite', 'write', ['audioHandle', 'buffer', 'number'], 'number'],
	['audioVolume', 'volume', ['audioHandle', 'number'], 'void'],
	['audioGain', 'gain', ['audioHandle', 'number'], 'void'],
	['audioClose', 'close', ['audioHandle'], 'void'],
	['audioDrain', 'drain', ['audioHandle', 'number'], 'void'],
];
export const NATIVE_BINDINGS = Object.freeze(definitions.map(([name, id, parameters, result]) => ({
	source: source('./native.d.ts'), export: name, id: 'silicts.audio.' + id, version: name === 'encodedInfo' ? 2 : 1,
	minimumVersion: 28, parameters, result, asynchronous: true, effect: 'audio', handles, hardware: ['audio'],
})).concat([{
	source: source('./native.d.ts'), export: 'isSimulated', id: 'silicts.audio.isSimulated', version: 1,
	minimumVersion: 28, parameters: [], result: 'boolean', effect: 'audio', hardware: ['audio'],
}]));
