/* SilicTS bounded MPEG Layer III / ADTS framing. Project license not selected.
 * This parser never reads beyond available bytes and never allocates from an
 * untrusted frame length. Compressed frame decode belongs to selected native
 * libraries, not the bytecode runtime. */
#pragma once
#include <stddef.h>
#include <stdint.h>
#define UVM_AUDIO_FRAME_MAX 8192u
#define UVM_AUDIO_ID3_MAX (1024u*1024u)
/* 0 needs more header bytes, 1 frame, 2 skip metadata, 3 skip sync byte,
 * -1 unsupported or invalid bounded metadata. */
static int uvm_audio_frame_header(unsigned format,const uint8_t *p,size_t available,size_t *size) {
    *size=0;
    if(available<3)return 0;
    if(p[0]=='I'&&p[1]=='D'&&p[2]=='3'){
        if(available<10)return 0;
        if(p[3]==0xff || p[4]==0xff || (p[6]|p[7]|p[8]|p[9])&0x80)return -1;
        size_t n=((size_t)p[6]<<21)|((size_t)p[7]<<14)|((size_t)p[8]<<7)|p[9];
        if(n>UVM_AUDIO_ID3_MAX-20)return -1;
        *size=n+10+((p[3]==4&&(p[5]&0x10))?10:0);return 2;
    }
    if(p[0]=='T'&&p[1]=='A'&&p[2]=='G'){*size=128;return 2;}
    if(format==1){
        if(available<4)return 0;
        unsigned version=(p[1]>>3)&3,layer=(p[1]>>1)&3,br=p[2]>>4,sr=(p[2]>>2)&3;
        if(p[0]!=255 || (p[1]&0xe0)!=0xe0 || version==1 || layer!=1 || !br || br==15 || sr==3){*size=1;return 3;}
        static const uint16_t rates[3]={44100,48000,32000};
        static const uint16_t high[16]={0,32,40,48,56,64,80,96,112,128,160,192,224,256,320,0};
        static const uint16_t low[16]={0,8,16,24,32,40,48,56,64,80,96,112,128,144,160,0};
        unsigned rate=rates[sr]>>(version==3?0:version==2?1:2);
        *size=((version==3?144000u:72000u)*(version==3?high[br]:low[br]))/rate+((p[2]>>1)&1);
        return *size>=4&&*size<=UVM_AUDIO_FRAME_MAX?1:-1;
    }
    if(format==2){
        if(available<7)return 0;
        if(p[0]!=255 || (p[1]&0xf6)!=0xf0){*size=1;return 3;}
        unsigned profile=p[2]>>6,rate=(p[2]>>2)&15,channels=((p[2]&1)<<2)|(p[3]>>6);
        /* AAC-LC ADTS, mono/stereo, one raw-data block. No implicit resampling,
         * PCE layouts, LATM, HE-AAC or MP4 demuxing in this selected backend. */
        if(profile!=1 || rate>11 || !channels || channels>2 || (p[6]&3))return -1;
        *size=((size_t)(p[3]&3)<<11)|((size_t)p[4]<<3)|(p[5]>>5);
        return *size>=(p[1]&1?7u:9u)&&*size<=UVM_AUDIO_FRAME_MAX?1:-1;
    }
    return -1;
}
