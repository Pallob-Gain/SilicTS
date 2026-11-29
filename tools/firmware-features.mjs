// SilicTS firmware dependency selection. Project license not yet selected.
// Consume verified package metadata, preserving implicit touch in older packages.
import { firmwareLegacyTouch } from './firmware-boards.mjs';

export function firmwareFeatures(description) {
	const hardware = description.application;
	const required = new Set();
	for (const binding of description.nativeImports ?? []) {
		const match = /^silicts\.(wifi|net|tcp|http|udp|tls|ws)\./.exec(binding.name);
		if (match) required.add(match[1]);
	}
	return {
		gui: Boolean(hardware?.display),
		displayDriver: hardware?.display?.driver ?? null,
		touchDriver: hardware?.display ? (hardware.touch ?? firmwareLegacyTouch(hardware))?.driver ?? null : null,
		network: required.size > 0,
		networkApis: [...required].sort(),
		filesystem: (description.nativeImports ?? []).some(binding => binding.name.startsWith('silicts.fs.')),
		filesystemDrivers: (description.nativeImports ?? []).some(binding => binding.name.startsWith('silicts.fs.'))
			? [...new Set((description.application?.drives ?? []).map(drive => drive.type === 'sdcard' || drive.type === 'emmc' ? drive.connection?.kind === 'spi' ? 'sdspi' : 'sdmmc' : drive.type))].sort() : [],
	};
}

export function validateFirmwareFeatures(features, description) {
	const expected = firmwareFeatures(description);
	const legacyKeys = ['gui', 'network', 'networkApis'];
	const filesystemKeys = [...legacyKeys, 'filesystem', 'filesystemDrivers'];
	const keys = features && typeof features === 'object' ? Object.keys(features) : [];
	const schema = keys.length === 3 ? legacyKeys : keys.length === 5 ? filesystemKeys : Object.keys(expected);
	if (!features || typeof features !== 'object' || Array.isArray(features)
		|| keys.length !== schema.length || schema.some(key => !Object.hasOwn(features, key))
		|| features.gui !== expected.gui || features.network !== expected.network
		|| JSON.stringify(features.networkApis) !== JSON.stringify(expected.networkApis)
		|| (features.filesystem ?? false) !== expected.filesystem
		|| JSON.stringify(features.filesystemDrivers ?? []) !== JSON.stringify(expected.filesystemDrivers)
		|| (keys.length === 7 && (features.displayDriver !== expected.displayDriver || features.touchDriver !== expected.touchDriver))) {
		throw new Error('Firmware features disagree with the verified package');
	}
	return expected;
}

// All platform sources/dependencies added to the generated IDF component live
// here. Native-library recipe sources remain independent and are appended by
// the builder, including direct display libraries that do not need LVGL.
export function firmwareComponents(features, { arduino = false, usbDfu = false } = {}) {
	const sources = ['uvm_platform.c', 'uvm_peripherals.c', 'uvm_watchdog.c', 'uvm_console.c', 'uvm_usb_dfu.c'];
	// Both supported boards require PSRAM even for headless applications. Without
	// this component, IDF silently drops the SPIRAM settings from sdkconfig.
	const requires = ['driver', 'esp_adc', 'esp_driver_i2c', 'esp_driver_ledc', 'esp_driver_mcpwm', 'esp_driver_pcnt', 'esp_driver_rmt', 'esp_partition', 'esp_psram', 'esp_timer', 'pthread', 'vfs'];
	const defines = [];
	const cargoFeatures = [];
	if (features.gui) {
		if (!['st7789', 'ili9341'].includes(features.displayDriver)) throw new Error(`Unsupported ESP32 display driver: ${features.displayDriver}`);
		if (features.touchDriver !== null && features.touchDriver !== 'ft6336g') throw new Error(`Unsupported ESP32 touch driver: ${features.touchDriver}`);
		if (features.displayDriver === 'ili9341') sources.push('uvm_panel_ili9341.c');
		if (features.touchDriver === 'ft6336g') {
			sources.push('uvm_touch_ft6336.c');
			defines.push('UVM_TOUCH_FT6336G');
		}
		requires.push('esp_lcd');
		defines.push('UVM_WITH_GUI', `UVM_DISPLAY_${features.displayDriver.toUpperCase()}`, 'UVM_LVGL_FIRMWARE_WIDGETS', 'LV_CONF_INCLUDE_SIMPLE', 'LV_KCONFIG_IGNORE');
		cargoFeatures.push('gui');
	}
	if (features.network) {
		sources.push('uvm_network.c', 'uvm_network_http.c', 'uvm_network_request.c');
		requires.push('esp_wifi', 'esp_netif', 'esp_event', 'nvs_flash', 'esp_http_server', 'http_parser', 'lwip', 'json');
	}
	if (features.networkApis?.includes('udp')) defines.push('UVM_WITH_UDP');
	if (features.filesystem) {
		sources.push('uvm_filesystem.c');
		requires.push('fatfs', 'json');
		for (const driver of features.filesystemDrivers ?? []) {
			if (!['flash', 'sdmmc', 'sdspi'].includes(driver)) throw new Error(`Unsupported ESP32 filesystem backend: ${driver}`);
			defines.push(`UVM_FS_${driver.toUpperCase()}`);
		}
	}
	if (features.networkApis?.includes('tls')) {
		requires.push('esp-tls', 'esp_https_server', 'mbedtls');
		defines.push('UVM_WITH_TLS');
	}
	if (features.networkApis?.includes('ws')) {
		requires.push('mbedtls');
		defines.push('UVM_WITH_WEBSOCKET');
	}
	if (arduino) {
		sources.push('arduino_init.cpp');
		requires.push('arduino-esp32', 'esp_netif');
		defines.push('UVM_WITH_ARDUINO');
	}
	if (usbDfu) requires.push('tinyusb', 'usb');
	return { sources, requires: [...new Set(requires)], defines, cargoFeatures };
}
