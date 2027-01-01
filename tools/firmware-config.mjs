// SilicTS ESP-IDF configuration composition. Project license not yet selected.
import { resolveBoardMemory } from '../hardware/board-packages.mjs';
import { CORE_DEBUG_LEVELS, resolveFirmwareOptions } from './firmware-options.mjs';
const setting = line => /^(?:#\s*)?(CONFIG_[A-Z0-9_]+)(?:=|\s+is not set\s*$)/.exec(line.trim())?.[1];

// Replace settings rather than append duplicate assignments: Kconfig must see
// one effective value regardless of whether the base enabled or disabled it.
export function mergeFirmwareSdkconfig(base, overrides) {
	if (!overrides.trim()) return base;
	const keys = new Set(overrides.split(/\r?\n/).map(setting).filter(Boolean));
	return base.split(/\r?\n/).filter(line => !keys.has(setting(line))).join('\n').trimEnd()
		+ '\n\n' + overrides.trimEnd() + '\n';
}

export function firmwareBoardSdkconfig(board, console, buildOptions = resolveFirmwareOptions({}, board)) {
	const memory = resolveBoardMemory(board);
	if (!memory.psram) throw new Error('ESP32-S3 firmware currently requires declared PSRAM');
	const settings = {
		CONFIG_ESPTOOLPY_FLASHSIZE_8MB: memory.flash?.sizeMiB === 8 ? 'y' : 'n',
		CONFIG_ESPTOOLPY_FLASHSIZE_16MB: memory.flash?.sizeMiB === 16 ? 'y' : 'n',
		CONFIG_SPIRAM: 'y',
		CONFIG_SPIRAM_MODE_QUAD: memory.psram.interface === 'quad' ? 'y' : 'n',
		CONFIG_SPIRAM_MODE_OCT: memory.psram.interface === 'octal' ? 'y' : 'n',
		CONFIG_SPIRAM_TYPE_AUTO: 'y',
		CONFIG_SPIRAM_TYPE_ESPPSRAM16: 'n',
		CONFIG_SPIRAM_TYPE_ESPPSRAM32: 'n',
		CONFIG_SPIRAM_TYPE_ESPPSRAM64: 'n',
		CONFIG_SPIRAM_SPEED_40M: 'n',
		CONFIG_SPIRAM_SPEED_80M: 'y',
		CONFIG_SPIRAM_SPEED_120M: 'n',
		CONFIG_SPIRAM_USE_MALLOC: 'y',
		CONFIG_STDATOMIC_S32C1I_SPIRAM_WORKAROUND: 'y',
		CONFIG_ESP_CONSOLE_UART_DEFAULT: 'n',
		CONFIG_ESP_CONSOLE_UART_CUSTOM: console.transport === 'uart' ? 'y' : 'n',
		CONFIG_ESP_CONSOLE_USB_CDC: 'n',
		CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG: console.transport === 'usb' ? 'y' : 'n',
		CONFIG_ESP_CONSOLE_NONE: console.transport === 'none' ? 'y' : 'n',
		CONFIG_ESP_CONSOLE_SECONDARY_USB_SERIAL_JTAG: 'n',
		CONFIG_ESP_CONSOLE_SECONDARY_NONE: 'y',
	};
	if (console.transport === 'uart') Object.assign(settings, {
		CONFIG_ESP_CONSOLE_UART_CUSTOM_NUM_0: 'y', CONFIG_ESP_CONSOLE_UART_CUSTOM_NUM_1: 'n',
		CONFIG_ESP_CONSOLE_UART_TX_GPIO: console.tx, CONFIG_ESP_CONSOLE_UART_RX_GPIO: console.rx,
		CONFIG_ESP_CONSOLE_UART_BAUDRATE: console.baudRate,
	});
	for (const level of CORE_DEBUG_LEVELS) settings[`CONFIG_LOG_DEFAULT_LEVEL_${level.toUpperCase()}`] = level === buildOptions.coreDebugLevel ? 'y' : 'n';
	settings.CONFIG_LOG_MAXIMUM_EQUALS_DEFAULT = 'y';
	for (const level of CORE_DEBUG_LEVELS.slice(1)) settings[`CONFIG_LOG_MAXIMUM_LEVEL_${level.toUpperCase()}`] = 'n';
	for (const frequency of [80, 160, 240]) settings[`CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ_${frequency}`] = frequency === buildOptions.cpuFrequencyMHz ? 'y' : 'n';
	if (buildOptions.performance) {
		for (const size of [16, 32]) {
			settings['CONFIG_ESP32S3_INSTRUCTION_CACHE_' + size + 'KB'] = buildOptions.performance.instructionCacheKiB === size ? 'y' : 'n';
		}
	}
	settings.CONFIG_SILICTS_USB_DFU_ON_BOOT = buildOptions.usbDfuOnBoot ? 'y' : 'n';
	return Object.entries(settings).map(([key, value]) => `${key}=${value}`).join('\n') + '\n';
}

/** Check resolved Kconfig, including hidden choice values, rather than defaults. */
export function validateFirmwareMemoryConfig(config, board) {
	const psram = board ? resolveBoardMemory(board).psram : { interface: 'octal' };
	if (!psram) throw new Error('ESP32-S3 firmware currently requires declared PSRAM');
	const selected = psram.interface === 'quad' ? 'SPIRAM_MODE_QUAD' : 'SPIRAM_MODE_OCT';
	const other = psram.interface === 'quad' ? 'SPIRAM_MODE_OCT' : 'SPIRAM_MODE_QUAD';
	if (config.SPIRAM !== true || config[selected] !== true || config[other] === true || config.SPIRAM_USE_MALLOC !== true) {
		throw new Error(`Generated ESP-IDF configuration omitted board PSRAM or selected the wrong interface; expected ${psram.interface} PSRAM`);
	}
	if (config.STDATOMIC_S32C1I_SPIRAM_WORKAROUND !== true) {
		throw new Error('Generated ESP-IDF configuration must enable STDATOMIC_S32C1I_SPIRAM_WORKAROUND for safe atomics in PSRAM');
	}
	if (board && (config.SPIRAM_TYPE_AUTO !== true
		|| ['SPIRAM_TYPE_ESPPSRAM16', 'SPIRAM_TYPE_ESPPSRAM32', 'SPIRAM_TYPE_ESPPSRAM64'].some(key => config[key] === true)
		|| config.SPIRAM_SPEED_80M !== true || config.SPIRAM_SPEED_40M === true || config.SPIRAM_SPEED_120M === true)) {
		throw new Error('Generated ESP-IDF configuration must auto-detect PSRAM capacity at 80 MHz');
	}
}

// `selection` is the manifest's network selection. It decides the HTTP server's
// sdkconfig overlay, the mbedTLS roles and whether the image keeps lwIP's IPv6
// and the Wi-Fi driver's SoftAP. Packages without networking have none.
export function validateFirmwareProtocolConfig(config, features, selection) {
	if (selection?.httpServer && (config.HTTPD_MAX_REQ_HDR_LEN !== 4096 || config.HTTPD_MAX_URI_LEN !== 1024
		|| config.HTTPD_QUEUE_WORK_BLOCKING === true)) {
		throw new Error('Generated HTTP server configuration must allow 4 KiB request headers, 1 KiB URIs and nonblocking control work');
	}
	if (features.networkApis.includes('tls') && (config.MBEDTLS_HAVE_TIME_DATE !== true
		|| config.MBEDTLS_EXTERNAL_MEM_ALLOC !== true || config.MBEDTLS_TLS_CLIENT !== true
		|| Boolean(config.MBEDTLS_TLS_SERVER) !== (selection?.tlsServer === true))) {
		throw new Error('Generated TLS configuration must enable certificate-date checks, the client role, the server role exactly when a TLS listener is linked, and PSRAM allocation');
	}
	if (selection?.tlsBundle && (config.MBEDTLS_CERTIFICATE_BUNDLE !== true || config.MBEDTLS_CERTIFICATE_BUNDLE_DEFAULT_FULL !== true))
		throw new Error('Selected public TLS trust requires the full ESP-IDF certificate bundle');
	if (selection?.httpsServer && config.ESP_HTTPS_SERVER_ENABLE !== true) {
		throw new Error('Generated HTTPS listener configuration must enable esp_https_server');
	}
	if (features.network && config.LWIP_IPV6 !== (selection?.ipv6 === true)) {
		throw new Error(selection?.ipv6 ? 'Generated network configuration must keep IPv6 for the native libraries that need it'
			: 'Generated network configuration must omit IPv6 from the IPv4-only network stack');
	}
	if (features.network && [config.ESP_WIFI_SOFTAP_SUPPORT, config.LWIP_DHCPS].some(value => Boolean(value) !== (selection?.softAp === true))) {
		throw new Error(selection?.softAp ? 'Generated network configuration must keep SoftAP for the access point or the native libraries that need it'
			: 'Generated network configuration must omit SoftAP from station-only firmware');
	}
	if (features.networkApis.includes('udp') && (config.LWIP_IP4_FRAG !== true
		|| config.LWIP_IP4_REASSEMBLY !== true || config.LWIP_IP_REASS_MAX_PBUFS !== 10)) {
		throw new Error('Generated UDP configuration must enable bounded IPv4 fragmentation/reassembly for 4096-byte datagrams');
	}
	if (features.networkApis.includes('ws') && config.HTTPD_WS_SUPPORT !== true) {
		throw new Error('Generated WebSocket configuration must enable HTTP upgrade request admission');
	}
}

export function validateFirmwareFilesystemConfig(config, features) {
	if (features.filesystem && (config.FATFS_LFN_HEAP !== true || config.FATFS_MAX_LFN !== 128
		|| config.FATFS_API_ENCODING_UTF_8 !== true || config.FATFS_VOLUME_COUNT !== 4
		|| config.FATFS_FS_LOCK !== 8 || config.WL_SECTOR_SIZE !== 4096)) {
		throw new Error('Generated filesystem configuration must preserve bounded UTF-8 names, file locks, four volumes and 4096-byte wear-levelled sectors');
	}
}

export function validateFirmwareBuildConfig(config, board, console, buildOptions) {
	const primary = ['ESP_CONSOLE_UART_DEFAULT', 'ESP_CONSOLE_UART_CUSTOM', 'ESP_CONSOLE_USB_CDC', 'ESP_CONSOLE_USB_SERIAL_JTAG', 'ESP_CONSOLE_NONE'];
	const selected = console.transport === 'uart' ? 'ESP_CONSOLE_UART_CUSTOM' : console.transport === 'usb' ? 'ESP_CONSOLE_USB_SERIAL_JTAG' : 'ESP_CONSOLE_NONE';
	if (primary.some(key => Boolean(config[key]) !== (key === selected))
		|| config.ESP_CONSOLE_SECONDARY_NONE !== true || config.ESP_CONSOLE_SECONDARY_USB_SERIAL_JTAG === true) {
		throw new Error('Generated ESP-IDF console configuration disagrees with the firmware manifest');
	}
	if (console.transport === 'uart' && (config.ESP_CONSOLE_UART_NUM !== console.port
		|| config.ESP_CONSOLE_UART_TX_GPIO !== console.tx || config.ESP_CONSOLE_UART_RX_GPIO !== console.rx
		|| config.ESP_CONSOLE_UART_BAUDRATE !== console.baudRate)) {
		throw new Error('Generated ESP-IDF UART configuration disagrees with the board console');
	}
	if (config.ESPTOOLPY_FLASHSIZE !== `${board.firmware.flashSizeMiB}MB`) {
		throw new Error('Generated ESP-IDF flash size disagrees with the board profile');
	}
	if (buildOptions) {
		const performance = buildOptions.performance;
		if (performance) {
			const size = performance.instructionCacheKiB;
			if (config.ESP32S3_INSTRUCTION_CACHE_SIZE !== size * 1024
				|| [16, 32].some(kib => config['ESP32S3_INSTRUCTION_CACHE_' + kib + 'KB'] !== (kib === size))) {
				throw new Error('Resolved ESP32-S3 instruction cache disagrees with the firmware manifest');
			}
			if (config.ESP32S3_DATA_CACHE_SIZE !== performance.dataCacheKiB * 1024
				|| config.ESP32S3_DATA_CACHE_32KB !== true || config.SPIRAM_XIP_FROM_PSRAM === true) {
				throw new Error('Firmware profiles require a 32 KiB data cache and PSRAM XIP disabled');
			}
			if (config.COMPILER_OPTIMIZATION_SIZE !== true) {
				throw new Error('Firmware profiles require ESP-IDF size optimization outside the heap component');
			}
		}
		const level = CORE_DEBUG_LEVELS.indexOf(buildOptions.coreDebugLevel);
		if (config.LOG_DEFAULT_LEVEL !== level || config.LOG_MAXIMUM_LEVEL !== level
			|| config.LOG_MAXIMUM_EQUALS_DEFAULT !== true
			|| CORE_DEBUG_LEVELS.some(name => Boolean(config[`LOG_DEFAULT_LEVEL_${name.toUpperCase()}`]) !== (name === buildOptions.coreDebugLevel))) {
			throw new Error('Generated ESP-IDF core debug level disagrees with the firmware manifest');
		}
		if (config.ESP_DEFAULT_CPU_FREQ_MHZ !== buildOptions.cpuFrequencyMHz
			|| [80, 160, 240].some(frequency => Boolean(config[`ESP_DEFAULT_CPU_FREQ_MHZ_${frequency}`]) !== (frequency === buildOptions.cpuFrequencyMHz))) {
			throw new Error('Generated ESP-IDF CPU frequency disagrees with the firmware manifest');
		}
		if (config.SILICTS_USB_DFU_ON_BOOT !== buildOptions.usbDfuOnBoot) throw new Error('Generated ESP-IDF USB DFU setting disagrees with the firmware manifest');
		if (config.ARDUHAL_LOG_DEFAULT_LEVEL !== undefined && (config.ARDUHAL_LOG_DEFAULT_LEVEL !== level || config.ARDUHAL_ESP_LOG === true)) {
			throw new Error('Generated Arduino core debug level disagrees with the firmware manifest');
		}
	}
}

// The project sets -Os globally. Override only the heap component after project()
// has created its CMake target. Do not change ESP-IDF's cached sources.
export function firmwareHeapCmake(performance) {
	if (performance.heapOptLevel === 's') return '';
	return 'idf_component_get_property(silicts_heap_lib heap COMPONENT_LIB)\n'
		+ 'target_compile_options(${silicts_heap_lib} PRIVATE -O2)\n';
}

// GCC applies the last -O flag. Kconfig only describes the project-wide flag,
// so also check what CMake actually generated for every ESP-IDF heap source.
export function validateFirmwareHeapCommands(commands, performance) {
	const heap = commands.filter(entry => /[/\\]components[/\\]heap[/\\].+\.c$/.test(entry.file));
	if (!heap.length || heap.some(entry => {
		const flags = entry.command?.match(/(?:^|\s)-O(?:[0-3sgz]|fast)?(?=\s|$)/g);
		return flags?.at(-1).trim() !== '-O' + performance.heapOptLevel;
	})) throw new Error('ESP-IDF heap optimization disagrees with the firmware manifest');
}
