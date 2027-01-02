// SilicTS native touch ownership tests. Project license not yet selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { findClang } from '../tools/aot.mjs';



let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
const root = resolve(import.meta.dirname, '..');
const driverDirectory = join(root, 'hardware/drivers/touch/cst816s');
const protocolIncludes = ['-I', join(root, 'hardware/drivers/touch/cst816s'), '-I', join(root, 'hardware/drivers/touch/ft6336g')];
const options = { skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 30000 };
const orientation = readFileSync(join(root, 'platforms/esp-idf/main/uvm_display_orientation.h'), 'utf8')
	.replace(/^#(?:include|pragma)[^\r\n]*/gm, '');
function check(name, source, inspect = null) {
	assert.ok(!missing, missing);
	mkdirSync(join(root, 'out'), { recursive: true });
	const temp = mkdtempSync(join(root, 'out', name));
	try {
		writeFileSync(join(temp, 'test.c'), source);
		if (inspect) {
			const expanded = spawnSync(clang, ['-std=c11', ...protocolIncludes, '-E', '-P', join(temp, 'test.c')], { encoding: 'utf8', timeout: 20000 });
			assert.equal(expanded.status, 0, expanded.stdout + expanded.stderr);
			inspect(expanded.stdout);
		}
		const exe = join(temp, process.platform === 'win32' ? 'test.exe' : 'test');
		const built = spawnSync(clang, ['-std=c11', ...protocolIncludes, join(temp, 'test.c'), '-o', exe, ...(process.platform === 'win32' ? [] : ['-lm'])], { encoding: 'utf8', timeout: 20000 });
		assert.equal(built.status, 0, built.stdout + built.stderr);
		const run = spawnSync(exe, [], { encoding: 'utf8', timeout: 3000 });
		assert.equal(run.status, 0, run.stdout + run.stderr);
	} finally { assert.equal(dirname(resolve(temp)), join(root, 'out')); rmSync(temp, { recursive: true, force: true }); }
}

test('portable touch protocols decode sensor reports without a platform SDK', options, () => {
	check('touch-protocol-', String.raw`
#include "ft6336g.h"
#include "cst816s.h"
#include <assert.h>

int main(void) {
    for (int irq = 0; irq <= 1; ++irq) {
        const uint8_t ft[][2] = FT6336G_SETUP(irq), cst[][2] = CST816S_SETUP(irq);
        assert(sizeof(ft) == 2 && ft[0][0] == 0xA4 && ft[0][1] == irq);
        assert(sizeof(cst) == 8 && cst[0][0] == 0xFE && cst[0][1] == 1);
        assert(cst[1][0] == 0xFB && cst[1][1] == 0 && cst[2][0] == 0xFC && cst[2][1] == 0);
        assert(cst[3][0] == 0xFA && cst[3][1] == (irq ? 0x60 : 0));
    }
    uint8_t data[5] = {1, 0x8A, 0x42, 0xF3, 0x17};
    assert(FT6336G_REPORT_BYTES == sizeof(data) && CST816S_REPORT_BYTES == sizeof(data));
    assert(ft6336g_x(data) == 0xA42 && ft6336g_y(data) == 0x317);
    assert(cst816s_x(data) == 0xA42 && cst816s_y(data) == 0x317);
    assert(FT6336G_MAX_CONTACTS == 2 && CST816S_MAX_CONTACTS == 1);
    assert(FT6336G_LIFT == 1 && CST816S_LIFT == 1);
    assert(FT6336G_RESERVED == 3 && CST816S_RESERVED == 3);
    for (unsigned count = 0; count < 256; ++count) {
        for (unsigned event = 0; event < 4; ++event) {
            data[0] = count;
            data[1] = event << 6;
            assert(ft6336g_count(data) == (count & 15));
            assert(cst816s_count(data) == count);
            assert(ft6336g_event(data) == event && cst816s_event(data) == event);
        }
    }
    return 0;
}
`);
});

const common = String.raw`
#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <stdbool.h>
#include <string.h>
#include <assert.h>
#include <math.h>
typedef int esp_err_t;
#define ESP_OK 0
#define ESP_FAIL -1
#define ESP_ERR_INVALID_ARG 1
#define ESP_ERR_NO_MEM 2
#define ESP_ERR_NOT_SUPPORTED 3
#define ESP_ERR_INVALID_STATE 4
#define ESP_ERR_TIMEOUT 5
#define ESP_ERR_NOT_FOUND 6
#define GPIO_MODE_OUTPUT 1
#define GPIO_MODE_INPUT 2
#define GPIO_PULLUP_ENABLE 1
#define pdMS_TO_TICKS(ms) (ms)
typedef struct { uint64_t pin_bit_mask; int mode,pull_up_en; } gpio_config_t;
static unsigned steps,fail_at,resets;
static int last_gpio_pin=-1,last_gpio_level=-1;
static int64_t clock_us;
static int step(void) { return ++steps == fail_at ? ESP_FAIL : ESP_OK; }
static int gpio_config(const gpio_config_t *c) { assert(c->pin_bit_mask);return step(); }
static int gpio_set_level(int pin,int level) {
    assert(pin>=0);int error=step();if(!error){last_gpio_pin=pin;last_gpio_level=level;}return error;
}
static int gpio_reset_pin(int pin) { assert(pin>=0);resets++;return ESP_OK; }
static void vTaskDelay(unsigned ticks) { clock_us += ticks*1000; }
static int64_t esp_timer_get_time(void) { return clock_us; }
`;

for (const profile of [false, true]) test(`CST816S interrupts acquire independently, preserve transitions and release partial resources${profile ? ' with profiling' : ''}`, options, () => {
	const platform = readFileSync(join(root, 'platforms/esp-idf/main/uvm_platform.c'), 'utf8');
	// The bus registry now carries its own cross-task lifecycle lock; include
	// those helpers (stubbed FreeRTOS primitives below) ahead of the API slice.
	const lock = platform.slice(platform.indexOf('/* Audio opens asynchronously'), platform.indexOf('static int generic_i2c_pins'));
	assert.match(lock, /i2c_registry_lock/);
	const registry = lock + platform.slice(platform.indexOf('static esp_err_t i2c_device_open_locked('), platform.lastIndexOf('#ifdef UVM_WITH_GUI', platform.indexOf('static bool color_done(')));
	assert.match(registry, /int32_t uvm_i2c_transfer/);
	assert.match(registry, /void uvm_buses_close/);
	const hal = join(root, 'platforms/esp-idf/hal/i2c');
	const header = readFileSync(join(hal, 'uvm_touch_driver.h'), 'utf8').replace(/^#(?:include|pragma)[^\r\n]*/gm, '');
	const worker = readFileSync(join(hal, 'silicts_touch.h'), 'utf8').replace(/^#(?:include|pragma)[^\r\n]*/gm, '');
	const adapter = readFileSync(join(driverDirectory, 'cst816s.c'), 'utf8')
		.replace('#include <SilicTS.h>', worker);
	check('touch-driver-', common + orientation + (profile ? '\n#define UVM_PROFILE\n' : '') + header + String.raw`
#define I2C_CLK_SRC_DEFAULT 0
#define I2C_ADDR_BIT_LEN_7 0
#define SPI2_HOST 2
#define SPI3_HOST 3
#define UVM_SPI_3 SPI3_HOST
typedef int i2c_port_num_t;
typedef int gpio_num_t;
typedef void *i2c_master_bus_handle_t;
typedef void *i2c_master_dev_handle_t;
typedef void *SemaphoreHandle_t;
typedef void *TaskHandle_t;
typedef unsigned TickType_t;
typedef int BaseType_t;
#define IRAM_ATTR
#define pdPASS 1
#define pdTRUE 1
#define pdFALSE 0
#define GPIO_INTR_NEGEDGE 2
#define portENTER_CRITICAL_ISR(m) (void)(m)
#define portEXIT_CRITICAL_ISR(m) (void)(m)
#define portYIELD_FROM_ISR() do { yields++; } while(0)
static unsigned task_live, binary_live, notifications, isr_notifications, yields, service_refs;
static unsigned owner_notifications;
static bool in_isr;
static void uvm_owner_notify(void) { assert(!in_isr);owner_notifications++; }
static unsigned remove_order, worker_stop_order, device_close_order, operation_order;
static unsigned last_wait;
static void (*task_entry)(void *);
static void (*isr_handler)(void *);
static void *isr_argument;
static int binary_storage, binary_token, mode_value, register_index;
static bool interrupt_enabled;
static SemaphoreHandle_t xSemaphoreCreateBinary(void) {
    if(step()!=ESP_OK)return NULL;binary_live++;binary_token=0;return &binary_storage;
}
static int xTaskCreate(void (*entry)(void*),const char *name,unsigned bytes,void *arg,unsigned priority,TaskHandle_t *out) {
    assert(bytes==4096&&priority==4&&!arg&&binary_live&&task_live==0);
    if(step()!=ESP_OK)return 0;task_entry=entry;*out=(void*)1;task_live++;return pdPASS;
}
static unsigned ulTaskNotifyTake(int clear,unsigned wait) {
    assert(clear==pdTRUE);last_wait=wait;unsigned count=notifications;notifications=0;return count;
}
static void xTaskNotifyGive(TaskHandle_t task) { assert(task&&task_live);notifications++; }
static unsigned uxTaskGetStackHighWaterMark(TaskHandle_t task) {
    assert(task&&task_live);return 2345;
}
static void vTaskNotifyGiveFromISR(TaskHandle_t task,BaseType_t *wake) {
    assert(task&&task_live);notifications++;isr_notifications++;*wake=pdTRUE;
}
static void vTaskDelete(TaskHandle_t task) {
    assert(!task&&task_live);task_live--;worker_stop_order=++operation_order;
}
static int32_t uvm_gpio_isr_service_acquire(void) {int e=step();if(!e)service_refs++;return e;}
static void uvm_gpio_isr_service_release(void) {assert(service_refs&&!isr_handler&&!task_live);service_refs--;}
static int gpio_set_intr_type(int pin,int kind) {assert(pin==5&&kind==GPIO_INTR_NEGEDGE);return step();}
static int gpio_isr_handler_add(int pin,void (*handler)(void*),void *arg) {
    assert(pin==5&&handler&&service_refs);int e=step();if(!e){isr_handler=handler;isr_argument=arg;interrupt_enabled=true;}return e;
}
static int gpio_intr_disable(int pin) {assert(pin==5);interrupt_enabled=false;return ESP_OK;}
static int gpio_isr_handler_remove(int pin) {
    assert(pin==5&&!interrupt_enabled&&isr_handler);isr_handler=NULL;remove_order=++operation_order;return ESP_OK;
}
typedef int portMUX_TYPE;
#define portMUX_INITIALIZER_UNLOCKED 0
#define portENTER_CRITICAL(m) (void)(m)
#define portEXIT_CRITICAL(m) (void)(m)
#define portMAX_DELAY 0xffffffffu
static int registry_mutex_storage;
static SemaphoreHandle_t xSemaphoreCreateMutex(void) { return &registry_mutex_storage; }
static int xSemaphoreTake(SemaphoreHandle_t s,unsigned timeout) {
    assert(s);if(s==&binary_storage){
        assert(timeout==portMAX_DELAY&&task_live);
        /* Execute the worker shutdown rendezvous before allowing device close. */
        task_entry(NULL);assert(binary_token&&!task_live);binary_token=0;
    }return 1;
}
static void xSemaphoreGive(SemaphoreHandle_t s) { assert(s);if(s==&binary_storage)binary_token=1; }
static void vSemaphoreDelete(SemaphoreHandle_t s) { assert(s);if(s==&binary_storage){assert(!task_live&&binary_live);binary_live--;} }
typedef struct { int i2c_port,sda_io_num,scl_io_num,clk_source,glitch_ignore_cnt;struct { bool enable_internal_pullup; } flags; } i2c_master_bus_config_t;
typedef struct { int dev_addr_length,device_address,scl_speed_hz; } i2c_device_config_t;
static unsigned bus_live,device_live,reads,bus_creations;
static int64_t read_duration_us;
static uint64_t owned_pins;
static uint8_t frame[5];
static i2c_master_bus_handle_t generic_i2c[2];
static int generic_i2c_pins[2][2]={{-1,-1},{-1,-1}};
static bool generic_spi_owned[2];
static int generic_spi_pins[2][3]={{-1,-1,-1},{-1,-1,-1}};
static bool valid_pin(uint32_t pin) { return pin<=48&&pin!=19&&pin!=20; }
static void spi_bus_free(int host) { assert(false); }
static int32_t bus_transaction_result(esp_err_t error) {
    return error==ESP_OK?0:error==ESP_ERR_TIMEOUT||error==ESP_FAIL||error==ESP_ERR_NOT_FOUND?1:error;
}
static int32_t uvm_gpio_open(uint32_t pin,uint32_t output,uint32_t initial,uint32_t pull) {
    if(!valid_pin(pin))return ESP_ERR_INVALID_ARG;
    assert(!(owned_pins&(1ULL<<pin)));int e=step();if(!e)owned_pins|=1ULL<<pin;return e;
}
static int32_t uvm_gpio_write(uint32_t pin,uint32_t value) { assert(owned_pins&(1ULL<<pin));return step(); }
static void uvm_gpio_close(uint32_t pin) { assert(owned_pins&(1ULL<<pin));owned_pins&=~(1ULL<<pin);resets++; }
static int i2c_new_master_bus(const i2c_master_bus_config_t *c,void **out) {
    assert(c->i2c_port==0&&c->sda_io_num==6&&c->scl_io_num==7);
    int e=step();if(!e){*out=(void*)1;bus_live++;bus_creations++;}return e;
}
static int i2c_master_bus_add_device(void *b,const i2c_device_config_t *c,void **out) {
    assert(b&&c->scl_speed_hz>0&&c->scl_speed_hz<=400000);
    int e=step();if(!e){*out=(void*)(uintptr_t)(c->device_address+1);device_live++;}return e;
}
static int i2c_master_bus_rm_device(void *d) {
    assert(d&&device_live);if((uintptr_t)d==0x16){assert(!task_live&&!isr_handler);device_close_order=++operation_order;}
    device_live--;return ESP_OK;
}
static int i2c_del_master_bus(void *b) { assert(b&&bus_live&&!device_live);bus_live--;return ESP_OK; }
static int i2c_master_transmit(void *d,const uint8_t *p,size_t n,int timeout) {
    if((uintptr_t)d==0x16){ const uint8_t regs[4]={0xFE,0xFB,0xFC,0xFA}; if(p[0]==0xFE)register_index=0; assert(n==2&&timeout==20&&register_index<4&&p[0]==regs[register_index]); if(register_index==0)assert(p[1]==1);else if(register_index<3)assert(p[1]==0);else{assert(p[1]==0||p[1]==0x60);mode_value=p[1];}register_index++;}
    else assert(d&&n&&timeout==1000);return step();
}
static int i2c_master_transmit_receive(void *d,const uint8_t *tx,size_t tn,uint8_t *rx,size_t rn,int timeout) {
    assert(d&&tn==1&&tx[0]==2&&rn==5&&timeout==20&&task_live);reads++;
    int e=step();clock_us+=read_duration_us;if(!e)memcpy(rx,frame,5);return e;
}
static int i2c_master_receive(void *d,uint8_t *rx,size_t n,int timeout) { assert(d&&n&&timeout==1000);return step(); }
` + registry + adapter + String.raw`
#define open_touch(w,h) uvm_touch_open(0,6,7,400000,0x15,13,5,w,h,0,0)
static void sensor(unsigned count,unsigned event,unsigned px,unsigned py) {
    frame[0]=count;frame[1]=(event<<6)|(px>>8);frame[2]=px;frame[3]=py>>8;frame[4]=py;
    clock_us+=20000;acquire_sample();
}
static void press_at(unsigned px,unsigned py,unsigned ex,unsigned ey) {
    uint32_t x=0,y=0;int release=pressed?3:0;
    sensor(0,0,0,0);assert(uvm_touch_poll(&x,&y)==release);
    sensor(1,0,px,py);assert(uvm_touch_poll(&x,&y)==1&&x==ex&&y==ey);
}
static void assert_closed(void) {
    assert(!touch&&!device_live&&!owned_pins&&!task_live&&!binary_live&&!service_refs&&!isr_handler);
    assert(reset_pin==-1&&interrupt_pin==-1&&!irq_worker&&!worker&&!worker_done);
    assert(!display_rotation&&!touch_calibration&&!pressed&&!event_count&&!failed);
}
int main(void) {
    for(unsigned failure=1;failure<=15;failure++) {
        steps=0;fail_at=failure;resets=0;
        int result=open_touch(240,240);assert(result==ESP_FAIL||result==ESP_ERR_NO_MEM);
        assert_closed();unsigned old=resets;uvm_touch_close();assert(resets==old);
        uvm_buses_close();assert(!bus_live);
    }
    steps=0;fail_at=0;bus_creations=0;
    assert(open_touch(240,240)==ESP_OK&&mode_value==0x60&&service_refs==1&&task_live==1);
    assert(acquisition_wait()==portMAX_DELAY); /* Interrupt-idle never polls I2C. */
    unsigned before=reads, notified=isr_notifications, owner_before=owner_notifications;
    in_isr=true;isr_handler(isr_argument);in_isr=false;
    assert(reads==before&&isr_notifications==notified+1&&yields&&owner_notifications==owner_before);
    uint32_t x=77,y=88;
    for(unsigned i=0;i<100;i++)assert(uvm_touch_poll(&x,&y)==0);
    assert(reads==before&&x==77&&y==88); /* Owner dequeue performs no I2C. */
    uint8_t write=5;
    assert(uvm_i2c_transfer(0,6,7,100000,0x50,&write,1,NULL,0)==0);
    assert(device_live==1&&bus_live==1&&bus_creations==1);
    assert(uvm_i2c_transfer(0,6,14,100000,0x50,&write,1,NULL,0)==ESP_ERR_INVALID_STATE);
    /* A quick tap is fully captured before the busy owner sees either event. */
    sensor(1,0,42,99);assert(acquisition_wait()==20);
    sensor(0,0,0,0);assert(acquisition_wait()==portMAX_DELAY);
    assert(owner_notifications==owner_before+2); /* Worker publication wakes the owner. */
    assert(uvm_touch_poll(&x,&y)==1&&x==42&&y==99);
    assert(uvm_touch_poll(&x,&y)==3&&x==42&&y==99);assert(uvm_touch_poll(&x,&y)==0);
    /* Thousands of motion samples coalesce without overwriting down/up. */
    sensor(1,0,10,20);
    for(unsigned i=0;i<2000;i++)sensor(1,2,20+i%100,30+i%200);
    sensor(0,0,0,0);assert(event_count==3&&!failed);
    assert(uvm_touch_poll(&x,&y)==1&&x==10&&y==20);
    assert(uvm_touch_poll(&x,&y)==2&&x==119&&y==229);
    assert(uvm_touch_poll(&x,&y)==3&&x==119&&y==229);
    /* Consecutive independent short taps retain ordering. */
    for(unsigned i=0;i<8;i++){sensor(1,0,10+i,50);sensor(0,0,0,0);}
    for(unsigned i=0;i<8;i++){
        assert(uvm_touch_poll(&x,&y)==1&&x==10+i);
        assert(uvm_touch_poll(&x,&y)==3&&x==10+i);
    }
    /* Full transition queue cannot silently manufacture a stuck pointer. */
    for(unsigned i=0;i<8;i++){sensor(1,0,10,50);sensor(0,0,0,0);}
    owner_before=owner_notifications;
    sensor(1,0,20,60);assert(failed&&uvm_touch_poll(&x,&y)==-1);
    assert(owner_notifications==owner_before+1); /* Overflow cannot leave the owner asleep. */
    assert(acquisition_wait()==portMAX_DELAY);
    uvm_touch_close();assert_closed();assert(remove_order<worker_stop_order&&worker_stop_order<device_close_order);
    assert(open_touch(240,240)==ESP_OK);
    /* Make space by discarding motion, retaining every down/up. */
    sensor(1,0,10,20);sensor(1,2,11,21);sensor(0,0,0,0);
    for(unsigned i=0;i<6;i++){sensor(1,0,20+i,30);sensor(0,0,0,0);}
    sensor(1,0,60,70);assert(event_count==16);sensor(0,0,0,0);
    assert(event_count==16&&!failed);
    for(unsigned i=0;i<8;i++){assert(uvm_touch_poll(&x,&y)==1);assert(uvm_touch_poll(&x,&y)==3);}
    sensor(3,0,20,30);assert(uvm_touch_poll(&x,&y)==0);
    sensor(2,0,20,30);assert(uvm_touch_poll(&x,&y)==0);
    sensor(0x11,0,20,30);assert(uvm_touch_poll(&x,&y)==0);
    sensor(1,3,20,30);assert(uvm_touch_poll(&x,&y)==0);
    sensor(1,0,240,30);assert(uvm_touch_poll(&x,&y)==0);
    sensor(1,0,42,99);assert(uvm_touch_poll(&x,&y)==1);
    sensor(1,1,0,0);assert(uvm_touch_poll(&x,&y)==3&&x==42&&y==99);
    owner_before=owner_notifications;
    fail_at=steps+1;sensor(1,0,40,60);fail_at=0;assert(failed&&uvm_touch_poll(&x,&y)==-1);
    assert(owner_notifications==owner_before+1); /* I2C failure also wakes cleanup. */
    uvm_touch_close();assert_closed();uvm_buses_close();assert(!bus_live);
    /* No interrupt wiring selects mode0 and worker-based20ms fallback. */
    assert(uvm_touch_open(0,6,7,100000,0x15,-1,-1,240,240,0,0)==ESP_OK);
    assert(mode_value==0&&!isr_handler&&!service_refs&&acquisition_wait()==20);
    sensor(1,0,50,60);assert(uvm_touch_poll(&x,&y)==1&&x==50&&y==60);
    sensor(0,0,0,0);assert(uvm_touch_poll(&x,&y)==3);
    uvm_touch_close();uvm_buses_close();assert_closed();
    assert(open_touch(241,240)==ESP_ERR_INVALID_ARG);
    assert(uvm_touch_open(0,6,7,400001,0x15,-1,-1,240,240,0,0)==ESP_ERR_INVALID_ARG);
    assert(uvm_touch_open(0,6,7,400000,0x16,-1,-1,240,240,0,0)==ESP_ERR_INVALID_ARG);
    assert(uvm_touch_open(0,6,7,400000,0x15,6,5,240,240,0,0)==ESP_ERR_INVALID_ARG);
    
    assert(uvm_touch_open(0,6,7,400000,0x15,-1,-1,240,240,45,0)==ESP_ERR_INVALID_ARG);
    /* The package always supplies a rotation; no default replaces it. */
    assert(uvm_touch_open(0,6,7,400000,0x15,-1,-1,240,240,-1,0)==ESP_ERR_INVALID_ARG);
    assert(uvm_touch_open(0,6,7,400000,0x15,-1,-1,240,240,0,8)==ESP_ERR_INVALID_ARG);
    assert_closed();
    /* All calibrations and rotations still map literal asymmetric coordinates. */
    const unsigned rotations[4]={0,90,180,270};
    const unsigned expected[4][4][2]={
        {{42,99},{99,197},{197,140},{140,42}},
        {{197,99},{99,42},{42,140},{140,197}},
        {{42,140},{140,197},{197,99},{99,42}},
        {{197,140},{140,42},{42,99},{99,197}},
    };
    const unsigned corners[4][2]={{0,0},{239,0},{0,239},{239,239}};
    const unsigned rotated_corners[4][4][2]={
        {{0,0},{239,0},{0,239},{239,239}},
        {{0,239},{0,0},{239,239},{239,0}},
        {{239,239},{0,239},{239,0},{0,0}},
        {{239,0},{239,239},{0,0},{0,239}},
    };
    for(unsigned flags=0;flags<8;flags++)for(unsigned i=0;i<4;i++) {
        unsigned w=i%2?240:240,h=i%2?240:240;
        assert(uvm_touch_open(0,6,7,400000,0x15,-1,-1,w,h,rotations[i],flags)==ESP_OK);
        press_at(flags&4?99:42,flags&4?42:99,expected[flags&3][i][0],expected[flags&3][i][1]);
        for(unsigned j=0;j<4;j++) {
            unsigned mapped=j^(flags&3);
            press_at(corners[j][flags&4?1:0],corners[j][flags&4?0:1],rotated_corners[i][mapped][0],rotated_corners[i][mapped][1]);
        }
        unsigned raw_w=flags&4?240:240,raw_h=flags&4?240:240;
        sensor(1,0,raw_w,0);assert(uvm_touch_poll(&x,&y)==0);
        sensor(1,0,0,raw_h);assert(uvm_touch_poll(&x,&y)==0);
        sensor(0,0,0,0);assert(uvm_touch_poll(&x,&y)==3);
        assert(x==rotated_corners[i][3^(flags&3)][0]&&y==rotated_corners[i][3^(flags&3)][1]);
        uvm_touch_close();uvm_buses_close();assert_closed();
    }
    assert(uvm_touch_open(0,6,7,400000,0x15,-1,-1,240,240,90,0)==ESP_OK);
    press_at(89,84,84,150);press_at(89,236,236,150);
    press_at(150,84,84,89);press_at(150,236,236,89);
    sensor(1,2,89,120);assert(uvm_touch_poll(&x,&y)==2&&x==120&&y==150);
    sensor(1,2,89,200);assert(uvm_touch_poll(&x,&y)==2&&x==200&&y==150);
    sensor(0,0,0,0);assert(uvm_touch_poll(&x,&y)==3&&x==200&&y==150);
    uvm_touch_close();uvm_buses_close();assert_closed();
#ifdef UVM_PROFILE
    assert(uvm_touch_worker_stack_free()==0);
    assert(open_touch(240,240)==ESP_OK);uvm_touch_profile_t stats;
    assert(uvm_touch_worker_stack_free()==2345);
    uvm_touch_profile_read(&stats);assert(!stats.samples);
    read_duration_us=125;
    sensor(0,0,0,0);clock_us+=10000000; /* Intentional interrupt-idle is excluded. */
    sensor(1,0,42,99);assert(uvm_touch_poll(&x,&y)==1);
    clock_us+=55000;sensor(1,2,43,99);assert(uvm_touch_poll(&x,&y)==2);
    sensor(0,0,0,0);assert(uvm_touch_poll(&x,&y)==3);
    uvm_touch_profile_read(&stats);
    assert(stats.samples==4&&stats.down==1&&stats.move==1&&stats.up==1&&!stats.errors);
    assert(stats.max_gap_us==75125&&stats.max_read_us==125);
    sensor(1,0,42,99);unsigned sampled=reads;uvm_touch_profile_reset();
    assert(uvm_touch_worker_stack_free()==2345);
    assert(pressed&&event_count==1&&acquisition_wait()==20);
    assert(uvm_touch_poll(&x,&y)==1&&reads==sampled);
    uvm_touch_profile_read(&stats);assert(!stats.samples&&!stats.down&&!stats.max_gap_us);
    sensor(0,0,0,0);assert(uvm_touch_poll(&x,&y)==3);
    uvm_touch_profile_read(&stats);assert(stats.samples==1&&stats.up==1&&!stats.max_gap_us);
    fail_at=steps+1;sensor(0,0,0,0);fail_at=0;assert(uvm_touch_poll(&x,&y)==-1);
    uvm_touch_close();uvm_touch_profile_read(&stats);assert(stats.errors==1);
    assert(uvm_touch_worker_stack_free()==0);
    uvm_buses_close();assert_closed();
#endif
    return 0;
}
`, expanded => {
        assert.equal(expanded.includes('uvm_touch_profile_t'), profile, 'touch counter storage must be compiled out by default');
        assert.equal(expanded.includes('uvm_touch_profile_read'), profile, 'touch counter APIs must be compiled out by default');
        assert.equal(expanded.includes('last_read_started'), profile, 'extra timing state must be compiled out by default');
        assert.equal(expanded.includes('uvm_touch_worker_stack_free'), profile, 'stack scanning API must be compiled out by default');
    });
});

