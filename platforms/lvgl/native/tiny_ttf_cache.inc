/* SilicTS optional byte-bounded TinyTTF bitmap cache, included in the staged
 * TinyTTF translation unit. Project license not yet selected.
 * Metrics remain uncached. Cache allocation failure/oversized glyphs use the
 * original transient raster path; retained glyph ownership is pointer-tagged. */
#include "src/misc/lv_rb_private.h"
_Static_assert(_Alignof(lv_draw_buf_t)>=2 && sizeof(tiny_ttf_cache_data_t)%2==0,"Tagged glyph ownership requires aligned native structures");
static const void *ttf_get_glyph_bitmap_cb(lv_font_glyph_dsc_t *g_dsc,lv_draw_buf_t *unused) {
    LV_UNUSED(unused);
    ttf_font_desc_t *dsc=(ttf_font_desc_t *)g_dsc->resolved_font->dsc;
    tiny_ttf_cache_data_t key={.glyph_index=g_dsc->gid.index,.size=g_dsc->resolved_font->line_height};
    /* Charge every requested native payload: A8 bitmap + alignment, draw header,
     * RB node + entry/data + auxiliary pointer, and three-pointer LRU node.
     * Allocator-private bookkeeping and per-face empty-cache objects are separate. */
    uint32_t stride=lv_draw_buf_width_to_stride(g_dsc->box_w,LV_COLOR_FORMAT_A8);
    uint64_t bytes=(uint64_t)stride*g_dsc->box_h+LV_DRAW_BUF_ALIGN-1+sizeof(lv_draw_buf_t)
        +sizeof(lv_rb_node_t)+lv_cache_entry_get_size(sizeof(key))+4*sizeof(void *);
    lv_cache_entry_t *entry=NULL;
    if(dsc->draw_data_cache && bytes<=UVM_TTF_CACHE_BYTES) {
        key.slot.size=(size_t)bytes;
        entry=lv_cache_acquire_or_create(dsc->draw_data_cache,&key,dsc);
    }
    if(entry) {
        /* Both pointers originate from LVGL allocations aligned for structures. */
        g_dsc->entry=(lv_cache_entry_t *)((uintptr_t)entry|1u);
        tiny_ttf_cache_data_t *data=lv_cache_entry_get_data(entry);
        return data->draw_buf;
    }
    if(!tiny_ttf_draw_data_cache_create_cb(&key,dsc)) {g_dsc->entry=NULL;return NULL;}
    g_dsc->entry=(lv_cache_entry_t *)key.draw_buf;
    return key.draw_buf;
}
static void ttf_release_glyph_cb(const lv_font_t *font,lv_font_glyph_dsc_t *g_dsc) {
    uintptr_t entry=(uintptr_t)g_dsc->entry;
    if(!entry) return;
    ttf_font_desc_t *dsc=(ttf_font_desc_t *)font->dsc;
    if(entry&1u) lv_cache_release(dsc->draw_data_cache,(lv_cache_entry_t *)(entry&~(uintptr_t)1),NULL);
    else lv_draw_buf_destroy_user(font_draw_buf_handlers,(lv_draw_buf_t *)entry);
    g_dsc->entry=NULL;
}
static void lv_tiny_ttf_cache_create(ttf_font_desc_t *dsc) {
    /* No metadata cache allocation; the existing direct descriptor path is used. */
    dsc->cache_size=0;
    dsc->glyph_cache=NULL;
    dsc->draw_data_cache=lv_cache_create(&lv_cache_class_lru_rb_size,sizeof(tiny_ttf_cache_data_t),UVM_TTF_CACHE_BYTES,
        (lv_cache_ops_t){.compare_cb=(lv_cache_compare_cb_t)tiny_ttf_draw_data_cache_compare_cb,
        .create_cb=(lv_cache_create_cb_t)tiny_ttf_draw_data_cache_create_cb,
        .free_cb=(lv_cache_free_cb_t)tiny_ttf_draw_data_cache_free_cb});
    if(dsc->draw_data_cache) lv_cache_set_name(dsc->draw_data_cache,"SILICTS_TTF_BITMAP_BYTES");
}
