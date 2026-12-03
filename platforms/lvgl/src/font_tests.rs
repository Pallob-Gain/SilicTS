// SilicTS packaged-font renderer regressions. Project license not yet selected.
use super::*;
use serde_json::json;
use std::{cell::Cell, rc::Rc};

static REGULAR: &[u8] = include_bytes!(concat!(env!("UVM_LVGL_SOURCE"), "/fonts/DejaVuSans.ttf"));
static BOLD: &[u8] = include_bytes!(concat!(
    env!("UVM_LVGL_SOURCE"),
    "/fonts/Montserrat-Bold.ttf"
));
struct Owner {
    bytes: &'static [u8],
    dropped: Rc<Cell<usize>>,
}
impl AsRef<[u8]> for Owner {
    fn as_ref(&self) -> &[u8] {
        self.bytes
    }
}
impl Drop for Owner {
    fn drop(&mut self) {
        self.dropped.set(self.dropped.get() + 1);
    }
}
fn install(renderer: &mut Renderer, dropped: &Rc<Cell<usize>>) {
    // Exact pinned immutable legacy fonts, already used by the native renderer.
    unsafe {
        renderer
            .install_fonts(
                vec![
                    Box::new(Owner {
                        bytes: REGULAR,
                        dropped: dropped.clone(),
                    }),
                    Box::new(Owner {
                        bytes: BOLD,
                        dropped: dropped.clone(),
                    }),
                ],
                vec![
                    FontFamily { normal: 0, bold: 1 },
                    FontFamily { normal: 1, bold: 1 },
                ],
                0,
            )
            .unwrap()
    };
}
fn snapshot(family: usize, explicit: Option<usize>) -> Value {
    let mut child = json!({"id":1,"parent":0,"kind":"Text","text":"AV To 42 café", "style":r#"{"fontSize":24,"width":220,"height":40}"#});
    if let Some(id) = explicit {
        child["fontFamily"] = json!(id);
    }
    json!({"fonts":[{"id":0,"byteLength":REGULAR.len()},{"id":1,"byteLength":BOLD.len()}],
        "fontFamilies":[{"normal":0,"bold":1},{"normal":1,"bold":1}],"defaultFontFamily":0,
        "widgets":[{"id":0,"parent":null,"kind":"View","text":"","style":"{}","fontFamily":family},child]})
}
fn frame(renderer: &mut Renderer) -> Vec<u8> {
    let mut bytes = Vec::new();
    renderer
        .render(
            240,
            80,
            true,
            |_| unreachable!(),
            |_, data| {
                bytes.extend_from_slice(data);
                Ok(())
            },
        )
        .unwrap();
    bytes
}
#[test]
fn packaged_font_inheritance_override_and_immutable_owner_lifetime() {
    let dropped = Rc::new(Cell::new(0));
    let mut renderer = Renderer::new(&json!({"type":"asset-index","assets":[]})).unwrap();
    install(&mut renderer, &dropped);
    renderer.sync(&snapshot(1, None)).unwrap();
    assert_eq!(renderer.nodes[1].font_family, 1);
    let inherited = frame(&mut renderer);
    renderer.sync(&snapshot(0, Some(1))).unwrap();
    assert_eq!(frame(&mut renderer), inherited);
    renderer.sync(&snapshot(0, None)).unwrap();
    assert_ne!(frame(&mut renderer), inherited);
    assert_eq!(dropped.get(), 0);
    renderer.clear();
    assert_eq!(
        dropped.get(),
        0,
        "clear destroys native glyphs but retains mapped font ownership"
    );
    install(&mut renderer, &dropped);
    assert_eq!(
        dropped.get(),
        2,
        "replacement destroys old native objects before unmapping fonts"
    );
    renderer.sync(&snapshot(0, None)).unwrap();
    frame(&mut renderer);
    drop(renderer);
    assert_eq!(dropped.get(), 4);
}
#[test]
fn packaged_font_metadata_and_size_rejected_before_native_use() {
    let mut renderer = Renderer::new(&json!({"type":"asset-index","assets":[]})).unwrap();
    install(&mut renderer, &Rc::new(Cell::new(0)));
    let mut value = snapshot(0, Some(2));
    assert!(renderer.sync(&value).unwrap_err().contains("font family"));
    value = snapshot(0, None);
    value["widgets"][1]["fontFamily"] = json!(1u64 << 32);
    assert!(renderer.sync(&value).unwrap_err().contains("font family"));
    value = snapshot(0, None);
    value["fonts"] = json!("bad table");
    assert!(renderer.sync(&value).is_err());
    value["fonts"] = json!([]);
    assert!(renderer.sync(&value).is_err());
    value = snapshot(0, None);
    value["fonts"][0]["byteLength"] = json!(12);
    assert!(renderer.sync(&value).unwrap_err().contains("descriptors"));
    value = snapshot(0, None);
    value["widgets"][1]["style"] = json!(r#"{"fontSize":257}"#);
    assert!(renderer.sync(&value).unwrap_err().contains("Font size"));
    value = snapshot(0, None);
    value["widgets"][1]["text"] = json!("AV \u{10ffff}");
    renderer.sync(&value).unwrap();
    frame(&mut renderer);
}
#[cfg(feature = "profiling")]
#[test]
fn text_benchmark_executes_cold_and_warm_native_frames_without_changing_scene() {
    let mut renderer = Renderer::new(&json!({"type":"asset-index","assets":[]})).unwrap();
    install(&mut renderer, &Rc::new(Cell::new(0)));
    renderer.sync(&snapshot(0, None)).unwrap();
    let before = frame(&mut renderer);
    let result = renderer.benchmark_text(2).unwrap();
    assert_eq!(result.flushed_bytes, 320 * 240 * 2 * 5);
    assert!(result.cold_us > 0 && result.redraw_us > 0 && result.update_us > 0);
    assert_eq!(frame(&mut renderer), before);
    assert!(renderer.benchmark_text(0).is_err());
}

#[test]
fn packaged_font_cache_pixels_and_oversized_glyph_fallback() {
    let mut renderer = Renderer::new(&json!({"type":"asset-index","assets":[]})).unwrap();
    install(&mut renderer, &Rc::new(Cell::new(0)));
    let mut pixels = Vec::new();
    for size in [8, 12, 16, 24, 48, 128, 256] {
        for family in 0..2 {
            let mut scene = snapshot(family, None);
            scene["widgets"][1]["style"] =
                json!(format!(r#"{{"fontSize":{size},"width":240,"height":80}}"#));
            for text in [
                "AV 0123456789 The quick brown fox",
                "WMi !@#$%^&*()[]{} \u{10ffff}",
                "éàê café",
            ] {
                scene["widgets"][1]["text"] = json!(text);
                renderer.sync(&scene).unwrap();
                let first = frame(&mut renderer);
                assert_eq!(
                    frame(&mut renderer),
                    first,
                    "Warm glyphs differ at size {size}"
                );
                pixels.extend(first);
            }
        }
    }
    // CI can compare the exact native framebuffer across uncached, cached and
    // forced-oversized cache budgets without production-only test hooks.
    if let Some(path) = std::env::var_os("UVM_FONT_PIXEL_BASELINE") {
        std::fs::write(path, &pixels).unwrap();
    }
    if let Some(path) = std::env::var_os("UVM_FONT_PIXEL_VERIFY") {
        assert_eq!(
            std::fs::read(path).unwrap(),
            pixels,
            "Cache changes rendered pixels"
        );
    }
}
