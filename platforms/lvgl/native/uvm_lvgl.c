/* uVM retained LVGL widgets. Project license not yet selected. */
#include "uvm_lvgl.h"
#include "lvgl.h"
/* Pinned LVGL 9.2.2: refresh one display without lv_refr_now's global animation
 * step, which must finish before the visible image working set is resolved. */
#include "src/core/lv_refr_private.h"
#include <stdlib.h>
#include <string.h>
#include <stdio.h>

#define UVM_MAX_WIDGETS 4096
#define UVM_MAX_FONTS 64
#define UVM_EVENT_COUNT 32
/* Only a text area or calendar can enqueue a string. */
#define UVM_TEXT_EVENTS (LV_USE_TEXTAREA || LV_USE_CALENDAR)
#define UVM_EVENT_BYTES 32768
#include "uvm_canvas2d.inc"
typedef struct {
    lv_obj_t *obj, *child;
#if LV_USE_TEXTAREA || LV_USE_DROPDOWN || LV_USE_CALENDAR
    lv_obj_t *blocker;
#endif
#if LV_USE_IMAGE
    lv_image_dsc_t image;
    int32_t image_fit, image_target_width, image_target_height;
    int image_geometry_dirty;
#endif
    uint32_t kind;
    int32_t parent;
    uvm_lvgl *owner;
    uint32_t id;
    int native_active;
#if LV_USE_KEYBOARD
    int keyboard;
#endif
#if LV_USE_TABVIEW
    int enabled, tab_selection_pending;
#endif
#if LV_USE_CALENDAR
    lv_calendar_date_t date;
    char *options;
#endif
#if LV_USE_CHART
    lv_chart_series_t *series[8];
    uint32_t series_count;
#endif
    /* Shared by chart, tab selection and command-list Canvas. */
    uint32_t point_count;
    /* Canvas kind 17: owned copy of bounded drawing commands (point_count ints). */
    int32_t *commands;
#if UVM_LVGL_USE_CANVAS2D
    canvas2d *canvas;
#endif
} widget_slot;
typedef struct {
    uint32_t id, kind;
    int32_t number;
#if UVM_TEXT_EVENTS
    char *text;
#endif
} input_event;
typedef struct { int32_t size; uint32_t face, fallback_face; lv_font_t *font, *fallback; } font_slot;
struct uvm_lvgl {
    lv_display_t *display;
    uint8_t *draw_buffer;
    uint32_t bpp, count, font_count;
    widget_slot *widgets;
    font_slot fonts[UVM_MAX_FONTS];
    const uvm_lvgl_font_data *font_data;
    size_t font_data_count;
    uvm_lvgl_flush_fn flush;
    void *user;
    lv_indev_t *pointer;
#if LV_USE_KEYBOARD
    lv_obj_t *keyboard, *keyboard_scroll;
    uint32_t width, height;
#endif
    lv_point_t point;
    int pressed, updating, dirty;
    input_event events[UVM_EVENT_COUNT];
    uint32_t event_count;
#if UVM_TEXT_EVENTS
    uint32_t event_bytes;
#endif
};
static int initialized;
static void pointer_read(lv_indev_t *indev, lv_indev_data_t *data) {
    uvm_lvgl *ctx=lv_indev_get_user_data(indev);
    lv_display_set_default(ctx->display);
    data->point=ctx->point;
    data->state=ctx->pressed?LV_INDEV_STATE_PRESSED:LV_INDEV_STATE_RELEASED;
}
static void request_frame(lv_event_t *event) {
    uvm_lvgl *ctx=lv_event_get_user_data(event);
    ctx->dirty=1;
    /* The built-in observer resumes this timer first. Keep refresh explicitly
     * owned by present(), even when a global animation invalidates a display
     * whose host currently has no flush callback installed. */
    lv_timer_t *timer=lv_display_get_refr_timer(ctx->display);
    if(timer) lv_timer_pause(timer);
}
static void clear_events(uvm_lvgl *ctx) {
#if UVM_TEXT_EVENTS
    for(uint32_t i=0;i<ctx->event_count;i++) free(ctx->events[i].text);
    memset(ctx->events,0,sizeof(ctx->events));
    ctx->event_bytes=0;
#endif
    ctx->event_count=0;
}

