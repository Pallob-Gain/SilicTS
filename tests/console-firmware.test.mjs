// SilicTS build-selected ESP console regression harness. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { findClang } from '../tools/aot.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }

for (const variant of ['uart', 'uart-custom-pins', 'usb', 'none']) {
	const mode = variant.startsWith('uart') ? 'uart' : variant;
	test(`ESP ${variant} console selects only its driver and keeps bounded nonblocking command input`, {
		skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false,
		timeout: 30000,
	}, () => {
		assert.ok(clang, missing);
		const output = join(root, 'out');
		mkdirSync(output, { recursive: true });
		const directory = mkdtempSync(join(output, 'console-firmware-test-'));
		try {
			mkdirSync(join(directory, 'driver'));
			writeFileSync(join(directory, 'sdkconfig.h'), mode === 'uart'
				? `#define CONFIG_ESP_CONSOLE_UART 1\n#define CONFIG_ESP_CONSOLE_UART_NUM 0\n#define CONFIG_ESP_CONSOLE_UART_BAUDRATE 115200\n#define CONFIG_ESP_CONSOLE_UART_TX_GPIO ${variant === 'uart-custom-pins' ? 12 : 43}\n#define CONFIG_ESP_CONSOLE_UART_RX_GPIO ${variant === 'uart-custom-pins' ? 13 : 44}\n`
				: `#define CONFIG_ESP_CONSOLE_${mode === 'usb' ? 'USB_SERIAL_JTAG' : 'NONE'} 1\n`);
			writeFileSync(join(directory, 'esp_err.h'), '#pragma once\ntypedef int esp_err_t;\n#define ESP_OK 0\n#define ESP_ERR_INVALID_STATE 1\n#define TEST_FAILURE 2\n');
			if (mode === 'uart') {
				writeFileSync(join(directory, 'driver/uart.h'), `#pragma once
#include <stdint.h>
#include <stddef.h>
#include <stdbool.h>
#include "esp_err.h"
typedef int uart_port_t;
typedef struct { int baud_rate, data_bits, parity, stop_bits, flow_ctrl, source_clk; } uart_config_t;
#define UART_DATA_8_BITS 8
#define UART_PARITY_DISABLE 0
#define UART_STOP_BITS_1 1
#define UART_HW_FLOWCTRL_DISABLE 0
#define UART_SCLK_DEFAULT 2
#define UART_PIN_NO_CHANGE -1
bool uart_is_driver_installed(uart_port_t port);
esp_err_t uart_param_config(uart_port_t port, const uart_config_t *config);
esp_err_t uart_set_pin(uart_port_t port, int tx, int rx, int rts, int cts);
esp_err_t uart_driver_install(uart_port_t port, int rx, int tx, int queue_size, void *queue, int flags);
int uart_read_bytes(uart_port_t port, void *bytes, uint32_t length, unsigned timeout);
`);
				writeFileSync(join(directory, 'driver/uart_vfs.h'), '#pragma once\n#define ESP_LINE_ENDINGS_CRLF 1\nvoid uart_vfs_dev_use_driver(int port);\nint uart_vfs_dev_port_set_tx_line_endings(int port, int endings);\n');
			} else if (mode === 'usb') {
				writeFileSync(join(directory, 'driver/usb_serial_jtag.h'), `#pragma once
#include <stdint.h>
#include "esp_err.h"
typedef struct { unsigned tx_buffer_size, rx_buffer_size; } usb_serial_jtag_driver_config_t;
esp_err_t usb_serial_jtag_driver_install(usb_serial_jtag_driver_config_t *config);
int usb_serial_jtag_read_bytes(void *bytes, uint32_t length, unsigned timeout);
`);
				writeFileSync(join(directory, 'driver/usb_serial_jtag_vfs.h'), '#pragma once\n#define ESP_LINE_ENDINGS_CRLF 1\nvoid usb_serial_jtag_vfs_use_driver(void);\nvoid usb_serial_jtag_vfs_set_tx_line_endings(int endings);\n');
			}
			// Headers and symbols for the unselected driver deliberately do not exist.
			writeFileSync(join(directory, 'harness.c'), String.raw`
#include <assert.h>
#include <stdlib.h>
#include <string.h>
#include "sdkconfig.h"
#include "esp_err.h"
#include "uvm_console.h"
#if CONFIG_ESP_CONSOLE_UART || CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG
static unsigned fail_stage, installs, routed, line_endings, reads;
static bool installed;
#endif
#if CONFIG_ESP_CONSOLE_UART
#include "driver/uart.h"
bool uart_is_driver_installed(uart_port_t port) { assert(port==0); return installed; }
esp_err_t uart_param_config(uart_port_t port, const uart_config_t *config) {
    assert(port==0 && !installed);
    assert(config->baud_rate==115200 && config->data_bits==8 && config->parity==0);
    assert(config->stop_bits==1 && config->flow_ctrl==0 && config->source_clk==UART_SCLK_DEFAULT);
    return fail_stage==1?TEST_FAILURE:ESP_OK;
}
esp_err_t uart_set_pin(uart_port_t port, int tx, int rx, int rts, int cts) {
    assert(port==0 && tx==CONFIG_ESP_CONSOLE_UART_TX_GPIO && rx==CONFIG_ESP_CONSOLE_UART_RX_GPIO && rts==-1 && cts==-1 && !installed);
    return fail_stage==2?TEST_FAILURE:ESP_OK;
}
esp_err_t uart_driver_install(uart_port_t port, int rx, int tx, int queue_size, void *queue, int flags) {
    assert(port==0 && rx==4096 && tx==4096 && !queue_size && !queue && !flags && !installed);
    installs++;if(fail_stage==3)return TEST_FAILURE;installed=true;return ESP_OK;
}
void uart_vfs_dev_use_driver(int port) { assert(port==0 && installed);routed++; }
int uart_vfs_dev_port_set_tx_line_endings(int port, int endings) { assert(port==0 && installed && endings==1);line_endings++;return 0; }
int uart_read_bytes(uart_port_t port, void *bytes, uint32_t length, unsigned timeout) {
    assert(port==0 && installed && length==256 && timeout==0);reads++;memcpy(bytes,"x\n",2);return 2;
}
#elif CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG
#include "driver/usb_serial_jtag.h"
esp_err_t usb_serial_jtag_driver_install(usb_serial_jtag_driver_config_t *config) {
    assert(config->tx_buffer_size==4096 && config->rx_buffer_size==4096 && !installed);
    installs++;if(fail_stage)return TEST_FAILURE;installed=true;return ESP_OK;
}
void usb_serial_jtag_vfs_use_driver(void) { assert(installed);routed++; }
void usb_serial_jtag_vfs_set_tx_line_endings(int endings) { assert(installed && endings==1);line_endings++; }
int usb_serial_jtag_read_bytes(void *bytes, uint32_t length, unsigned timeout) {
    assert(installed && length==256 && timeout==0);reads++;memcpy(bytes,"x\n",2);return 2;
}
#endif
int main(int argc, char **argv) {
    uint8_t bytes[256]={0};
    assert(uvm_console_read(bytes,256)==0); /* No driver access before startup. */
#if CONFIG_ESP_CONSOLE_UART || CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG
    fail_stage=argc>1?(unsigned)atoi(argv[1]):0;
    if(fail_stage) {
        assert(uvm_console_initialize()==TEST_FAILURE);
        assert(!installed && !routed && !line_endings);
        assert(uvm_console_read(bytes,256)==0);
        fail_stage=0;
    }
#else
    (void)argc;(void)argv;
#endif
    assert(uvm_console_initialize()==ESP_OK);
    assert(uvm_console_initialize()==ESP_OK); /* Startup is idempotent. */
    assert(uvm_console_read(bytes,257)==-1);
    assert(uvm_console_read(NULL,1)==-1);
    assert(uvm_console_read(NULL,0)==0);
#if CONFIG_ESP_CONSOLE_UART || CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG
    assert(routed==1 && line_endings==1 && installed);
    assert(uvm_console_read(bytes,256)==2 && bytes[0]=='x' && bytes[1]=='\n' && reads==1);
    unsigned count=installs;
    assert(uvm_console_initialize()==ESP_OK && installs==count);
#else
    assert(uvm_console_read(bytes,256)==0 && bytes[0]==0);
    assert(uvm_console_name()==NULL);
#endif
#if CONFIG_ESP_CONSOLE_UART
    assert(!strcmp(uvm_console_name(),"UART0"));
    assert(uvm_console_uart_reserved(0) && !uvm_console_uart_reserved(1));
#else
    assert(!uvm_console_uart_reserved(0) && !uvm_console_uart_reserved(1));
#endif
#if CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG
    assert(!strcmp(uvm_console_name(),"USB"));
#endif
    return 0;
}
`);
			const executable = join(directory, process.platform === 'win32' ? 'console.exe' : 'console');
			const sources = join(root, 'platforms/esp32s3/main');
			const build = spawnSync(clang, ['-std=c11', '-Wall', '-Wextra', '-Werror', '-I', directory, '-I', sources, join(sources, 'uvm_console.c'), join(directory, 'harness.c'), '-o', executable], { windowsHide: true, encoding: 'utf8', timeout: 20000 });
			assert.equal(build.error, undefined);
			assert.equal(build.status, 0, build.stdout + build.stderr);
			for (const failStage of mode === 'uart' ? [0, 1, 2, 3] : mode === 'usb' ? [0, 1] : [0]) {
				const result = spawnSync(executable, [String(failStage)], { windowsHide: true, encoding: 'utf8', timeout: 5000 });
				assert.equal(result.error, undefined);
				assert.equal(result.status, 0, result.stdout + result.stderr);
			}
		} finally {
			assert.equal(dirname(directory), output);
			rmSync(directory, { recursive: true, force: true });
		}
	});
}
