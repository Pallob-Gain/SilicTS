// uVM GTK presentation of the shared LVGL renderer. Project license not yet selected.
// GTK owns the window and blits pixels; application widgets are drawn exclusively by LVGL.
use crate::viewport::{Zoom, valid_device_scale};
use gtk::cairo;
use uvm_lvgl::host_view::{AssetDescriptor, WidgetDescriptor, WidgetState, WidgetValue as RenderValue};
pub use uvm_lvgl::{DEFAULT_CACHE_BYTES, InputEvent, MAX_CACHE_BYTES, Point, Rect};
use uvm_runtime::host_view::{WidgetValue, WidgetView};
use uvm_runtime::protocol::Snapshot;

type CanvasBatch = (usize, u64, Vec<uvm_lvgl::canvas::Command>);

/// The renderer state of one runtime widget view; firmware maps
/// `Runtime::host_widgets` with the same function.
fn widget_state<'a>(widget: WidgetView<'a>, canvas: &'a [CanvasBatch]) -> WidgetState<'a> {
    WidgetState {
        id: widget.id,
        text: widget.text,
        style: widget.style,
        style_revision: widget.style_revision,
        visible: widget.visible,
        enabled: widget.enabled,
        clickable: widget.clickable,
        value: match widget.value {
            WidgetValue::None => RenderValue::None,
            WidgetValue::Bool(value) => RenderValue::Bool(value),
            WidgetValue::Number(value) => RenderValue::Number(value),
            WidgetValue::Text(value) => RenderValue::Text(value),
            WidgetValue::Chart(value) => RenderValue::Chart(value),
            WidgetValue::Canvas(_) => {
                let (_, first_sequence, commands) = canvas
                    .iter()
                    .find(|(id, _, _)| *id == widget.id)
                    .expect("collected Canvas batch");
                RenderValue::Canvas(uvm_lvgl::canvas::View {
                    first_sequence: *first_sequence,
                    commands,
                })
            }
        },
    }
}

