// SilicTS simulator display outline. MIT licensed.
use gtk::{cairo, glib};
use serde::Deserialize;
use std::{fs, io::Read, path::Path};
use uvm_lvgl::{Point, Rect};

#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize)]
#[serde(tag = "edge", rename_all = "lowercase", deny_unknown_fields)]
pub(crate) enum Edge {
    #[default]
    Rect,
    Rounded,
    Fillet {
        #[serde(rename = "cornerRadius")]
        radius: f64,
    },
}

// Read just the optional host metadata. Serde skips the source tables.
// A standalone UVM, an older map or a stale map must still run normally.
pub(crate) fn load(package: &Path) -> Option<Edge> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Map {
        format: String,
        package_sha256: String,
        simulator: Edge,
    }

    fn bounded(path: &Path, limit: usize) -> Option<Vec<u8>> {
        let info = fs::symlink_metadata(path).ok()?;
        if !info.is_file() || info.len() > limit as u64 {
            return None;
        }
        let mut bytes = Vec::with_capacity(info.len() as usize);
        fs::File::open(path)
            .ok()?
            .take(limit as u64 + 1)
            .read_to_end(&mut bytes)
            .ok()?;
        (bytes.len() <= limit).then_some(bytes)
    }

    let map: Map = serde_json::from_slice(&bounded(
        &package.with_added_extension("map.json"),
        16 * 1024 * 1024,
    )?)
    .ok()?;
    if map.format != "silicts-source-map-v1"
        || matches!(map.simulator, Edge::Fillet { radius } if !(radius > 0.0 && radius <= 2048.0))
    {
        return None;
    }
    let bytes = bounded(package, uvm_runtime::MAX_PACKAGE_BYTES)?;
    let digest = glib::compute_checksum_for_data(glib::ChecksumType::Sha256, &bytes)?;
    (digest.as_str() == map.package_sha256).then_some(map.simulator)
}

/// One rounded rectangle in GTK coordinates governs painting and input.
/// A circle is the special case of a centered square with maximum radius.
#[derive(Clone, Copy)]
pub(crate) struct Outline {
    bounds: Rect,
    radius: f64,
}

impl Edge {
    pub(crate) fn outline(self, panel: Rect, scale: f64) -> Outline {
        let side = panel.width().min(panel.height());
        let (bounds, radius) = match self {
            Self::Rect => (panel, 0.0),
            Self::Rounded => (
                Rect::from_center_size(panel.center(), Point::new(side, side)),
                side * 0.5,
            ),
            Self::Fillet { radius } => (panel, (radius * scale).min(side * 0.5)),
        };
        Outline { bounds, radius }
    }
}

impl Outline {
    pub(crate) fn contains(self, p: Point) -> bool {
        if !self.bounds.contains(p) {
            return false;
        }
        let center = self.bounds.center();
        let dx = ((p.x - center.x).abs() - (self.bounds.width() * 0.5 - self.radius)).max(0.0);
        let dy = ((p.y - center.y).abs() - (self.bounds.height() * 0.5 - self.radius)).max(0.0);
        dx * dx + dy * dy <= self.radius * self.radius
    }

    pub(crate) fn overlaps(self, rect: Rect) -> bool {
        if !rect.is_positive()
            || rect.max.x <= self.bounds.min.x
            || rect.min.x >= self.bounds.max.x
            || rect.max.y <= self.bounds.min.y
            || rect.min.y >= self.bounds.max.y
        {
            return false;
        }
        let center = self.bounds.center();
        self.contains(Point::new(
            center.x.clamp(rect.min.x, rect.max.x),
            center.y.clamp(rect.min.y, rect.max.y),
        ))
    }

    // A positive outset grows the bezel without covering display pixels.
    pub(crate) fn path(self, context: &cairo::Context, outset: f64) {
        let b = self.bounds;
        let r = self.radius;
        if r + outset == 0.0 {
            context.rectangle(b.min.x, b.min.y, b.width(), b.height());
            return;
        }
        let q = std::f64::consts::FRAC_PI_2;
        context.new_sub_path();
        context.arc(b.max.x - r, b.min.y + r, r + outset, -q, 0.0);
        context.arc(b.max.x - r, b.max.y - r, r + outset, 0.0, q);
        context.arc(b.min.x + r, b.max.y - r, r + outset, q, 2.0 * q);
        context.arc(b.min.x + r, b.min.y + r, r + outset, 2.0 * q, 3.0 * q);
        context.close_path();
    }
}
