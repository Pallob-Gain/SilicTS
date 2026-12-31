// SilicTS RGB565 frame ownership and viewport regression. No license selected.
use super::*;
use std::cell::Cell;
struct Frame {
    pixels: Vec<u8>,
    drops: Rc<Cell<usize>>,
}
impl AsRef<[u8]> for Frame {
    fn as_ref(&self) -> &[u8] {
        &self.pixels
    }
}
impl Drop for Frame {
    fn drop(&mut self) {
        self.drops.set(self.drops.get() + 1)
    }
}
#[test]
fn video_retains_rgb565_owner_replaces_without_conversion_and_survives_resize() {
    let drops = Rc::new(Cell::new(0));
    let mut renderer =
        Renderer::new(&serde_json::json!({"type":"asset-index","assets":[]})).unwrap();
    renderer.set_pixel_format(PixelFormat::Rgb565);
    renderer.sync(&serde_json::json!({"widgets":[
 {"id":0,"parent":null,"kind":"View","text":"","style":"{\"width\":32,\"height\":16}","clickable":false},
 {"id":1,"parent":0,"kind":"Video","text":"","style":"{\"width\":32,\"height\":16}","config":{"width":32,"height":16},"value":null,"enabled":true,"clickable":false}
 ]})).unwrap();
    renderer.update(32, 16, true).unwrap();
    for (index, color) in [0xf800u16, 0x001fu16].into_iter().enumerate() {
        let pixels = color.to_le_bytes().repeat(32 * 16);
        unsafe {
            renderer
                .set_video_frame(
                    1,
                    32,
                    16,
                    Box::new(Frame {
                        pixels,
                        drops: drops.clone(),
                    }),
                )
                .unwrap();
        }
        assert_eq!(drops.get(), index);
        let mut observed = Vec::new();
        renderer
            .present(
                |_| panic!("no asset"),
                |_, bytes| {
                    observed.extend_from_slice(bytes);
                    Ok(())
                },
            )
            .unwrap();
        assert!(observed
            .chunks_exact(2)
            .any(|p| u16::from_le_bytes([p[0], p[1]]) == color));
    }
    renderer.update(64, 32, true).unwrap();
    let mut observed = Vec::new();
    renderer
        .present(
            |_| panic!("no asset"),
            |_, bytes| {
                observed.extend_from_slice(bytes);
                Ok(())
            },
        )
        .unwrap();
    assert!(
        observed
            .chunks_exact(2)
            .any(|p| u16::from_le_bytes([p[0], p[1]]) == 0x001f),
        "bytes={} colors={:?}",
        observed.len(),
        observed
            .chunks_exact(2)
            .map(|p| u16::from_le_bytes([p[0], p[1]]))
            .collect::<std::collections::BTreeSet<_>>()
    );
    assert_eq!(drops.get(), 1);
    renderer.clear();
    assert_eq!(drops.get(), 2);
}

