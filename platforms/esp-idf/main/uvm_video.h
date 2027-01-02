/* SilicTS bounded native video worker. Project license not selected. */
#pragma once
#include <stdint.h>
#include <stddef.h>
int uvm_video_prepare(void);
int uvm_video_submit(uint64_t token,uint32_t widget,uint32_t width,uint32_t height,const uint8_t *jpeg,uint32_t length);
#ifdef UVM_VIDEO_H264
int uvm_video_submit_h264(uint64_t token,uint32_t widget,uint32_t width,uint32_t height,const uint8_t *data,uint32_t length);
int uvm_video_advance_h264(uint64_t token,uint32_t widget,uint32_t width,uint32_t height,const uint8_t *data,uint32_t length);
#endif
/* 0 pending, 1 decoded, 2 skipped, buffered or closed, 3 decoded during drain (resubmit EOS), -1 failed. Decoded slot is leased until release(). */
int uvm_video_take(uint64_t *token,uint32_t *widget,uint32_t *width,uint32_t *height,const uint8_t **pixels,uint32_t *slot,char *error,size_t capacity);
void uvm_video_release(uint32_t slot);
void uvm_video_cancel(uint64_t token);
int uvm_video_shutdown(void);
int uvm_video_ready(void);