pub struct Renderer {
    scene: uvm_lvgl::Renderer,
    /// Runtime scene generation and widget count currently mounted.
    mounted: Option<(u64, usize)>,
    surface: Option<cairo::ImageSurface>,
    pub zoom: Zoom,
    device_scale: f64,
    last_viewport: Option<[f64; 2]>,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Mount typed widgets with compiled UVM37 style records
    /// (docs/spec/package-v37.md): id 1 width, 2 height, 10 backgroundColor.
    fn mount(renderer: &mut Renderer, widgets: &[(&'static str, Option<usize>, &[u8], bool)]) {
        renderer
            .mount_widgets(widgets.iter().enumerate().map(|(id, (kind, parent, style, clickable))| {
                WidgetDescriptor {
                    state: WidgetState {
                        id,
                        text: "",
                        style,
                        style_revision: 0,
                        visible: None,
                        enabled: true,
                        clickable: *clickable,
                        value: RenderValue::None,
                    },
                    parent: *parent,
                    kind,
                    config: None,
                    variant: None,
                    font_family: None,
                    asset: None,
                    fit: None,
                }
            }))
            .unwrap();
    }
    const WHITE: &[u8] = &[1, 10, 0xff, 0xff, 0xff, 0xff];

    #[test]
    fn cairo_preserves_device_pixels_and_one_pixel_features_on_hidpi() {
        let mut renderer = Renderer::new(Vec::new()).unwrap();
        mount(
            &mut renderer,
            &[
                ("View", None, WHITE, false),
                ("View", Some(0), &[3, 1, 1, 0, 2, 30, 0, 10, 0xff, 0, 0, 0xff], false),
            ],
        );
        for dpi in [1.0, 1.25, 1.5, 2.0] {
            renderer.set_device_scale(dpi);
            for (zoom, factor) in [(Zoom::Native, 1), (Zoom::Double, 2), (Zoom::Quadruple, 4)] {
                renderer.zoom = zoom;
                let mut target =
                    cairo::ImageSurface::create(cairo::Format::ARgb32, 400, 300).unwrap();
                let context = cairo::Context::new(&target).unwrap();
                context.scale(dpi, dpi);
                renderer
                    .paint(
                        &context,
                        [400.0 / dpi, 300.0 / dpi],
                        40,
                        30,
                        true,
                        100.0,
                        |_| panic!("no assets"),
                    )
                    .unwrap();
                drop(context);
                let pixels = target.data().unwrap();
                let count = |color| {
                    pixels
                        .chunks_exact(4)
                        .filter(|pixel| u32::from_ne_bytes((*pixel).try_into().unwrap()) == color)
                        .count()
                };
                assert_eq!(
                    count(0xffff0000),
                    30 * factor * factor,
                    "one-pixel stripe at {dpi} DPI / {zoom:?}"
                );
                assert_eq!(
                    count(0xffffffff),
                    39 * 30 * factor * factor,
                    "remaining panel pixels at {dpi} DPI / {zoom:?}"
                );
            }
        }
    }

    #[test]
    fn brightness_dims_only_application_viewport_and_keeps_input() {
        let mut renderer = Renderer::new(Vec::new()).unwrap();
        mount(
            &mut renderer,
            &[("View", None, WHITE, false), ("Button", Some(0), &[2, 1, 8, 0, 2, 8, 0], true)],
        );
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
    pub fn new(assets: Vec<AssetDescriptor>) -> Result<Self, String> {
        Self::with_cache_budget(assets, DEFAULT_CACHE_BYTES)
    }
    pub fn with_cache_budget(assets: Vec<AssetDescriptor>, bytes: usize) -> Result<Self, String> {
        Ok(Self {
            scene: uvm_lvgl::Renderer::with_asset_descriptors(assets, bytes)?,
            mounted: None,
            surface: None,
            zoom: Zoom::Native,
            device_scale: 1.0,
            last_viewport: None,
        })
    }
    pub fn set_device_scale(&mut self, scale: f64) {
        self.device_scale = valid_device_scale(scale);
    }
    pub fn canvas_size(&self, width: u32, height: u32) -> [i32; 2] {
        self.zoom.canvas_size(width, height, self.device_scale)
    }
    pub fn pixel_scale(&self) -> f64 {
        self.scene.scale * self.device_scale
    }
    pub fn clear(&mut self) {
        self.scene.clear();
        self.mounted = None;
        self.surface = None;
    }
    /// Mount a new runtime scene or apply typed updates to the mounted one,
    /// exactly as firmware does: compiled style/configuration records are
    /// decoded at mount and again only for styles whose revision changed.
    pub fn sync(&mut self, snapshot: &Snapshot, scene: u64) -> Result<(), String> {
        let canvas: Vec<CanvasBatch> = snapshot
            .widget_views()
            .filter_map(|widget| match widget.value {
                WidgetValue::Canvas(view) => Some((
                    widget.id,
                    view.first_sequence,
                    view.commands
                        .iter()
                        .map(|command| uvm_lvgl::canvas::Command {
                            opcode: command.opcode,
                            flags: command.flags,
                            args: command.args,
                            color: command.color,
                        })
                        .collect(),
                )),
                _ => None,
            })
            .collect();
        let key = (scene, snapshot.widgets.len());
        if self.mounted != Some(key) {
            self.mounted = None;
            self.scene.mount_widgets(snapshot.widget_views().map(|widget| WidgetDescriptor {
                state: widget_state(widget, &canvas),
                parent: widget.parent,
                kind: widget.kind,
                config: widget.config,
                variant: widget.variant,
                font_family: widget.font_family,
                asset: widget.asset,
                fit: widget.fit,
            }))?;
            self.mounted = Some(key);
        } else {
            self.scene.sync_widget_values(
                snapshot
                    .widget_views()
                    .map(|widget| widget_state(widget, &canvas)),
            )?;
        }
        Ok(())
    }
    /// Apply incremental Canvas commands even when GTK has no paint callback
    /// (for example a minimized window). No framebuffer flush or application
    /// callback occurs here; keep the last bezel/zoom mapping for input.
    pub fn apply_staged_canvas(
        &mut self,
        width: u32,
        height: u32,
        enabled: bool,
    ) -> Result<(), String> {
        if !self.scene.has_pending_canvas() {
            return Ok(());
        }
        let viewport = self
            .last_viewport
            .unwrap_or([f64::from(width), f64::from(height)]);
        let layout = self.zoom.layout(viewport, width, height, self.device_scale);
        self.scene.update_viewport_transformed(
            viewport,
            width,
            height,
            enabled,
            Rect::from_min_size(Point::ZERO, Point::new(viewport[0], viewport[1])),
            layout.panel.min,
            layout.scale,
        )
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
        if viewport.iter().all(|n| n.is_finite() && *n > 0.0) {
            self.last_viewport = Some(viewport);
        }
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
        let layout = self.zoom.layout(viewport, width, height, self.device_scale);
        let stride = surface.stride() as usize;
        let (x1, y1, x2, y2) = context.clip_extents().map_err(|e| e.to_string())?;
        {
            let mut pixels = surface.data().map_err(|e| e.to_string())?;
            self.scene.render_viewport_transformed(
                viewport,
                width,
                height,
                enabled,
                Rect::from_min_max(Point::new(x1, y1), Point::new(x2, y2)),
                layout.panel.min,
                layout.scale,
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
        let scale = layout.scale;
        let x = layout.panel.min.x;
        let y = layout.panel.min.y;
        context.save().map_err(|e| e.to_string())?;
        let result = (|| {
            // Bezel and outline live outside the LVGL framebuffer, so every
            // application pixel remains visible and touch bounds stay exact.
            // Round the outer frame only. The panel and its hit area keep
            // square corners and the exact, pixel-aligned dimensions above.
            let right = x + layout.panel.width();
            let bottom = y + layout.panel.height();
            let quarter = std::f64::consts::FRAC_PI_2;
            context.new_sub_path();
            context.arc(right, y, 7.5, -quarter, 0.0);
            context.arc(right, bottom, 7.5, 0.0, quarter);
            context.arc(x, bottom, 7.5, quarter, 2.0 * quarter);
            context.arc(x, y, 7.5, 2.0 * quarter, 3.0 * quarter);
            context.close_path();
            context.set_source_rgb(0.025, 0.035, 0.05);
            context.fill_preserve()?;
            context.set_line_width(1.0);
            context.set_source_rgb(0.26, 0.32, 0.38);
            context.stroke()?;
            context.translate(x, y);
            context.scale(scale, scale);
            context.rectangle(0.0, 0.0, f64::from(width), f64::from(height));
            context.clip();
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