static void flush_pixels(lv_display_t *display, const lv_area_t *area, uint8_t *pixels) {
    uvm_lvgl *ctx = lv_display_get_user_data(display);
    size_t length = (size_t)(area->x2-area->x1+1) * (size_t)(area->y2-area->y1+1) * ctx->bpp;
    /* The application display has an opaque background. Normalize XRGB padding
     * for hosts (such as Cairo) that consume opaque BGRA8888 pixels. */
    if(ctx->bpp==4) for(size_t i=3;i<length;i+=4) pixels[i]=255;
    ctx->flush(ctx->user, area->x1, area->y1, area->x2, area->y2, pixels, length);
    lv_display_flush_ready(display);
}
static const lv_font_t *font(uvm_lvgl *ctx, int32_t size, uint32_t face, uint32_t fallback) {
    if(size < 1) size=1;
    if(size>256 || face>=ctx->font_data_count || fallback>=ctx->font_data_count) return NULL;
    for(uint32_t i=0;i<ctx->font_count;i++)
        if(ctx->fonts[i].size==size && ctx->fonts[i].face==face && ctx->fonts[i].fallback_face==fallback) return ctx->fonts[i].font;
    if(ctx->font_count == UVM_MAX_FONTS) return NULL;
    font_slot *slot=&ctx->fonts[ctx->font_count];
    slot->font=lv_tiny_ttf_create_data_ex(ctx->font_data[face].data,
        ctx->font_data[face].length,size,LV_FONT_KERNING_NORMAL,0);
    if(!slot->font) return NULL;
    if(face!=fallback) {
        slot->fallback=lv_tiny_ttf_create_data_ex(ctx->font_data[fallback].data,ctx->font_data[fallback].length,size,LV_FONT_KERNING_NORMAL,0);
        if(!slot->fallback) { lv_tiny_ttf_destroy(slot->font); slot->font=NULL; return NULL; }
        slot->font->fallback=slot->fallback;
    }
    /* Keep the symbol fallback for all widgets, including subset fonts. */
    if(slot->fallback) slot->fallback->fallback=LV_FONT_DEFAULT;
    else slot->font->fallback=LV_FONT_DEFAULT;
    slot->size=size; slot->face=face; slot->fallback_face=fallback; ctx->font_count++;
    return slot->font;
}
uvm_lvgl *uvm_lvgl_create(uint32_t width,uint32_t height,uint32_t format,
    uvm_lvgl_flush_fn flush,void *user,const uvm_lvgl_font_data *fonts,size_t font_count,uvm_lvgl_tick_fn tick) {
    if(!width || width>4096 || !height || height>4096 || format>1 || !flush || !fonts || !font_count || font_count>64 || !tick) return NULL;
    if(!initialized) { lv_init(); lv_tick_set_cb(tick); initialized=1; }
    uvm_lvgl *ctx=calloc(1,sizeof(*ctx));
    if(!ctx) return NULL;
#if LV_USE_KEYBOARD
    ctx->width=width; ctx->height=height;
#endif
    ctx->bpp=format?2:4; ctx->flush=flush; ctx->user=user;
    ctx->font_data=fonts; ctx->font_data_count=font_count;
    size_t draw_size=(size_t)width*(height<32?height:32)*ctx->bpp;
    ctx->draw_buffer=malloc(draw_size);
    if(!ctx->draw_buffer) { free(ctx); return NULL; }
    ctx->display=lv_display_create(width,height);
    if(!ctx->display) { free(ctx->widgets); free(ctx->draw_buffer); free(ctx); return NULL; }
    lv_display_set_color_format(ctx->display,format?LV_COLOR_FORMAT_RGB565:LV_COLOR_FORMAT_XRGB8888);
    lv_display_set_buffers(ctx->display,ctx->draw_buffer,NULL,draw_size,LV_DISPLAY_RENDER_MODE_PARTIAL);
    lv_display_set_user_data(ctx->display,ctx);
    lv_display_set_flush_cb(ctx->display,flush_pixels);
    lv_display_add_event_cb(ctx->display,request_frame,LV_EVENT_REFR_REQUEST,ctx);
    lv_timer_pause(lv_display_get_refr_timer(ctx->display));
    ctx->dirty=1;
    lv_obj_t *screen=lv_display_get_screen_active(ctx->display);
    lv_obj_remove_style_all(screen);
    lv_obj_set_style_bg_color(screen,lv_color_hex(0x101820),0);
    lv_obj_set_style_bg_opa(screen,LV_OPA_COVER,0);
    lv_obj_remove_flag(screen,LV_OBJ_FLAG_SCROLLABLE);
    ctx->pointer=lv_indev_create();
    if(!ctx->pointer) { lv_display_delete(ctx->display); free(ctx->draw_buffer); free(ctx); return NULL; }
    lv_indev_set_type(ctx->pointer,LV_INDEV_TYPE_POINTER);
    lv_indev_set_display(ctx->pointer,ctx->display);
    lv_indev_set_user_data(ctx->pointer,ctx);
    lv_indev_set_read_cb(ctx->pointer,pointer_read);
    lv_indev_set_mode(ctx->pointer,LV_INDEV_MODE_EVENT);
    return ctx;
}
void uvm_lvgl_clear_images(uvm_lvgl *ctx) {
#if LV_USE_IMAGE
    for(uint32_t i=0;i<ctx->count;i++) {
        widget_slot *slot=&ctx->widgets[i];
        /* Asset-cache refresh must not invalidate separately owned Video frames. */
        if(slot->kind==3) {
            if(slot->child) lv_image_set_src(slot->child,NULL);
            lv_image_cache_drop(&slot->image);
            memset(&slot->image,0,sizeof(slot->image));
        }
    }
#else
    (void)ctx;
#endif
}
void uvm_lvgl_set_flush(uvm_lvgl *ctx,uvm_lvgl_flush_fn flush,void *user) {
    ctx->flush=flush; ctx->user=user;
}
void uvm_lvgl_clear(uvm_lvgl *ctx) {
    if(!ctx) return;
    lv_display_set_default(ctx->display);
    ctx->updating=1;
    uvm_lvgl_cancel_pointer(ctx);
#if LV_USE_KEYBOARD
    if(ctx->keyboard) { lv_obj_delete(ctx->keyboard); ctx->keyboard=NULL; }
    ctx->keyboard_scroll=NULL;
#endif
    lv_obj_clean(lv_display_get_screen_active(ctx->display));
    for(uint32_t i=0;i<ctx->count;i++) {
#if LV_USE_CALENDAR
        free(ctx->widgets[i].options);
#endif
        free(ctx->widgets[i].commands);
#if LV_USE_IMAGE
        lv_image_cache_drop(&ctx->widgets[i].image);
#endif
#if UVM_LVGL_USE_CANVAS2D
        c2_destroy(ctx->widgets[i].canvas);
#endif
    }
    free(ctx->widgets); ctx->widgets=NULL; ctx->count=0;
    for(uint32_t i=0;i<ctx->font_count;i++) {
        lv_tiny_ttf_destroy(ctx->fonts[i].font);
        if(ctx->fonts[i].fallback) lv_tiny_ttf_destroy(ctx->fonts[i].fallback);
    }
    memset(ctx->fonts,0,sizeof(ctx->fonts)); ctx->font_count=0;
    clear_events(ctx); ctx->updating=0;
}
void uvm_lvgl_destroy(uvm_lvgl *ctx) {
    if(!ctx) return;
    uvm_lvgl_clear(ctx);
    lv_indev_delete(ctx->pointer);
    lv_display_delete(ctx->display);
    for(uint32_t i=0;i<ctx->font_count;i++) {
        lv_tiny_ttf_destroy(ctx->fonts[i].font);
        if(ctx->fonts[i].fallback) lv_tiny_ttf_destroy(ctx->fonts[i].fallback);
    }
    free(ctx->widgets); free(ctx->draw_buffer); free(ctx);
}
int uvm_lvgl_begin(uvm_lvgl *ctx,uint32_t count) {
    if(count>UVM_MAX_WIDGETS) return 0;
    if(count!=ctx->count) {
        uvm_lvgl_clear(ctx);
        if(count) { ctx->widgets=calloc(count,sizeof(widget_slot)); if(!ctx->widgets) return 0; }
    }
    ctx->count=count;
    lv_display_set_default(ctx->display);
    return 1;
}
int uvm_lvgl_ensure_font(uvm_lvgl *ctx,int32_t size,uint32_t face_id,uint32_t fallback) {
    return font(ctx,size,face_id,fallback)!=NULL;
}
int uvm_lvgl_measure(uvm_lvgl *ctx,const char *text,int32_t size,uint32_t face_id,uint32_t fallback,int32_t *width,int32_t *height) {
    const lv_font_t *face=font(ctx,size,face_id,fallback);
    if(!face) return 0;
    lv_point_t result;
    lv_text_get_size(&result,text,face,0,0,LV_COORD_MAX,LV_TEXT_FLAG_EXPAND);
    *width=result.x; *height=result.y; return 1;
}
static void colors(lv_obj_t *obj,uint32_t color,lv_style_selector_t part,int text) {
    if(text) {
        lv_obj_set_style_text_color(obj,lv_color_hex(color&0xffffff),part);
        lv_obj_set_style_text_opa(obj,color>>24,part);
    } else {
        lv_obj_set_style_bg_color(obj,lv_color_hex(color&0xffffff),part);
        lv_obj_set_style_bg_opa(obj,color>>24,part);
    }
}
#include "uvm_lvgl_controls.inc"
int uvm_lvgl_upsert(uvm_lvgl *ctx,const uvm_lvgl_widget *v) {
    lv_display_set_default(ctx->display);
    if(v->id>=ctx->count || v->parent>=(int32_t)v->id || v->kind>18) return 0;
    widget_slot *slot=&ctx->widgets[v->id];
    lv_obj_t *parent=v->parent<0?lv_display_get_screen_active(ctx->display):ctx->widgets[v->parent].obj;
    if(!parent || (slot->obj && (slot->kind!=v->kind || slot->parent!=v->parent))) return 0;
    if(v->kind>=7) return upsert_control(ctx,slot,parent,v);
    /* Reject unsupported kinds before allocating any partial widget. */
#if !LV_USE_BUTTON
    if(v->kind==2) return 0;
#endif
#if !LV_USE_IMAGE
    if(v->kind==3) return 0;
#endif
#if !LV_USE_BAR
    if(v->kind==4) return 0;
#endif
#if !LV_USE_ARC
    if(v->kind==5) return 0;
#endif
#if !LV_USE_SLIDER
    if(v->kind==6) return 0;
#endif
    if(!slot->obj) {
        slot->kind=v->kind; slot->parent=v->parent;
        slot->owner=ctx; slot->id=v->id;
        slot->obj=
#if LV_USE_BUTTON
            v->kind==2?lv_button_create(parent):
#endif
#if LV_USE_BAR
            v->kind==4?lv_bar_create(parent):
#endif
#if LV_USE_ARC
            v->kind==5?lv_arc_create(parent):
#endif
            lv_obj_create(parent);
        if(!slot->obj) return 0;
        lv_obj_remove_style_all(slot->obj);
        lv_obj_remove_flag(slot->obj,LV_OBJ_FLAG_SCROLLABLE);
        if(v->kind==1 || v->kind==2 || v->kind==5) slot->child=lv_label_create(slot->obj);
#if LV_USE_IMAGE
        if(v->kind==3) slot->child=lv_image_create(slot->obj);
#endif
#if LV_USE_SLIDER
        if(v->kind==6) slot->child=lv_slider_create(slot->obj);
#endif
        if(slot->child) { lv_obj_remove_style_all(slot->child); lv_obj_remove_flag(slot->child,LV_OBJ_FLAG_SCROLLABLE); }
#if LV_USE_BAR
        if(v->kind==4) { lv_bar_set_range(slot->obj,0,10000); lv_obj_set_style_anim_duration(slot->obj,0,0); }
#endif
#if LV_USE_SLIDER
        if(v->kind==6) {
            lv_slider_set_range(slot->child,0,10000);
            lv_obj_set_style_anim_duration(slot->child,0,0);
            /* Input is delivered through verified VM commands, never LVGL callbacks. */
            lv_obj_remove_flag(slot->child,LV_OBJ_FLAG_CLICKABLE);
        }
#endif
#if LV_USE_ARC
        if(v->kind==5) {
            lv_arc_set_range(slot->obj,0,10000); lv_arc_set_bg_angles(slot->obj,0,360);
            lv_arc_set_rotation(slot->obj,270); lv_obj_remove_flag(slot->obj,LV_OBJ_FLAG_CLICKABLE);
        }
#endif
#if LV_USE_BUTTON
        if(v->kind==2) lv_obj_add_event_cb(slot->obj,control_event,LV_EVENT_CLICKED,slot);
#endif
#if LV_USE_SLIDER
        if(v->kind==6) lv_obj_add_event_cb(slot->child,control_event,LV_EVENT_VALUE_CHANGED,slot);
#endif
    }
    lv_obj_t *obj=slot->obj;
    set_input(slot,v);
    if(v->hidden) { lv_obj_add_flag(obj,LV_OBJ_FLAG_HIDDEN); return 1; }
    lv_obj_remove_flag(obj,LV_OBJ_FLAG_HIDDEN);
    lv_obj_set_pos(obj,v->x,v->y); lv_obj_set_size(obj,v->width,v->height);
    lv_obj_set_style_pad_all(obj,0,0);
    lv_obj_set_style_border_width(obj,v->border_width,0);
    lv_obj_set_style_border_color(obj,lv_color_hex(v->border&0xffffff),0);
    lv_obj_set_style_border_opa(obj,v->border>>24,0);
    lv_obj_set_style_radius(obj,v->radius,0);
    if(v->kind<4) colors(obj,v->background,0,0);
#if LV_USE_BAR
    if(v->kind==4) {
        colors(obj,v->background,LV_PART_MAIN,0); colors(obj,v->foreground,LV_PART_INDICATOR,0);
        lv_obj_set_style_radius(obj,LV_RADIUS_CIRCLE,LV_PART_MAIN|LV_STATE_DEFAULT);
        lv_obj_set_style_radius(obj,LV_RADIUS_CIRCLE,LV_PART_INDICATOR|LV_STATE_DEFAULT);
        lv_bar_set_value(obj,v->value,LV_ANIM_OFF);
    }
#endif
#if LV_USE_ARC
    if(v->kind==5) {
        int32_t thickness=(v->width<v->height?v->width:v->height)*85/1000;
        if(thickness<1) thickness=1;
        lv_obj_set_style_arc_width(obj,thickness,LV_PART_MAIN);
        lv_obj_set_style_arc_width(obj,thickness,LV_PART_INDICATOR);
        lv_obj_set_style_arc_color(obj,lv_color_hex(v->background&0xffffff),LV_PART_MAIN);
        lv_obj_set_style_arc_color(obj,lv_color_hex(v->foreground&0xffffff),LV_PART_INDICATOR);
        lv_obj_set_style_arc_opa(obj,v->background>>24,LV_PART_MAIN);
        lv_obj_set_style_arc_opa(obj,v->foreground>>24,LV_PART_INDICATOR);
        lv_obj_set_style_arc_rounded(obj,1,LV_PART_INDICATOR);
        lv_arc_set_value(obj,v->value);
    }
#endif
#if LV_USE_SLIDER
    if(v->kind==6) {
        /* Keep the knob inside the logical hit rectangle, including endpoints. */
        int32_t knob=v->height<v->width?v->height:v->width;
        if(knob>20) knob=20;
        /* LVGL infers the drag axis from the child dimensions, so even
         * a nearly square vertical slider needs a taller than wide track. */
        int vertical=v->height>v->width;
        int32_t length=vertical?v->height:v->width, inset=knob/2;
        if(vertical && inset>0 && length-2*inset<2) inset--;
        int32_t track=length-2*inset;
        if(track<1) track=1;
        int32_t thickness=knob/3;
        if(thickness>=track) thickness=track-vertical;
        if(thickness<1) thickness=1;
        if(vertical) {
            lv_obj_set_pos(slot->child,(v->width-thickness)/2,inset);
            lv_obj_set_size(slot->child,thickness,track);
            /* The thin painted track must accept the full volume hit area. */
            int32_t pad=(v->width-thickness+1)/2;
            lv_obj_set_ext_click_area(slot->child,pad>inset?pad:inset);
        } else {
            lv_obj_set_pos(slot->child,inset,(v->height-thickness)/2);
            lv_obj_set_size(slot->child,track,thickness);
            lv_obj_set_ext_click_area(slot->child,LV_DPX(8));
        }
        colors(slot->child,v->background,LV_PART_MAIN,0);
        colors(slot->child,v->foreground,LV_PART_INDICATOR,0);
        colors(slot->child,v->foreground,LV_PART_KNOB,0);
        lv_obj_set_style_radius(slot->child,LV_RADIUS_CIRCLE,LV_PART_MAIN);
        lv_obj_set_style_radius(slot->child,LV_RADIUS_CIRCLE,LV_PART_INDICATOR);
        lv_obj_set_style_radius(slot->child,LV_RADIUS_CIRCLE,LV_PART_KNOB);
        lv_obj_set_style_pad_all(slot->child,(knob-thickness)/2,LV_PART_KNOB);
        ctx->updating++;
        lv_slider_set_value(slot->child,v->value,LV_ANIM_OFF);
        ctx->updating--;
    }
#endif
    if(v->kind==1 || v->kind==2 || v->kind==5) {
        const lv_font_t *face=font(ctx,v->kind==5?(v->height*24/100>256?256:v->height*24/100):v->font_size,v->font_face,v->font_fallback);
        if(!face) return 0;
        lv_label_set_text(slot->child,v->text?v->text:"");
        lv_obj_set_style_text_font(slot->child,face,0);
        colors(slot->child,v->foreground,0,1);
        lv_label_set_long_mode(slot->child,LV_LABEL_LONG_CLIP);
        lv_obj_set_width(slot->child,LV_SIZE_CONTENT);
        lv_obj_set_height(slot->child,LV_SIZE_CONTENT);
        lv_obj_align(slot->child,v->align==1?LV_ALIGN_LEFT_MID:v->align==2?LV_ALIGN_RIGHT_MID:LV_ALIGN_CENTER,
            v->align==1?v->padding-v->border_width:v->align==2?v->border_width-v->padding:0,0);
    }
#if LV_USE_IMAGE
    if(v->kind==3) {
        if(slot->image_fit!=v->fit || slot->image_target_width!=v->width || slot->image_target_height!=v->height)
            slot->image_geometry_dirty=1;
        slot->image_fit=v->fit;
        slot->image_target_width=v->width;
        slot->image_target_height=v->height;
        return uvm_lvgl_set_image(ctx,v->id,(uint32_t)v->image_width,(uint32_t)v->image_height,v->image_format,v->pixels);
    }
#endif
    return 1;
}
int uvm_lvgl_set_image(uvm_lvgl *ctx,uint32_t id,uint32_t width,uint32_t height,uint32_t format,const uint8_t *pixels) {
#if LV_USE_IMAGE
    if(!ctx || id>=ctx->count) return 0;
    lv_display_set_default(ctx->display);
    widget_slot *slot=&ctx->widgets[id];
    if(slot->kind!=3 || !slot->child) return 0;
    if(!pixels) {
        if(slot->image.data) {
            lv_image_set_src(slot->child,NULL);
            memset(&slot->image,0,sizeof(slot->image));
        }
        return 1;
    }
    if(!width || !height || width>1024 || height>1024 || format>2) return 0;
    /* Panel-format assets draw as compiled; RGB565A8 keeps its alpha plane
     * after the RGB565 plane, at half that plane's stride. */
    static const lv_color_format_t formats[3]={LV_COLOR_FORMAT_ARGB8888,LV_COLOR_FORMAT_RGB565,LV_COLOR_FORMAT_RGB565A8};
    static const uint8_t stride_bytes[3]={4,2,2}, pixel_bytes[3]={4,2,3};
    int changed=slot->image.data!=pixels || slot->image.header.w!=width || slot->image.header.h!=height || slot->image.header.cf!=formats[format];
    if(!changed && !slot->image_geometry_dirty) return 1;
    if(changed) {
        slot->image.header.magic=LV_IMAGE_HEADER_MAGIC;
        slot->image.header.cf=formats[format];
        slot->image.header.w=width; slot->image.header.h=height;
        slot->image.header.stride=width*stride_bytes[format];
        slot->image.data_size=width*height*pixel_bytes[format];
        slot->image.data=pixels;
        lv_image_set_src(slot->child,&slot->image);
        lv_image_set_antialias(slot->child,0);
    }
    int32_t w=slot->image_target_width,h=slot->image_target_height;
    if(slot->image_fit!=2) {
        int64_t sx=(int64_t)w*65536/width, sy=(int64_t)h*65536/height;
        int64_t scale=slot->image_fit==1?(sx>sy?sx:sy):(sx<sy?sx:sy);
        w=(int32_t)(width*scale/65536); h=(int32_t)(height*scale/65536);
    }
    lv_obj_set_size(slot->child,w,h);
    lv_image_set_inner_align(slot->child,LV_IMAGE_ALIGN_STRETCH);
    lv_obj_align(slot->child,LV_ALIGN_CENTER,0,0);
    slot->image_geometry_dirty=0;
    return 1;
#else
    (void)ctx; (void)id; (void)width; (void)height; (void)format; (void)pixels;
    return 0;
#endif
}
static void apply_pending_tabs(uvm_lvgl *ctx) {
#if LV_USE_TABVIEW
    ctx->updating++;
    for(uint32_t i=0;i<ctx->count;i++) {
        widget_slot *slot=&ctx->widgets[i];
        if(slot->kind==15 && slot->obj && slot->tab_selection_pending &&
            slot->point_count<lv_tabview_get_tab_count(slot->obj)) {
            if(lv_tabview_get_tab_active(slot->obj)!=slot->point_count)
                lv_tabview_set_active(slot->obj,slot->point_count,LV_ANIM_OFF);
            slot->tab_selection_pending=0;
        }
    }
    ctx->updating--;
#else
    (void)ctx;
#endif
}
void uvm_lvgl_update_layout(uvm_lvgl *ctx) {
    if(!ctx) return;
    lv_display_set_default(ctx->display);
    apply_pending_tabs(ctx);
    lv_obj_update_layout(lv_display_get_screen_active(ctx->display));
#if LV_USE_KEYBOARD
    if(ctx->keyboard) {
        lv_obj_t *textarea=lv_keyboard_get_textarea(ctx->keyboard);
        if(textarea && !lv_obj_is_visible(textarea)) hide_keyboard(ctx);
    }
#endif
}
void uvm_lvgl_render(uvm_lvgl *ctx) {
    uvm_lvgl_update_layout(ctx);
    lv_obj_invalidate(lv_display_get_screen_active(ctx->display));
    uvm_lvgl_present(ctx);
}

