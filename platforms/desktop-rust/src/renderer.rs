// uVM GTK presentation of the shared LVGL renderer. Project license not yet selected.
// GTK owns the window and blits pixels; application widgets are drawn exclusively by LVGL.
use gtk::cairo;
use serde_json::Value;
pub use uvm_lvgl::{DEFAULT_CACHE_BYTES, InputEvent, MAX_CACHE_BYTES, Point, Rect};

pub struct Renderer {
    scene: uvm_lvgl::Renderer,
    surface: Option<cairo::ImageSurface>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn brightness_dims_only_application_viewport_and_keeps_input() {
        let mut renderer = Renderer::new(&json!({"type":"asset-index","assets":[]})).unwrap();
        renderer.sync(&json!({"widgets":[
            {"id":0,"parent":null,"kind":"View","text":"","style":"{\"backgroundColor\":\"#ffffff\"}"},
            {"id":1,"parent":0,"kind":"Button","text":"","style":"{\"width\":8,\"height\":8}","clickable":true}
        ]})).unwrap();
        let mut samples = Vec::new();
        for brightness in [100.0, 50.0, 0.0] {
            let mut target = cairo::ImageSurface::create(cairo::Format::ARgb32, 40, 20).unwrap();
            let context = cairo::Context::new(&target).unwrap();
            context.set_source_rgb(1.0, 0.0, 0.0);
            context.paint().unwrap();
            renderer
                .paint(&context, [40.0, 20.0], 20, 20, true, brightness, |_| {
                    panic!("no assets")
                })
                .unwrap();
            assert_eq!(
                renderer.hit_test(14.0, 4.0),
                Some(1),
                "A dark display must remain interactive"
            );
            drop(context);
            let pixels = target.data().unwrap();
            let at = |x: usize, y: usize| {
                u32::from_ne_bytes(
                    pixels[(y * 40 + x) * 4..(y * 40 + x + 1) * 4]
                        .try_into()
                        .unwrap(),
                )
            };
            assert_eq!(
                at(0, 10),
                0xffff0000,
                "Workspace outside display must not dim"
            );
            samples.push(at(25, 15) & 0xffffff);
        }
        assert_eq!(samples[0], 0xffffff);
        assert!((0x7e7e7e..=0x818181).contains(&samples[1]));
        assert_eq!(samples[2], 0);
    }
}
impl std::ops::Deref for Renderer {
    type Target = uvm_lvgl::Renderer;
    fn deref(&self) -> &Self::Target {
        &self.scene
    }
}
impl std::ops::DerefMut for Renderer {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.scene
    }
}
impl Renderer {
    pub fn new(assets: &Value) -> Result<Self, String> {
        Self::with_cache_budget(assets, DEFAULT_CACHE_BYTES)
    }
    pub fn with_cache_budget(assets: &Value, bytes: usize) -> Result<Self, String> {
        Ok(Self {
            scene: uvm_lvgl::Renderer::with_cache_budget(assets, bytes)?,
            surface: None,
        })
    }
    pub fn clear(&mut self) {
        self.scene.clear();
        self.surface = None;
    }
    pub fn paint(
        &mut self,
        context: &cairo::Context,
        viewport: [f64; 2],
        width: u32,
        height: u32,
        enabled: bool,
        brightness: f64,
        load: impl FnMut(usize) -> Result<Vec<u8>, String>,
    ) -> Result<(), String> {
        if !(1..=4096).contains(&width) || !(1..=4096).contains(&height) {
            return Err("Invalid logical display dimensions".into());
        }
        if self
            .surface
            .as_ref()
            .is_none_or(|s| s.width() != width as i32 || s.height() != height as i32)
        {
            self.surface = Some(
                cairo::ImageSurface::create(cairo::Format::ARgb32, width as i32, height as i32)
                    .map_err(|e| e.to_string())?,
            );
        }
        let surface = self.surface.as_mut().unwrap();
        let stride = surface.stride() as usize;
        let (x1, y1, x2, y2) = context.clip_extents().map_err(|e| e.to_string())?;
        {
            let mut pixels = surface.data().map_err(|e| e.to_string())?;
            self.scene.render_viewport(
                viewport,
                width,
                height,
                enabled,
                Rect::from_min_max(Point::new(x1, y1), Point::new(x2, y2)),
                load,
                |area, source| {
                    let row_bytes = area.width() * 4;
                    if area.x2 >= width
                        || area.y2 >= height
                        || source.len() != row_bytes * area.height()
                    {
                        return Err("Invalid LVGL framebuffer flush".into());
                    }
                    for row in 0..area.height() {
                        let target = (area.y1 as usize + row) * stride + area.x1 as usize * 4;
                        pixels[target..target + row_bytes]
                            .copy_from_slice(&source[row * row_bytes..(row + 1) * row_bytes]);
                    }
                    Ok(())
                },
            )?;
        }
        surface.mark_dirty();
        let scale = self.scene.scale;
        let x = (viewport[0] - f64::from(width) * scale) * 0.5;
        let y = (viewport[1] - f64::from(height) * scale) * 0.5;
        context.save().map_err(|e| e.to_string())?;
        let result = (|| {
            context.translate(x, y);
            context.scale(scale, scale);
            context.set_source_surface(&*surface, 0.0, 0.0)?;
            context.source().set_filter(cairo::Filter::Nearest);
            context.paint()?;
            // Model the panel backlight only inside the application viewport.
            // Inspector controls and the surrounding workspace remain readable.
            let brightness = if brightness.is_finite() {
                brightness.clamp(0.0, 100.0)
            } else {
                100.0
            };
            if brightness < 100.0 {
                context.set_source_rgba(0.0, 0.0, 0.0, 1.0 - brightness / 100.0);
                context.rectangle(0.0, 0.0, f64::from(width), f64::from(height));
                context.fill()?;
            }
            Ok(())
        })();
        let restored = context.restore();
        result
            .and(restored)
            .map_err(|e| format!("Cannot present LVGL frame: {e}"))
    }
}
