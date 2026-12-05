// SilicTS native Canvas ownership failure regression. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { findClang } from '../tools/aot.mjs';
const root = resolve(import.meta.dirname, '..');
let clang, missing; try { clang = findClang(); } catch (error) { missing = error.message; }
test('Canvas consumes submitted paints once and restores temporary targets on native failures', {
  skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 60000,
}, () => {
  assert.ok(clang, missing);
  const output = join(root, 'out'); mkdirSync(output, { recursive: true });
  const directory = mkdtempSync(join(output, 'canvas-native-'));
  try {
    const headers = join(directory, 'src/libs/thorvg'); mkdirSync(headers, { recursive: true });
    writeFileSync(join(headers, 'thorvg_capi.h'), String.raw`
#pragma once
#include <assert.h>
#include <stdint.h>
#include <stdbool.h>
#include <stdlib.h>
#include <string.h>
typedef int Tvg_Result;
enum { TVG_RESULT_SUCCESS, TVG_RESULT_FAILED_ALLOCATION, TVG_RESULT_INSUFFICIENT_CONDITION };
enum { TVG_ENGINE_SW, TVG_MEMPOOL_POLICY_INDIVIDUAL, TVG_COLORSPACE_ARGB8888, TVG_COMPOSITE_METHOD_CLIP_PATH, TVG_FILL_RULE_EVEN_ODD, TVG_FILL_RULE_WINDING, TVG_STROKE_CAP_BUTT, TVG_STROKE_CAP_ROUND, TVG_STROKE_CAP_SQUARE, TVG_STROKE_JOIN_MITER, TVG_STROKE_JOIN_ROUND, TVG_STROKE_JOIN_BEVEL };
typedef struct { float x,y; } Tvg_Point;
typedef int Tvg_Path_Command;
typedef struct {float a,b,c,d,e,f,g,h,i;} Tvg_Matrix;
typedef struct Paint {unsigned dead;struct Paint *child;} Tvg_Paint;
typedef struct {uint32_t *target;Tvg_Paint *owned;} Tvg_Canvas;
static Tvg_Paint *allocations[128];static unsigned allocated,live;
static int fail_push,fail_composite,fail_target,fail_draw;
static Tvg_Paint *tvg_shape_new(void){Tvg_Paint *p=calloc(1,sizeof(*p));assert(p&&allocated<128);allocations[allocated++]=p;live++;return p;}
static Tvg_Result tvg_paint_del(Tvg_Paint *p){assert(p&&!p->dead);p->dead=1;live--;if(p->child)tvg_paint_del(p->child);return 0;}
static Tvg_Paint *tvg_paint_duplicate(Tvg_Paint *p){assert(p&&!p->dead);return tvg_shape_new();}
static Tvg_Canvas *tvg_swcanvas_create(void){return calloc(1,sizeof(Tvg_Canvas));}
static Tvg_Result tvg_canvas_clear(Tvg_Canvas *c,bool release){assert(release);if(c->owned)tvg_paint_del(c->owned);c->owned=NULL;return 0;}
static Tvg_Result tvg_canvas_destroy(Tvg_Canvas *c){tvg_canvas_clear(c,true);free(c);return 0;}
static Tvg_Result tvg_swcanvas_set_target(Tvg_Canvas *c,uint32_t *p,uint32_t stride,uint32_t w,uint32_t h,int format){(void)stride;(void)w;(void)h;(void)format;c->target=p;if(fail_target){fail_target=0;return 1;}return 0;}
/* Pinned ThorVG C API wraps these arguments in unique_ptr. A rejected push
 * either destroys its argument or retains it before update fails; composite
 * destroys a rejected target. The bridge must handle both push failure paths. */
static Tvg_Result tvg_canvas_push(Tvg_Canvas *c,Tvg_Paint *p){assert(!c->owned);int mode=fail_push;fail_push=0;if(mode==1){tvg_paint_del(p);return 1;}c->owned=p;return mode==2?1:0;}
static Tvg_Result tvg_paint_set_composite_method(Tvg_Paint *p,Tvg_Paint *q,int method){(void)method;if(fail_composite){fail_composite=0;tvg_paint_del(q);return 1;}p->child=q;return 0;}
static Tvg_Result tvg_canvas_draw(Tvg_Canvas *c){(void)c;if(fail_draw){fail_draw=0;return 1;}return 0;}
static Tvg_Result tvg_shape_get_path_coords(Tvg_Paint *p,const Tvg_Point **out,uint32_t *n){(void)p;static const Tvg_Point points[]={{0,0},{10,0},{0,10}};*out=points;*n=3;return 0;}
static Tvg_Result tvg_shape_get_path_commands(Tvg_Paint *p,const Tvg_Path_Command **out,uint32_t *n){(void)p;static const Tvg_Path_Command commands[]={0,1,1};*out=commands;*n=3;return 0;}
#define tvg_engine_init(...) 0
#define tvg_engine_term(...) 0
#define tvg_swcanvas_set_mempool(...) 0
#define tvg_shape_move_to(...) 0
#define tvg_shape_line_to(...) 0
#define tvg_shape_close(...) 0
#define tvg_shape_cubic_to(...) 0
#define tvg_shape_append_path(...) 0
#define tvg_shape_set_fill_color(...) 0
#define tvg_shape_set_fill_rule(...) 0
#define tvg_shape_set_stroke_color(...) 0
#define tvg_shape_set_stroke_width(...) 0
#define tvg_shape_set_stroke_cap(...) 0
#define tvg_shape_set_stroke_join(...) 0
#define tvg_shape_set_stroke_miterlimit(...) 0
#define tvg_paint_set_transform(...) 0
#define tvg_paint_get_bounds(...) 0
#define tvg_canvas_sync(...) 0
#define tvg_shape_reset(...) 0
`);
    writeFileSync(join(directory, 'check.c'), String.raw`
#include <stdint.h>
#include <stdio.h>
#include "src/libs/thorvg/thorvg_capi.h"
#define UVM_LVGL_USE_CANVAS2D 1
#define LV_IMAGE_HEADER_MAGIC 1
#define LV_COLOR_FORMAT_ARGB8888 1
typedef struct {struct {uint32_t magic,cf,w,h,stride;} header;uint32_t data_size;const uint8_t *data;} lv_image_dsc_t;
#include "uvm_canvas2d.h"
#include "uvm_canvas2d.inc"
static c2_clip *clip(c2_clip *previous){c2_clip *p=calloc(1,sizeof(*p));p->refs=1;p->depth=previous?previous->depth+1:1;p->path=tvg_shape_new();p->previous=previous;return p;}
int main(void){
 canvas2d *c=c2_create(16,16);assert(c&&live==1);unsigned before=live;
 for(int mode=1;mode<=2;mode++){fail_push=mode;assert(!c2_paint(c,tvg_shape_new(),0,0,1));assert(live==before&&c->canvas->target==c->pixels&&!c->canvas->owned);}
 fail_target=1;assert(!c2_paint(c,tvg_shape_new(),0,0,1));assert(live==before&&c->canvas->target==c->pixels);
 fail_draw=1;assert(!c2_paint(c,tvg_shape_new(),0,0,1));assert(live==before&&c->canvas->target==c->pixels&&!c->canvas->owned);
 c->state.clip=clip(NULL);before=live;fail_composite=1;assert(!c2_paint(c,tvg_shape_new(),0,0,0));assert(live==before);
 c->state.clip=clip(c->state.clip);before=live;fail_composite=1;assert(!c2_paint(c,tvg_shape_new(),0,0,0));assert(live==before);
 c2_destroy(c);assert(live==0&&c2_bitmap_bytes==0&&c2_instances==0);
 for(unsigned i=0;i<allocated;i++){assert(allocations[i]->dead);free(allocations[i]);}
 puts("Canvas paint ownership and mask restoration passed");return 0;
}
`);
    const executable = join(directory, process.platform === 'win32' ? 'check.exe' : 'check');
    const args = ['-std=c11', '-O1', '-Werror=implicit-function-declaration', '-I', directory, '-I', join(root, 'platforms/lvgl/native'), join(directory, 'check.c'), '-o', executable];
    if (process.platform !== 'win32') args.push('-lm');
    for (const [command, argsList] of [[clang, args], [executable, []]]) {
      const result = spawnSync(command, argsList, { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 30000 });
      assert.ifError(result.error); assert.equal(result.status, 0, result.stdout + result.stderr);
    }
  } finally {
    assert.equal(dirname(resolve(directory)), output);
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
