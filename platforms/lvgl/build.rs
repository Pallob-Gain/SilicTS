// uVM LVGL native build. Project license not yet selected.
use std::{
    env, fs,
    path::{Path, PathBuf},
};

fn sources(path: &Path, files: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(path).expect("LVGL source directory").flatten() {
        let path = entry.path();
        if path.is_dir() {
            sources(&path, files);
        } else if path.extension().is_some_and(|ext| ext == "c") {
            files.push(path);
        }
    }
}

// Same deterministic overlay as prepare_tiny_ttf.py (firmware builds).
fn tiny_ttf_overlay(source: &Path, output: &Path) -> PathBuf {
    fs::create_dir_all(output).expect("TinyTTF overlay directory");
    let vendor = source.join("src/libs/tiny_ttf");
    let header = fs::read_to_string(vendor.join("stb_truetype_htcw.h")).expect("TinyTTF header");
    assert_eq!(
        header.matches("lookupList = lookupListOffset;").count(),
        2,
        "Unexpected pinned TinyTTF GPOS implementation"
    );
    let header = header.replace(
        "lookupList = lookupListOffset;",
        "lookupList = info->gpos + lookupListOffset;",
    );
    let mut code = fs::read_to_string(vendor.join("lv_tiny_ttf.c")).expect("TinyTTF source");
    for name in ["../../lvgl.h", "../../core/lv_global.h", "stb_rect_pack.h"] {
        let path = vendor
            .join(name)
            .canonicalize()
            .unwrap()
            .display()
            .to_string()
            .replace('\\', "/");
        let path = path.strip_prefix("//?/").unwrap_or(&path);
        code = code.replace(&format!("\"{name}\""), &format!("\"{path}\""));
    }
    let old = "    if(unicode_letter < 0x20 ||";
    assert_eq!(
        code.matches(old).count(),
        1,
        "Unexpected pinned TinyTTF glyph callback"
    );
    code=code.replace(old,&format!("    if(unicode_letter > 0x10ffff || unicode_letter_next > 0x10ffff) return false;\n{old}"));
    let old = "(uint16_t)floor(";
    assert_eq!(
        code.matches(old).count(),
        4,
        "Unexpected pinned TinyTTF glyph advances"
    );
    code = code.replace(old, "uvm_ttf_advance(");
    let helper = "static uint16_t uvm_ttf_advance(float value) {\n    if(!(value > 0.0f)) return 0;\n    if(value >= 65535.0f) return 65535;\n    return (uint16_t)floorf(value);\n}\n";
    code = code.replacen(
        "static bool ttf_get_glyph_dsc_cb(",
        &format!("{helper}static bool ttf_get_glyph_dsc_cb("),
        1,
    );
    let old = "            tiny_ttf_glyph_cache_create_cb(&search_key, dsc);";
    assert_eq!(
        code.matches(old).count(),
        1,
        "Unexpected pinned TinyTTF uncached glyph path"
    );
    code = code.replace(
        old,
        "            if(!tiny_ttf_glyph_cache_create_cb(&search_key, dsc)) return false;",
    );
    // The successful descriptor helper already resolved this exact codepoint.
    let old = "            uint32_t g1 = stbtt_FindGlyphIndex(&dsc->info, (int)unicode_letter);\n            if(!tiny_ttf_glyph_cache_create_cb(&search_key, dsc)) return false;";
    assert_eq!(
        code.matches(old).count(),
        1,
        "Unexpected pinned TinyTTF repeated glyph lookup"
    );
    code = code.replace(old, "            if(!tiny_ttf_glyph_cache_create_cb(&search_key, dsc)) return false;\n            uint32_t g1 = search_key.glyph_dsc.gid.index;");
    let define = "#ifndef UVM_TTF_CACHE_BYTES\n#define UVM_TTF_CACHE_BYTES 8192\n#endif\n#if UVM_TTF_CACHE_BYTES < 0 || UVM_TTF_CACHE_BYTES > 65536\n#error Invalid TinyTTF bitmap cache budget\n#endif\n";
    let optimization = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").unwrap())
        .join("native/tiny_ttf_optimization.h")
        .canonicalize()
        .unwrap()
        .display()
        .to_string()
        .replace('\\', "/");
    let optimization = optimization.strip_prefix("//?/").unwrap_or(&optimization);
    code = format!("#include \"{optimization}\"\n{define}{code}");
    code=code.replace("typedef struct lv_tiny_ttf_cache_data_t {","typedef struct lv_tiny_ttf_cache_data_t {\n#if UVM_TTF_CACHE_BYTES > 0\n    lv_cache_slot_size_t slot;\n#endif");
    let start=code.find("static const void * ttf_get_glyph_bitmap_cb(lv_font_glyph_dsc_t * g_dsc, lv_draw_buf_t * draw_buf)\n{").unwrap();
    let end = start
        + code[start..]
            .find("static lv_font_t * lv_tiny_ttf_create(const char * path")
            .unwrap();
    let include = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").unwrap())
        .join("native/tiny_ttf_cache.inc")
        .canonicalize()
        .unwrap()
        .display()
        .to_string()
        .replace('\\', "/");
    let include = include.strip_prefix("//?/").unwrap_or(&include);
    code = format!(
        "{}#if UVM_TTF_CACHE_BYTES > 0\n#include \"{include}\"\n#else\n{}#endif\n\n{}",
        &code[..start],
        &code[start..end],
        &code[end..]
    );
    code=code.replace("lv_cache_acquire_or_create(dsc->glyph_cache, &search_key, (void *)dsc);","dsc->glyph_cache ? lv_cache_acquire_or_create(dsc->glyph_cache, &search_key, (void *)dsc) : NULL;");
    code = code.replace(
        "lv_cache_destroy(ttf->glyph_cache, NULL);",
        "if(ttf->glyph_cache) lv_cache_destroy(ttf->glyph_cache, NULL);",
    );
    code = code.replace(
        "lv_cache_destroy(ttf->draw_data_cache, NULL);",
        "if(ttf->draw_data_cache) lv_cache_destroy(ttf->draw_data_cache, NULL);",
    );
    fs::write(output.join("stb_truetype_htcw.h"), header).unwrap();
    let result = output.join("lv_tiny_ttf.c");
    fs::write(&result, code).unwrap();
    result
}

