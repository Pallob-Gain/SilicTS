// SilicTS build-host decoder selection. MIT licensed.
import { defaultFirmwareCore, firmwareCore } from './cores.mjs';

// The component archives contain pinned ESP32-S3 libraries. A shared codec
// name alone cannot make those binaries compatible with another CPU.
// OpenH264 is compiled from source through the ESP-IDF worker adapter.
const pinnedLibrary = core => core.platform === 'esp-idf' && core.cpu === 'esp32s3';
const adapters = {
	mp3: { 'esp_audio_codec-software': pinnedLibrary },
	aac: { 'esp_audio_codec-software': pinnedLibrary },
	jpeg: {
		'esp_new_jpeg-software': pinnedLibrary,
		'esp_driver_jpeg-hardware': core => core.platform === 'esp-idf' && core.cpu === 'esp32p4',
	},
	h264: { 'esp-h264': pinnedLibrary, openh264: core => core.platform === 'esp-idf' },
};

// Core preference order selects among implemented providers. An explicit
// override must itself be supported and cannot trigger a silent fallback.
export function resolveDecoder(chip = defaultFirmwareCore.id, codec, requested) {
	const core = firmwareCore(chip);
	const providers = core.decoders?.[codec];
	if (!Object.hasOwn(adapters, codec) || !Array.isArray(providers) || !providers.length)
		throw new Error(`No ${codec} decoder available for ${core.name}`);
	const implemented = adapters[codec];
	const provider = providers.find(id => (requested === undefined || id === requested)
		&& typeof id === 'string' && Object.hasOwn(implemented, id) && implemented[id](core));
	if (!provider) throw new Error(`Unsupported ${codec} decoder for ${core.name}: ${requested ?? providers.join(', ')}`);
	return provider;
}
