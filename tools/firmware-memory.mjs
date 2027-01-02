// SilicTS build-host budgeting for ESP-IDF firmware. MIT licensed.
import { internalDataCeiling } from './firmware-size.mjs';

// This is a trusted core hook, never a project-supplied address or size.
// A core may expose several disjoint banks. Dedicated device RAM is not
// ordinary heap. The selected display driver owns at most one staging bank.
function externalBanks(core, memory, config) {
	const banks = core.resolveExternalRam?.(memory, config) ?? [];
	const ids = new Set();
	let total = 0;
	if (!Array.isArray(banks)) throw new Error('Expected a list of external RAM banks');
	for (const bank of banks) {
		if (!bank || typeof bank.id !== 'string' || !bank.id || ids.has(bank.id) ||
			!Number.isSafeInteger(bank.bytes) || bank.bytes <= 0 || typeof bank.heap !== 'boolean' ||
			typeof bank.displayStaging !== 'boolean')
			throw new Error('Invalid or duplicate external RAM bank');
		total += bank.bytes;
		ids.add(bank.id);
	}
	if (!Number.isSafeInteger(total) || banks.filter(bank => bank.displayStaging).length > 1)
		throw new Error('Invalid external RAM layout');
	return banks;
}

// Match uvm_display_open and uvm_lvgl_create. The DMA strip is always
// internal. LVGL allocates a separate draw strip on first render. The
// transfer task stack and band queue are static and already in the ELF.
function displayBuffers(display, external) {
	if (!display) return null;
	const { width, height } = display;
	if (![width, height].every(n => Number.isSafeInteger(n) && n > 0 && n <= 4096))
		throw new Error('Invalid physical display size for RAM planning');
	const stripRows = Math.min(height, 32);
	const rowBytes = width * 2;
	const stageRows = external ? height : Math.min(height, stripRows * 2);
	const padding = 32 * 2; // Word alignment for each queued band.
	return {
		dmaBytes: rowBytes * (external ? 32 : stripRows),
		drawBytes: rowBytes * stripRows,
		stageRegion: external ? 'external' : 'internal',
		stageRows, stageBytes: rowBytes * stageRows + padding,
		minimumStageBytes: rowBytes * (external ? height : stripRows) + padding,
	};
}

export function displayMemoryHeader(display, memory, core, startupBytes) {
	if (!display || externalBanks(core, memory).some(bank => bank.displayStaging)) return '';
	const { stageRows } = displayBuffers(display, false);
	return `#define UVM_DISPLAY_STAGE_ROWS ${stageRows}\n#define UVM_STARTUP_BUFFER_BYTES ${startupBytes}ULL\n`;
}

// Only count allocations known to coexist. The heap can be fragmented and
// optional jobs, widgets, protocol buffers and assets depend on application
// input. These ceilings can prove impossibility, never guaranteed free heap.
export function firmwareRamPlan({ application, audioDecoders, videoDecoder }, memory, internal, config, core, startup) {
	// ESP-IDF's esp_task.h adds TASK_EXTRA_STACK_SIZE when newlib uses
	// full formatters. The build config records this under the libc alias.
	const fullFormat = (config.LIBC_NEWLIB_NANO_FORMAT ?? config.NEWLIB_NANO_FORMAT) === false;
	const stack = config.ESP_MAIN_TASK_STACK_SIZE + (fullFormat ? 512 : 0);
	const internalBytes = internalDataCeiling(internal, config, core);
	const banks = externalBanks(core, memory, config);
	const staging = banks.find(bank => bank.displayStaging);
	const externalBytes = banks.reduce((sum, bank) => sum + bank.bytes, 0);
	if (internalBytes < 0) throw new Error('Static allocations exceed the target internal RAM by ' + -internalBytes + ' bytes');
	if (![internalBytes, stack, externalBytes].every(n => Number.isSafeInteger(n) && n >= 0) || !(config.ESP_MAIN_TASK_STACK_SIZE > 0))
		throw new Error('Invalid target memory regions for firmware planning');
	if (stack > internalBytes)
		throw new Error('The owner stack requires ' + stack + ' bytes, but at most ' + internalBytes + ' bytes of internal RAM remain after static allocations');

	// These workers are created by the platform before application startup.
	// Other workers are lazy and their stacks may never be allocated.
	const audioStackBytes = audioDecoders?.codecs?.length ? 8192 : 0;
	const videoStackBytes = videoDecoder?.openh264 ? 32768 : videoDecoder?.jpeg || videoDecoder?.h264 ? 8192 : 0;
	const display = displayBuffers(application?.display, staging);
	const internalFixed = stack + audioStackBytes + videoStackBytes + (display?.dmaBytes ?? 0)
		+ (display?.stageRegion === 'internal' ? display.minimumStageBytes : 0);
	const externalFixed = display?.stageRegion === 'external' ? display.stageBytes : 0;
	if (internalFixed > internalBytes)
		throw new Error(`Firmware stacks and display buffers require at least ${internalFixed} internal bytes, but only ${internalBytes} remain after linking`);
	if (staging && externalFixed > staging.bytes)
		throw new Error(`Display staging requires ${externalFixed} external bytes, exceeding ${staging.bytes} bytes in ${staging.id}`);

	const internalFree = internalBytes - internalFixed;
	let externalFree = 0, largest = internalFree;
	for (const bank of banks) {
		if (!bank.heap) continue;
		const available = bank.bytes - (bank === staging ? externalFixed : 0);
		externalFree += available;
		largest = Math.max(largest, available);
	}
	// Startup temporaries may have gone out of scope by first presentation.
	// Check these phases separately instead of summing unrelated peaks.
	if (display && display.drawBytes > largest)
		throw new Error(`LVGL needs a contiguous ${display.drawBytes}-byte draw strip, but the largest possible region is ${largest} bytes`);
	return {
		version: 1, internalCeilingBytes: internalBytes, externalBytes,
		ownerStackBytes: stack, audioStackBytes, videoStackBytes, display,
		startupBufferFloorBytes: startup, generalCeilingBytes: internalFree + externalFree,
		largestRegionBytes: largest, dynamicPeakBytes: null,
	};
}