fn main() {
    let root = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").unwrap());
    let source = env::var_os("UVM_LVGL_SOURCE")
        .map(PathBuf::from)
        .unwrap_or_else(|| root.join("../../.cache/vendor/lvgl"));
    println!("cargo:rerun-if-env-changed=UVM_LVGL_SOURCE");
    if !source.join("src/lvgl.h").exists() && !source.join("lvgl.h").exists() {
        panic!("Pinned LVGL dependency missing. Run: python platforms/lvgl/setup.py");
    }
    println!(
        "cargo:rustc-env=UVM_LVGL_SOURCE={}",
        source.canonicalize().unwrap().display()
    );
    println!("cargo:rerun-if-changed=native");
    if env::var_os("CARGO_FEATURE_EXTERNAL_NATIVE").is_some() {
        return;
    }
    let mut files = Vec::new();
    sources(&source.join("src"), &mut files);
    files.retain(|path| path.file_name().is_none_or(|name| name != "lv_tiny_ttf.c"));
    files.push(tiny_ttf_overlay(
        &source,
        &PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("tiny_ttf"),
    ));
    files.sort();
    println!("cargo:rerun-if-env-changed=UVM_TTF_CACHE_BYTES");
    let cache_bytes = env::var("UVM_TTF_CACHE_BYTES").unwrap_or_else(|_| "8192".into());
    assert!(
        cache_bytes.parse::<u32>().is_ok_and(|n| n <= 65536),
        "Invalid TinyTTF bitmap cache budget"
    );
    let mut build = cc::Build::new();
    build.define("UVM_TTF_CACHE_BYTES", Some(cache_bytes.as_str()));
    // Test-only: compile firmware's LVGL omissions (no grid layout, no L8,
    // AL88 or I1 blending) so the pixel tests show the simulator never uses them.
    println!("cargo:rerun-if-env-changed=UVM_LVGL_OMIT_UNUSED_DRAW");
    let omit_unused_draw = env::var("UVM_LVGL_OMIT_UNUSED_DRAW").is_ok_and(|value| value == "1");
    if omit_unused_draw {
        build.define("UVM_LVGL_OMIT_UNUSED_DRAW", None);
    }
    build
        .files(files)
        .file(root.join("native/uvm_lvgl.c"))
        .include(&source)
        .include(root.join("native"))
        .define("LV_CONF_INCLUDE_SIMPLE", None)
        .define("LV_KCONFIG_IGNORE", None)
        .warnings(false)
        .flag_if_supported("-std=c11")
        .flag_if_supported("/std:c11")
        .compile("uvm_lvgl");
    let mut vector = cc::Build::new();
    vector
        .cpp(true)
        .warnings(false)
        .include(&source)
        .include(root.join("native"))
        .define("LV_CONF_INCLUDE_SIMPLE", None)
        .define("LV_KCONFIG_IGNORE", None)
        .define("TVG_STATIC", None)
        .flag_if_supported("-std=c++14");
    if omit_unused_draw {
        vector.define("UVM_LVGL_OMIT_UNUSED_DRAW", None);
    }
    let policy = root.join("native/thorvg_config.h");
    if vector.get_compiler().is_like_msvc() {
        vector.flag(format!("/FI{}", policy.display()));
    } else {
        vector.flag("-include").flag(policy.display().to_string());
    }
    for entry in fs::read_dir(source.join("src/libs/thorvg"))
        .unwrap()
        .flatten()
    {
        let path = entry.path();
        if path.extension().is_some_and(|ext| ext == "cpp") {
            vector.file(path);
        }
    }
    vector.compile("uvm_canvas_vector");
    if env::var("CARGO_CFG_TARGET_FAMILY").as_deref() == Ok("unix") {
        println!("cargo:rustc-link-lib=m");
    }
}
