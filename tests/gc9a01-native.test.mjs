// SilicTS GC9A01A native panel regressions. MIT licensed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { findClang } from '../tools/aot.mjs';
import { nativeDriver, selectedDriverHeader } from '../hardware/drivers.mjs';

const root = resolve(import.meta.dirname, '..');
const halDirectory = join(root, 'platforms/esp-idf/hal');
const portableDirectory = join(root, 'hardware/drivers/display/gc9a01');
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
const options = { skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 30000 };

test('GC9A01 package selects only its direct native RGB565 factory', () => {
	const selected = nativeDriver('display', 'gc9a01');
	assert.equal(selected.native.factory, 'uvm_new_panel_gc9a01');
	assert.equal(selected.native.interface, 'esp-lcd-spi-rgb565-v1');
	assert.equal(selected.native.reverseAxes, false);
	assert.equal(selected.driver.maxFrequencyHz, 80000000);
	assert.deepEqual(selected.driver.geometry, { nativeWidth: 240, nativeHeight: 240, exact: true, rotations: [0, 90, 180, 270], sizes: [] });
	assert.deepEqual(selected.native.sources.map(file => resolve(selected.driver.baseDirectory, file)), [join(portableDirectory, 'gc9a01.c')]);
	assert.deepEqual(selected.native.requires, ['esp_lcd']);
	assert.ok(selected.driver.fileHashes.some(([name]) => resolve(selected.driver.baseDirectory, name) === join(portableDirectory, 'gc9a01.h')));
	assert.match(selectedDriverHeader(selected, {}), /#define UVM_SELECTED_PANEL_FACTORY uvm_new_panel_gc9a01/);
	assert.ok(selected.driver.fileHashes.some(([name]) => resolve(selected.driver.baseDirectory, name) === join(halDirectory, 'spi/silicts_panel.h')));
	for (const file of ['LICENSE', 'NOTICE.md'])
		assert.ok(selected.driver.fileHashes.some(([name]) => resolve(selected.driver.baseDirectory, name) === join(portableDirectory, file)));
});

const stubs = String.raw`
#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <stdbool.h>
#include <string.h>
#include <assert.h>
typedef int esp_err_t;
#define ESP_OK 0
#define ESP_FAIL -1
#define ESP_ERR_INVALID_ARG 1
#define ESP_ERR_NO_MEM 2
#define ESP_ERR_NOT_SUPPORTED 3
#define ESP_ERR_INVALID_STATE 4
#define GPIO_MODE_OUTPUT 1
#define GPIO_IS_VALID_OUTPUT_GPIO(n) ((n)>=0&&(n)<49)
#define pdMS_TO_TICKS(ms) (ms)
#define LCD_RGB_ELEMENT_ORDER_RGB 0
#define LCD_RGB_ELEMENT_ORDER_BGR 1
typedef struct { uint64_t pin_bit_mask; int mode; } gpio_config_t;
typedef void *esp_lcd_panel_io_handle_t;
typedef struct esp_lcd_panel_t esp_lcd_panel_t;
typedef esp_lcd_panel_t *esp_lcd_panel_handle_t;
typedef struct {
    int reset_gpio_num,bits_per_pixel,rgb_ele_order;
    struct { unsigned reset_active_high:1; } flags;
} esp_lcd_panel_dev_config_t;
struct esp_lcd_panel_t {
    int(*del)(esp_lcd_panel_t*);int(*reset)(esp_lcd_panel_t*);int(*init)(esp_lcd_panel_t*);
    int(*draw_bitmap)(esp_lcd_panel_t*,int,int,int,int,const void*);
    int(*swap_xy)(esp_lcd_panel_t*,bool);int(*disp_on_off)(esp_lcd_panel_t*,bool);
    int(*mirror)(esp_lcd_panel_t*,bool,bool);int(*invert_color)(esp_lcd_panel_t*,bool);
    int(*set_gap)(esp_lcd_panel_t*,int,int);int(*disp_sleep)(esp_lcd_panel_t*,bool);
};
static unsigned live,allocations,steps,fail_at,command_count,colors,delay_ms,gpio_count;
static bool no_memory;
static int gpio_levels[8];
static const void *color_pointer;
static size_t color_length;
static struct { int command;size_t length;uint8_t data[16]; } commands[128];
static int step(void) { return ++steps==fail_at?ESP_FAIL:ESP_OK; }
static void *tracked_calloc(size_t count,size_t size) {
    if(no_memory)return NULL;void *p=calloc(count,size);assert(p);live++;allocations++;return p;
}
static void tracked_free(void *p) { assert(p&&live);live--;free(p); }
#define calloc tracked_calloc
#define free tracked_free
static int gpio_config(const gpio_config_t *cfg) {
    assert(cfg->pin_bit_mask==(1ULL<<14)&&cfg->mode==GPIO_MODE_OUTPUT);return step();
}
static int gpio_set_level(int pin,int level) {
    assert(pin==14&&gpio_count<8);int e=step();if(!e)gpio_levels[gpio_count++]=level;return e;
}
static void vTaskDelay(unsigned ms) { delay_ms+=ms; }
static int esp_lcd_panel_io_tx_param(void *io,int command,const void *data,size_t length) {
    assert(io==(void*)1&&length<=16&&command_count<128);
    int e=step();commands[command_count].command=command;commands[command_count].length=length;
    if(length){assert(data);memcpy(commands[command_count].data,data,length);}command_count++;return e;
}
static int esp_lcd_panel_io_tx_color(void *io,int command,const void *data,size_t length) {
    assert(io==(void*)1&&command==0x2C&&data&&length>0);
    int e=step();if(!e){colors++;color_pointer=data;color_length=length;}return e;
}
static void fresh(void) {
    steps=fail_at=command_count=colors=delay_ms=gpio_count=0;
    color_pointer=NULL;color_length=0;memset(commands,0,sizeof(commands));
}
`;

const checks = String.raw`
int main(void) {
    esp_lcd_panel_dev_config_t cfg={.reset_gpio_num=-1,.bits_per_pixel=16,.rgb_ele_order=LCD_RGB_ELEMENT_ORDER_BGR};
    esp_lcd_panel_handle_t p=(void*)99;
    assert(uvm_new_panel_gc9a01(NULL,&cfg,&p)==ESP_ERR_INVALID_ARG&&!p&&!live);
    assert(uvm_new_panel_gc9a01((void*)1,NULL,&p)==ESP_ERR_INVALID_ARG&&!p);
    assert(uvm_new_panel_gc9a01((void*)1,&cfg,NULL)==ESP_ERR_INVALID_ARG&&!live);
    cfg.bits_per_pixel=18;assert(uvm_new_panel_gc9a01((void*)1,&cfg,&p)==ESP_ERR_INVALID_ARG&&!p);
    cfg.bits_per_pixel=16;cfg.rgb_ele_order=9;
    assert(uvm_new_panel_gc9a01((void*)1,&cfg,&p)==ESP_ERR_NOT_SUPPORTED&&!p);
    cfg.rgb_ele_order=1;
    for(int pin=-2;pin<=49;pin+=51){cfg.reset_gpio_num=pin;assert(uvm_new_panel_gc9a01((void*)1,&cfg,&p)==ESP_ERR_INVALID_ARG&&!p);}
    cfg.reset_gpio_num=-1;no_memory=true;
    assert(uvm_new_panel_gc9a01((void*)1,&cfg,&p)==ESP_ERR_NO_MEM&&!p&&!live);no_memory=false;
    assert(uvm_new_panel_gc9a01((void*)1,&cfg,&p)==ESP_OK&&p&&live==1);
    uint8_t pixels[240*240*2]={0};
    assert(p->draw_bitmap(p,0,0,240,240,pixels)==ESP_ERR_INVALID_STATE&&!steps);
    assert(p->disp_on_off(p,true)==ESP_ERR_INVALID_STATE&&!steps);
    assert(p->reset(p)==ESP_OK&&commands[0].command==1&&delay_ms==120&&!gpio_count);
    fresh();assert(p->init(p)==ESP_OK);
    assert(command_count==49&&delay_ms==120&&commands[0].command==0xEF);
    assert(commands[1].command==0xEB&&commands[1].data[0]==0x14);
    assert(commands[2].command==0xFE&&commands[3].command==0xEF);
    bool format=false,gamma=false;
    for(unsigned i=0;i<command_count;i++){
        if(commands[i].command==0x3A){format=true;assert(commands[i].length==1&&commands[i].data[0]==5);}
        if(commands[i].command==0xF0){
            gamma=true;const uint8_t expected[]={0x45,0x09,0x08,0x08,0x26,0x2A};
            assert(commands[i].length==sizeof(expected)&&!memcmp(commands[i].data,expected,sizeof(expected)));
        }
        assert(commands[i].command!=0x29);
    }
    assert(format&&gamma&&commands[47].command==0x36&&commands[47].data[0]==8&&commands[48].command==0x11);
    unsigned init_steps=steps;
    /* Any failed initialization command stops immediately and cannot draw. */
    for(unsigned failure=1;failure<=init_steps;failure++){
        fresh();fail_at=failure;assert(p->init(p)==ESP_FAIL&&steps==failure&&command_count==failure);
        assert(!((gc9a01*)p)->initialized);
        assert(p->draw_bitmap(p,0,0,1,1,pixels)==ESP_ERR_INVALID_STATE);
    }
    fresh();assert(p->init(p)==ESP_OK);fresh();
    unsigned allocated=allocations;
    assert(p->draw_bitmap(p,7,19,12,30,pixels)==ESP_OK&&colors==1&&color_pointer==pixels&&color_length==110);
    const uint8_t expected_x[]={0,7,0,11},expected_y[]={0,19,0,29};
    assert(commands[0].command==0x2A&&commands[0].length==4&&!memcmp(commands[0].data,expected_x,4));
    assert(commands[1].command==0x2B&&commands[1].length==4&&!memcmp(commands[1].data,expected_y,4));
    fresh();assert(p->draw_bitmap(p,0,0,240,240,pixels)==ESP_OK&&color_length==sizeof(pixels)&&color_pointer==pixels);
    assert(allocations==allocated); /* No framebuffer or per-transfer allocation. */
    fresh();
    assert(p->draw_bitmap(p,-1,0,1,1,pixels)==ESP_ERR_INVALID_ARG);
    assert(p->draw_bitmap(p,0,-1,1,1,pixels)==ESP_ERR_INVALID_ARG);
    assert(p->draw_bitmap(p,1,0,1,1,pixels)==ESP_ERR_INVALID_ARG);
    assert(p->draw_bitmap(p,0,1,1,1,pixels)==ESP_ERR_INVALID_ARG);
    assert(p->draw_bitmap(p,0,0,241,1,pixels)==ESP_ERR_INVALID_ARG);
    assert(p->draw_bitmap(p,0,0,1,241,pixels)==ESP_ERR_INVALID_ARG);
    assert(p->draw_bitmap(p,0,0,1,1,NULL)==ESP_ERR_INVALID_ARG&&!steps);
    for(unsigned failure=1;failure<=3;failure++){
        fresh();fail_at=failure;assert(p->draw_bitmap(p,239,239,240,240,pixels)==ESP_FAIL&&steps==failure&&!colors);
    }
    const unsigned rotations[]={0,90,180,270};
    const uint8_t expected[]={0x08,0x68,0xC8,0xA8};
    for(unsigned color=0;color<2;color++)for(unsigned r=0;r<4;r++)for(unsigned flags=0;flags<4;flags++){
        fresh();((gc9a01*)p)->madctl=color?8:0;
        uint8_t axes=uvm_orientation_madctl(rotations[r],flags,false);
        assert(p->mirror(p,axes&0x40,axes&0x80)==ESP_OK&&p->swap_xy(p,axes&0x20)==ESP_OK);
        assert(((gc9a01*)p)->madctl==(uint8_t)(((expected[r]&~8)|(color?8:0))^((flags&1)?0x40:0)^((flags&2)?0x80:0)));
        assert(p->draw_bitmap(p,239,239,240,240,pixels)==ESP_OK&&color_length==2);
        uint8_t before=((gc9a01*)p)->madctl;
        fail_at=steps+1;assert(p->mirror(p,!(axes&0x40),!(axes&0x80))==ESP_FAIL&&((gc9a01*)p)->madctl==before);
        fail_at=steps+1;assert(p->swap_xy(p,!(axes&0x20))==ESP_FAIL&&((gc9a01*)p)->madctl==before);
    }
    fresh();assert(p->invert_color(p,true)==ESP_OK&&commands[0].command==0x21);
    assert(p->invert_color(p,false)==ESP_OK&&commands[1].command==0x20);
    assert(p->disp_on_off(p,true)==ESP_OK&&commands[2].command==0x29&&delay_ms==20);
    assert(p->disp_on_off(p,false)==ESP_OK&&commands[3].command==0x28);
    assert(p->disp_sleep(p,true)==ESP_OK&&commands[4].command==0x10);
    assert(p->disp_sleep(p,false)==ESP_OK&&commands[5].command==0x11&&delay_ms==260);
    assert(p->set_gap(p,0,0)==ESP_OK&&p->set_gap(p,1,0)==ESP_ERR_NOT_SUPPORTED);
    fail_at=steps+1;assert(p->invert_color(p,true)==ESP_FAIL);
    fail_at=steps+1;assert(p->disp_on_off(p,true)==ESP_FAIL&&delay_ms==260);
    fail_at=steps+1;assert(p->disp_sleep(p,true)==ESP_FAIL&&delay_ms==260);
    fresh();fail_at=1;assert(p->reset(p)==ESP_FAIL&&delay_ms==0&&!((gc9a01*)p)->initialized);
    assert(p->del(p)==ESP_OK&&!live);
    cfg.reset_gpio_num=14;
    for(unsigned polarity=0;polarity<2;polarity++){
        cfg.flags.reset_active_high=polarity;
        assert(uvm_new_panel_gc9a01((void*)1,&cfg,&p)==ESP_OK);
        fresh();assert(p->reset(p)==ESP_OK&&gpio_count==3&&delay_ms==320);
        assert(gpio_levels[0]==!polarity&&gpio_levels[1]==polarity&&gpio_levels[2]==!polarity);
        for(unsigned failure=1;failure<=4;failure++){
            fresh();fail_at=failure;assert(p->reset(p)==ESP_FAIL&&steps==failure);
            assert(!((gc9a01*)p)->initialized);
        }
        assert(p->del(p)==ESP_OK&&!live);
    }
    return 0;
}
`;

test('GC9A01 native setup, rotation, DMA rectangle submission and failure cleanup', options, () => {
	assert.ok(clang, missing);
	mkdirSync(join(root, 'out'), { recursive: true });
	const temp = mkdtempSync(join(root, 'out/gc9a01-native-'));
	try {
		// Keep the real platform include path and declarations. The stubs supply the IDF symbols.
		for (const header of ['esp_lcd_panel_io.h', 'esp_lcd_panel_vendor.h', 'esp_lcd_panel_interface.h',
			'driver/gpio.h', 'freertos/FreeRTOS.h', 'freertos/task.h']) {
			mkdirSync(dirname(join(temp, header)), { recursive: true });
			writeFileSync(join(temp, header), '');
		}
		const implementation = '#define UVM_SELECTED_PANEL_FACTORY uvm_new_panel_gc9a01\n' +
			'#include "spi/uvm_panel_driver.h"\n#include "gc9a01.c"\n';
		const orientation = readFileSync(join(root, 'platforms/esp-idf/main/uvm_display_orientation.h'), 'utf8').replace(/^#(?:include|pragma)[^\r\n]*/gm, '');
		const input = join(temp, 'test.c'), executable = join(temp, process.platform === 'win32' ? 'test.exe' : 'test');
		writeFileSync(input, stubs + orientation + implementation + checks);
		const { driver } = nativeDriver('display', 'gc9a01');
		const built = spawnSync(clang, ['-std=c11', '-I', temp, ...driver.halDefines.map(flag => '-D' + flag),
			...driver.halDirectories.flatMap(name => ['-I', name]), '-I', portableDirectory, input, '-o', executable], { encoding: 'utf8', timeout: 20000, windowsHide: true });
		assert.equal(built.status, 0, built.stdout + built.stderr);
		const run = spawnSync(executable, [], { encoding: 'utf8', timeout: 5000, windowsHide: true });
		assert.equal(run.status, 0, run.stdout + run.stderr);
	} finally {
		assert.equal(dirname(resolve(temp)), join(root, 'out'));
		rmSync(temp, { recursive: true, force: true });
	}
});
