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

// Test and profiling builds read console commands (UVM_CONSOLE_INPUT).
// Production firmware reads no console input: the console is output only.
for (const variant of ['uart', 'uart-custom-pins', 'usb', 'none']) for (const input of [true, false]) {
	const mode = variant.startsWith('uart') ? 'uart' : variant;
	test(`ESP ${variant} console selects only its driver ${input ? 'and keeps bounded nonblocking command input' : 'and reads no input in production builds'}`, {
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
			writeFileSync(join(directory, 'esp_attr.h'), '#pragma once\n#define IRAM_ATTR\n');
			mkdirSync(join(directory, 'freertos'), { recursive: true });
			writeFileSync(join(directory, 'freertos/FreeRTOS.h'), '#pragma once\ntypedef int BaseType_t;\n#define pdMS_TO_TICKS(ms) ((unsigned)(ms))\n');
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
int uart_write_bytes(uart_port_t port, const void *bytes, uint32_t length);
`);
				writeFileSync(join(directory, 'driver/uart_vfs.h'), '#pragma once\n#define ESP_LINE_ENDINGS_CRLF 1\nvoid uart_vfs_dev_use_driver(int port);\nint uart_vfs_dev_port_set_tx_line_endings(int port, int endings);\n');
				writeFileSync(join(directory, 'driver/uart_select.h'), '#pragma once\n#include "driver/uart.h"\n#include "freertos/FreeRTOS.h"\ntypedef enum { UART_SELECT_READ_NOTIF, UART_SELECT_WRITE_NOTIF, UART_SELECT_ERROR_NOTIF } uart_select_notif_t;\ntypedef void (*uart_select_notif_callback_t)(uart_port_t, uart_select_notif_t, BaseType_t *);\nvoid uart_set_select_notif_callback(uart_port_t port, uart_select_notif_callback_t callback);\n');
			} else if (mode === 'usb') {
				writeFileSync(join(directory, 'driver/usb_serial_jtag_select.h'), '#pragma once\n#include "freertos/FreeRTOS.h"\ntypedef enum { USJ_SELECT_READ_NOTIF, USJ_SELECT_WRITE_NOTIF, USJ_SELECT_ERROR_NOTIF } usj_select_notif_t;\ntypedef void (*usj_select_notif_callback_t)(usj_select_notif_t, BaseType_t *);\nvoid usb_serial_jtag_set_select_notif_callback(usj_select_notif_callback_t callback);\n');
				writeFileSync(join(directory, 'driver/usb_serial_jtag.h'), `#pragma once
#include <stdint.h>
#include "esp_err.h"
typedef struct { unsigned tx_buffer_size, rx_buffer_size; } usb_serial_jtag_driver_config_t;
esp_err_t usb_serial_jtag_driver_install(usb_serial_jtag_driver_config_t *config);
int usb_serial_jtag_read_bytes(void *bytes, uint32_t length, unsigned timeout);
int usb_serial_jtag_write_bytes(const void *bytes, uint32_t length, unsigned timeout);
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
#include "freertos/FreeRTOS.h"
#ifdef UVM_CONSOLE_INPUT
#define EXPECTED_UART_RX 4096
#define EXPECTED_USB_RX 4096
#else
/* Production: the drivers' minimum receive buffers. */
#define EXPECTED_UART_RX 256
#define EXPECTED_USB_RX 128
/* Only this harness may define a reader: a second definition in the console
   driver fails to link. */
int32_t uvm_console_read(uint8_t *bytes, uint32_t length);
int32_t uvm_console_read(uint8_t *bytes, uint32_t length) { (void)bytes;(void)length;return -7; }
#endif
/* Console input interrupts wake the owner. */
static unsigned wakes;
void uvm_owner_notify_from_isr(BaseType_t *woken) { wakes++; *woken = 1; }
#if CONFIG_ESP_CONSOLE_UART || CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG
static unsigned fail_stage, installs, routed, line_endings, reads;
static bool installed;
#ifdef UVM_CONSOLE_INPUT
/* Bytes the driver holds. A USB read stops at the receive ring buffer's end,
   rx_wrap bytes ahead; the UART driver reads past it. */
static uint8_t rx[600];
static unsigned rx_length;
#if CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG
static unsigned rx_wrap;
#endif
static void receive(const void *bytes, unsigned length) {
    assert(rx_length + length <= sizeof rx);
    memcpy(rx + rx_length, bytes, length);rx_length += length;
}
static int take(void *bytes, uint32_t length, unsigned limit) {
    uint32_t count = rx_length < length ? rx_length : length;
    if (limit && count > limit) count = limit;
    memcpy(bytes, rx, count);memmove(rx, rx + count, rx_length - count);rx_length -= count;
    reads++;return (int)count;
}
#endif
/* Raw frame bytes reach the driver unchanged. */
static uint8_t written[64];
static unsigned written_length, writes;
static int write_limit;
static int record_write(const void *bytes, uint32_t length) {
    assert(installed && written_length + length <= sizeof written);
    writes++;
    if (write_limit >= 0 && length > (uint32_t)write_limit) length = (uint32_t)write_limit;
    memcpy(written + written_length, bytes, length);written_length += length;return (int)length;
}
#endif
#if CONFIG_ESP_CONSOLE_UART
#include "driver/uart.h"
#include "driver/uart_select.h"
static uart_select_notif_callback_t hook;
void uart_set_select_notif_callback(uart_port_t port, uart_select_notif_callback_t callback) { assert(port==0 && installed && callback);hook=callback; }
#ifdef UVM_CONSOLE_INPUT
static void input(int notification) { BaseType_t woken=0;hook(0,(uart_select_notif_t)notification,&woken);assert(woken==(notification!=UART_SELECT_WRITE_NOTIF)); }
int uart_read_bytes(uart_port_t port, void *bytes, uint32_t length, unsigned timeout) {
    assert(port==0 && installed && length==256 && timeout==0);return take(bytes,length,0);
}
#endif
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
    assert(port==0 && rx==EXPECTED_UART_RX && tx==4096 && !queue_size && !queue && !flags && !installed);
    installs++;if(fail_stage==3)return TEST_FAILURE;installed=true;return ESP_OK;
}
void uart_vfs_dev_use_driver(int port) { assert(port==0 && installed);routed++; }
int uart_vfs_dev_port_set_tx_line_endings(int port, int endings) { assert(port==0 && installed && endings==1);line_endings++;return 0; }
int uart_write_bytes(uart_port_t port, const void *bytes, uint32_t length) { assert(port==0);return record_write(bytes,length); }
#elif CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG
#include "driver/usb_serial_jtag.h"
#include "driver/usb_serial_jtag_select.h"
static usj_select_notif_callback_t hook;
void usb_serial_jtag_set_select_notif_callback(usj_select_notif_callback_t callback) { assert(installed && callback);hook=callback; }
#ifdef UVM_CONSOLE_INPUT
static void input(int notification) { BaseType_t woken=0;hook((usj_select_notif_t)notification,&woken);assert(woken==(notification!=USJ_SELECT_WRITE_NOTIF)); }
int usb_serial_jtag_read_bytes(void *bytes, uint32_t length, unsigned timeout) {
    assert(installed && length && length<=256 && timeout==0);
    int count=take(bytes,length,rx_wrap);
    if (rx_wrap) rx_wrap = (unsigned)count >= rx_wrap ? 0 : rx_wrap - (unsigned)count;
    return count;
}
#endif
esp_err_t usb_serial_jtag_driver_install(usb_serial_jtag_driver_config_t *config) {
    assert(config->tx_buffer_size==4096 && config->rx_buffer_size==EXPECTED_USB_RX && !installed);
    installs++;if(fail_stage)return TEST_FAILURE;installed=true;return ESP_OK;
}
void usb_serial_jtag_vfs_use_driver(void) { assert(installed);routed++; }
void usb_serial_jtag_vfs_set_tx_line_endings(int endings) { assert(installed && endings==1);line_endings++; }
/* Like ESP-IDF, a USB write queues all of its bytes or none of them, and any
   write larger than the TX ring buffer (UVM_CONSOLE_USB_CHUNK here) is refused. */
int usb_serial_jtag_write_bytes(const void *bytes, uint32_t length, unsigned timeout) {
    assert(timeout==1000);
    if (length > UVM_CONSOLE_USB_CHUNK || (write_limit >= 0 && length > (uint32_t)write_limit)) { writes++; return 0; }
    return record_write(bytes,length);
}
#endif
int main(int argc, char **argv) {
    uint8_t bytes[256]={0};
    static const uint8_t frame[]={0x00,0x55,0x02,0x02,0,0,0,'\r','\n',1,2,3,4};
#ifdef UVM_CONSOLE_INPUT
    assert(uvm_console_read(bytes,256)==0); /* No driver access before startup. */
#else
    assert(uvm_console_read(bytes,256)==-7);
#endif
    assert(uvm_console_write(frame,sizeof frame)==(int32_t)sizeof frame); /* Discarded before startup. */
    assert(uvm_console_write(NULL,1)==-1);
#if CONFIG_ESP_CONSOLE_UART || CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG
    fail_stage=argc>1?(unsigned)atoi(argv[1]):0;
    if(fail_stage) {
        assert(uvm_console_initialize()==TEST_FAILURE);
        assert(!installed && !routed && !line_endings);
#ifdef UVM_CONSOLE_INPUT
        assert(uvm_console_read(bytes,256)==0);
#endif
        fail_stage=0;
    }
#else
    (void)argc;(void)argv;
#endif
    assert(uvm_console_initialize()==ESP_OK);
    assert(uvm_console_initialize()==ESP_OK); /* Startup is idempotent. */
#ifdef UVM_CONSOLE_INPUT
    assert(uvm_console_read(bytes,257)==-1);
    assert(uvm_console_read(NULL,1)==-1);
    assert(uvm_console_read(NULL,0)==0);
#endif
#if CONFIG_ESP_CONSOLE_UART || CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG
    assert(routed==1 && line_endings==1 && installed);
#ifdef UVM_CONSOLE_INPUT
    receive("x\n",2);
    unsigned before=reads;
    assert(uvm_console_read(bytes,256)==2 && bytes[0]=='x' && bytes[1]=='\n' && reads>before);
    /* Until the driver reports input, the owner neither reads nor polls. */
    receive("y\n",2);
    before=reads;
    assert(uvm_console_read(bytes,256)==0 && reads==before && hook && !wakes);
    input(1); /* Write space is not input. */
    assert(!wakes && uvm_console_read(bytes,256)==0 && reads==before);
    input(0);
    assert(wakes==1 && uvm_console_read(bytes,256)==2 && bytes[0]=='y');
    static uint8_t many[300];
    memset(many,'z',sizeof many);receive(many,sizeof many);
    input(2); /* Errors are read and reported too. */
    assert(wakes==2 && uvm_console_read(bytes,256)==256);
    assert(uvm_console_read(bytes,256)==44); /* A full read may leave more. */
    before=reads;
    assert(uvm_console_read(bytes,256)==0 && reads==before && !rx_length);
#if CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG
    /* A line split at the end of the USB receive ring buffer is read whole:
       a short driver read does not mean the buffer is empty. */
    receive("snapshot\n",9);rx_wrap=4;input(0);
    assert(uvm_console_read(bytes,256)==9 && !memcmp(bytes,"snapshot\n",9) && !rx_length);
    before=reads;
    assert(uvm_console_read(bytes,256)==0 && reads==before);
#endif
#else
    /* Production firmware registers no input hook and never reads. */
    assert(!hook && !reads && !wakes);
#endif
    unsigned count=installs;
    assert(uvm_console_initialize()==ESP_OK && installs==count);
    assert(!writes && !written_length);
    write_limit=-1;
    assert(uvm_console_write(frame,sizeof frame)==(int32_t)sizeof frame);
    assert(written_length==sizeof frame && !memcmp(written,frame,sizeof frame));
#if CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG
    /* Frames larger than the TX buffer go out in chunks; a stalled host fails
       instead of blocking. */
    written_length=0;writes=0;
    assert(uvm_console_write(frame,sizeof frame)==(int32_t)sizeof frame && writes==3);
    assert(written_length==sizeof frame && !memcmp(written,frame,sizeof frame));
    write_limit=0;
    assert(uvm_console_write(frame,sizeof frame)==-1);
#endif
#else
#ifdef UVM_CONSOLE_INPUT
    assert(uvm_console_read(bytes,256)==0 && bytes[0]==0 && !wakes);
#endif
    assert(uvm_console_write(frame,sizeof frame)==(int32_t)sizeof frame); /* No console: discarded. */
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
			const build = spawnSync(clang, ['-std=c11', '-Wall', '-Wextra', '-Werror', ...(input ? ['-DUVM_CONSOLE_INPUT'] : []), '-I', directory, '-I', sources, '-DUVM_CONSOLE_USB_CHUNK=5', join(sources, 'uvm_console.c'), join(directory, 'harness.c'), '-o', executable], { windowsHide: true, encoding: 'utf8', timeout: 20000 });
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