uint32_t uvm_lvgl_prepare(uvm_lvgl *ctx) {
    if(!ctx) return UINT32_MAX;
    uvm_lvgl_update_layout(ctx);
    uint32_t next=lv_timer_handler();
    /* Timer callbacks can belong to a different live display. */
    uvm_lvgl_update_layout(ctx);
    return next;
}
int uvm_lvgl_needs_redraw(uvm_lvgl *ctx) {
    return ctx && ctx->dirty;
}
void uvm_lvgl_present(uvm_lvgl *ctx) {
    if(!ctx || !ctx->dirty) return;
    lv_display_set_default(ctx->display);
    /* Preserve a new invalidation raised during drawing for the next frame. */
    ctx->dirty=0;
    lv_display_refr_timer(lv_display_get_refr_timer(ctx->display));
}

int uvm_lvgl_canvas_apply(uvm_lvgl *ctx,uint32_t id,uint64_t first,const uvm_canvas_command *commands,size_t count,int draw) {
#if UVM_LVGL_USE_CANVAS2D
    if(!ctx||id>=ctx->count||!ctx->widgets[id].canvas||(!commands&&count))return 0;
    canvas2d *c=ctx->widgets[id].canvas;uint64_t before=c->sequence;
    if(!c2_apply(c,first,commands,count,draw))return 0;
    if(draw&&c->sequence!=before)lv_obj_invalidate(ctx->widgets[id].obj);
    return 1;
#else
    (void)ctx;(void)id;(void)first;(void)commands;(void)count;(void)draw;return 0;
#endif
}
uint64_t uvm_lvgl_canvas_sequence(uvm_lvgl *ctx,uint32_t id) {
#if UVM_LVGL_USE_CANVAS2D
    return ctx&&id<ctx->count&&ctx->widgets[id].canvas?ctx->widgets[id].canvas->sequence:0;
#else
    (void)ctx;(void)id;return 0;
#endif
}

