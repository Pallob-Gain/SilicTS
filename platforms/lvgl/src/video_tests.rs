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
