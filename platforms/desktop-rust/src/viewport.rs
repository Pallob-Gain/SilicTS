// SilicTS display presentation geometry. Project license not yet selected.
use uvm_lvgl::{Point, Rect};

const MARGIN: f64 = 24.0;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Zoom {
    #[default]
    Native,
    Double,
    Quadruple,
    Fit,
}

impl Zoom {
    pub fn from_id(id: &str) -> Self {
        match id {
            "2" => Self::Double,
            "4" => Self::Quadruple,
            "fit" => Self::Fit,
            _ => Self::Native,
        }
    }

    fn pixels(self) -> Option<f64> {
        match self {
            Self::Native => Some(1.0),
            Self::Double => Some(2.0),
            Self::Quadruple => Some(4.0),
            Self::Fit => None,
        }
    }

    /// Canvas minimum in GTK coordinates. Scrollbars preserve the requested
    /// pixel scale; Fit alone is allowed to shrink to the available pane.
    pub fn canvas_size(self, width: u32, height: u32, device_scale: f64) -> [i32; 2] {
        let Some(pixels) = self.pixels() else {
            return [1, 1];
        };
        let scale = pixels / valid_device_scale(device_scale);
        [width, height].map(|size| (f64::from(size) * scale + 2.0 * MARGIN).ceil() as i32)
    }

    pub fn layout(self, viewport: [f64; 2], width: u32, height: u32, device_scale: f64) -> Layout {
        let device_scale = valid_device_scale(device_scale);
        let scale = self.pixels().map_or_else(
            || {
                ((viewport[0] - 2.0 * MARGIN).max(1.0) / f64::from(width))
                    .min((viewport[1] - 2.0 * MARGIN).max(1.0) / f64::from(height))
            },
            |pixels| pixels / device_scale,
        );
        let size = Point::new(f64::from(width) * scale, f64::from(height) * scale);
        // Align the panel to device pixels, even when GTK uses fractional DPI.
        let align = |available: f64, size: f64| {
            ((available - size) * 0.5 * device_scale).floor() / device_scale
        };
        Layout {
            panel: Rect::from_min_size(
                Point::new(align(viewport[0], size.x), align(viewport[1], size.y)),
                size,
            ),
            scale,
        }
    }
}

pub fn valid_device_scale(scale: f64) -> f64 {
    if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    }
}

pub struct Layout {
    pub panel: Rect,
    pub scale: f64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_pixels_survive_window_resize_and_hidpi() {
        for dpi in [1.0, 1.25, 1.5, 2.0, 3.0] {
            for viewport in [[801.0, 481.0], [1100.0, 800.0]] {
                for (zoom, factor) in [(Zoom::Native, 1.0), (Zoom::Double, 2.0)] {
                    let layout = zoom.layout(viewport, 320, 240, dpi);
                    assert!((layout.panel.width() * dpi - 320.0 * factor).abs() < 1e-9);
                    assert!((layout.panel.height() * dpi - 240.0 * factor).abs() < 1e-9);
                    assert!((layout.panel.min.x * dpi).fract().abs() < 1e-9);
                    assert!((layout.panel.min.y * dpi).fract().abs() < 1e-9);
                }
            }
        }
    }

    #[test]
    fn large_native_displays_request_scroll_space_while_fit_preserves_aspect() {
        assert_eq!(Zoom::Native.canvas_size(1024, 600, 1.0), [1072, 648]);
        assert_eq!(Zoom::Native.canvas_size(1024, 600, 2.0), [560, 348]);
        assert_eq!(Zoom::Fit.canvas_size(1024, 600, 1.0), [1, 1]);
        let fit = Zoom::Fit.layout([500.0, 300.0], 1024, 600, 1.0);
        assert!(fit.panel.min.x >= MARGIN - 1.0 && fit.panel.min.y >= MARGIN - 1.0);
        assert!(fit.panel.max.x <= 500.0 - MARGIN && fit.panel.max.y <= 300.0 - MARGIN);
        assert!((fit.panel.width() / fit.panel.height() - 1024.0 / 600.0).abs() < 1e-9);
    }
}
