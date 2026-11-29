// SilicTS DFU runtime startup/reboot boundary tests. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { findClang } from '../tools/aot.mjs';
const root = resolve(import.meta.dirname, '..');
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }

test('DFU runtime initializes bounded resources, preserves ordinary reboot, and defers detach', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 30000,
}, () => {
	assert.ok(!missing, missing);
	mkdirSync(join(root, 'out'), { recursive: true });
	const directory = mkdtempSync(join(root, 'out/dfu-native-'));
	try {
		const implementation = readFileSync(join(root, 'platforms/esp32s3/main/uvm_usb_dfu.c'), 'utf8').replace(/^#include[^\r\n]*/gm, '');
		const before = String.raw`
#include <stdint.h>
#include <stddef.h>
#include <stdio.h>
#include <stdbool.h>
#include <string.h>
#include <stdatomic.h>
#include <assert.h>
#include <setjmp.h>
#define CONFIG_SILICTS_USB_DFU_ON_BOOT 1
#define configSUPPORT_STATIC_ALLOCATION 1
#define ESP_OK 0
#define ESP_FAIL -1
#define ESP_ERR_NO_MEM 2
#define IRAM_ATTR
#define pdTRUE 1
#define pdPASS 1
#define portMAX_DELAY 0xffffffff
#define USB_PHY_CTRL_OTG 1
#define USB_PHY_TARGET_INT 2
#define USB_OTG_MODE_DEVICE 3
#define USB_PHY_SPEED_FULL 4
#define USBDC_BOOT_DFU (1u<<30)
#define RTC_CNTL_OPTION1_REG 123
#define RTC_CNTL_FORCE_DOWNLOAD_BOOT 456
#define REG_WRITE(reg,value) set_download(reg,value)
#define TUSB_DESC_DEVICE 1
#define TUSB_DESC_STRING 3
#define TUD_CONFIG_DESC_LEN 9
#define TUD_DFU_RT_DESC_LEN 18
#define DFU_ATTR_WILL_DETACH 8
#define DFU_ATTR_CAN_DOWNLOAD 1
#define TUD_CONFIG_DESCRIPTOR(a,b,c,d,e,f) 9,2,d,0,b,a,c,0x80,f/2
#define TUD_DFU_RT_DESCRIPTOR(a,b,c,d,e) 9,4,a,0,0,0xfe,1,1,b,9,0x21,c,(d&255),(d>>8),e,0,0x10,1
typedef int esp_err_t;
typedef void *usb_phy_handle_t;
typedef void *TaskHandle_t;
typedef struct {int controller,target,otg_mode,otg_speed;} usb_phy_config_t;
typedef struct {
    uint8_t bLength,bDescriptorType;uint16_t bcdUSB;
    uint8_t bDeviceClass,bDeviceSubClass,bDeviceProtocol,bMaxPacketSize0;
    uint16_t idVendor,idProduct,bcdDevice;uint8_t iManufacturer,iProduct,iSerialNumber,bNumConfigurations;
} tusb_desc_device_t;
static unsigned steps,fail_at,active_handlers,active_tasks,active_phys,active_stack,notified,flags,download,usb_polls;
static void (*shutdown_callback)(void);
static int64_t clock_us;
static jmp_buf restarted;
static bool step(void) {return ++steps!=fail_at;}
static int esp_efuse_mac_get_default(uint8_t *out) {if(!step())return ESP_FAIL;memcpy(out,"\1\2\3\4\5\6",6);return ESP_OK;}
static int esp_register_shutdown_handler(void (*fn)(void)) {if(!step())return ESP_FAIL;active_handlers++;shutdown_callback=fn;return ESP_OK;}
static int esp_unregister_shutdown_handler(void (*fn)(void)) {assert(fn==shutdown_callback&&active_handlers);active_handlers--;shutdown_callback=NULL;return ESP_OK;}
static int xTaskCreate(void (*fn)(void*),const char *name,unsigned stack,void *arg,unsigned priority,void **out) {
    assert(fn&&stack==4096&&priority==5);if(!step())return 0;*out=(void*)1;active_tasks++;return pdPASS;
}
static void vTaskDelete(void *handle) {assert(handle&&active_tasks);active_tasks--;}
static unsigned ulTaskNotifyTake(int clear,unsigned ticks) {assert(clear==pdTRUE&&ticks==portMAX_DELAY);return 1;}
static void xTaskNotifyGive(void *handle) {assert(handle&&active_tasks&&active_stack);notified++;}
static int usb_new_phy(const usb_phy_config_t *cfg,void **out) {
    assert(cfg->controller==USB_PHY_CTRL_OTG&&cfg->target==USB_PHY_TARGET_INT&&cfg->otg_speed==USB_PHY_SPEED_FULL);
    if(!step())return ESP_FAIL;*out=(void*)2;active_phys++;return ESP_OK;
}
static int usb_del_phy(void *handle) {assert(handle&&active_phys&&!active_stack);active_phys--;return ESP_OK;}
static bool tud_init(unsigned port) {assert(port==0&&active_phys);active_stack++;return step();}
static bool tud_inited(void) {return active_stack!=0;}
static bool tud_deinit(unsigned port) {assert(port==0&&active_stack);active_stack--;return true;}
static int64_t esp_timer_get_time(void) {return clock_us;}
static void tud_task_ext(unsigned timeout,bool isr) {assert(timeout==10&&!isr);usb_polls++;clock_us+=10000;}
static void chip_usb_set_persist_flags(unsigned value) {assert(value==USBDC_BOOT_DFU);flags++;}
static void set_download(unsigned reg,unsigned value) {assert(reg==RTC_CNTL_OPTION1_REG&&value==RTC_CNTL_FORCE_DOWNLOAD_BOOT);download++;}
static void esp_restart(void) {assert(clock_us>=100000&&shutdown_callback);shutdown_callback();longjmp(restarted,1);}
`;
		const after = String.raw`
int main(void) {
    for(unsigned failure=1;failure<=5;failure++){
        steps=0;fail_at=failure;
        int result=uvm_usb_dfu_initialize();
        assert(result==(failure==3?ESP_ERR_NO_MEM:ESP_FAIL));
        assert(!active_handlers&&!active_tasks&&!active_phys&&!active_stack&&!notified);
    }
    steps=0;fail_at=0;assert(uvm_usb_dfu_initialize()==ESP_OK);
    assert(active_handlers==1&&active_tasks==1&&active_phys==1&&active_stack==1&&notified==1);
    unsigned previous=steps;assert(uvm_usb_dfu_initialize()==ESP_OK&&steps==previous);
    before_restart();assert(flags==0&&download==0);
    assert(tud_descriptor_configuration_cb(0)==configuration&&tud_descriptor_configuration_cb(1)==NULL);
    assert(sizeof(configuration)==TUD_CONFIG_DESC_LEN+TUD_DFU_RT_DESC_LEN);
    assert(configuration[14]==0xfe&&configuration[15]==1&&configuration[16]==1);
    assert(configuration[20]==(DFU_ATTR_WILL_DETACH|DFU_ATTR_CAN_DOWNLOAD));
    assert(tud_descriptor_string_cb(0,0)[1]==0x0409);
    assert(tud_descriptor_string_cb(3,0)[1]=='0'&&strlen(serial)==12);
    assert(tud_descriptor_string_cb(99,0)==NULL);
    tud_dfu_runtime_reboot_to_dfu_cb();assert(reboot_at==100000&&flags==0);
    clock_us=50000;tud_dfu_runtime_reboot_to_dfu_cb();assert(reboot_at==100000);
    if(!setjmp(restarted))usb_task(NULL);
    assert(flags==1&&download==1&&usb_polls==5);
    return 0;
}
`;
		writeFileSync(join(directory, 'test.c'), before + implementation + after);
		const exe = join(directory, process.platform === 'win32' ? 'test.exe' : 'test');
		const built = spawnSync(clang, ['-std=c11', join(directory, 'test.c'), '-o', exe], { encoding: 'utf8', timeout: 20000 });
		assert.equal(built.status, 0, built.stdout + built.stderr);
		const run = spawnSync(exe, [], { encoding: 'utf8', timeout: 3000 });
		assert.equal(run.status, 0, run.stdout + run.stderr);
	} finally {
		assert.equal(dirname(resolve(directory)), join(root, 'out'));
		rmSync(directory, { recursive: true, force: true });
	}
});
