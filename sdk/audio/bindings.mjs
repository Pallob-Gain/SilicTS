// SilicTS selected asynchronous audio bindings. Project license not selected.
import { fileURLToPath } from 'node:url';
const source = name => fileURLToPath(new URL(name, import.meta.url));
const handles = [{ source: source('./types.ts'), type: 'NativeAudioHandle', kind: 'audioHandle' }];
export const SDK_MODULES = Object.freeze({ '@uvm/audio': source('./index.ts'), '@uvm/audio/mp3': source('./mp3.ts'), '@uvm/audio/aac': source('./aac.ts') });
// Static handles are consumed by the compiler, never sent to the decoder.
export const RESOURCE_BINDINGS = Object.freeze(['Output', 'Input'].map(direction => ({
	source: source(direction === 'Output' ? './output.ts' : './native.d.ts'), export: 'createAudio' + direction,
	...(direction === 'Output' && { runtimeOption: 'volume' }),
	collection: 'audio' + direction + 's', handleKind: 'audio' + direction,
	handle: {}, optionalOptions: true, configure(value) {
		if (direction !== 'Output' || !Object.hasOwn(value, 'volume')) return value;
		const { volume, ...wiring } = value;
		if (!Number.isInteger(volume) || volume < 0 || volume > 100)
			throw new Error('Audio volume must be a whole percent within 0..100');
		return wiring;
	},
})));
export const STATIC_OPTION_BINDINGS = Object.freeze([
	...['open', 'openStream'].map(name => ({
		source: source('./index.ts'), export: name, argument: 0, resources: { output: 'audioOutput', input: 'audioInput' },
		required: name === 'openStream' ? 'output' : undefined,
	})),
	...['aac', 'mp3'].map(codec => ({
		source: source('./' + codec + '.ts'), export: 'open', argument: 0, resources: { output: 'audioOutput' },
	})),
]);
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
	parameters, result, asynchronous: true, effect: 'audio', handles, hardware: ['audio'],
})).concat([{
	source: source('./native.d.ts'), export: 'isSimulated', id: 'silicts.audio.isSimulated', version: 1,
	parameters: [], result: 'boolean', effect: 'audio', hardware: ['audio'],
}]));
