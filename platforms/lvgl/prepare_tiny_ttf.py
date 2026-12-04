#!/usr/bin/env python3
# SilicTS deterministic pinned TinyTTF safety overlay. Project license not yet selected.
import pathlib
import sys


def prepare(source, output):
    source = pathlib.Path(source).resolve()
    output = pathlib.Path(output).resolve()
    vendor = source / "src/libs/tiny_ttf"
    header = (vendor / "stb_truetype_htcw.h").read_text(encoding="utf-8")
    old = "lookupList = lookupListOffset;"
    if header.count(old) != 2:
        raise ValueError("Unexpected pinned TinyTTF GPOS implementation")
    header = header.replace(old, "lookupList = info->gpos + lookupListOffset;")
    code = (vendor / "lv_tiny_ttf.c").read_text(encoding="utf-8")
    for name in ("../../lvgl.h", "../../core/lv_global.h", "stb_rect_pack.h"):
        code = code.replace('"' + name + '"', '"' + (vendor / name).resolve().as_posix() + '"')
    old = "    if(unicode_letter < 0x20 ||"
    if code.count(old) != 1:
        raise ValueError("Unexpected pinned TinyTTF glyph callback")
    code = code.replace(old, "    if(unicode_letter > 0x10ffff || unicode_letter_next > 0x10ffff) return false;\n" + old)
    # Keep all float-to-u16 glyph advances defined, including negative kerning.
    old = "(uint16_t)floor("
    if code.count(old) != 4:
        raise ValueError("Unexpected pinned TinyTTF glyph advances")
    code = code.replace(old, "uvm_ttf_advance(")
    helper = "static uint16_t uvm_ttf_advance(float value) {\n    if(!(value > 0.0f)) return 0;\n    if(value >= 65535.0f) return 65535;\n    return (uint16_t)floorf(value);\n}\n"
    code = code.replace("static bool ttf_get_glyph_dsc_cb(", helper + "static bool ttf_get_glyph_dsc_cb(", 1)
    old = "            tiny_ttf_glyph_cache_create_cb(&search_key, dsc);"
    if code.count(old) != 1:
        raise ValueError("Unexpected pinned TinyTTF uncached glyph path")
    code = code.replace(old, "            if(!tiny_ttf_glyph_cache_create_cb(&search_key, dsc)) return false;")
    # The successful descriptor helper already resolved this exact codepoint.
    old = "            uint32_t g1 = stbtt_FindGlyphIndex(&dsc->info, (int)unicode_letter);\n            if(!tiny_ttf_glyph_cache_create_cb(&search_key, dsc)) return false;"
    if code.count(old) != 1:
        raise ValueError("Unexpected pinned TinyTTF repeated glyph lookup")
    code = code.replace(old, "            if(!tiny_ttf_glyph_cache_create_cb(&search_key, dsc)) return false;\n            uint32_t g1 = search_key.glyph_dsc.gid.index;")
    define = "#ifndef UVM_TTF_CACHE_BYTES\n#define UVM_TTF_CACHE_BYTES 8192\n#endif\n#if UVM_TTF_CACHE_BYTES < 0 || UVM_TTF_CACHE_BYTES > 65536\n#error Invalid TinyTTF bitmap cache budget\n#endif\n"
    optimization = (pathlib.Path(__file__).resolve().parent / "native/tiny_ttf_optimization.h").as_posix()
    code = '#include "' + optimization + '"\n' + define + code
    code = code.replace("typedef struct lv_tiny_ttf_cache_data_t {", "typedef struct lv_tiny_ttf_cache_data_t {\n#if UVM_TTF_CACHE_BYTES > 0\n    lv_cache_slot_size_t slot;\n#endif")
    start = code.index("static const void * ttf_get_glyph_bitmap_cb(lv_font_glyph_dsc_t * g_dsc, lv_draw_buf_t * draw_buf)\n{")
    end = code.index("static lv_font_t * lv_tiny_ttf_create(const char * path", start)
    include = (pathlib.Path(__file__).resolve().parent / "native/tiny_ttf_cache.inc").as_posix()
    code = code[:start] + '#if UVM_TTF_CACHE_BYTES > 0\n#include "' + include + '"\n#else\n' + code[start:end] + '#endif\n\n' + code[end:]
    code = code.replace("lv_cache_acquire_or_create(dsc->glyph_cache, &search_key, (void *)dsc);", "dsc->glyph_cache ? lv_cache_acquire_or_create(dsc->glyph_cache, &search_key, (void *)dsc) : NULL;")
    code = code.replace("lv_cache_destroy(ttf->glyph_cache, NULL);", "if(ttf->glyph_cache) lv_cache_destroy(ttf->glyph_cache, NULL);")
    code = code.replace("lv_cache_destroy(ttf->draw_data_cache, NULL);", "if(ttf->draw_data_cache) lv_cache_destroy(ttf->draw_data_cache, NULL);")
    output.mkdir(parents=True, exist_ok=True)
    for name, text in (("stb_truetype_htcw.h", header), ("lv_tiny_ttf.c", code)):
        path = output / name
        if not path.exists() or path.read_text(encoding="utf-8") != text:
            path.write_text(text, encoding="utf-8", newline="\n")
    return output / "lv_tiny_ttf.c"


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit("usage: prepare_tiny_ttf.py SOURCE OUTPUT")
    print(prepare(sys.argv[1], sys.argv[2]))
