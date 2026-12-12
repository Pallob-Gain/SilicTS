// SilicTS firmware core settings. Project license not selected.
import { chipForBoard } from '../hardware/board-packages.mjs';

export const CORE_DEBUG_LEVELS = Object.freeze(['none', 'error', 'warn', 'info', 'debug', 'verbose']);

// Keep the existing cache and size-oriented toolchain settings unless explicitly
// requested. Cache capacity can be varied independently for paired measurements.
export function resolveFirmwarePerformance({ performanceProfile = 'baseline', icache } = {}) {
	if (!['baseline', 'speed'].includes(performanceProfile)) throw new Error('--performance-profile must be baseline or speed');
	if (icache !== undefined && !['16k', '32k'].includes(icache)) throw new Error('--icache must be 16k or 32k');
	const speed = performanceProfile === 'speed';
	return {
		profile: performanceProfile,
		instructionCacheKiB: (icache ?? (speed ? '32k' : '16k')) === '32k' ? 32 : 16,
		dataCacheKiB: 32,
		heapOptLevel: speed ? '2' : 's',
		rustOptLevel: speed ? '2' : 's',
	};
}

export function resolveFirmwareOptions(options, board) {
	const coreDebugLevel = options.coreDebugLevel ?? 'info';
	if (!CORE_DEBUG_LEVELS.includes(coreDebugLevel)) throw new Error('--core-debug-level must be none, error, warn, info, debug, or verbose');
	const frequencies = chipForBoard(board).cpuFrequenciesMHz;
	if (!Array.isArray(frequencies) || !frequencies.length) throw new Error('Board chip has no supported CPU frequency list');
	const requested = options.cpuFrequency ?? 'highest';
	const cpuFrequencyMHz = requested === 'highest' ? Math.max(...frequencies)
		: typeof requested === 'number' ? requested : /^[1-9][0-9]*$/.test(requested) ? Number(requested) : NaN;
	if (!frequencies.includes(cpuFrequencyMHz)) throw new Error(`--cpu-frequency must be highest or ${frequencies.join(', ')} (MHz) for ${board.chip}`);
	const usbDfuOnBoot = options.usbDfuOnBoot ?? false;
	if (typeof usbDfuOnBoot !== 'boolean') throw new Error('--usb-dfu-on-boot must be enable or disable');
	if (usbDfuOnBoot && options.console === 'usb') throw new Error('USB DFU uses USB-OTG and cannot share the internal PHY with --console usb; select --console uart or --console none');
	return { coreDebugLevel, cpuFrequencyMHz, usbDfuOnBoot, performance: resolveFirmwarePerformance(options) };
}

export function validateFirmwareOptions(settings, board, console) {
	const legacy = settings && !Object.hasOwn(settings, 'performance');
	if (!settings || Object.keys(settings).length !== (legacy ? 3 : 4) || !CORE_DEBUG_LEVELS.includes(settings.coreDebugLevel)
		|| typeof settings.cpuFrequencyMHz !== 'number' || typeof settings.usbDfuOnBoot !== 'boolean') {
		throw new Error('Invalid firmware build-options manifest');
	}
	const performance = settings.performance;
	const result = resolveFirmwareOptions({ coreDebugLevel: settings.coreDebugLevel, cpuFrequency: settings.cpuFrequencyMHz,
		usbDfuOnBoot: settings.usbDfuOnBoot, console: console.transport, performanceProfile: performance?.profile,
		icache: legacy ? undefined : String(performance?.instructionCacheKiB) + 'k' }, board);
	// Previously generated images have no profile or compile database requirement.
	if (legacy) delete result.performance;
	else if (!performance || Object.keys(performance).length !== Object.keys(result.performance).length
		|| Object.entries(result.performance).some(([key, value]) => performance[key] !== value)) {
		throw new Error('Invalid firmware performance profile in build-options manifest');
	}
	return result;
}
