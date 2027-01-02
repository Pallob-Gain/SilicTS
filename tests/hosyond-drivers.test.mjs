// SilicTS native touch ownership tests. Project license not yet selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { findClang } from '../tools/aot.mjs';
import { nativeDriver, selectedDriverHeader } from '../hardware/drivers.mjs';
const selectedHeader = id => selectedDriverHeader(nativeDriver('display', id), { defaultDisplay: { driver: id, bus: { kind:'spi', port:2, pins:{sck:12,mosi:11,miso:13} }, connection:{cs:10,dc:46,reset:null} } }).replace(/^#(?:include|pragma)[^\r\n]*/gm, '');

let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
const root = resolve(import.meta.dirname, '..');
const touchDirectory = join(root, 'hardware/drivers/touch/ft6336g');
const protocolIncludes = ['-I', join(root, 'hardware/drivers/touch/ft6336g'), '-I', join(root, 'hardware/drivers/display/ili9341')];
const options = { skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 30000 };
const orientation = readFileSync(join(root, 'platforms/esp-idf/main/uvm_display_orientation.h'), 'utf8')
	.replace(/^#(?:include|pragma)[^\r\n]*/gm, '');
function check(name, source, before, after, select = source => source, inspect = null) {
	assert.ok(!missing, missing);
	mkdirSync(join(root, 'out'), { recursive: true });
	const temp = mkdtempSync(join(root, 'out', name));
	try {
		const implementation = select(readFileSync(resolve(root, 'platforms/esp-idf/main', source), 'utf8')).replace(/^#include(?! "(?:ft6336g|ili9341)\.h")[^\r\n]*/gm, '');
		writeFileSync(join(temp, 'test.c'), before + implementation + after);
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

for (const profile of [false, true]) test(`FT6336G interrupts acquire independently, preserve transitions and release partial resources${profile ? ' with profiling' : ''}`, options, () => {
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
	check('touch-driver-', join(touchDirectory, 'ft6336g.c'), common + orientation + (profile ? '\n#define UVM_PROFILE\n' : '') + header + String.raw`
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
static int binary_storage, binary_token, mode_value;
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
static int gpio_set_intr_type(int pin,int kind) {assert(pin==17&&kind==GPIO_INTR_NEGEDGE);return step();}
static int gpio_isr_handler_add(int pin,void (*handler)(void*),void *arg) {
    assert(pin==17&&handler&&service_refs);int e=step();if(!e){isr_handler=handler;isr_argument=arg;interrupt_enabled=true;}return e;
}
static int gpio_intr_disable(int pin) {assert(pin==17);interrupt_enabled=false;return ESP_OK;}
static int gpio_isr_handler_remove(int pin) {
    assert(pin==17&&!interrupt_enabled&&isr_handler);isr_handler=NULL;remove_order=++operation_order;return ESP_OK;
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
    assert(c->i2c_port==0&&c->sda_io_num==16&&c->scl_io_num==15);
    int e=step();if(!e){*out=(void*)1;bus_live++;bus_creations++;}return e;
}
static int i2c_master_bus_add_device(void *b,const i2c_device_config_t *c,void **out) {
    assert(b&&c->scl_speed_hz>0&&c->scl_speed_hz<=400000);
    int e=step();if(!e){*out=(void*)(uintptr_t)(c->device_address+1);device_live++;}return e;
}
static int i2c_master_bus_rm_device(void *d) {
    assert(d&&device_live);if((uintptr_t)d==0x39){assert(!task_live&&!isr_handler);device_close_order=++operation_order;}
    device_live--;return ESP_OK;
}
static int i2c_del_master_bus(void *b) { assert(b&&bus_live&&!device_live);bus_live--;return ESP_OK; }
static int i2c_master_transmit(void *d,const uint8_t *p,size_t n,int timeout) {
    if((uintptr_t)d==0x39){assert(n==2&&p[0]==0xA4&&p[1]<=1&&timeout==20);mode_value=p[1];}
    else assert(d&&n&&timeout==1000);return step();
}
static int i2c_master_transmit_receive(void *d,const uint8_t *tx,size_t tn,uint8_t *rx,size_t rn,int timeout) {
    assert(d&&tn==1&&tx[0]==2&&rn==5&&timeout==20&&task_live);reads++;
    int e=step();clock_us+=read_duration_us;if(!e)memcpy(rx,frame,5);return e;
}
static int i2c_master_receive(void *d,uint8_t *rx,size_t n,int timeout) { assert(d&&n&&timeout==1000);return step(); }
` + registry, String.raw`
#define open_touch(w,h) uvm_touch_open(0,16,15,400000,0x38,18,17,w,h,0,0)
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
    for(unsigned failure=1;failure<=12;failure++) {
        steps=0;fail_at=failure;resets=0;
        int result=open_touch(240,320);assert(result==ESP_FAIL||result==ESP_ERR_NO_MEM);
        assert_closed();unsigned old=resets;uvm_touch_close();assert(resets==old);
        uvm_buses_close();assert(!bus_live);
    }
    steps=0;fail_at=0;bus_creations=0;
    assert(open_touch(240,320)==ESP_OK&&mode_value==1&&service_refs==1&&task_live==1);
    assert(acquisition_wait()==portMAX_DELAY); /* Interrupt-idle never polls I2C. */
    unsigned before=reads, notified=isr_notifications, owner_before=owner_notifications;
    in_isr=true;isr_handler(isr_argument);in_isr=false;
    assert(reads==before&&isr_notifications==notified+1&&yields&&owner_notifications==owner_before);
    uint32_t x=77,y=88;
    for(unsigned i=0;i<100;i++)assert(uvm_touch_poll(&x,&y)==0);
    assert(reads==before&&x==77&&y==88); /* Owner dequeue performs no I2C. */
    uint8_t write=5;
    assert(uvm_i2c_transfer(0,16,15,100000,0x50,&write,1,NULL,0)==0);
    assert(device_live==1&&bus_live==1&&bus_creations==1);
    assert(uvm_i2c_transfer(0,16,14,100000,0x50,&write,1,NULL,0)==ESP_ERR_INVALID_STATE);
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
    assert(open_touch(240,320)==ESP_OK);
    /* Make space by discarding motion, retaining every down/up. */
    sensor(1,0,10,20);sensor(1,2,11,21);sensor(0,0,0,0);
    for(unsigned i=0;i<6;i++){sensor(1,0,20+i,30);sensor(0,0,0,0);}
    sensor(1,0,60,70);assert(event_count==16);sensor(0,0,0,0);
    assert(event_count==16&&!failed);
    for(unsigned i=0;i<8;i++){assert(uvm_touch_poll(&x,&y)==1);assert(uvm_touch_poll(&x,&y)==3);}
    sensor(3,0,20,30);assert(uvm_touch_poll(&x,&y)==0);
    sensor(1,3,20,30);assert(uvm_touch_poll(&x,&y)==0);
    sensor(1,0,240,30);assert(uvm_touch_poll(&x,&y)==0);
    sensor(1,0,42,99);assert(uvm_touch_poll(&x,&y)==1);
    sensor(1,1,0,0);assert(uvm_touch_poll(&x,&y)==3&&x==42&&y==99);
    owner_before=owner_notifications;
    fail_at=steps+1;sensor(1,0,40,60);fail_at=0;assert(failed&&uvm_touch_poll(&x,&y)==-1);
    assert(owner_notifications==owner_before+1); /* I2C failure also wakes cleanup. */
    uvm_touch_close();assert_closed();uvm_buses_close();assert(!bus_live);
    /* No interrupt wiring selects mode0 and worker-based20ms fallback. */
    assert(uvm_touch_open(0,16,15,100000,0x38,-1,-1,240,320,0,0)==ESP_OK);
    assert(mode_value==0&&!isr_handler&&!service_refs&&acquisition_wait()==20);
    sensor(1,0,50,60);assert(uvm_touch_poll(&x,&y)==1&&x==50&&y==60);
    sensor(0,0,0,0);assert(uvm_touch_poll(&x,&y)==3);
    uvm_touch_close();uvm_buses_close();assert_closed();
    assert(open_touch(241,320)==ESP_ERR_INVALID_ARG);
    assert(uvm_touch_open(0,16,15,400001,0x38,-1,-1,240,320,0,0)==ESP_ERR_INVALID_ARG);
    assert(uvm_touch_open(0,16,15,400000,0x39,-1,-1,240,320,0,0)==ESP_ERR_INVALID_ARG);
    assert(uvm_touch_open(0,16,15,400000,0x38,16,17,240,320,0,0)==ESP_ERR_INVALID_ARG);
    assert(uvm_touch_open(0,16,15,400000,0x38,-1,-1,240,320,90,0)==ESP_ERR_INVALID_ARG);
    assert(uvm_touch_open(0,16,15,400000,0x38,-1,-1,240,320,45,0)==ESP_ERR_INVALID_ARG);
    /* The package always supplies a rotation; no default replaces it. */
    assert(uvm_touch_open(0,16,15,400000,0x38,-1,-1,240,320,-1,0)==ESP_ERR_INVALID_ARG);
    assert(uvm_touch_open(0,16,15,400000,0x38,-1,-1,320,240,-1,0)==ESP_ERR_INVALID_ARG);
    assert(uvm_touch_open(0,16,15,400000,0x38,-1,-1,240,320,0,8)==ESP_ERR_INVALID_ARG);
    assert_closed();
    /* All calibrations and rotations still map literal asymmetric coordinates. */
    const unsigned rotations[4]={0,90,180,270};
    const unsigned expected[4][4][2]={
        {{42,99},{99,197},{197,220},{220,42}},
        {{197,99},{99,42},{42,220},{220,197}},
        {{42,220},{220,197},{197,99},{99,42}},
        {{197,220},{220,42},{42,99},{99,197}},
    };
    const unsigned corners[4][2]={{0,0},{239,0},{0,319},{239,319}};
    const unsigned rotated_corners[4][4][2]={
        {{0,0},{239,0},{0,319},{239,319}},
        {{0,239},{0,0},{319,239},{319,0}},
        {{239,319},{0,319},{239,0},{0,0}},
        {{319,0},{319,239},{0,0},{0,239}},
    };
    for(unsigned flags=0;flags<8;flags++)for(unsigned i=0;i<4;i++) {
        unsigned w=i%2?320:240,h=i%2?240:320;
        assert(uvm_touch_open(0,16,15,400000,0x38,-1,-1,w,h,rotations[i],flags)==ESP_OK);
        press_at(flags&4?99:42,flags&4?42:99,expected[flags&3][i][0],expected[flags&3][i][1]);
        for(unsigned j=0;j<4;j++) {
            unsigned mapped=j^(flags&3);
            press_at(corners[j][flags&4?1:0],corners[j][flags&4?0:1],rotated_corners[i][mapped][0],rotated_corners[i][mapped][1]);
        }
        unsigned raw_w=flags&4?320:240,raw_h=flags&4?240:320;
        sensor(1,0,raw_w,0);assert(uvm_touch_poll(&x,&y)==0);
        sensor(1,0,0,raw_h);assert(uvm_touch_poll(&x,&y)==0);
        sensor(0,0,0,0);assert(uvm_touch_poll(&x,&y)==3);
        assert(x==rotated_corners[i][3^(flags&3)][0]&&y==rotated_corners[i][3^(flags&3)][1]);
        uvm_touch_close();uvm_buses_close();assert_closed();
    }
    assert(uvm_touch_open(0,16,15,400000,0x38,-1,-1,320,240,90,0)==ESP_OK);
    press_at(89,84,84,150);press_at(89,236,236,150);
    press_at(150,84,84,89);press_at(150,236,236,89);
    sensor(1,2,89,120);assert(uvm_touch_poll(&x,&y)==2&&x==120&&y==150);
    sensor(1,2,89,200);assert(uvm_touch_poll(&x,&y)==2&&x==200&&y==150);
    sensor(0,0,0,0);assert(uvm_touch_poll(&x,&y)==3&&x==200&&y==150);
    uvm_touch_close();uvm_buses_close();assert_closed();
#ifdef UVM_PROFILE
    assert(uvm_touch_worker_stack_free()==0);
    assert(open_touch(240,320)==ESP_OK);uvm_touch_profile_t stats;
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
`, source => source.replace('#include <SilicTS.h>', worker), expanded => {
        assert.equal(expanded.includes('uvm_touch_profile_t'), profile, 'touch counter storage must be compiled out by default');
        assert.equal(expanded.includes('uvm_touch_profile_read'), profile, 'touch counter APIs must be compiled out by default');
        assert.equal(expanded.includes('last_read_started'), profile, 'extra timing state must be compiled out by default');
        assert.equal(expanded.includes('uvm_touch_worker_stack_free'), profile, 'stack scanning API must be compiled out by default');
    });
});

test('backlight lazily shares PWM ownership, preserves exact endpoints and releases failed setup', options, () => {
	const source = readFileSync(join(root, 'platforms/esp-idf/main/uvm_peripherals.c'), 'utf8');
	const cleanup = source.match(/        case LEDC:\r?\n([\s\S]*?)            break;/)?.[1];
	assert.ok(cleanup, 'LEDC resource cleanup must remain available in the selected driver');
	assert.ok(cleanup.includes('ledc_channels[state->data.ledc.channel] = false'));
	assert.ok(!source.includes('memset(ledc_channels'));
	check('backlight-driver-', 'uvm_peripherals.c', common + String.raw`
#define LEDC_LOW_SPEED_MODE 0
#define LEDC_USE_APB_CLK 1
#define LEDC_INTR_DISABLE 0
#define MAX_RESOURCES 4
#define EMPTY 0
#define LEDC 1
typedef int gpio_num_t;
typedef int ledc_timer_t;
typedef int ledc_timer_bit_t;
typedef int ledc_channel_t;
typedef struct { int speed_mode,timer_num,duty_resolution,freq_hz,clk_cfg;bool deconfigure; } ledc_timer_config_t;
typedef struct { int gpio_num,speed_mode,channel,timer_sel,duty,hpoint,intr_type; } ledc_channel_config_t;
typedef struct { int kind;uint32_t pin;bool enabled;struct { struct { uint32_t channel,bits;bool timer; } ledc; } data; } resource;
static resource resources[MAX_RESOURCES];
static bool ledc_channels[4],configured[4],running[4];
static unsigned duties[4],idles[4],configurations;
static bool valid_slot(uint32_t id,uint32_t pin) { return id<4&&!resources[id].kind&&pin<49; }
static bool valid_duty(double duty) { return isfinite(duty)&&duty>=0&&duty<=1; }
static int ledc_timer_config(const ledc_timer_config_t *c) {
    assert(c->speed_mode==0&&c->timer_num>=0&&c->timer_num<4);
    if(c->deconfigure){assert(configured[c->timer_num]&&!running[c->timer_num]);configured[c->timer_num]=false;return ESP_OK;}
    assert(!configured[c->timer_num]);
    assert(c->duty_resolution==12&&c->freq_hz==5000&&c->clk_cfg==LEDC_USE_APB_CLK);
    int e=step();if(!e){configured[c->timer_num]=true;configurations++;}return e;
}
static int ledc_channel_config(const ledc_channel_config_t *c) {
    assert(c->channel==c->timer_sel&&configured[c->timer_sel]);return step();
}
static int ledc_stop(int mode,int channel,unsigned idle) {
    assert(mode==0&&channel>=0&&channel<4&&configured[channel]&&idle<=1);
    running[channel]=false;idles[channel]=idle;return ESP_OK;
}
static int ledc_timer_pause(int mode,int timer) { assert(mode==0&&configured[timer]);running[timer]=false;return ESP_OK; }
static int ledc_set_duty(int mode,int channel,unsigned duty) {
    assert(mode==0&&configured[channel]&&duty>0&&duty<4096);int e=step();if(!e)duties[channel]=duty;return e;
}
static int ledc_update_duty(int mode,int channel) {
    assert(mode==0&&configured[channel]);int e=step();if(!e)running[channel]=true;return e;
}
static int32_t uvm_pwm_set_duty(uint32_t id,double duty);
`, String.raw`
static int32_t uvm_pwm_set_duty(uint32_t id,double duty) {
    return ledc_duty(resources[id].data.ledc.channel,resources[id].data.ledc.bits,duty);
}
static void close_app(unsigned id) {
    resource *state=&resources[id];
` + cleanup + String.raw`
    memset(state,0,sizeof(*state));
}
static void clean_backlight(void) {
    assert(backlight_channel==-1&&backlight_pin==-1&&!backlight_timer);
    assert(!configured[1]&&!ledc_channels[1]);
    assert(configured[0]&&ledc_channels[0]&&configured[2]&&ledc_channels[2]);
}
int main(void) {
    assert(uvm_ledc_open(0,7,0,5000,12,.25)==ESP_OK);
    assert(uvm_ledc_open(1,8,2,5000,12,.75)==ESP_OK);
    unsigned old=configurations;
    assert(uvm_backlight_set(45,100)==ESP_OK&&backlight_channel==-1);
    assert(last_gpio_pin==45&&last_gpio_level==1);
    assert(uvm_backlight_set(45,0)==ESP_OK&&backlight_channel==-1&&configurations==old);
    assert(last_gpio_pin==45&&last_gpio_level==0);
    assert(uvm_backlight_set(45,-1)==ESP_ERR_INVALID_ARG);
    assert(uvm_backlight_set(45,101)==ESP_ERR_INVALID_ARG);
    assert(uvm_backlight_set(45,NAN)==ESP_ERR_INVALID_ARG);
    assert(uvm_backlight_set(45,INFINITY)==ESP_ERR_INVALID_ARG);
    for(unsigned failure=1;failure<=4;failure++) {
        fail_at=steps+failure;assert(uvm_backlight_set(45,50)==ESP_FAIL);
        clean_backlight();unsigned saved_steps=steps;uvm_backlight_close();assert(steps==saved_steps);
        fail_at=0;
    }
    assert(uvm_backlight_set(45,50)==ESP_OK&&backlight_channel==1&&ledc_channels[1]);
    assert(duties[1]==2048&&running[1]);
    assert(uvm_ledc_open(2,9,1,5000,12,.5)==ESP_ERR_INVALID_ARG);
    assert(uvm_backlight_set(44,50)==ESP_ERR_INVALID_STATE);
    old=configurations;
    assert(uvm_backlight_set(45,0)==ESP_OK&&!running[1]&&idles[1]==0);
    assert(uvm_backlight_set(45,100)==ESP_OK&&!running[1]&&idles[1]==1);
    assert(uvm_backlight_set(45,25)==ESP_OK&&running[1]&&duties[1]==1024&&configurations==old);
    assert(uvm_backlight_set(45,.001)==ESP_OK&&duties[1]==1);
    assert(uvm_backlight_set(45,99.999)==ESP_OK&&duties[1]==4095);
    close_app(0);assert(!ledc_channels[0]&&!configured[0]&&ledc_channels[1]&&running[1]);
    uvm_backlight_close();assert(!ledc_channels[1]&&!configured[1]&&configured[2]);
    assert(uvm_ledc_open(0,7,0,5000,12,.25)==ESP_OK);
    assert(uvm_ledc_open(2,9,1,5000,12,.5)==ESP_OK);
    assert(uvm_ledc_open(3,10,3,5000,12,.5)==ESP_OK);
    old=configurations;
    assert(uvm_backlight_set(45,50)==ESP_ERR_NOT_FOUND&&backlight_channel==-1&&configurations==old);
    assert(uvm_backlight_set(45,100)==ESP_OK&&uvm_backlight_set(45,0)==ESP_OK);
    uvm_backlight_close();
    for(unsigned i=0;i<4;i++)assert(ledc_channels[i]&&configured[i]);
    for(unsigned i=0;i<4;i++)close_app(i);
    for(unsigned i=0;i<4;i++)assert(!ledc_channels[i]&&!configured[i]);
    assert(uvm_backlight_set(45,50)==ESP_OK&&backlight_channel==0);
    uvm_backlight_close();assert(!ledc_channels[0]&&!configured[0]);
    return 0;
}
`, source => {
	const start = source.indexOf('/* The display shares');
	const end = source.indexOf('\n#else', start);
	assert.ok(start >= 0 && end > start, 'Select the enabled LEDC implementation, excluding omitted-driver stubs');
	return source.slice(start, end);
});
});

test('ILI9341 honors color order, inversion and rotated panel addressing with fail-fast writes', options, () => {
	const backend = readFileSync(join(root, 'platforms/esp-idf/hal/spi/silicts_panel.h'), 'utf8')
		.replace(/^#(?:include|pragma)[^\r\n]*/gm, '');
	const panelHal = '#define SILICTS_DETAIL_CHIP "esp32s3"\n#define SILICTS_DETAIL_PLATFORM "esp-idf"\n'
		+ '#define SILICTS_DETAIL_DRIVER_HEADER\n#define SILICTS_HAL_DISPLAY 1\n'
		+ readFileSync(join(root, 'native/include/SilicTS.h'), 'utf8').replace('#include SILICTS_DETAIL_DRIVER_HEADER', backend);
	check('panel-driver-', join(root, 'hardware/drivers/display/ili9341/ili9341.c'), common + orientation + String.raw`
#define LCD_RGB_ELEMENT_ORDER_RGB 0
#define LCD_RGB_ELEMENT_ORDER_BGR 1
typedef void *esp_lcd_panel_io_handle_t;
typedef struct esp_lcd_panel_t esp_lcd_panel_t;
typedef esp_lcd_panel_t *esp_lcd_panel_handle_t;
typedef struct { int reset_gpio_num,bits_per_pixel,rgb_ele_order; } esp_lcd_panel_dev_config_t;
struct esp_lcd_panel_t {
    int(*del)(esp_lcd_panel_t*);int(*reset)(esp_lcd_panel_t*);int(*init)(esp_lcd_panel_t*);
    int(*draw_bitmap)(esp_lcd_panel_t*,int,int,int,int,const void*);
    int(*swap_xy)(esp_lcd_panel_t*,bool);int(*disp_on_off)(esp_lcd_panel_t*,bool);
    int(*mirror)(esp_lcd_panel_t*,bool,bool);int(*invert_color)(esp_lcd_panel_t*,bool);
    int(*set_gap)(esp_lcd_panel_t*,int,int);int(*disp_sleep)(esp_lcd_panel_t*,bool);
};
static unsigned colors,last_command,fail_command;
static uint8_t last_data[16];static size_t last_length;
static int esp_lcd_panel_io_tx_param(void *io,int command,const void *p,size_t n) {
    assert(io&&n<=16);last_command=command;last_length=n;
    if(n)memcpy(last_data,p,n);
    return command==fail_command?ESP_FAIL:ESP_OK;
}
static int esp_lcd_panel_io_tx_color(void *io,int command,const void *p,size_t n) {
    assert(io&&command==0x2C&&p&&n>0);colors++;last_length=n;return ESP_OK;
}
` + panelHal, String.raw`
int main(void) {
    esp_lcd_panel_handle_t p=NULL;
    esp_lcd_panel_dev_config_t cfg={.reset_gpio_num=-1,.bits_per_pixel=16,.rgb_ele_order=LCD_RGB_ELEMENT_ORDER_BGR};
    assert(uvm_new_panel_ili9341((void*)1,&cfg,&p)==ESP_OK&&p);
    assert(p->reset(p)==ESP_OK&&last_command==1&&steps==0);
    assert(p->init(p)==ESP_OK&&last_command==0x11);
    uint8_t pixels[4]={0};assert(p->draw_bitmap(p,239,319,240,320,pixels)==ESP_OK&&last_length==2&&colors==1);
    assert(p->draw_bitmap(p,240,319,241,320,pixels)==ESP_ERR_INVALID_ARG);
    assert(p->draw_bitmap(p,1,1,1,2,pixels)==ESP_ERR_INVALID_ARG);
    assert(p->mirror(p,false,false)==ESP_OK);
    assert(p->swap_xy(p,true)==ESP_OK&&last_data[0]==0x28);
    assert(p->draw_bitmap(p,319,239,320,240,pixels)==ESP_OK&&colors==2);
    fail_command=0x2B;assert(p->draw_bitmap(p,0,0,1,1,pixels)==ESP_FAIL&&colors==2);
    fail_command=0x36;assert(p->swap_xy(p,false)==ESP_FAIL);
    assert(((ili9341*)p)->madctl==0x28);
    assert(p->mirror(p,true,true)==ESP_FAIL&&((ili9341*)p)->madctl==0x28);
    fail_command=0x21;assert(p->invert_color(p,true)==ESP_FAIL);
    fail_command=0;assert(p->disp_on_off(p,true)==ESP_OK&&last_command==0x29);
    assert(p->del(p)==ESP_OK);
    const unsigned points[5][2]={{0,0},{239,0},{0,319},{239,319},{42,99}};
    const unsigned rotations[4]={0,90,180,270};
    const unsigned standard[4]={0x40,0x20,0x80,0xE0};
    for(unsigned color=0;color<2;color++) {
        cfg.rgb_ele_order=color;
        assert(uvm_new_panel_ili9341((void*)1,&cfg,&p)==ESP_OK);
        assert(p->init(p)==ESP_OK);
        assert((((ili9341*)p)->madctl&8)==(color?8:0));
        for(unsigned i=0;i<4;i++)for(unsigned mount=0;mount<4;mount++) {
            unsigned axes=uvm_orientation_madctl(rotations[i],mount,true);
            assert(axes==(standard[i]^((mount&1)?0x40:0)^((mount&2)?0x80:0)));
            assert(p->mirror(p,(axes&0x40)!=0,(axes&0x80)!=0)==ESP_OK);
            assert(p->swap_xy(p,(axes&0x20)!=0)==ESP_OK);
            assert(((ili9341*)p)->madctl==(axes|(color?8:0)));
            unsigned w=(axes&0x20)?320:240,h=(axes&0x20)?240:320;
            assert(p->draw_bitmap(p,w-1,h-1,w,h,pixels)==ESP_OK);
            for(unsigned j=0;j<5;j++) {
                unsigned x=0,y=0;
                assert(uvm_orientation_point(rotations[i],mount,240,320,points[j][0],points[j][1],&x,&y));
                assert(x<w&&y<h);
                /* Reconstruct LCD address coordinates using its register bits.
                   This tests panel addressing, not the independent FT sensor
                   frame (covered by literal corner expectations above). */
                unsigned native_axes=(((ili9341*)p)->madctl&0xE0)^0x40;
                unsigned px=(native_axes&0x20)?y:x,py=(native_axes&0x20)?x:y;
                if(native_axes&0x40)px=239-px;
                if(native_axes&0x80)py=319-py;
                assert(px==points[j][0]&&py==points[j][1]);
            }
        }
        assert(p->invert_color(p,true)==ESP_OK&&last_command==0x21&&last_length==0);
        assert(p->invert_color(p,false)==ESP_OK&&last_command==0x20&&last_length==0);
        assert(p->del(p)==ESP_OK);
    }
    assert(uvm_orientation_madctl(90,1,true)==0x60); /* Hosyond RGB landscape calibration. */
    unsigned x,y;assert(!uvm_orientation_point(0,0,240,320,240,0,&x,&y));
    assert(!uvm_orientation_point(45,0,240,320,0,0,&x,&y));
    assert(!uvm_orientation_point(0,4,240,320,0,0,&x,&y));
    cfg.rgb_ele_order=9;assert(uvm_new_panel_ili9341((void*)1,&cfg,&p)==ESP_ERR_NOT_SUPPORTED);
    cfg.bits_per_pixel=18;assert(uvm_new_panel_ili9341((void*)1,&cfg,&p)==ESP_ERR_INVALID_ARG);
    return 0;
}
`);
});

const displayImplementation = source => source.slice(source.indexOf('static void display_send_band('), source.indexOf('#endif /* UVM_WITH_GUI */'));
const displayStubs = common + orientation + String.raw`
#define UVM_BOARD_BACKLIGHT_PIN 45
#define SPI2_HOST 2
#define SPI3_HOST 3
#define UVM_SPI_3 SPI3_HOST
#ifndef CONFIG_SPIRAM
#define CONFIG_SPIRAM 1
#endif
#define SPI_DMA_CH_AUTO 0
#define MALLOC_CAP_DMA 1
#define MALLOC_CAP_INTERNAL 2
#define MALLOC_CAP_SPIRAM 4
#define MALLOC_CAP_8BIT 8
#define portMAX_DELAY 0xffffffffu
#define LCD_RGB_ELEMENT_ORDER_RGB 0
#define LCD_RGB_ELEMENT_ORDER_BGR 1
#define pdTRUE 1
typedef int spi_host_device_t;
typedef int gpio_num_t;
typedef void *SemaphoreHandle_t;
typedef void *esp_lcd_panel_handle_t;
typedef void *esp_lcd_panel_io_handle_t;
typedef void *esp_lcd_spi_bus_handle_t;
typedef struct { int mosi_io_num,miso_io_num,sclk_io_num,quadwp_io_num,quadhd_io_num,max_transfer_sz; } spi_bus_config_t;
typedef struct { int cs_gpio_num,dc_gpio_num,spi_mode,pclk_hz,trans_queue_depth; void(*on_color_trans_done)(void); void *user_ctx; int lcd_cmd_bits,lcd_param_bits; } esp_lcd_panel_io_spi_config_t;
typedef struct { int reset_gpio_num,rgb_ele_order,bits_per_pixel; } esp_lcd_panel_dev_config_t;
static esp_lcd_panel_handle_t panel;
static esp_lcd_panel_io_handle_t panel_io;
static SemaphoreHandle_t transfer_done;
static uint8_t *transfer_pixels;
static size_t transfer_capacity;
static uint32_t panel_width,panel_height;
static int panel_bus=-1,panel_pins[6]={-1,-1,-1,-1,-1,-1};
static bool panel_backlight;
typedef void *QueueHandle_t;
typedef void *TaskHandle_t;
typedef int StaticQueue_t,StaticSemaphore_t,StaticTask_t;
typedef unsigned StackType_t;
typedef struct { int32_t x1,y1,x2,y2; uint32_t offset,length; } display_band;
#define DISPLAY_BAND_SLOTS 32
#define DISPLAY_SENDER_STACK 3072
static uint8_t *stage_pixels;
static size_t stage_capacity,stage_used;
static QueueHandle_t band_queue;
static SemaphoreHandle_t band_sent;
static TaskHandle_t display_sender_task;
static uint32_t bands_submitted,bands_sent;
static int32_t sender_error;
static unsigned owner_notifications,sender_tasks,queued_count,transfer_timeouts,draw_calls;
static int queue_token,sent_token,task_token,draw_x1,draw_y1,draw_x2,draw_y2;
static uint8_t drawn[6];
static display_band queued[32];
static void uvm_owner_notify(void) { owner_notifications++; }
static void display_send_band(const display_band *band);
/* The sender task does not run here; send_next plays it, one band at a time. */
static void send_next(void) {
    assert(queued_count);display_band band=queued[0];
    memmove(queued,queued+1,--queued_count*sizeof(display_band));display_send_band(&band);
}
static void *xQueueCreateStatic(unsigned n,unsigned size,uint8_t *items,StaticQueue_t *storage) {
    assert(n==32&&size==sizeof(display_band)&&items&&storage);return &queue_token;
}
static void *xSemaphoreCreateBinaryStatic(StaticSemaphore_t *storage) { assert(storage);return &sent_token; }
static void *xTaskCreateStatic(void (*entry)(void*),const char *name,unsigned depth,void *arg,unsigned priority,StackType_t *stack,StaticTask_t *storage) {
    assert(entry&&depth*sizeof(StackType_t)==3072&&priority==5&&!arg&&stack&&storage&&!sender_tasks);sender_tasks++;return &task_token;
}
static int xQueueReceive(void *queue,void *item,unsigned ticks) { assert(!"the sender task does not run in this test");return 0; }
static int xQueueSend(void *queue,const void *item,unsigned ticks) {
    assert(queue==band_queue&&queued_count<32);memcpy(&queued[queued_count++],item,sizeof(display_band));return pdTRUE;
}
static int xSemaphoreGive(void *s) { assert(s==band_sent);return pdTRUE; }
static unsigned live_allocs,live_sems,live_bus,live_io,live_panel;
static unsigned mirror_calls,swap_calls,invert_calls,actual_color,actual_mirrors,actual_swap,actual_invert;
static unsigned setup_stage,fail_stage;
static unsigned brightness_calls,backlight_closes;
static double last_brightness;
static int uvm_backlight_set(uint32_t pin,double percent) {
    assert(pin==45);brightness_calls++;last_brightness=percent;return ESP_OK;
}
static void uvm_backlight_close(void) { backlight_closes++; }
static int configure_step(void) { return ++setup_stage==fail_stage?ESP_FAIL:ESP_OK; }
static bool valid_pin(uint32_t pin) { return pin<=48&&pin!=19&&pin!=20; }
static void color_done(void) {}
static size_t max_stage_bytes=SIZE_MAX;
static unsigned heap_checks;
#if !CONFIG_SPIRAM
typedef struct { size_t largest_free_block,total_free_bytes; } multi_heap_info_t;
static multi_heap_info_t heap_info={SIZE_MAX,SIZE_MAX};
static void heap_caps_get_info(multi_heap_info_t *out,unsigned caps) {
    assert(caps==10&&live_allocs==1);heap_checks++;*out=heap_info;
}
#endif
static void *heap_caps_malloc(size_t n,unsigned caps) {
    assert(n&&(caps==3||caps==(CONFIG_SPIRAM?12:10)));
    if(caps!=3&&n>max_stage_bytes)return NULL;
    live_allocs++;return malloc(n);
}
static void heap_caps_free(void *p) { assert(p&&live_allocs);live_allocs--;free(p); }
static void *xSemaphoreCreateBinary(void) { live_sems++;return (void*)4; }
static void vSemaphoreDelete(void *s) { assert(s&&live_sems);live_sems--; }
static int xSemaphoreTake(void *s,unsigned ticks) {
    assert(s);
    /* The owner waits for the sender: let it send the next band. */
    if(s==band_sent) { if(queued_count)send_next();return pdTRUE; }
    if(ticks&&transfer_timeouts) { transfer_timeouts--;return 0; }
    return pdTRUE;
}
static int spi_bus_initialize(int host,const spi_bus_config_t *cfg,int dma) {
    assert(host==2&&cfg->sclk_io_num==12);int e=configure_step();if(!e)live_bus++;return e;
}
static int spi_bus_free(int host) { assert(host==2&&live_bus&&!live_io&&!live_panel);live_bus--;return ESP_OK; }
static int esp_lcd_new_panel_io_spi(void *host,const esp_lcd_panel_io_spi_config_t *cfg,void **out) {
    assert((uintptr_t)host==2&&live_bus);int e=configure_step();if(!e){*out=(void*)2;live_io++;}return e;
}
static int esp_lcd_panel_io_del(void *p) { assert(p&&live_io&&!live_panel&&live_allocs&&live_sems);live_io--;return ESP_OK; }
static int create_panel(void *io,const esp_lcd_panel_dev_config_t *cfg,void **out) {
    assert(io&&live_io);int e=configure_step();if(!e){*out=(void*)3;live_panel++;actual_color=cfg->rgb_ele_order;}return e;
}
#ifdef UVM_DISPLAY_ILI9341
static int uvm_new_panel_ili9341(void *io,const esp_lcd_panel_dev_config_t *cfg,void **out) { return create_panel(io,cfg,out); }
#endif
#ifdef UVM_DISPLAY_ST7789
static int esp_lcd_new_panel_st7789(void *io,const esp_lcd_panel_dev_config_t *cfg,void **out) { return create_panel(io,cfg,out); }
#endif
static int esp_lcd_panel_del(void *p) { assert(p&&live_panel&&!queued_count);live_panel--;return ESP_OK; }
static int esp_lcd_panel_reset(void *p) { assert(p);return configure_step(); }
static int esp_lcd_panel_init(void *p) { assert(p);return configure_step(); }
static int esp_lcd_panel_mirror(void *p,bool x,bool y) { assert(p);mirror_calls++;actual_mirrors=x|(y<<1);return configure_step(); }
static int esp_lcd_panel_swap_xy(void *p,bool swap) { assert(p);swap_calls++;actual_swap=swap;return configure_step(); }
static int esp_lcd_panel_invert_color(void *p,bool invert) { assert(p);invert_calls++;actual_invert=invert;return configure_step(); }
static int esp_lcd_panel_disp_on_off(void *p,bool on) { assert(p);return on?configure_step():ESP_OK; }
static int esp_lcd_panel_draw_bitmap(void *p,int x1,int y1,int x2,int y2,const void *bytes) {
    assert(p&&live_panel&&bytes);draw_calls++;draw_x1=x1;draw_y1=y1;draw_x2=x2;draw_y2=y2;memcpy(drawn,bytes,6);return ESP_OK;
}
`;
test('display setup propagates calibrated orientation and releases failed panel resources', options, () => {
	check('display-lifecycle-', 'uvm_platform.c', '#define UVM_DISPLAY_ILI9341\n' + selectedHeader('ili9341') + displayStubs, String.raw`
static void clean(void) {
    assert(!panel&&!panel_io&&!transfer_done&&!transfer_pixels&&!transfer_capacity);
    assert(!stage_pixels&&!stage_capacity&&!stage_used&&!sender_error&&!queued_count);
    assert(!live_allocs&&!live_sems&&!live_bus&&!live_io&&!live_panel&&!panel_backlight);
    assert(panel_bus==-1);for(unsigned i=0;i<6;i++)assert(panel_pins[i]==-1);
}
static int open_display(int rotation,unsigned mirrors,unsigned color,unsigned invert) {
    return uvm_display_open(1,2,320,240,12,11,13,10,46,-1,20000000,0,rotation,mirrors,color,invert);
}
int main(void) {
    assert(uvm_display_set_brightness(50)==ESP_ERR_NOT_SUPPORTED&&!brightness_calls);
    for(unsigned failure=1;failure<=9;failure++) {
        setup_stage=0;fail_stage=failure;assert(open_display(90,1,0,1)==ESP_FAIL);clean();
    }
    fail_stage=0;setup_stage=0;mirror_calls=swap_calls=invert_calls=0;
    assert(open_display(90,1,0,1)==ESP_OK);
    assert(last_gpio_pin==45&&last_gpio_level==1);
    assert(actual_color==LCD_RGB_ELEMENT_ORDER_RGB&&actual_mirrors==1&&actual_swap==1&&actual_invert==1);
    assert(mirror_calls==1&&swap_calls==1&&invert_calls==1);
    assert(uvm_display_set_brightness(42)==ESP_OK&&brightness_calls==1&&last_brightness==42);
    const uint8_t pixels[6]={0,0xF8,0xE0,0x07,0x1F,0};
    assert(sender_tasks==1&&stage_capacity==320*240*2+32*2);
    /* A flush queues the band and returns before anything is sent. */
    assert(uvm_display_flush(0,0,2,0,pixels,6)==ESP_OK);
    assert(draw_calls==0&&queued_count==1&&uvm_display_busy()==1);
    send_next();
    const uint8_t expected[6]={0xF8,0,0x07,0xE0,0,0x1F};
    assert(draw_calls==1&&draw_x1==0&&draw_y1==0&&draw_x2==3&&draw_y2==1&&memcmp(drawn,expected,6)==0);
    assert(uvm_display_busy()==0&&owner_notifications==1);
    /* Bands of one frame follow each other on word boundaries in the stage, which restarts once the sender caught up. */
    assert(uvm_display_flush(0,0,2,0,pixels,6)==ESP_OK&&uvm_display_flush(0,1,2,1,pixels,6)==ESP_OK);
    assert(queued[0].offset==0&&queued[1].offset==8&&stage_used==14);
    send_next();assert(memcmp(drawn,expected,6)==0);send_next();assert(memcmp(drawn,expected,6)==0);
    assert(uvm_display_flush(0,0,2,0,pixels,6)==ESP_OK&&queued[0].offset==0);
    send_next();
    /* Areas adding up to more than the panel wait for the sender instead of overwriting the stage. */
    static uint8_t band[320*32*2];
    for(unsigned i=0;i<7;i++) assert(uvm_display_flush(0,i*32,319,i*32+31,band,sizeof(band))==ESP_OK);
    assert(queued_count==7&&stage_used==7*sizeof(band)&&draw_calls==4);
    assert(uvm_display_flush(0,0,319,31,band,sizeof(band))==ESP_OK);
    assert(draw_calls==11&&queued_count==1&&queued[0].offset==0&&stage_used==sizeof(band));
    send_next();
    /* A timed-out transfer stops the sender and fails the next flush. */
    transfer_timeouts=1;
    assert(uvm_display_flush(0,0,2,0,pixels,6)==ESP_OK&&uvm_display_flush(0,1,2,1,pixels,6)==ESP_OK);
    send_next();send_next();
    assert(draw_calls==13&&uvm_display_busy()==0);
    assert(uvm_display_flush(0,0,2,0,pixels,6)==ESP_ERR_TIMEOUT&&queued_count==0);
    unsigned old_closes=backlight_closes;
    uvm_display_close();clean();assert(backlight_closes==old_closes+1);
    assert(uvm_display_set_brightness(50)==ESP_ERR_NOT_SUPPORTED&&brightness_calls==1);
    assert(open_display(0,0,0,0)==ESP_ERR_INVALID_ARG);clean();
    assert(open_display(45,0,0,0)==ESP_ERR_INVALID_ARG);clean();
    assert(open_display(90,4,0,0)==ESP_ERR_INVALID_ARG);clean();
    assert(open_display(90,0,2,0)==ESP_ERR_INVALID_ARG);clean();
    assert(open_display(90,0,0,2)==ESP_ERR_INVALID_ARG);clean();
    assert(open_display(-1,0,0,0)==ESP_ERR_INVALID_ARG);clean();
    mirror_calls=swap_calls=invert_calls=0;
    assert(open_display(90,0,1,0)==ESP_OK);
    assert(actual_color==LCD_RGB_ELEMENT_ORDER_BGR&&actual_mirrors==0&&actual_swap==1&&actual_invert==0);
    /* Reopening clears the failure; closing sends queued bands before deleting the panel. */
    assert(uvm_display_flush(0,0,2,0,pixels,6)==ESP_OK&&queued_count==1);
    assert(invert_calls==1);uvm_display_close();clean();
    assert(draw_calls==14&&sender_tasks==1);
    return 0;
}
`, displayImplementation);
});

test('an internal panel shorter than a draw strip sizes all bands to its actual height', options, () => {
	const config = '#define UVM_DISPLAY_ST7789\n#define CONFIG_SPIRAM 0\n#define UVM_DISPLAY_STAGE_ROWS 16\n';
	check('display-short-', 'uvm_platform.c', config + selectedHeader('st7789') + displayStubs, String.raw`
int main(void) {
    static uint8_t strip[128*16*2];
    assert(uvm_display_open(0,2,128,16,12,11,13,10,46,-1,20000000,0,90,1,0,1)==ESP_OK);
    assert(transfer_capacity==sizeof(strip)&&stage_capacity==sizeof(strip)+64);
    assert(uvm_display_flush(0,0,127,15,strip,sizeof(strip))==ESP_OK);
    uvm_display_close();
    assert(draw_calls==1&&!live_allocs&&!live_sems);
    /* A malformed plan must never leave less than one drawable strip. */
    assert(uvm_display_open(0,2,128,32,12,11,13,10,46,-1,20000000,0,90,1,0,1)==ESP_ERR_INVALID_ARG);
    assert(!live_allocs&&!live_sems&&!live_bus&&!live_panel);
    return 0;
}
`, displayImplementation);
});

for (const rows of [32, 64, 240]) {
	test(`internal display stage queues ${rows} rows and drains before reuse`, options, () => {
		const config = `#define UVM_DISPLAY_ILI9341\n#define CONFIG_SPIRAM 0\n#define UVM_DISPLAY_STAGE_ROWS ${rows}\n#define UVM_STARTUP_BUFFER_BYTES 8192\n`;
		check('display-internal-', 'uvm_platform.c', config + selectedHeader('ili9341') + displayStubs, String.raw`
static int open_display(void) {
    return uvm_display_open(1,2,320,240,12,11,13,10,46,-1,20000000,0,90,1,0,1);
}
int main(void) {
    static uint8_t strip[320*32*2] = {1,2};
    assert(open_display()==ESP_OK);
    assert(transfer_capacity==sizeof(strip)&&stage_capacity==320*UVM_DISPLAY_STAGE_ROWS*2+64);
    const unsigned count = UVM_DISPLAY_STAGE_ROWS/32;
    for(unsigned i=0;i<count;i++) assert(uvm_display_flush(0,i*32,319,i*32+31,strip,sizeof(strip))==ESP_OK);
    assert(draw_calls==0&&queued_count==count&&stage_used==count*sizeof(strip));
    strip[0]=3;
    assert(uvm_display_flush(0,0,319,31,strip,sizeof(strip))==ESP_OK);
    assert(draw_calls==count&&queued_count==1&&queued[0].offset==0&&stage_used==sizeof(strip));
    assert(drawn[0]==2&&drawn[1]==1);
    uvm_display_close();
    assert(!queued_count&&!live_allocs&&!live_sems&&drawn[1]==3);

    /* No heap queries during a flush, or at all for a one-strip plan. */
    assert(heap_checks==(count>1));
    if(count>1) {
        const size_t preferred=320*UVM_DISPLAY_STAGE_ROWS*2+64;
        const size_t strips=preferred+sizeof(strip);
        heap_info.largest_free_block=strips-1;
        assert(open_display()==ESP_OK&&stage_capacity==sizeof(strip)+64);
        uvm_display_close();
        heap_info.largest_free_block=strips;
        heap_info.total_free_bytes=strips+UVM_STARTUP_BUFFER_BYTES-1;
        assert(open_display()==ESP_OK&&stage_capacity==sizeof(strip)+64);
        uvm_display_close();
        heap_info.total_free_bytes++;
        assert(open_display()==ESP_OK&&stage_capacity==preferred);
        uvm_display_close();
        assert(heap_checks==4);
    }

    /* One free strip is sufficient even when the preferred allocation fails. */
    max_stage_bytes=sizeof(strip)+64;
    assert(open_display()==ESP_OK&&stage_capacity==max_stage_bytes);
    assert(uvm_display_flush(0,0,319,31,strip,sizeof(strip))==ESP_OK);
    uvm_display_close();
    max_stage_bytes--;
    assert(open_display()==ESP_ERR_NO_MEM);
    assert(!live_allocs&&!live_sems&&!live_bus&&!live_panel&&!stage_pixels&&!stage_capacity);
    return 0;
}
`, displayImplementation);
	});
}

for (const [driver, name] of [[0, 'ST7789'], [1, 'ILI9341']]) {
	test(`${name}-only firmware rejects uncompiled drivers without allocating or changing the live display`, options, () => {
		check('display-selection-', 'uvm_platform.c', `#define UVM_DISPLAY_${name}\n#define SELECTED_DRIVER ${driver}\n` + selectedHeader(name.toLowerCase()) + displayStubs, String.raw`
static int open_driver(unsigned driver) {
    return uvm_display_open(driver,2,320,240,12,11,13,10,46,-1,20000000,0,90,0,0,0);
}
int main(void) {
    unsigned excluded=1-SELECTED_DRIVER;
    assert(open_driver(excluded)==ESP_ERR_NOT_SUPPORTED);
    assert(!live_allocs&&!live_sems&&!live_bus&&!live_io&&!live_panel&&!steps&&!resets&&!backlight_closes);
    assert(open_driver(SELECTED_DRIVER)==ESP_OK);
    assert(live_allocs==2&&live_sems==1&&live_bus==1&&live_io==1&&live_panel==1);
    unsigned old_steps=steps,old_setup=setup_stage,old_resets=resets,old_closes=backlight_closes;
    assert(open_driver(excluded)==ESP_ERR_NOT_SUPPORTED);
    assert(live_allocs==2&&live_sems==1&&live_bus==1&&live_io==1&&live_panel==1);
    assert(steps==old_steps&&setup_stage==old_setup&&resets==old_resets&&backlight_closes==old_closes);
    assert(panel_width==320&&panel_height==240);
    uvm_display_close();
    assert(!live_allocs&&!live_sems&&!live_bus&&!live_io&&!live_panel);
    return 0;
}
`, displayImplementation);
	});
}
