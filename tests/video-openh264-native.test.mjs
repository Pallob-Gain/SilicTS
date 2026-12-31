// SilicTS OpenH264 integration. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { findClang } from '../tools/aot.mjs';

const root = resolve(import.meta.dirname, '..');

test('OpenH264 budgets reference memory, handles padded planes and drains before releasing pictures', t => {
	const out = join(root, 'out');
	mkdirSync(out, {recursive: true});
	const dir = mkdtempSync(join(out, 'openh264-worker-'));
	t.after(() => rmSync(dir, {recursive: true, force: true}));
	writeFileSync(join(dir, 'esp_heap_caps.h'), `
#define MALLOC_CAP_SPIRAM 1
#define MALLOC_CAP_8BIT 2
static size_t available, largest;
size_t heap_caps_get_free_size(unsigned) {return available;}
size_t heap_caps_get_largest_free_block(unsigned) {return largest;}
`);
	writeFileSync(join(dir, 'codec_api.h'), `
enum { VIDEO_BITSTREAM_AVC, ERROR_CON_DISABLE, cmResultSuccess=0, dsErrorFree=0,
       dsFramePending=1, dsOutOfMemory=2, videoFormatI420=3, DECODER_OPTION_END_OF_STREAM };
using DECODING_STATE = int;
struct SDecodingParam {struct {int eVideoBsType;} sVideoProperty; int eEcActiveIdc;};
struct SBufferInfo {
    int iBufferStatus;
    struct {struct {int iWidth,iHeight,iStride[2],iFormat;} sSystemBuffer;} UsrData;
};
static int live, uninit, pending, errorCode, decoded;
struct ISVCDecoder {
    int Initialize(SDecodingParam *) {return 0;}
    void Uninitialize() {uninit++;}
    int DecodeFrameNoDelay(uint8_t *packet,int,unsigned char **planes,SBufferInfo *info) {
        if(errorCode) return errorCode;
        ++decoded;
        pending++;
        if (packet[4] == 0x41) return FlushFrame(planes, info);
        return dsFramePending;
    }
    int SetOption(int, int*) {return 0;}
    int FlushFrame(unsigned char **planes,SBufferInfo *info) {
        if(!pending) return dsErrorFree;
        pending--;
        static uint8_t y[]={16,16,16,16,0,0,235,235,235,235,0,0,
                             16,16,16,16,0,0,235,235,235,235,0,0};
        static uint8_t uv[]={128,128,0,128,128,0};
        planes[0]=y; planes[1]=planes[2]=uv;
        info->UsrData.sSystemBuffer={4,4,{6,3},videoFormatI420};
        info->iBufferStatus=1;
        return dsErrorFree;
    }
};
ISVCDecoder instance;
int WelsCreateDecoder(ISVCDecoder **d) {*d=&instance;live++;return 0;}
void WelsDestroyDecoder(ISVCDecoder*) {live--;pending=0;}
`);
	writeFileSync(join(dir, 'test.cpp'), `
#include <assert.h>
#include "uvm_openh264.cpp"
int main() {
    largest=available=8*1024*1024;
    assert(uvm_openh264_fits(40,23,6,true));
    assert(!uvm_openh264_fits(40,23,18,true));
    assert(!uvm_openh264_fits(41,23,1,true));
    largest=1024;
    assert(!uvm_openh264_fits(40,23,1,false));
    uint16_t pixels[16]={};
    uint8_t packet[]={0,0,0,1,0x65};
    const char *error=nullptr;
    for(int i=0;i<2;i++) assert(uvm_openh264_decode(packet,sizeof packet,pixels,4,4,&error)==0);
    assert(live==1 && !error && pending==2);
    packet[4]=0x41;
    assert(!uvm_h264_advance(packet,sizeof packet,4,4));
    assert(live==1 && !uninit && decoded==3 && pending==2 && !pixels[4]);
    assert(uvm_openh264_decode(packet,sizeof packet,pixels,4,4,&error)==1);
    assert(live==1 && !uninit && decoded==4 && pending==2 && pixels[4]==65535);
    packet[4]=0x65;
    for(int i=0;i<2;i++){
        assert(uvm_openh264_decode(nullptr,0,pixels,4,4,&error)==1);
        assert(!error && live==1);
        for(int j=0;j<16;j++) assert(pixels[j]==((j/4)%2?65535:0));
    }
    assert(uvm_openh264_decode(nullptr,0,pixels,4,4,&error)==0);
    assert(!error && !live && uninit==1);
    errorCode=dsOutOfMemory;
    assert(uvm_openh264_decode(packet,sizeof packet,pixels,4,4,&error)==-1);
    assert(error && strstr(error,"ENOMEM") && !live && uninit==2);
    errorCode=4;
    assert(uvm_openh264_decode(packet,sizeof packet,pixels,4,4,&error)==-1);
    assert(error && strstr(error,"status 0x4, 5 bytes") && !live && uninit==3);
    errorCode=0;
    assert(uvm_openh264_decode(packet,sizeof packet,pixels,4,4,&error)==0);
    uvm_h264_close();
    uvm_h264_close();
    assert(!live && uninit==4);
    assert(!uvm_h264_advance(packet,sizeof packet,4,4));
    assert(live==1 && pending==1);
    errorCode=dsOutOfMemory;
    assert(strstr(uvm_h264_advance(packet,sizeof packet,4,4), "ENOMEM"));
    assert(!live && uninit==5);
    assert(uvm_h264_advance(nullptr,0,4,4));
}
`);
	const opts = {encoding: 'utf8', windowsHide: true, timeout: 20000};
	const exe = join(dir, process.platform === 'win32' ? 'test.exe' : 'test');
	const build = spawnSync(findClang(), ['-std=c++17', '-fno-exceptions', '-fno-rtti',
		'-I', dir, '-I', join(root, 'platforms/esp32s3/main'), join(dir, 'test.cpp'), '-o', exe], opts);
	assert.equal(build.status, 0, build.error?.message ?? build.stderr);
	const run = spawnSync(exe, [], opts);
	assert.equal(run.status, 0, run.error?.message ?? run.stderr);
});
