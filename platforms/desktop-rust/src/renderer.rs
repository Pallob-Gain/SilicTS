// uVM GTK presentation of the shared LVGL renderer. Project license not yet selected.
// GTK owns the window and blits pixels; application widgets are drawn exclusively by LVGL.
use gtk::cairo;
use serde_json::Value;
pub use uvm_lvgl::{DEFAULT_CACHE_BYTES, MAX_CACHE_BYTES, Point, Rect};

pub struct Renderer {
    scene: uvm_lvgl::Renderer,
    surface: Option<cairo::ImageSurface>,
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
            context.paint()
        })();
        let restored = context.restore();
        result
            .and(restored)
            .map_err(|e| format!("Cannot present LVGL frame: {e}"))
    }
}