/* Resolution-only host changes retain persistent bitmap/path/style ownership. */
int uvm_lvgl_transfer_canvases(uvm_lvgl *source,uvm_lvgl *target) {
#if UVM_LVGL_USE_CANVAS2D
    if(!source||!target||source==target||target->count)return 0;
    int found=0;for(uint32_t i=0;i<source->count;i++)if(source->widgets[i].canvas)found=1;
    if(!found)return 1;
    if(!uvm_lvgl_begin(target,source->count))return 0;
    for(uint32_t i=0;i<source->count;i++) {target->widgets[i].canvas=source->widgets[i].canvas;source->widgets[i].canvas=NULL;}
#else
    (void)source;(void)target;
#endif
    return 1;
}

#if LV_USE_IMAGE
/* Both leases are live until set_video returns. Compare RGB565 directly,
 * without keeping a third copy or trusting a hash. For each band only look
 * outside the dirty span found so far. Motion across the full width ends
 * the search early. At most 16 areas per picture, fewer for matching spans. */
static void video_damage(lv_obj_t *obj,const uint8_t *old,const uint8_t *pixels,int32_t w,int32_t h) {
    lv_area_t bounds, pending={0};
    lv_obj_get_coords(obj,&bounds);
    int32_t rows=h>256?(h+15)/16:16;
    bool active=false;
    for(int32_t y=0;y<h;y+=rows) {
        int32_t end=LV_MIN(y+rows,h),left=w,right=0;
        for(int32_t row=y;row<end && (left || right<w);row++) {
            const uint8_t *a=old+row*w*2,*b=pixels+row*w*2;
            int32_t x=0;
            while(x<left) {
                int32_t next=LV_MIN(x+16,left);
                if(memcmp(a+x*2,b+x*2,(next-x)*2)) {left=x;break;}
                x=next;
            }
            if(left==w)continue;
            x=w;
            while(x>right && x>left) {
                int32_t prev=LV_MAX(LV_MAX(x-16,right),left);
                if(memcmp(a+prev*2,b+prev*2,(x-prev)*2)) {right=x;break;}
                x=prev;
            }
        }
        if(left>=right)continue;
        lv_area_t area={bounds.x1+left,bounds.y1+y,bounds.x1+right-1,bounds.y1+end-1};
        if(active && pending.x1==area.x1 && pending.x2==area.x2 && pending.y2+1==area.y1) {
            pending.y2=area.y2;
        } else {
            if(active)lv_obj_invalidate_area(obj,&pending);
            pending=area;
            active=true;
        }
    }
    if(active)lv_obj_invalidate_area(obj,&pending);
}
#endif

