// SilicTS firmware core settings. Project license not selected.
import { CHIP_PROFILES } from '../hardware/catalog.mjs';

export const CORE_DEBUG_LEVELS = Object.freeze(['none', 'error', 'warn', 'info', 'debug', 'verbose']);

export function resolveFirmwareOptions(options, board) {
	const coreDebugLevel = options.coreDebugLevel ?? 'debug';
	if (!CORE_DEBUG_LEVELS.includes(coreDebugLevel)) throw new Error('--core-debug-level must be none, error, warn, info, debug, or verbose');
	const frequencies = CHIP_PROFILES[board.chip]?.cpuFrequenciesMHz;
	if (!Array.isArray(frequencies) || !frequencies.length) throw new Error('Board chip has no supported CPU frequency list');
	const requested = options.cpuFrequency ?? 'highest';
	const cpuFrequencyMHz = requested === 'highest' ? Math.max(...frequencies)
		: typeof requested === 'number' ? requested : /^[1-9][0-9]*$/.test(requested) ? Number(requested) : NaN;
	if (!frequencies.includes(cpuFrequencyMHz)) throw new Error(`--cpu-frequency must be highest or ${frequencies.join(', ')} (MHz) for ${board.chip}`);
	const usbDfuOnBoot = options.usbDfuOnBoot ?? false;
	if (typeof usbDfuOnBoot !== 'boolean') throw new Error('--usb-dfu-on-boot must be enable or disable');
	if (usbDfuOnBoot && options.console === 'usb') throw new Error('USB DFU uses USB-OTG and cannot share the internal PHY with --console usb; select --console uart or --console none');
	return { coreDebugLevel, cpuFrequencyMHz, usbDfuOnBoot };
}

export function validateFirmwareOptions(settings, board, console) {
	if (!settings || Object.keys(settings).length !== 3 || !CORE_DEBUG_LEVELS.includes(settings.coreDebugLevel)
		|| typeof settings.cpuFrequencyMHz !== 'number' || typeof settings.usbDfuOnBoot !== 'boolean') {
		throw new Error('Invalid firmware build-options manifest');
	}
	return resolveFirmwareOptions({ coreDebugLevel: settings.coreDebugLevel, cpuFrequency: settings.cpuFrequencyMHz,
		usbDfuOnBoot: settings.usbDfuOnBoot, console: console.transport }, board);
}