#[test]
fn video_frame_replacement_keeps_overlay_controls_visible_and_interactive() {
    let mut renderer =
        Renderer::new(&serde_json::json!({"type":"asset-index","assets":[]})).unwrap();
    renderer.set_pixel_format(PixelFormat::Rgb565);
    let scene = serde_json::json!({"widgets":[
        {"id":0,"parent":null,"kind":"View","text":"","style":r#"{"width":160,"height":96}"#},
        {"id":1,"parent":0,"kind":"Video","text":"","style":r#"{"width":160,"height":96,"justifyContent":"flex-end"}"#,
         "config":{"width":160,"height":96},"value":null,"enabled":true,"clickable":false},
        {"id":2,"parent":1,"kind":"View","text":"","style":r#"{"width":160,"height":96,"flexDirection":"row","alignItems":"flex-end"}"#},
        {"id":3,"parent":2,"kind":"Button","style":r##"{"width":64,"height":32,"backgroundColor":"#00ff00"}"##,
         "text":"Play","clickable":true,"enabled":true},
        {"id":4,"parent":2,"kind":"Slider","text":"","style":r#"{"width":96,"height":32}"#,
         "variant":"bar","value":25,"clickable":true,"enabled":true}
    ]});
    renderer.sync(&scene).unwrap();
    renderer.update(160, 96, true).unwrap();
    let mut panel = vec![0u16; 160 * 96];
    for color in [0xf800u16, 0x001fu16] {
        let pixels = color.to_le_bytes().repeat(160 * 96);
        unsafe {
            renderer
                .set_video_frame(1, 160, 96, Box::new(pixels))
                .unwrap();
        }
        renderer
            .present(
                |_| panic!("no assets"),
                |area, bytes| {
                    for row in 0..area.height() {
                        let dest = (area.y1 as usize + row) * 160 + area.x1 as usize;
                        for col in 0..area.width() {
                            let offset = (row * area.width() + col) * 2;
                            panel[dest + col] =
                                u16::from_le_bytes([bytes[offset], bytes[offset + 1]]);
                        }
                    }
                    Ok(())
                },
            )
            .unwrap();
        assert_eq!(panel[32 * 160 + 32], color);
        assert_eq!(panel[80 * 160 + 8], 0x07e0);
    }
    assert_eq!(renderer.pointer_down(32.0, 80.0), None);
    assert_eq!(renderer.pointer_up(32.0, 80.0), Some(InputEvent::Click(3)));
    let down = renderer.pointer_down(140.0, 80.0);
    let up = renderer.pointer_up(140.0, 80.0);
    assert!(matches!(down.or(up), Some(InputEvent::Change { widget: 4, .. })));
}

#[test]
fn video_refresh_skips_identical_frames_and_preserves_pending_damage() {
    const W: usize = 96;
    const H: usize = 64;
    let mut renderer =
        Renderer::new(&serde_json::json!({"type":"asset-index","assets":[]})).unwrap();
    renderer.set_pixel_format(PixelFormat::Rgb565);
    let scene = serde_json::json!({"widgets":[
        {"id":0,"parent":null,"kind":"View","text":"","style":r#"{"width":96,"height":64}"#},
        {"id":1,"parent":0,"kind":"Video","text":"","style":r#"{"width":96,"height":64}"#,
         "config":{"width":W,"height":H},"value":null,"enabled":true,"clickable":false}
    ]});
    renderer.sync(&scene).unwrap();
    renderer.update(W as u32, H as u32, true).unwrap();
    let submit = |renderer: &mut Renderer, frame: &[u8]| {
        // Each submission owns a new, immutable buffer, even for equal frames.
        unsafe {
            renderer
                .set_video_frame(1, W as u32, H as u32, Box::new(frame.to_vec()))
                .unwrap();
        }
    };
    let mut panel = vec![0u8; W * H * 2];
    let mut flush = |renderer: &mut Renderer, expected: &[u8]| {
        let mut count = 0;
        renderer
            .present(
                |_| panic!("no assets"),
                |area, bytes| {
                    count += area.width() * area.height();
                    let stride = area.width() * 2;
                    for (row, src) in bytes.chunks_exact(stride).enumerate() {
                        let start = ((area.y1 as usize + row) * W + area.x1 as usize) * 2;
                        panel[start..start + stride].copy_from_slice(src);
                    }
                    Ok(())
                },
            )
            .unwrap();
        assert!(panel.as_slice() == expected, "panel has stale pixels");
        count
    };

    let mut pixels = 0x001fu16.to_le_bytes().repeat(W * H);
    submit(&mut renderer, &pixels);
    assert_eq!(flush(&mut renderer, &pixels), W * H);
    submit(&mut renderer, &pixels);
    assert_eq!(flush(&mut renderer, &pixels), 0);

    let middle = (W * (H / 2) + W / 2) * 2;
    pixels[middle..middle + 2].copy_from_slice(&0x07e0u16.to_le_bytes());
    submit(&mut renderer, &pixels);
    assert!((1..W * H).contains(&flush(&mut renderer, &pixels)));

    // The second submission changes only the opposite corner. Both corners
    // must reach the panel even though the first update was never presented.
    pixels[..2].copy_from_slice(&0xf800u16.to_le_bytes());
    submit(&mut renderer, &pixels);
    pixels[W * H * 2 - 2..].copy_from_slice(&0xffffu16.to_le_bytes());
    submit(&mut renderer, &pixels);
    assert!(flush(&mut renderer, &pixels) > 0);
}