int uvm_lvgl_set_video(uvm_lvgl *ctx,uint32_t id,uint32_t width,uint32_t height,const uint8_t *pixels) {
#if LV_USE_IMAGE
    if(!ctx||id>=ctx->count||!pixels||!width||!height||width>640||height>480||width*height>153600)return 0;
    widget_slot *slot=&ctx->widgets[id];if(slot->kind!=18||!slot->obj)return 0;
    lv_display_set_default(ctx->display);
    lv_image_cache_drop(&slot->image);
    if(slot->image.data && lv_image_get_src(slot->obj)==&slot->image &&
       slot->image.header.w==width && slot->image.header.h==height &&
       lv_obj_get_width(slot->obj)==(int32_t)width && lv_obj_get_height(slot->obj)==(int32_t)height &&
       lv_image_get_scale_x(slot->obj)==LV_SCALE_NONE && lv_image_get_scale_y(slot->obj)==LV_SCALE_NONE) {
        const uint8_t *old=slot->image.data;
        /* The descriptor remains installed. set_src would invalidate the
         * entire image and erase the benefit of the region comparison. */
        slot->image.data=pixels;
        video_damage(slot->obj,old,pixels,(int32_t)width,(int32_t)height);
        return 1;
    }
    memset(&slot->image,0,sizeof(slot->image));
    slot->image.header.magic=LV_IMAGE_HEADER_MAGIC;
    slot->image.header.cf=LV_COLOR_FORMAT_RGB565;
    slot->image.header.w=width;slot->image.header.h=height;slot->image.header.stride=width*2;
    slot->image.data_size=width*height*2;slot->image.data=pixels;
    lv_image_set_src(slot->obj,&slot->image);lv_obj_invalidate(slot->obj);return 1;
#else
    (void)ctx; (void)id; (void)width; (void)height; (void)pixels;
    return 0;
#endif
}
