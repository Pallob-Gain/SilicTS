// External RAM mapped by this core's ESP-IDF startup and allocator. MIT licensed.
// Only regions usable by the generated firmware belong here. The pre-link
// query selects the display driver policy. The linker check supplies sdkconfig.
export function resolveExternalRam(memory, config) {
	if (!memory.psram || config?.SPIRAM === false) return [];
	return [{
		id: 'psram', bytes: memory.psram.sizeMiB * 1048576,
		heap: config ? config.SPIRAM_USE_MALLOC === true : true,
		displayStaging: true,
	}];
}
