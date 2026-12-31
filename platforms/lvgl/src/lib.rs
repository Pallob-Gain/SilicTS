// uVM native retained renderer. Project license not yet selected.
// Application expressions and events execute only in the portable VM.
#[cfg(test)]
mod basic_widget_tests;
pub mod canvas;
// Tests of native controls (and the Canvas and Video controls) run only
// where the renderer decodes control configuration.
#[cfg(all(test, feature = "native-controls"))]
mod control_tests;
mod controls;
#[cfg(test)]
mod font_tests;
mod fonts;
pub mod host_view;
mod native;
#[cfg(all(test, feature = "native-controls"))]
mod video_tests;
#[cfg(all(test, feature = "native-controls"))]
mod incremental_tests;
// Fixture-scene tests name the crate as integration tests would.
#[cfg(test)]
extern crate self as uvm_lvgl;
pub use fonts::FontFamily;
use std::rc::Rc;
#[cfg(feature = "profiling")]
mod profiling;
pub use native::{Area, PixelFormat};
#[cfg(feature = "profiling")]
pub use profiling::{CanvasBenchmark, TextBenchmark};
mod records;
use records::{ControlConfig, ControlValue, StyleProps};
#[cfg(test)]
use serde_json::Value;
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

impl Point {
    pub const ZERO: Self = Self { x: 0.0, y: 0.0 };
    pub fn new(x: f64, y: f64) -> Self {
        Self { x, y }
    }
    fn splat(value: f64) -> Self {
        Self::new(value, value)
    }
}
impl std::ops::Add for Point {
    type Output = Self;
    fn add(self, rhs: Self) -> Self {
        Self::new(self.x + rhs.x, self.y + rhs.y)
    }
}
impl std::ops::Sub for Point {
    type Output = Self;
    fn sub(self, rhs: Self) -> Self {
        Self::new(self.x - rhs.x, self.y - rhs.y)
    }
}
impl std::ops::Mul<f64> for Point {
    type Output = Self;
    fn mul(self, rhs: f64) -> Self {
        Self::new(self.x * rhs, self.y * rhs)
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Rect {
    pub min: Point,
    pub max: Point,
}

impl Rect {
    pub const NOTHING: Self = Self {
        min: Point::ZERO,
        max: Point::ZERO,
    };
    pub fn from_min_size(min: Point, size: Point) -> Self {
        Self {
            min,
            max: min + size,
        }
    }
    pub fn from_center_size(center: Point, size: Point) -> Self {
        Self::from_min_size(center - size * 0.5, size)
    }
    pub fn from_min_max(min: Point, max: Point) -> Self {
        Self { min, max }
    }
    pub fn width(self) -> f64 {
        (self.max.x - self.min.x).max(0.0)
    }
    pub fn height(self) -> f64 {
        (self.max.y - self.min.y).max(0.0)
    }
    pub fn size(self) -> Point {
        Point::new(self.width(), self.height())
    }
    pub fn center(self) -> Point {
        (self.min + self.max) * 0.5
    }
    pub fn contains(self, point: Point) -> bool {
        self.is_positive()
            && point.x >= self.min.x
            && point.x < self.max.x
            && point.y >= self.min.y
            && point.y < self.max.y
    }
    pub fn is_positive(self) -> bool {
        self.max.x > self.min.x && self.max.y > self.min.y
    }
    fn shrink(self, value: f64) -> Self {
        Self::from_min_max(
            self.min + Point::splat(value),
            self.max - Point::splat(value),
        )
    }
    fn intersect(self, rhs: Self) -> Self {
        Self::from_min_max(
            Point::new(self.min.x.max(rhs.min.x), self.min.y.max(rhs.min.y)),
            Point::new(self.max.x.min(rhs.max.x), self.max.y.min(rhs.max.y)),
        )
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Color {
    red: u8,
    green: u8,
    blue: u8,
    alpha: u8,
}

impl Color {
    const fn rgb(red: u8, green: u8, blue: u8) -> Self {
        Self::rgba(red, green, blue, 255)
    }
    const fn rgba(red: u8, green: u8, blue: u8, alpha: u8) -> Self {
        Self {
            red,
            green,
            blue,
            alpha,
        }
    }
    fn argb(self) -> u32 {
        (u32::from(self.alpha) << 24)
            | (u32::from(self.red) << 16)
            | (u32::from(self.green) << 8)
            | u32::from(self.blue)
    }
}

pub const DEFAULT_CACHE_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_CACHE_BYTES: usize = 64 * 1024 * 1024;
const MAX_WIDGETS: usize = 4096;

/// Owner-thread input commands; the renderer never executes application code.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum InputEvent {
    Click(usize),
    Change { widget: usize, value: u8 },
    Native { widget: usize, value: NativeValue },
}

/// The typed value a native control reports.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NativeValue {
    Bool(bool),
    Number(i32),
    Text(String),
}

#[derive(Clone, Copy)]
struct PointerCapture {
    widget: usize,
    slider: bool,
    rect: Rect,
    last_value: Option<u8>,
}

/// Compiled image pixel layout: straight-alpha RGBA8 (converted to LVGL's
/// BGRA8888 on load), or the RGB565 panel format LVGL draws as compiled.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ImageFormat {
    Rgba8,
    Rgb565,
    /// The RGB565 plane followed by one alpha byte per pixel.
    Rgb565A8,
}

impl ImageFormat {
    pub fn bytes_per_pixel(self) -> usize {
        match self {
            Self::Rgba8 => 4,
            Self::Rgb565 => 2,
            Self::Rgb565A8 => 3,
        }
    }
}

#[derive(Clone, Debug)]
struct Asset {
    size: [usize; 2],
    format: ImageFormat,
    byte_length: usize,
}

struct CachedImage {
    pixels: Vec<u8>,
    byte_length: usize,
    last_used: u64,
}

// Validated styles are retained as native fields, not JSON trees. Keep optional
// dimensions distinct from explicit zero so flex stretching and intrinsic sizes
// retain their existing semantics; all arithmetic stays f64, including fractions.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Alignment {
    Start,
    Center,
    End,
    Stretch,
}
#[derive(Clone, Copy, Debug, PartialEq)]
struct Style {
    width: Option<f64>,
    height: Option<f64>,
    flex: f64,
    padding: f64,
    gap: f64,
    border_radius: f64,
    border_width: f64,
    row: bool,
    align_items: Alignment,
    justify_content: Alignment,
    text_align: u8,
    explicit_color: bool,
    explicit_background: bool,
}
impl Style {
    // Called only after record decoding and the kind-specific checks have succeeded.
    fn from_validated(style: &StyleProps) -> Self {
        Self {
            width: style.width,
            height: style.height,
            flex: style.flex.unwrap_or(0.0),
            padding: style.padding.unwrap_or(0.0),
            gap: style.gap.unwrap_or(0.0),
            border_radius: style.border_radius.unwrap_or(0.0),
            border_width: style.border_width.unwrap_or(0.0),
            row: style.row.unwrap_or(false),
            align_items: style.align_items.unwrap_or(Alignment::Start),
            justify_content: style.justify_content.unwrap_or(Alignment::Start),
            text_align: style.text_align.unwrap_or(0),
            explicit_color: style.color.is_some(),
            explicit_background: style.background.is_some(),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
struct Node {
    id: usize,
    parent: Option<usize>,
    kind: String,
    text: String,
    style: Style,
    /// Host style revision this node was resolved from (0: compiled record).
    style_revision: u32,
    visible: bool,
    interactive: bool,
    value: f64,
    control_value: ControlValue,
    canvas_pending: Option<canvas::Batch>,
    config: ControlConfig,
    enabled: bool,
    variant: String,
    asset: Option<usize>,
    fit: String,
    children: Vec<usize>,
    font_size: f64,
    font_family: usize,
    bold: bool,
    color: Color,
    background: Color,
    border: Color,
}

/// Values a node inherits from its parent's resolved style.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Inherited {
    color: Color,
    background: Color,
    font_size: f64,
    bold: bool,
}

/// A node's style resolved from its own record and its parent's inherited values.
#[derive(Clone, Debug, PartialEq)]
struct Resolved {
    style: Style,
    font_size: f64,
    bold: bool,
    color: Color,
    background: Color,
    border: Color,
}

impl Node {
    fn inherited(&self) -> Inherited {
        Inherited {
            color: self.color,
            background: self.background,
            font_size: self.font_size,
            bold: self.bold,
        }
    }
    /// Store a re-resolved style; returns whether anything visible changed.
    fn apply(&mut self, resolved: Resolved) -> bool {
        let changed = self.style != resolved.style
            || self.font_size != resolved.font_size
            || self.bold != resolved.bold
            || self.color != resolved.color
            || self.background != resolved.background
            || self.border != resolved.border;
        if changed {
            self.style = resolved.style;
            self.font_size = resolved.font_size;
            self.bold = resolved.bold;
            self.color = resolved.color;
            self.background = resolved.background;
            self.border = resolved.border;
        }
        changed
    }
}

impl Resolved {
    fn inherited(&self) -> Inherited {
        Inherited {
            color: self.color,
            background: self.background,
            font_size: self.font_size,
            bold: self.bold,
        }
    }
}

/// Validate a widget's style for its kind and resolve inherited values. Shared
/// by mounts and by reactive style updates, which re-resolve the changed node
/// and its descendants.
fn resolve_style(
    kind: &str,
    style: &StyleProps,
    parent: Option<Inherited>,
) -> Result<Resolved, String> {
    let native = controls::kind(kind).is_some();
    if !controls::container(kind) && style.has_container_keys() {
        return Err("Only View supports container styles".into());
    }
    if !matches!(kind, "View" | "Button") && !native && style.has_border_keys() {
        return Err("Only View and Button support borders".into());
    }
    if matches!(kind, "Image" | "Progress" | "Slider") {
        if !style.leaf_only(kind != "Image") {
            return Err(format!("Unsupported {kind} style"));
        }
        for n in [style.width, style.height].into_iter().flatten() {
            if n.fract() != 0.0 || !(1.0..=1024.0).contains(&n) {
                return Err(format!("Invalid {kind} size"));
            }
        }
    }
    let color = style
        .color
        .unwrap_or(parent.map_or(Color::rgb(234, 242, 247), |n| n.color));
    let background = style.background.unwrap_or(if kind == "Button" {
        Color::rgb(40, 66, 88)
    } else if kind == "Video" {
        // Layout-only overlays must not inherit the opaque window behind
        // the image and paint it over every decoded frame.
        Color::rgba(0, 0, 0, 0)
    } else {
        parent.map_or(Color::rgb(16, 24, 32), |n| n.background)
    });
    Ok(Resolved {
        style: Style::from_validated(style),
        font_size: style
            .font_size
            .unwrap_or(parent.map_or(16.0, |n| n.font_size))
            .max(1.0),
        bold: style.bold.unwrap_or(parent.is_some_and(|n| n.bold)),
        color,
        background,
        border: style.border.unwrap_or(color),
    })
}

/// One decoded widget: from compiled records (firmware) or a desktop snapshot.
struct NodeInput<'a> {
    id: usize,
    parent: Option<usize>,
    kind: &'a str,
    text: &'a str,
    style: StyleProps,
    style_revision: u32,
    visible: Option<bool>,
    enabled: Option<bool>,
    clickable: Option<bool>,
    config: Option<ControlConfig>,
    value: Option<ControlValue>,
    canvas: Option<canvas::Batch>,
    variant: Option<&'a str>,
    font_family: Option<usize>,
    asset: Option<usize>,
    fit: Option<&'a str>,
}

#[cfg(test)]
fn color(value: &str) -> Result<Color, String> {
    if let Some(hex) = value.strip_prefix('#') {
        let expanded = match hex.len() {
            3 | 4 => hex.chars().flat_map(|c| [c, c]).collect::<String>(),
            6 | 8 => hex.to_owned(),
            _ => return Err(format!("Unsupported color {value}")),
        };
        if !expanded.bytes().all(|c| c.is_ascii_hexdigit()) {
            return Err(format!("Unsupported color {value}"));
        }
        let channels: Vec<_> = expanded
            .as_bytes()
            .chunks_exact(2)
            .map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap())
            .collect();
        return Ok(Color::rgba(
            channels[0],
            channels[1],
            channels[2],
            *channels.get(3).unwrap_or(&255),
        ));
    }
    Ok(match value.to_ascii_lowercase().as_str() {
        "transparent" => Color::rgba(0, 0, 0, 0),
        "black" => Color::rgb(0, 0, 0),
        "white" => Color::rgb(255, 255, 255),
        "red" => Color::rgb(255, 0, 0),
        "green" => Color::rgb(0, 128, 0),
        "lime" => Color::rgb(0, 255, 0),
        "blue" => Color::rgb(0, 0, 255),
        "yellow" => Color::rgb(255, 255, 0),
        "cyan" | "aqua" => Color::rgb(0, 255, 255),
        "magenta" | "fuchsia" => Color::rgb(255, 0, 255),
        "gray" | "grey" => Color::rgb(128, 128, 128),
        "silver" => Color::rgb(192, 192, 192),
        "orange" => Color::rgb(255, 165, 0),
        "purple" => Color::rgb(128, 0, 128),
        "pink" => Color::rgb(255, 192, 203),
        "navy" => Color::rgb(0, 0, 128),
        "teal" => Color::rgb(0, 128, 128),
        "olive" => Color::rgb(128, 128, 0),
        "maroon" => Color::rgb(128, 0, 0),
        "brown" => Color::rgb(165, 42, 42),
        _ => {
            return Err(format!(
                "Unsupported color {value}; use a hexadecimal color"
            ));
        }
    })
}

#[cfg(test)]
fn decode_assets(reply: &Value) -> Result<BTreeMap<usize, Asset>, String> {
    if reply["type"] != "asset-index" {
        return Err("Expected metadata-only asset index".into());
    }
    decode_asset_records(&reply["assets"])
}

#[cfg(test)]
fn decode_asset_records(records: &Value) -> Result<BTreeMap<usize, Asset>, String> {
    let records = records.as_array().ok_or("Assets must be an array")?;
    if records.len() > 128 {
        return Err("Too many image assets".into());
    }
    let mut assets = BTreeMap::new();
    let mut total = 0;
    let mut embedded = 0;
    for (id, record) in records.iter().enumerate() {
        let format = match record["kind"].as_str() {
            Some("rgba8") => crate::ImageFormat::Rgba8,
            Some("rgb565") => crate::ImageFormat::Rgb565,
            Some("rgb565a8") => crate::ImageFormat::Rgb565A8,
            _ => return Err("Invalid image asset identity".into()),
        };
        if record["id"].as_u64() != Some(id as u64) {
            return Err("Invalid image asset identity".into());
        }
        let width = record["width"]
            .as_u64()
            .filter(|n| (1..=1024).contains(n))
            .ok_or("Invalid image width")? as usize;
        let height = record["height"]
            .as_u64()
            .filter(|n| (1..=1024).contains(n))
            .ok_or("Invalid image height")? as usize;
        let length = width * height * format.bytes_per_pixel();
        total += length;
        if record["storage"] != "external" {
            if !record["storage"].is_null() && record["storage"] != "embedded" {
                return Err("Invalid image storage kind".into());
            }
            embedded += length;
        }
        if total > MAX_CACHE_BYTES
            || embedded > DEFAULT_CACHE_BYTES
            || record["byteLength"].as_u64() != Some(length as u64)
        {
            return Err("Invalid image byte budget".into());
        }
        if record.get("data").is_some() {
            return Err("Asset index must not contain decoded image data".into());
        }
        assets.insert(
            id,
            Asset {
                size: [width, height],
                format,
                byte_length: length,
            },
        );
    }
    Ok(assets)
}

// A successful layout is reusable only for the same host mapping and input mode.
#[derive(Clone, Copy, Debug, PartialEq)]
struct AppliedViewport {
    viewport: [f64; 2],
    width: u32,
    height: u32,
    enabled: bool,
    physical_clip: Rect,
    transform: Option<(Point, f64)>,
}

pub struct Renderer {
    fonts: Rc<fonts::FontSet>,
    assets: BTreeMap<usize, Asset>,
    nodes: Vec<Node>,
    textures: BTreeMap<usize, CachedImage>,
    video_frame: Option<(usize, u32, u32, Box<dyn AsRef<[u8]>>)>,
    cache_bytes: usize,
    resident_bytes: usize,
    use_clock: u64,
    rects: Vec<Option<Rect>>,
    hit_rects: Vec<Option<Rect>>,
    input_rects: Vec<Option<Rect>>,
    pointer: Option<PointerCapture>,
    clips: Vec<Rect>,
    input_enabled: bool,
    pub scale: f64,
    display: Option<native::Display>,
    format: PixelFormat,
    native_input: bool,
    native_pressed: bool,
    origin: Point,
    viewport_clip: Rect,
    dirty_nodes: Vec<bool>,
    applied_geometry: Vec<Option<[i32; 5]>>,
    applied_enabled: Option<bool>,
    applied_viewport: Option<AppliedViewport>,
    #[cfg(test)]
    layout_passes: usize,
    observed_controls: RefCell<BTreeSet<usize>>,
}

impl Drop for Renderer {
    fn drop(&mut self) {
        // Native objects borrow texture pixels. Destroy their descriptors and
        // pending input animations before Rust drops the backing allocations.
        drop(self.display.take());
    }
}

impl Renderer {
    /// Install immutable native RGB565 storage without a pixel copy/conversion.
    /// Safety: AsRef must return one stable immutable allocation until owner drop.
    pub unsafe fn set_video_frame(
        &mut self,
        id: usize,
        width: u32,
        height: u32,
        owner: Box<dyn AsRef<[u8]>>,
    ) -> Result<(), String> {
        let node = self
            .nodes
            .get(id)
            .filter(|n| n.kind == "Video")
            .ok_or("Invalid Video target")?;
        if node.config.width != width || node.config.height != height
            || owner.as_ref().as_ref().len() != width as usize * height as usize * 2
        {
            return Err("Video frame dimensions disagree with its surface".into());
        }
        let display = self.display.as_ref().ok_or("Video renderer is not ready")?;
        unsafe {
            display.video(id, width, height, owner.as_ref().as_ref())?;
        }
        self.video_frame = Some((id, width, height, owner));
        Ok(())
    }

    /// Install immutable, validated TrueType faces before syncing the package scene.
    /// The owners stay alive until every native font descriptor has been destroyed.
    ///
    /// # Safety
    /// Each blob must have passed the SilicTS runtime strict supported TrueType
    /// profile validator (for example `Runtime::load_font` returning ValidatedFont).
    /// CRC checks alone do not validate fonts. Bytes and their addresses must remain
    /// immutable for the owner's lifetime; AsRef must always return the same slice.
    /// The native rasterizer performs unchecked reads within these validated tables.
    pub unsafe fn install_fonts(
        &mut self,
        blobs: Vec<Box<dyn AsRef<[u8]>>>,
        families: Vec<FontFamily>,
        default: usize,
    ) -> Result<(), String> {
        let fonts = Rc::new(fonts::FontSet::new(blobs, families, default)?);
        self.clear();
        drop(self.display.take());
        self.fonts = fonts;
        Ok(())
    }

    #[cfg(test)]
    pub fn new(assets: &Value) -> Result<Self, String> {
        Self::with_cache_budget(assets, DEFAULT_CACHE_BYTES)
    }

    #[cfg(test)]
    pub fn with_cache_budget(assets: &Value, cache_bytes: usize) -> Result<Self, String> {
        Self::with_decoded_assets(decode_assets(assets)?, cache_bytes)
    }

    /// Initialize from a runtime snapshot's metadata. Asset pixels remain lazy;
    /// the snapshot's `assets` array is not an `asset-index` protocol response.
    #[cfg(test)]
    pub fn from_snapshot_with_cache_budget(
        snapshot: &Value,
        cache_bytes: usize,
    ) -> Result<Self, String> {
        if snapshot["type"] != "snapshot" {
            return Err("Expected runtime snapshot".into());
        }
        Self::with_decoded_assets(decode_asset_records(&snapshot["assets"])?, cache_bytes)
    }

    fn with_decoded_assets(
        assets: BTreeMap<usize, Asset>,
        cache_bytes: usize,
    ) -> Result<Self, String> {
        if !(1..=MAX_CACHE_BYTES).contains(&cache_bytes) {
            return Err("Image cache must be nonzero and at most 64 MiB".into());
        }
        Ok(Self {
            fonts: Rc::new(fonts::FontSet::legacy()),
            assets,
            nodes: Vec::new(),
            textures: BTreeMap::new(),
            video_frame: None,
            cache_bytes,
            resident_bytes: 0,
            use_clock: 0,
            rects: Vec::new(),
            hit_rects: Vec::new(),
            input_rects: Vec::new(),
            pointer: None,
            clips: Vec::new(),
            input_enabled: false,
            scale: 1.0,
            display: None,
            format: PixelFormat::Bgra8888,
            native_input: false,
            native_pressed: false,
            origin: Point::ZERO,
            viewport_clip: Rect::NOTHING,
            dirty_nodes: Vec::new(),
            applied_geometry: Vec::new(),
            applied_enabled: None,
            applied_viewport: None,
            #[cfg(test)]
            layout_passes: 0,
            observed_controls: RefCell::new(BTreeSet::new()),
        })
    }

    pub fn clear(&mut self) {
        if let Some(display) = &self.display {
            display.clear();
        }
        self.video_frame = None;
        self.nodes.clear();
        self.dirty_nodes.clear();
        self.applied_geometry.clear();
        self.applied_enabled = None;
        self.applied_viewport = None;
        self.observed_controls.get_mut().clear();
        self.rects.clear();
        self.hit_rects.clear();
        self.input_rects.clear();
        self.cancel_pointer();
        self.clips.clear();
        self.input_enabled = false;
        self.clear_textures();
    }

    pub fn clear_textures(&mut self) {
        if let Some(display) = &self.display {
            display.clear_images();
        }
        self.textures.clear();
        self.resident_bytes = 0;
    }
    pub fn resident_bytes(&self) -> usize {
        self.resident_bytes
    }
    pub fn cache_budget(&self) -> usize {
        self.cache_bytes
    }
    pub fn asset_count(&self) -> usize {
        self.assets.len()
    }

    fn cache_visible(
        &mut self,
        visible: &BTreeSet<usize>,
        mut load: impl FnMut(usize) -> Result<Vec<u8>, String>,
    ) -> Result<(), String> {
        let working_bytes: usize = visible.iter().map(|id| self.assets[id].byte_length).sum();
        if working_bytes > self.cache_bytes {
            self.clear_textures();
            return Err(format!(
                "Visible images need {working_bytes} RGBA bytes, but the image cache allows {} bytes. Increase --asset-cache-mib or reduce visible images.",
                self.cache_bytes
            ));
        }
        let missing: usize = visible
            .iter()
            .filter(|id| !self.textures.contains_key(*id))
            .map(|id| self.assets[id].byte_length)
            .sum();
        // Native image descriptors borrow these allocations. Detach before
        // eviction, but retain them on ordinary scroll/timer frames.
        if self.resident_bytes + missing > self.cache_bytes {
            if let Some(display) = &self.display {
                display.clear_images();
            }
        }
        while self.resident_bytes + missing > self.cache_bytes {
            let id = self
                .textures
                .iter()
                .filter(|(id, _)| !visible.contains(*id))
                .min_by_key(|(_, texture)| texture.last_used)
                .map(|(id, _)| *id)
                .ok_or("No unused texture can be evicted")?;
            self.resident_bytes -= self.textures.remove(&id).unwrap().byte_length;
        }
        self.use_clock = self.use_clock.saturating_add(1);
        for id in visible {
            if let Some(texture) = self.textures.get_mut(id) {
                texture.last_used = self.use_clock;
                continue;
            }
            let asset = &self.assets[id];
            let mut pixels = match load(*id) {
                Ok(pixels) if pixels.len() == asset.byte_length => pixels,
                Ok(_) => {
                    self.clear_textures();
                    return Err(format!("Image asset {id} has an invalid pixel length"));
                }
                Err(error) => {
                    self.clear_textures();
                    return Err(format!("Cannot load image asset {id}: {error}"));
                }
            };
            // LVGL uses straight-alpha BGRA8888; convert RGBA8 in place, keeping
            // one pixel allocation. Panel-format (RGB565/RGB565A8) assets are
            // already in LVGL's layout and are used exactly as compiled.
            if asset.format == crate::ImageFormat::Rgba8 {
                for pixel in pixels.chunks_exact_mut(4) {
                    pixel.swap(0, 2);
                }
            }
            self.resident_bytes += asset.byte_length;
            self.textures.insert(
                *id,
                CachedImage {
                    pixels,
                    byte_length: asset.byte_length,
                    last_used: self.use_clock,
                },
            );
        }
        Ok(())
    }
    pub fn texture_count(&self) -> usize {
        self.textures.len()
    }
    pub fn image_count(&self) -> usize {
        self.textures.len()
    }
    pub fn hit_test(&self, x: f64, y: f64) -> Option<usize> {
        if !self.input_enabled || !x.is_finite() || !y.is_finite() {
            return None;
        }
        let point = Point::new(x, y);
        self.nodes
            .iter()
            .rev()
            .find(|node| {
                node.kind == "Button"
                    && node.interactive
                    && self
                        .hit_rect(node.id)
                        .is_some_and(|rect| rect.contains(point))
            })
            .map(|node| node.id)
    }

    pub fn cancel_pointer(&mut self) {
        self.pointer = None;
        self.native_pressed = false;
        if let Some(display) = &self.display {
            display.cancel_pointer();
        }
    }

    /// Drain owned LVGL observations on the host/VM owner boundary.
    pub fn poll_native_event(&self) -> Option<InputEvent> {
        if !self.native_input || !self.input_enabled {
            return None;
        }
        let event = self.display.as_ref()?.poll_event()?;
        let id = match &event {
            InputEvent::Click(id) => *id,
            InputEvent::Change { widget, .. } | InputEvent::Native { widget, .. } => *widget,
        };
        self.observed_controls.borrow_mut().insert(id);
        Some(event)
    }

    pub fn uses_native_input(&self) -> bool {
        self.native_input
    }

    /// Actual LVGL coordinates, including native scrolling and tab selection.
    pub fn native_rect(&self, id: usize) -> Option<Rect> {
        let rect = self.display.as_ref()?.rect(Some(id))?;
        Some(Rect::from_min_size(
            self.origin + rect.min * self.scale,
            rect.size() * self.scale,
        ))
    }

    pub fn keyboard_rect(&self) -> Option<Rect> {
        let rect = self.display.as_ref()?.rect(None)?;
        Some(Rect::from_min_size(
            self.origin + rect.min * self.scale,
            rect.size() * self.scale,
        ))
    }

    fn native_pointer(&self, x: f64, y: f64, pressed: bool) -> Option<InputEvent> {
        self.display.as_ref()?.pointer(
            (Point::new(x, y) - self.origin) * (1.0 / self.scale),
            pressed,
        );
        self.poll_native_event()
    }

    /// Capture one pointer until release. Buttons activate once on press;
    /// sliders continue receiving positions outside their original bounds.
    pub fn pointer_down(&mut self, x: f64, y: f64) -> Option<InputEvent> {
        if self.native_input {
            if !self.input_enabled
                || self.native_pressed
                || !self.viewport_clip.contains(Point::new(x, y))
            {
                return None;
            }
            self.native_pressed = true;
            return self.native_pointer(x, y, true);
        }
        if self.pointer.is_some() || !self.input_enabled || !x.is_finite() || !y.is_finite() {
            return None;
        }
        let node = self.nodes.iter().rev().find(|node| {
            matches!(node.kind.as_str(), "Button" | "Slider")
                && node.interactive
                && self
                    .hit_rect(node.id)
                    .is_some_and(|rect| rect.contains(Point::new(x, y)))
        })?;
        let widget = node.id;
        let slider = node.kind == "Slider";
        self.pointer = Some(PointerCapture {
            widget,
            slider,
            rect: self.input_rects[widget]?,
            last_value: if slider {
                Some(node.value.round() as u8)
            } else {
                None
            },
        });
        if slider {
            self.pointer_move(x, y)
        } else {
            Some(InputEvent::Click(widget))
        }
    }

    pub fn pointer_move(&mut self, x: f64, y: f64) -> Option<InputEvent> {
        if !x.is_finite() || !y.is_finite() || !self.input_enabled {
            return None;
        }
        if self.native_input {
            return if self.native_pressed {
                self.native_pointer(x, y, true)
            } else {
                None
            };
        }
        let capture = self.pointer.as_mut()?;
        if !capture.slider {
            return None;
        }
        // Match the native slider's inset knob centers, not the clipped hit area.
        let logical_width = capture.rect.width() / self.scale;
        let logical_height = capture.rect.height() / self.scale;
        let vertical = logical_height > logical_width;
        let mut inset = (logical_height.min(logical_width).min(20.0) / 2.0).floor() * self.scale;
        let (length, offset) = if vertical {
            let height = capture.rect.height();
            if inset > 0.0 && height - 2.0 * inset < 2.0 * self.scale {
                inset -= self.scale;
            }
            (height, capture.rect.max.y - self.scale - y)
        } else {
            (capture.rect.width(), x - capture.rect.min.x)
        };
        let span = (length - 2.0 * inset - self.scale).max(self.scale);
        let value = (((offset - inset) / span).clamp(0.0, 1.0) * 100.0).round() as u8;
        if capture.last_value == Some(value) {
            return None;
        }
        capture.last_value = Some(value);
        Some(InputEvent::Change {
            widget: capture.widget,
            value,
        })
    }

    pub fn pointer_up(&mut self, x: f64, y: f64) -> Option<InputEvent> {
        if self.native_input {
            if !self.input_enabled || !self.native_pressed || !x.is_finite() || !y.is_finite() {
                return None;
            }
            self.native_pressed = false;
            return self.native_pointer(x, y, false);
        }
        let event = self.pointer_move(x, y);
        self.cancel_pointer();
        event
    }

    pub fn visible_sliders(&self) -> Vec<usize> {
        self.nodes
            .iter()
            .filter(|node| {
                node.kind == "Slider"
                    && node.interactive
                    && self.is_visible(node.id)
                    && (!self.native_input || self.hit_rect(node.id).is_some())
            })
            .map(|node| node.id)
            .collect()
    }
    pub fn node_rect(&self, id: usize) -> Option<Rect> {
        self.rects.get(id).copied().flatten()
    }
    /// Clipped physical canvas rectangle, suitable for synthetic pointer input.
    pub fn hit_rect(&self, id: usize) -> Option<Rect> {
        if self.native_input {
            let mut rect = self.native_rect(id)?.intersect(self.viewport_clip);
            let mut parent = self.nodes.get(id)?.parent;
            while let Some(id) = parent {
                rect = rect.intersect(self.native_rect(id)?);
                parent = self.nodes[id].parent;
            }
            return rect.is_positive().then_some(rect);
        }
        self.hit_rects.get(id).copied().flatten()
    }
    pub fn visible_buttons(&self) -> Vec<usize> {
        self.nodes
            .iter()
            .filter(|node| {
                node.kind == "Button"
                    && node.interactive
                    && self.is_visible(node.id)
                    && (!self.native_input || self.hit_rect(node.id).is_some())
            })
            .map(|node| node.id)
            .collect()
    }
    pub fn is_visible(&self, id: usize) -> bool {
        let mut cursor = Some(id);
        while let Some(id) = cursor {
            let Some(node) = self.nodes.get(id) else {
                return false;
            };
            if !node.visible {
                return false;
            }
            cursor = node.parent;
        }
        true
    }

    /// Mount a desktop JSON snapshot. Firmware mounts compiled records through
    /// `host_view::mount_widgets` and never builds this JSON tree.
    #[cfg(test)]
    pub fn sync(&mut self, snapshot: &Value) -> Result<(), String> {
        self.fonts.check_snapshot(snapshot)?;
        let records = snapshot["widgets"]
            .as_array()
            .ok_or("Snapshot widgets must be an array")?;
        if records.len() > MAX_WIDGETS {
            return Err("Too many renderer widgets".into());
        }
        let mut nodes: Vec<Node> = Vec::with_capacity(records.len());
        for (id, record) in records.iter().enumerate() {
            if record["id"].as_u64() != Some(id as u64) {
                return Err("Widgets must have consecutive IDs".into());
            }
            let parent = if record["parent"].is_null() {
                None
            } else {
                Some(record["parent"].as_u64().ok_or("Invalid parent")? as usize)
            };
            let kind = record["kind"].as_str().ok_or("Invalid widget kind")?;
            let flag = |key: &str, message: &'static str| {
                record
                    .get(key)
                    .map(|v| v.as_bool().ok_or(message))
                    .transpose()
            };
            let config = if controls::kind(kind).is_some() {
                Some(records::json::config(
                    kind,
                    record.get("config").unwrap_or(&Value::Null),
                )?)
            } else {
                None
            };
            // Canvas 2D commands are a typed batch, never a retained value.
            let (value, canvas) = match record.get("value") {
                None => (None, None),
                Some(value) if config.as_ref().is_some_and(|c| c.context) => (
                    Some(ControlValue::Null),
                    (!value.is_null())
                        .then(|| canvas::Batch::parse(value))
                        .transpose()?,
                ),
                Some(value) => (Some(records::json::value(value)?), None),
            };
            let input = NodeInput {
                id,
                parent,
                kind,
                text: record["text"].as_str().ok_or("Invalid widget text")?,
                style: records::json::style(
                    record["style"].as_str().ok_or("Missing widget style")?,
                )?,
                style_revision: 0,
                visible: flag("visible", "Visibility must be Boolean")?,
                enabled: flag("enabled", "Enabled must be Boolean")?,
                clickable: flag("clickable", "Clickable must be Boolean")?,
                config,
                value,
                canvas,
                variant: record
                    .get("variant")
                    .map(|v| v.as_str().ok_or("Invalid widget variant"))
                    .transpose()?,
                font_family: record
                    .get("fontFamily")
                    .map(|v| {
                        v.as_u64()
                            .and_then(|id| usize::try_from(id).ok())
                            .ok_or("Invalid widget font family")
                    })
                    .transpose()?,
                asset: record
                    .get("asset")
                    .map(|v| v.as_u64().map(|n| n as usize).ok_or("Invalid Image reference"))
                    .transpose()?,
                fit: record
                    .get("fit")
                    .map(|v| v.as_str().ok_or("Invalid Image fit"))
                    .transpose()?,
            };
            self.push_node(&mut nodes, input)?;
        }
        self.install_nodes(nodes)
    }

    /// Validate one decoded widget against its earlier ancestors and append it.
    /// Shared by compiled-record mounts and desktop snapshots.
    fn push_node(&self, nodes: &mut Vec<Node>, input: NodeInput<'_>) -> Result<(), String> {
        let NodeInput {
            id,
            parent,
            kind,
            text,
            style,
            style_revision,
            visible,
            enabled,
            clickable,
            config,
            value,
            canvas,
            variant,
            font_family,
            asset,
            fit,
        } = input;
        if id != nodes.len() {
            return Err("Widgets must have consecutive IDs".into());
        }
        if id == 0 && parent.is_some()
            || id > 0 && parent.is_none()
            || parent.is_some_and(|p| p >= id || !controls::container(&nodes[p].kind))
        {
            return Err("Widget parent must be an earlier View with one root".into());
        }
        let native = controls::kind(kind).is_some();
        if !native
            && !matches!(
                kind,
                "View" | "Text" | "Button" | "Image" | "Progress" | "Slider"
            )
        {
            return Err("Invalid widget kind".into());
        }
        if id == 0 && kind != "View" {
            return Err("Root widget must be a View".into());
        }
        let ancestor = parent.map(|p| &nodes[p]);
        let resolved = resolve_style(kind, &style, ancestor.map(Node::inherited))?;
        if text.len() > 65536 {
            return Err("Invalid widget text".into());
        }
        if matches!(kind, "Image" | "Progress" | "Slider") && !text.is_empty() {
            return Err("Image, Progress and Slider cannot contain text".into());
        }
        if kind != "Image" && (asset.is_some() || fit.is_some()) {
            return Err("Only Image can reference an image asset".into());
        }
        if !matches!(kind, "Progress" | "Slider") && !native && (value.is_some() || variant.is_some())
        {
            return Err("Only Progress and Slider can have value and variant".into());
        }
        if visible.is_some() && ((kind != "View" && !native) || id == 0) {
            return Err("Only non-root Views have visibility".into());
        }
        let enabled = enabled.unwrap_or(true) && ancestor.is_none_or(|n| n.enabled);
        let interactive = clickable.unwrap_or(kind == "Button" || native) && enabled;
        if native && config.is_none() {
            return Err("Native widget config must be an object".into());
        }
        let config = config.unwrap_or_default();
        let control_value = value.unwrap_or(ControlValue::Null);
        if native {
            controls::validate(kind, &config, &control_value)?;
        }
        if canvas.is_some() && !(kind == "Canvas" && config.context) {
            return Err("Canvas commands require a 2D Canvas".into());
        }
        if (kind == "Tab" && ancestor.is_none_or(|n| n.kind != "TabView"))
            || ancestor.is_some_and(|n| n.kind == "TabView" && kind != "Tab")
        {
            return Err("TabView children must be Tabs".into());
        }
        let font_family = match font_family {
            Some(family) if family < self.fonts.families.len() => family,
            Some(_) => return Err("Invalid widget font family".into()),
            None => ancestor.map_or(self.fonts.default, |n| n.font_family),
        };
        let asset = if kind == "Image" {
            let id = asset.ok_or("Invalid Image reference")?;
            if !self.assets.contains_key(&id) {
                return Err("Image references a missing asset".into());
            }
            Some(id)
        } else {
            None
        };
        let fit = fit.unwrap_or("contain");
        if asset.is_some() && !matches!(fit, "contain" | "cover" | "stretch") {
            return Err("Invalid Image fit".into());
        }
        let level = if matches!(kind, "Progress" | "Slider") {
            control_value
                .number()
                .filter(|n| n.is_finite() && (0.0..=100.0).contains(n))
                .ok_or("Invalid Progress or Slider value")?
        } else {
            0.0
        };
        let variant = variant.unwrap_or("bar");
        if kind == "Progress" && !matches!(variant, "bar" | "ring") {
            return Err("Invalid Progress variant".into());
        }
        if kind == "Slider" && variant != "bar" {
            return Err("Slider only supports the bar variant".into());
        }
        nodes.push(Node {
            id,
            parent,
            kind: kind.to_owned(),
            text: text.to_owned(),
            style: resolved.style,
            style_revision,
            visible: visible.unwrap_or(true),
            interactive,
            value: level,
            control_value,
            canvas_pending: canvas,
            config,
            enabled,
            variant: variant.to_owned(),
            asset,
            fit: fit.to_owned(),
            children: Vec::new(),
            font_size: resolved.font_size,
            font_family,
            bold: resolved.bold,
            color: resolved.color,
            background: resolved.background,
            border: resolved.border,
        });
        if let Some(parent) = parent {
            nodes[parent].children.push(id);
        }
        Ok(())
    }

    /// Replace the retained scene after every widget validated successfully.
    fn install_nodes(&mut self, nodes: Vec<Node>) -> Result<(), String> {
        for node in &nodes {
            if node.kind == "TabView"
                && node
                    .control_value
                    .index()
                    .is_none_or(|value| value >= node.children.len())
            {
                return Err("TabView selection is outside its tabs".into());
            }
        }
        if self.nodes.len() != nodes.len()
            || self.nodes.iter().zip(&nodes).any(|(old, new)| {
                old.kind != new.kind || old.variant != new.variant || old.parent != new.parent
            })
        {
            if let Some(display) = &self.display {
                display.clear();
            }
            self.cancel_pointer();
            self.applied_geometry.clear();
        }
        self.dirty_nodes = nodes
            .iter()
            .enumerate()
            .map(|(id, node)| {
                self.observed_controls.get_mut().contains(&id)
                    || self.dirty_nodes.get(id).copied().unwrap_or(true)
                    || self.nodes.get(id) != Some(node)
            })
            .collect();
        self.observed_controls.get_mut().clear();
        self.native_input = nodes.iter().any(|n| controls::kind(&n.kind).is_some());
        self.nodes = nodes;
        // Snapshot sync may replace styles, structure or native input policy.
        self.applied_viewport = None;
        if self.pointer.is_some_and(|capture| {
            !self.is_visible(capture.widget) || !self.nodes[capture.widget].interactive
        }) {
            self.cancel_pointer();
        }
        self.rects = vec![None; self.nodes.len()];
        self.hit_rects = vec![None; self.nodes.len()];
        self.input_rects = vec![None; self.nodes.len()];
        self.clips = vec![Rect::NOTHING; self.nodes.len()];
        if self.nodes.is_empty() {
            self.clear_textures();
        }
        Ok(())
    }

    fn sizes(&self) -> Result<Vec<Point>, String> {
        let mut sizes = vec![Point::ZERO; self.nodes.len()];
        for node in self.nodes.iter().rev() {
            let pad = node
                .style
                .padding
                .max(node.style.border_width)
                .max(if node.kind == "View" {
                    node.style.border_radius
                } else {
                    0.0
                });
            let mut size = match node.kind.as_str() {
                "View" | "ScrollView" | "Tab" => {
                    let row = node.style.row;
                    let children: Vec<_> = node
                        .children
                        .iter()
                        .copied()
                        .filter(|id| self.nodes[*id].visible)
                        .collect();
                    let gap = node.style.gap * children.len().saturating_sub(1) as f64;
                    let mut size = Point::ZERO;
                    for child in children {
                        if row {
                            size.x += sizes[child].x;
                            size.y = size.y.max(sizes[child].y);
                        } else {
                            size.y += sizes[child].y;
                            size.x = size.x.max(sizes[child].x);
                        }
                    }
                    if row {
                        size.x += gap;
                    } else {
                        size.y += gap;
                    }
                    size + Point::splat(pad * 2.0)
                }
                "Image" => {
                    let source = &self.assets[&node.asset.unwrap()];
                    match (node.style.width, node.style.height) {
                        (Some(w), None) => {
                            Point::new(w, w * source.size[1] as f64 / source.size[0] as f64)
                        }
                        (None, Some(h)) => {
                            Point::new(h * source.size[0] as f64 / source.size[1] as f64, h)
                        }
                        _ => Point::new(source.size[0] as f64, source.size[1] as f64),
                    }
                }
                "Progress" if node.variant == "ring" => Point::splat(96.0),
                "Progress" => Point::new(160.0, 12.0),
                "Slider" => Point::new(160.0, 24.0),
                "TextInput" | "Dropdown" => Point::new(180.0, 40.0),
                "Switch" => Point::new(48.0, 26.0),
                "Checkbox" => Point::new(180.0, 32.0),
                "Calendar" => Point::new(260.0, 240.0),
                "Chart" => Point::new(240.0, 160.0),
                "Gauge" => Point::splat(120.0),
                "Canvas" => Point::splat(160.0),
                "TabView" => Point::new(320.0, 240.0),
                _ => {
                    let display = self.display.as_ref().unwrap();
                    let faces = self.fonts.faces(node.font_family, node.bold);
                    if node.style.width.is_some() && node.style.height.is_some() {
                        // Both dimensions below replace the intrinsic result. Still
                        // resolve fonts in the original traversal order so hidden
                        // text observes the same native ownership and font limits.
                        display.ensure_font(node.font_size, faces)?;
                        Point::ZERO
                    } else {
                        display.measure(&node.text, node.font_size, faces)?
                            + Point::splat(pad * 2.0)
                    }
                }
            };
            size.x = node.style.width.unwrap_or(size.x).max(1.0);
            size.y = node.style.height.unwrap_or(size.y).max(1.0);
            sizes[node.id] = size;
        }
        Ok(sizes)
    }

    fn layout(&mut self, logical: Point, sizes: &[Point]) {
        #[cfg(test)]
        {
            self.layout_passes += 1;
        }
        self.rects.fill(None);
        self.hit_rects.fill(None);
        self.input_rects.fill(None);
        if self.nodes.is_empty() {
            return;
        }
        let root = &self.nodes[0];
        let root_size = Point::new(
            root.style.width.unwrap_or(logical.x),
            root.style.height.unwrap_or(logical.y),
        );
        self.rects[0] = Some(Rect::from_min_size((logical - root_size) * 0.5, root_size));
        self.clips[0] = Rect::from_min_size(Point::ZERO, logical);
        for id in 0..self.nodes.len() {
            let Some(rect) = self.rects[id] else {
                continue;
            };
            let node = &self.nodes[id];
            if !node.visible {
                self.rects[id] = None;
                continue;
            }
            if node.kind == "TabView" {
                for child in &node.children {
                    self.rects[*child] = Some(Rect::from_min_size(
                        rect.min + Point::new(0.0, 44.0),
                        Point::new(rect.width(), (rect.height() - 44.0).max(1.0)),
                    ));
                    self.clips[*child] = self.clips[id].intersect(rect);
                }
                continue;
            }
            if !controls::container(&node.kind) {
                continue;
            }
            let pad = node
                .style
                .padding
                .max(node.style.border_width)
                .max(node.style.border_radius);
            let inner = rect.shrink(pad.min(rect.width().min(rect.height()) * 0.5));
            let row = node.style.row;
            let align = node.style.align_items;
            let children: Vec<_> = node
                .children
                .iter()
                .copied()
                .filter(|child| self.nodes[*child].visible)
                .collect();
            let gap = node.style.gap;
            let axis = |size: Point| if row { size.x } else { size.y };
            let cross = |size: Point| if row { size.y } else { size.x };
            let used: f64 = children
                .iter()
                .map(|child| axis(sizes[*child]))
                .sum::<f64>()
                + gap * children.len().saturating_sub(1) as f64;
            let extra = (axis(inner.size()) - used).max(0.0);
            let flex: f64 = children
                .iter()
                .map(|child| self.nodes[*child].style.flex)
                .sum();
            let mut cursor = if flex > 0.0 {
                0.0
            } else {
                match node.style.justify_content {
                    Alignment::Center => extra * 0.5,
                    Alignment::End => extra,
                    _ => 0.0,
                }
            };
            for child in children {
                let weight = self.nodes[child].style.flex;
                let mut size = sizes[child];
                if flex > 0.0 && weight > 0.0 {
                    if row {
                        size.x += extra * weight / flex;
                    } else {
                        size.y += extra * weight / flex;
                    }
                }
                if align == Alignment::Stretch || weight > 0.0 {
                    if row && self.nodes[child].style.height.is_none() {
                        size.y = inner.height();
                    } else if !row && self.nodes[child].style.width.is_none() {
                        size.x = inner.width();
                    }
                }
                let offset = match align {
                    Alignment::Center => (cross(inner.size()) - cross(size)) * 0.5,
                    Alignment::End => cross(inner.size()) - cross(size),
                    _ => 0.0,
                };
                let min = inner.min
                    + if row {
                        Point::new(cursor, offset)
                    } else {
                        Point::new(offset, cursor)
                    };
                self.rects[child] = Some(Rect::from_min_size(min, size));
                self.clips[child] = self.clips[id].intersect(rect);
                cursor += axis(size) + gap;
            }
        }
    }

    /// Select the native flush format before the first frame. Firmware uses RGB565.
    pub fn set_pixel_format(&mut self, format: PixelFormat) {
        if self.format != format {
            self.display = None;
            self.applied_viewport = None;
            self.format = format;
        }
    }

    /// Render the retained scene through actual LVGL widgets, using a 32-row draw buffer.
    /// The host consumes each flush synchronously; firmware needs no full framebuffer.
    pub fn render(
        &mut self,
        width: u32,
        height: u32,
        enabled: bool,
        load: impl FnMut(usize) -> Result<Vec<u8>, String>,
        flush: impl FnMut(Area, &[u8]) -> Result<(), String>,
    ) -> Result<(), String> {
        self.render_viewport(
            [f64::from(width), f64::from(height)],
            width,
            height,
            enabled,
            Rect::from_min_size(Point::ZERO, Point::new(f64::from(width), f64::from(height))),
            load,
            flush,
        )
    }

    pub fn render_viewport(
        &mut self,
        viewport: [f64; 2],
        width: u32,
        height: u32,
        enabled: bool,
        physical_clip: Rect,
        load: impl FnMut(usize) -> Result<Vec<u8>, String>,
        flush: impl FnMut(Area, &[u8]) -> Result<(), String>,
    ) -> Result<(), String> {
        self.render_viewport_with_transform(
            viewport,
            width,
            height,
            enabled,
            physical_clip,
            None,
            load,
            flush,
        )
    }

    /// Render at a host-selected origin and scale instead of fitting the viewport.
    /// The transform maps logical display pixels into the same coordinate system
    /// as viewport, clip and pointer input; native LVGL dimensions stay unchanged.
    pub fn render_viewport_transformed(
        &mut self,
        viewport: [f64; 2],
        width: u32,
        height: u32,
        enabled: bool,
        physical_clip: Rect,
        origin: Point,
        scale: f64,
        load: impl FnMut(usize) -> Result<Vec<u8>, String>,
        flush: impl FnMut(Area, &[u8]) -> Result<(), String>,
    ) -> Result<(), String> {
        self.render_viewport_with_transform(
            viewport,
            width,
            height,
            enabled,
            physical_clip,
            Some((origin, scale)),
            load,
            flush,
        )
    }

    fn render_viewport_with_transform(
        &mut self,
        viewport: [f64; 2],
        width: u32,
        height: u32,
        enabled: bool,
        physical_clip: Rect,
        transform: Option<(Point, f64)>,
        load: impl FnMut(usize) -> Result<Vec<u8>, String>,
        flush: impl FnMut(Area, &[u8]) -> Result<(), String>,
    ) -> Result<(), String> {
        let result = (|| {
            self.update_viewport(viewport, width, height, enabled, physical_clip, transform)?;
            if viewport.contains(&0.0) {
                return Ok(());
            }
            self.prepare()?;
            self.present_images(load)?;
            if let Some(display) = &self.display {
                // Full-frame compatibility for callers with a fresh destination.
                display.render(flush)?;
            }
            Ok(())
        })();
        if result.is_err() {
            self.input_enabled = false;
        }
        result
    }

    /// Apply application changes without presenting. Unchanged native widgets
    /// retain their styles, focus and scroll state without redundant upserts.
    pub fn update(&mut self, width: u32, height: u32, enabled: bool) -> Result<(), String> {
        self.update_viewport(
            [f64::from(width), f64::from(height)],
            width,
            height,
            enabled,
            Rect::from_min_size(Point::ZERO, Point::new(f64::from(width), f64::from(height))),
            None,
        )
    }

    /// Apply pending Canvas commands and native controls without framebuffer
    /// presentation, preserving the host's physical input mapping.
    pub fn update_viewport_transformed(
        &mut self,
        viewport: [f64; 2],
        width: u32,
        height: u32,
        enabled: bool,
        physical_clip: Rect,
        origin: Point,
        scale: f64,
    ) -> Result<(), String> {
        self.update_viewport(
            viewport,
            width,
            height,
            enabled,
            physical_clip,
            Some((origin, scale)),
        )
    }

    /// Native contexts can consume commands while the host window is hidden.
    pub fn has_pending_canvas(&self) -> bool {
        self.nodes.iter().any(|node| {
            node.canvas_pending
                .as_ref()
                .is_some_and(|batch| !batch.commands.is_empty())
        })
    }

    /// Service LVGL timers on the display owner thread, independently of input.
    /// Returns the next LVGL timer delay in milliseconds. This never flushes.
    pub fn prepare(&mut self) -> Result<u32, String> {
        self.display
            .as_ref()
            .map_or(Ok(u32::MAX), native::Display::prepare)
    }

    /// Milliseconds from the last `prepare` until LVGL's next timer (an
    /// animation, scroll inertia, a cursor blink or a refresh); 0 when a timer
    /// was created, resumed or made ready since, so prepare runs again at
    /// once; `u32::MAX` when none runs. Hosts sleep at most this long.
    pub fn next_timer(&self) -> u32 {
        self.display
            .as_ref()
            .map_or(u32::MAX, native::Display::next_timer)
    }

    /// Present only regions invalidated by LVGL. Call prepare before this so
    /// animations settle before the visible image working set is collected.
    /// No application snapshot, layout reconstruction or full framebuffer is needed.
    pub fn present(
        &mut self,
        load: impl FnMut(usize) -> Result<Vec<u8>, String>,
        flush: impl FnMut(Area, &[u8]) -> Result<(), String>,
    ) -> Result<(), String> {
        if self
            .display
            .as_ref()
            .is_none_or(|display| !display.needs_redraw())
        {
            return Ok(());
        }
        let result = self
            .present_images(load)
            .and_then(|()| self.display.as_ref().unwrap().present(flush));
        if result.is_err() {
            self.input_enabled = false;
        }
        result
    }

    fn present_images(
        &mut self,
        load: impl FnMut(usize) -> Result<Vec<u8>, String>,
    ) -> Result<(), String> {
        let visible = self
            .nodes
            .iter()
            .filter_map(|node| {
                let asset = node.asset?;
                self.hit_rect(node.id)?.is_positive().then_some(asset)
            })
            .collect();
        self.cache_visible(&visible, load)?;
        if let Some(display) = &self.display {
            for node in &self.nodes {
                if let Some(id) = node.asset {
                    let asset = &self.assets[&id];
                    display.set_image(
                        node.id,
                        asset.size.map(|value| value as u32),
                        asset.format,
                        self.textures.get(&id).map(|image| image.pixels.as_slice()),
                    )?;
                }
            }
        }
        Ok(())
    }

    /// A canvas that is hidden, or inside a hidden View, keeps its state in
    /// step with the application but draws nothing until it is shown again.
    fn apply_canvas_batches(&mut self) -> Result<(), String> {
        for id in 0..self.nodes.len() {
            let Some(batch) = self.nodes[id].canvas_pending.as_ref() else {
                continue;
            };
            let display = self.display.as_ref().unwrap();
            if self.is_visible(id) {
                display.canvas_apply(id, batch.view())?;
            } else {
                display.canvas_apply_hidden(id, batch.view())?;
            }
            self.nodes[id].canvas_pending = None;
        }
        Ok(())
    }

    fn update_viewport(
        &mut self,
        viewport: [f64; 2],
        width: u32,
        height: u32,
        enabled: bool,
        physical_clip: Rect,
        transform: Option<(Point, f64)>,
    ) -> Result<(), String> {
        let previous_viewport = self.applied_viewport.take();
        let previous_input = self.input_enabled;
        self.input_enabled = false;
        if !(1..=4096).contains(&width)
            || !(1..=4096).contains(&height)
            || viewport
                .iter()
                .any(|value| !value.is_finite() || *value < 0.0)
        {
            self.hit_rects.fill(None);
            return Err("Invalid renderer viewport or logical display dimensions".into());
        }
        if transform.is_some_and(|(origin, scale)| {
            !scale.is_finite()
                || scale <= 0.0
                || !origin.x.is_finite()
                || !origin.y.is_finite()
                || !(origin.x + f64::from(width) * scale).is_finite()
                || !(origin.y + f64::from(height) * scale).is_finite()
        }) {
            self.hit_rects.fill(None);
            return Err("Invalid renderer viewport transform".into());
        }
        if viewport[0] == 0.0 || viewport[1] == 0.0 {
            self.hit_rects.fill(None);
            return Ok(());
        }
        let next_viewport = AppliedViewport {
            viewport,
            width,
            height,
            enabled,
            physical_clip,
            transform,
        };
        if previous_viewport == Some(next_viewport)
            && previous_input == enabled
            && self.display.is_some()
            && !self.dirty_nodes.iter().any(|dirty| *dirty)
        {
            // Audio/network completions often leave every widget unchanged.
            // Canvas commands are independent of geometry; native Video frames,
            // scrolling and focus still invalidate/present through LVGL itself.
            self.apply_canvas_batches()?;
            self.input_enabled = enabled;
            self.applied_viewport = Some(next_viewport);
            return Ok(());
        }
        self.hit_rects.fill(None);
        let new_display = self
            .display
            .as_ref()
            .is_none_or(|display| display.width != width || display.height != height);
        if new_display {
            let replacement = native::Display::new(width, height, self.format, self.fonts.clone())?;
            if let Some(previous) = &self.display {
                replacement.transfer_canvases_from(previous)?;
            }
            self.display = Some(replacement);
            self.applied_geometry.clear();
            self.applied_enabled = None;
        }
        self.applied_geometry.resize(self.nodes.len(), None);
        let logical = Point::new(f64::from(width), f64::from(height));
        let available = Point::new(viewport[0], viewport[1]);
        let display_rect = if let Some((origin, scale)) = transform {
            self.scale = scale;
            Rect::from_min_size(origin, logical * scale)
        } else {
            self.scale = (available.x / logical.x)
                .min(available.y / logical.y)
                .clamp(0.001, 4.0);
            Rect::from_center_size(available * 0.5, logical * self.scale)
        };
        let physical_clip = physical_clip.intersect(Rect::from_min_size(Point::ZERO, available));
        self.origin = display_rect.min;
        self.viewport_clip = display_rect.intersect(physical_clip);
        let sizes = self.sizes()?;
        self.layout(logical, &sizes);
        let scale = self.scale;
        let transform = |rect: Rect| {
            Rect::from_min_size(display_rect.min + rect.min * scale, rect.size() * scale)
        };
        self.display.as_ref().unwrap().begin(self.nodes.len())?;
        for node in &self.nodes {
            let rect = self.rects[node.id].unwrap_or(Rect::NOTHING);
            let hit = transform(self.clips[node.id].intersect(rect))
                .intersect(display_rect)
                .intersect(physical_clip);
            let hidden = if self.native_input {
                !self.is_visible(node.id)
            } else {
                !hit.is_positive()
            };
            if !hidden {
                self.hit_rects[node.id] = Some(hit);
                self.input_rects[node.id] = Some(transform(rect));
            }
            let parent_rect = node
                .parent
                .and_then(|id| self.rects[id])
                .unwrap_or(Rect::NOTHING);
            // LVGL positions children from the parent's content origin, which
            // already includes its border. uVM rectangles use absolute pixels.
            let parent_border = node
                .parent
                .map_or(0.0, |id| self.nodes[id].style.border_width);
            let geometry = [
                (rect.min.x - parent_rect.min.x - parent_border).round() as i32,
                (rect.min.y - parent_rect.min.y - parent_border).round() as i32,
                rect.width().round().max(1.0) as i32,
                rect.height().round().max(1.0) as i32,
                i32::from(hidden),
            ];
            if !self.dirty_nodes[node.id]
                && self.applied_geometry[node.id] == Some(geometry)
                && self.applied_enabled == Some(enabled)
            {
                continue;
            }
            let kind = match node.kind.as_str() {
                "Text" => 1,
                "Button" => 2,
                "Image" => 3,
                "Progress" if node.variant == "ring" => 5,
                "Progress" => 4,
                "Slider" => 6,
                other => controls::kind(other).unwrap_or(0),
            };
            let (foreground, background) = if matches!(node.kind.as_str(), "Progress" | "Slider") {
                (
                    if node.style.explicit_color {
                        node.color
                    } else {
                        Color::rgb(100, 214, 177)
                    },
                    if node.style.explicit_background {
                        node.background
                    } else {
                        Color::rgb(48, 65, 82)
                    },
                )
            } else {
                (node.color, node.background)
            };
            let text = native::string(&if kind == 5 {
                format!("{:.0}%", node.value)
            } else {
                node.text.clone()
            });
            let texture = node.asset.and_then(|id| self.textures.get(&id));
            let source = node.asset.map(|id| self.assets[&id].size).unwrap_or([0, 0]);
            let image_format = node
                .asset
                .map_or(0, |id| native::image_format(self.assets[&id].format));
            let control = controls::Data::new(node, self.native_input, node.enabled && enabled);
            self.display.as_ref().unwrap().upsert(&native::Widget {
                id: node.id as u32,
                parent: node.parent.map_or(-1, |id| id as i32),
                kind,
                x: geometry[0],
                y: geometry[1],
                width: geometry[2],
                height: geometry[3],
                hidden: u32::from(hidden),
                foreground: foreground.argb(),
                background: background.argb(),
                border: node.border.argb(),
                font_size: node.font_size.round() as i32,
                font_face: self.fonts.faces(node.font_family, node.bold).0,
                font_fallback: self.fonts.faces(node.font_family, node.bold).1,
                align: i32::from(node.style.text_align),
                padding: node.style.padding.round() as i32,
                radius: node.style.border_radius.round() as i32,
                border_width: node.style.border_width.round() as i32,
                value: (node.value * 100.0).round() as i32,
                fit: match node.fit.as_str() {
                    "cover" => 1,
                    "stretch" => 2,
                    _ => 0,
                },
                image_width: source[0] as i32,
                image_height: source[1] as i32,
                image_format,
                text: text.as_ptr(),
                pixels: texture.map_or(std::ptr::null(), |texture| texture.pixels.as_ptr()),
                control: &control.raw,
            })?;
            self.applied_geometry[node.id] = Some(geometry);
        }
        self.apply_canvas_batches()?;
        self.dirty_nodes.fill(false);
        self.applied_enabled = Some(enabled);
        self.display.as_ref().unwrap().update_layout()?;
        // Resolve widget geometry before LVGL computes the image's scale.
        if new_display {
            if let Some((id, width, height, owner)) = &self.video_frame {
                unsafe {
                    self.display.as_ref().unwrap().video(
                        *id,
                        *width,
                        *height,
                        owner.as_ref().as_ref(),
                    )?;
                }
            }
        }
        self.input_enabled = enabled;
        self.applied_viewport = Some(next_viewport);
        if let Some(capture) = &mut self.pointer {
            if let Some(rect) = self.input_rects.get(capture.widget).copied().flatten() {
                capture.rect = rect;
            } else {
                self.cancel_pointer();
            }
        }
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn empty() -> Renderer {
        Renderer::new(&json!({"type":"asset-index","assets":[]})).unwrap()
    }
    fn node(id: usize, parent: Option<usize>, kind: &str, style: Value) -> Value {
        json!({"id":id,"parent":parent,"kind":kind,"text":"","style":style.to_string()})
    }

    #[test]
    fn hidden_views_do_not_allocate_space_or_expose_descendant_buttons() {
        let mut renderer = empty();
        let mut hidden = node(1, Some(0), "View", json!({"height":90}));
        hidden["visible"] = json!(false);
        renderer.sync(&json!({"widgets":[node(0,None,"View",json!({"padding":10,"gap":5})),hidden,node(2,Some(1),"Button",json!({})),node(3,Some(0),"Button",json!({"height":30}))]})).unwrap();
        renderer.layout(
            Point::new(200.0, 100.0),
            &[
                Point::ZERO,
                Point::splat(90.0),
                Point::splat(20.0),
                Point::new(100.0, 30.0),
            ],
        );
        assert_eq!(renderer.visible_buttons(), vec![3]);
        assert_eq!(renderer.node_rect(3).unwrap().min, Point::new(10.0, 10.0));
        assert!(renderer.node_rect(2).is_none());
    }

    #[test]
    fn row_flex_gap_and_alignment_use_logical_pixels() {
        let mut renderer = empty();
        renderer.sync(&json!({"widgets":[node(0,None,"View",json!({"padding":10,"gap":10,"flexDirection":"row","alignItems":"center"})),node(1,Some(0),"Button",json!({"width":40,"height":20})),node(2,Some(0),"View",json!({"flex":1}))]})).unwrap();
        renderer.layout(
            Point::new(200.0, 100.0),
            &[Point::ZERO, Point::new(40.0, 20.0), Point::new(20.0, 20.0)],
        );
        assert_eq!(
            renderer.node_rect(1).unwrap(),
            Rect::from_min_size(Point::new(10.0, 40.0), Point::new(40.0, 20.0))
        );
        assert_eq!(renderer.node_rect(2).unwrap().width(), 130.0);
        assert_eq!(renderer.node_rect(2).unwrap().height(), 80.0);
    }

    #[test]
    fn asset_metadata_rejects_pixels_and_invalid_dimensions_without_decoding() {
        let reply = index(1);
        assert_eq!(decode_assets(&reply).unwrap()[&0].byte_length, 4);
        let mut bad = reply.clone();
        bad["assets"][0]["byteLength"] = json!(8);
        assert!(decode_assets(&bad).is_err());
        let mut bad = reply.clone();
        bad["assets"][0]["data"] = json!("retained pixels must not enter metadata");
        assert!(decode_assets(&bad).is_err());
        let mut bad = reply;
        bad["assets"][0]["width"] = json!(1025);
        assert!(decode_assets(&bad).is_err());
    }

    fn index(count: usize) -> Value {
        json!({"type":"asset-index","assets":(0..count).map(|id|
            json!({"id":id,"kind":"rgba8","width":1,"height":1,"byteLength":4}))
            .collect::<Vec<_>>()})
    }
    fn image(id: usize, parent: usize, asset: usize) -> Value {
        let mut result = node(id, Some(parent), "Image", json!({}));
        result["asset"] = json!(asset);
        result["fit"] = json!("contain");
        result
    }

    #[test]
    fn image_cache_loads_on_demand_reuses_visible_textures_and_evicts_unused_lru() {
        let mut renderer = Renderer::with_cache_budget(&index(3), 8).unwrap();
        assert_eq!(renderer.resident_bytes(), 0);
        assert_eq!(renderer.texture_count(), 0);
        let mut reads = Vec::new();
        for ids in [vec![0, 1], vec![0], vec![2], vec![1]] {
            renderer
                .cache_visible(&ids.into_iter().collect(), |id| {
                    reads.push(id);
                    Ok(vec![255, 0, 128, 0])
                })
                .unwrap();
            assert!(renderer.resident_bytes() <= 8);
            assert!(renderer.texture_count() <= 2);
        }
        assert_eq!(reads, [0, 1, 2, 1]);
        assert_eq!(
            renderer.textures.keys().copied().collect::<Vec<_>>(),
            [1, 2]
        );
        assert_eq!(renderer.resident_bytes(), 8);
        renderer.clear();
        assert_eq!(renderer.resident_bytes(), 0);
        assert_eq!(renderer.texture_count(), 0);
    }

    #[test]
    fn visible_working_set_overflow_and_failed_reads_clear_cache_without_overshoot() {
        let mut renderer = Renderer::with_cache_budget(&index(3), 8).unwrap();
        renderer
            .cache_visible(&[0].into(), |_| Ok(vec![0; 4]))
            .unwrap();
        let error = renderer
            .cache_visible(&[0, 1, 2].into(), |_| {
                panic!("Must check the working set before reading")
            })
            .unwrap_err();
        assert!(error.contains("Visible images need 12") && error.contains("--asset-cache-mib"));
        assert_eq!(renderer.resident_bytes(), 0);
        assert_eq!(renderer.texture_count(), 0);
        for failure in [Ok(vec![0; 3]), Err("missing external file".into())] {
            assert!(
                renderer
                    .cache_visible(&[0].into(), |_| failure.clone())
                    .is_err()
            );
            assert_eq!(renderer.resident_bytes(), 0);
        }
        renderer
            .cache_visible(&[0].into(), |_| Ok(vec![0; 4]))
            .unwrap();
        renderer
            .sync(&json!({"widgets":[],"faulted":true,"disposed":true}))
            .unwrap();
        assert_eq!(renderer.resident_bytes(), 0);
        assert_eq!(renderer.texture_count(), 0);
    }

    fn frame(
        renderer: &mut Renderer,
        width: u32,
        height: u32,
        load: impl FnMut(usize) -> Result<Vec<u8>, String>,
    ) -> Vec<u8> {
        let mut frame = vec![0; (width * height * 4) as usize];
        renderer
            .render(width, height, true, load, |area, pixels| {
                for row in 0..area.height() {
                    let offset = ((area.y1 as usize + row) * width as usize + area.x1 as usize) * 4;
                    let length = area.width() * 4;
                    frame[offset..offset + length]
                        .copy_from_slice(&pixels[row * length..(row + 1) * length]);
                }
                Ok(())
            })
            .unwrap();
        frame
    }
    fn pixel(pixels: &[u8], width: usize, x: usize, y: usize) -> u32 {
        u32::from_ne_bytes(
            pixels[(y * width + x) * 4..(y * width + x + 1) * 4]
                .try_into()
                .unwrap(),
        )
    }
    #[test]
    fn lvgl_renders_actual_widgets_images_and_progress() {
        let index = json!({"type":"asset-index","assets":[{"id":0,"kind":"rgba8","width":3,"height":1,"byteLength":12}]});
        for fit in ["contain", "cover", "stretch"] {
            let mut renderer = Renderer::new(&index).unwrap();
            let mut picture = image(1, 0, 0);
            picture["fit"] = json!(fit);
            picture["style"] = json!("{\"width\":6,\"height\":6,\"backgroundColor\":\"#000000\"}");
            renderer
                .sync(&json!({"widgets":[node(0,None,"View",json!({})),picture]}))
                .unwrap();
            let pixels = frame(&mut renderer, 6, 6, |_| {
                Ok(vec![255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255])
            });
            if fit == "contain" {
                assert_eq!(pixel(&pixels, 6, 0, 0), 0xff000000);
                assert_eq!(pixel(&pixels, 6, 0, 2), 0xffff0000);
                assert_eq!(pixel(&pixels, 6, 5, 3), 0xff0000ff);
            } else if fit == "cover" {
                assert_eq!(pixel(&pixels, 6, 0, 0), 0xff00ff00);
                assert_eq!(pixel(&pixels, 6, 2, 3), 0xff00ff00);
            } else {
                assert_eq!(pixel(&pixels, 6, 0, 0), 0xffff0000);
                assert_eq!(pixel(&pixels, 6, 5, 5), 0xff0000ff);
            }
        }
    }
    #[test]
    fn lvgl_partial_rgb565_flush_needs_no_full_framebuffer() {
        let mut renderer = empty();
        renderer.set_pixel_format(PixelFormat::Rgb565);
        renderer
            .sync(&json!({"widgets":[node(0,None,"View",json!({"backgroundColor":"#ff0000"}))]}))
            .unwrap();
        let mut pixels = 0;
        let mut flushes = 0;
        renderer
            .render(
                320,
                240,
                true,
                |_| panic!("no images"),
                |area, bytes| {
                    assert!(area.height() <= 32);
                    assert_eq!(bytes.len(), area.width() * area.height() * 2);
                    assert!(
                        bytes
                            .chunks_exact(2)
                            .all(|p| u16::from_ne_bytes([p[0], p[1]]) == 0xf800)
                    );
                    pixels += area.width() * area.height();
                    flushes += 1;
                    Ok(())
                },
            )
            .unwrap();
        assert_eq!(pixels, 320 * 240);
        assert!(flushes >= 8);
    }
    #[test]
    fn lvgl_text_and_button_update_and_hit_testing() {
        let mut renderer = empty();
        let mut button = node(
            1,
            Some(0),
            "Button",
            json!({"padding":4,"fontSize":18,"width":100,"height":40}),
        );
        button["text"] = json!("Next \u{2192}");
        let mut snapshot = json!({"widgets":[node(0,None,"View",json!({"padding":8})),button]});
        renderer.sync(&snapshot).unwrap();
        let first = frame(&mut renderer, 128, 64, |_| panic!("no images"));
        let center = renderer.hit_rect(1).unwrap().center();
        assert_eq!(renderer.hit_test(center.x, center.y), Some(1));
        assert!(
            first
                .chunks_exact(4)
                .any(|p| p[0] > 180 && p[1] > 180 && p[2] > 180)
        );
        snapshot["widgets"][1]["text"] = json!("Changed");
        renderer.sync(&snapshot).unwrap();
        let second = frame(&mut renderer, 128, 64, |_| panic!("no images"));
        assert_ne!(first, second);
    }
    #[test]
    fn image_cache_uses_one_straight_alpha_bgra_allocation() {
        let mut renderer = Renderer::new(&index(1)).unwrap();
        renderer
            .cache_visible(&[0].into(), |_| Ok(vec![255, 128, 0, 128]))
            .unwrap();
        assert_eq!(renderer.textures[&0].pixels, [0, 128, 255, 128]);
        assert_eq!(renderer.resident_bytes(), 4);
    }
    #[test]
    fn hidden_and_clipped_images_never_load() {
        let mut renderer = Renderer::with_cache_budget(&index(3), 4).unwrap();
        let mut hidden = node(3, Some(0), "View", json!({}));
        hidden["visible"] = json!(false);
        renderer.sync(&json!({"widgets":[node(0,None,"View",json!({})),image(1,0,0),image(2,0,0),hidden,image(4,3,1),node(5,Some(0),"View",json!({"height":20})),image(6,0,2)]})).unwrap();
        let mut reads = Vec::new();
        frame(&mut renderer, 10, 10, |id| {
            reads.push(id);
            Ok(vec![255, 0, 128, 0])
        });
        assert_eq!(reads, [0]);
        assert_eq!(renderer.resident_bytes(), 4);
    }
    #[test]
    fn progress_native_bar_endpoints_and_ring_labels_update() {
        for variant in ["bar", "ring"] {
            let mut renderer = empty();
            let mut progress = node(
                1,
                Some(0),
                "Progress",
                json!({"width":80,"height":80,"color":"#00ff00","backgroundColor":"#ff0000"}),
            );
            progress["variant"] = json!(variant);
            progress["value"] = json!(0);
            let mut snapshot = json!({"widgets":[node(0,None,"View",json!({})),progress]});
            renderer.sync(&snapshot).unwrap();
            let empty = frame(&mut renderer, 80, 80, |_| panic!("no images"));
            snapshot["widgets"][1]["value"] = json!(100);
            renderer.sync(&snapshot).unwrap();
            let full = frame(&mut renderer, 80, 80, |_| panic!("no images"));
            assert_ne!(empty, full);
            if variant == "bar" {
                assert_eq!(pixel(&empty, 80, 40, 40), 0xffff0000);
                assert_eq!(pixel(&full, 80, 40, 40), 0xff00ff00);
            } else {
                assert!(
                    full.chunks_exact(4)
                        .filter(|p| p[1] > 200 && p[2] < 50)
                        .count()
                        > empty
                            .chunks_exact(4)
                            .filter(|p| p[1] > 200 && p[2] < 50)
                            .count()
                );
            }
        }
    }

    fn slider_snapshot() -> Value {
        let mut slider = node(
            2,
            Some(1),
            "Slider",
            json!({"width":120,"height":24,"color":"#00ff00","backgroundColor":"#ff0000"}),
        );
        slider["value"] = json!(25);
        slider["variant"] = json!("bar");
        slider["clickable"] = json!(true);
        let mut button = node(3, Some(0), "Button", json!({"width":100,"height":24}));
        button["text"] = json!("Button");
        json!({"widgets":[node(0,None,"View",json!({"padding":10,"gap":8})),node(1,Some(0),"View",json!({"height":24})),slider,button]})
    }

    #[test]
    fn slider_native_thumb_and_capture_follow_reactive_frames_and_clamp() {
        let mut renderer = empty();
        let mut snapshot = slider_snapshot();
        renderer.sync(&snapshot).unwrap();
        let initial = frame(&mut renderer, 160, 100, |_| panic!("no images"));
        let rect = renderer.hit_rect(2).unwrap();
        let center = rect.center();
        let midpoint = rect.min.x + rect.width() * 0.5 - 0.5;
        assert_eq!(renderer.hit_test(center.x, center.y), None);
        assert_eq!(
            renderer.pointer_down(midpoint, center.y),
            Some(InputEvent::Change {
                widget: 2,
                value: 50
            })
        );
        assert_eq!(renderer.pointer_down(rect.max.x, center.y), None);
        assert_eq!(renderer.pointer_move(f64::NAN, center.y), None);
        assert_eq!(
            renderer.pointer_move(1000.0, -1000.0),
            Some(InputEvent::Change {
                widget: 2,
                value: 100
            })
        );
        snapshot["widgets"][2]["value"] = json!(100);
        renderer.sync(&snapshot).unwrap();
        let full = frame(&mut renderer, 160, 100, |_| panic!("no images"));
        assert_ne!(
            initial, full,
            "Native LVGL thumb must move with the reactive value"
        );
        assert_eq!(
            renderer.pointer_move(1000.0, center.y),
            None,
            "Identical drag values are deduplicated after sync"
        );
        assert_eq!(
            renderer.pointer_move(-1000.0, center.y),
            Some(InputEvent::Change {
                widget: 2,
                value: 0
            })
        );
        snapshot["widgets"][2]["value"] = json!(0);
        renderer.sync(&snapshot).unwrap();
        frame(&mut renderer, 160, 100, |_| panic!("no images"));
        assert_eq!(
            renderer.pointer_up(midpoint, center.y),
            Some(InputEvent::Change {
                widget: 2,
                value: 50
            })
        );
        assert_eq!(
            renderer.pointer_move(1000.0, center.y),
            None,
            "Release ends capture"
        );
    }

    fn vertical_slider_snapshot() -> Value {
        let mut snapshot = slider_snapshot();
        snapshot["widgets"][1]["style"] = json!(r#"{"height":120}"#);
        snapshot["widgets"][2]["style"] =
            json!(r##"{"width":32,"height":120,"color":"#00ff00","backgroundColor":"#ff0000"}"##);
        snapshot
    }

    #[test]
    fn vertical_slider_fills_upward_and_maps_only_y_for_captured_drags() {
        let mut renderer = empty();
        renderer.sync(&vertical_slider_snapshot()).unwrap();
        let pixels = frame(&mut renderer, 160, 200, |_| panic!("no images"));
        let rect = renderer.hit_rect(2).unwrap();
        let x = rect.center().x;
        let y = rect.center().y - 0.5;
        assert_eq!(pixel(&pixels, 160, x as usize, y as usize), 0xffff0000);
        assert_eq!(pixel(&pixels, 160, x as usize, y as usize + 42), 0xff00ff00);
        let change = |value| Some(InputEvent::Change { widget: 2, value });
        assert_eq!(renderer.pointer_down(x, y), change(50));
        assert_eq!(renderer.pointer_move(-100.0, y), None);
        assert_eq!(renderer.pointer_move(-100.0, rect.min.y), change(100));
        assert_eq!(renderer.pointer_move(x, -100.0), None);
        assert_eq!(renderer.pointer_move(1000.0, rect.max.y), change(0));
        assert_eq!(renderer.pointer_up(x, y), change(50));
        assert_eq!(renderer.pointer_move(x, rect.min.y), None);
    }

    #[cfg(feature = "native-controls")]
    #[test]
    fn vertical_slider_native_input_uses_full_width_and_both_endpoints() {
        let mut renderer = empty();
        let mut snapshot = vertical_slider_snapshot();
        snapshot["widgets"][2]["style"] = json!(r#"{"width":34,"height":96}"#);
        let mut switch = node(3, Some(0), "Switch", json!({"width":44,"height":24}));
        switch["config"] = json!({});
        switch["value"] = json!(false);
        snapshot["widgets"][3] = switch;
        renderer.sync(&snapshot).unwrap();
        frame(&mut renderer, 160, 200, |_| panic!("no images"));
        assert!(renderer.uses_native_input());
        let rect = renderer.hit_rect(2).unwrap();
        for (x, y, value) in [
            (rect.min.x, rect.min.y, 100),
            (rect.min.x, rect.center().y - 1.0, 50),
            (rect.max.x - 1.0, rect.max.y - 1.0, 0),
        ] {
            let down = renderer.pointer_down(x, y);
            let up = renderer.pointer_up(x, y);
            assert_eq!(down.or(up), Some(InputEvent::Change { widget: 2, value }));
        }
    }

    #[test]
    fn pointer_capture_cancels_for_hidden_disabled_and_cleared_trees_and_buttons_fire_once() {
        let mut renderer = empty();
        let mut snapshot = slider_snapshot();
        renderer.sync(&snapshot).unwrap();
        frame(&mut renderer, 160, 100, |_| panic!("no images"));
        let button = renderer.hit_rect(3).unwrap().center();
        assert_eq!(
            renderer.pointer_down(button.x, button.y),
            Some(InputEvent::Click(3))
        );
        assert_eq!(renderer.pointer_down(button.x, button.y), None);
        assert_eq!(renderer.pointer_move(button.x, button.y), None);
        assert_eq!(renderer.pointer_up(button.x, button.y), None);
        let slider = renderer.hit_rect(2).unwrap().center();
        assert!(renderer.pointer_down(slider.x, slider.y).is_some());
        snapshot["widgets"][1]["visible"] = json!(false);
        renderer.sync(&snapshot).unwrap();
        frame(&mut renderer, 160, 100, |_| panic!("no images"));
        assert_eq!(renderer.pointer_move(1000.0, slider.y), None);
        assert!(renderer.visible_sliders().is_empty());
        snapshot["widgets"][1]["visible"] = json!(true);
        snapshot["widgets"][2]["clickable"] = json!(false);
        renderer.sync(&snapshot).unwrap();
        frame(&mut renderer, 160, 100, |_| panic!("no images"));
        assert_eq!(renderer.pointer_down(slider.x, slider.y), None);
        snapshot["widgets"][2]["clickable"] = json!(true);
        renderer.sync(&snapshot).unwrap();
        frame(&mut renderer, 160, 100, |_| panic!("no images"));
        renderer.pointer_down(slider.x, slider.y);
        renderer.clear();
        assert_eq!(renderer.pointer_up(1000.0, slider.y), None);
    }

    #[test]
    fn slider_input_uses_full_track_when_clipped_and_rejects_invalid_snapshots() {
        let mut renderer = empty();
        let mut snapshot = slider_snapshot();
        renderer.sync(&snapshot).unwrap();
        frame(&mut renderer, 80, 100, |_| panic!("no images"));
        let hit = renderer.hit_rect(2).unwrap();
        let value = renderer.pointer_down(hit.max.x - 1.0, hit.center().y);
        assert!(matches!(
            value,
            Some(InputEvent::Change {
                widget: 2,
                value: 40..=60
            })
        ));
        renderer.pointer_up(hit.max.x, hit.center().y);
        for bad in [json!(-1), json!(101), json!("50"), Value::Null] {
            snapshot["widgets"][2]["value"] = bad;
            assert!(renderer.sync(&snapshot).is_err());
        }
        snapshot["widgets"][2]["value"] = json!(50);
        snapshot["widgets"][2]["variant"] = json!("ring");
        assert!(renderer.sync(&snapshot).is_err());
    }
    #[test]
    fn zoom_keeps_logical_metrics_and_errors_disable_input() {
        let mut renderer = empty();
        let mut button = node(1, Some(0), "Button", json!({"padding":4,"fontSize":18}));
        button["text"] = json!("Next");
        renderer
            .sync(&json!({"widgets":[node(0,None,"View",json!({"padding":8})),button]}))
            .unwrap();
        let mut initial = None;
        for size in [100.0, 200.0, 300.0] {
            renderer
                .render_viewport(
                    [size, size],
                    100,
                    100,
                    true,
                    Rect::from_min_size(Point::ZERO, Point::splat(size)),
                    |_| panic!("no images"),
                    |_, _| Ok(()),
                )
                .unwrap();
            let logical = renderer.node_rect(1).unwrap();
            assert_eq!(*initial.get_or_insert(logical), logical);
            let center = renderer.hit_rect(1).unwrap().center();
            assert_eq!(renderer.hit_test(center.x, center.y), Some(1));
        }
        assert!(
            renderer
                .render(
                    100,
                    100,
                    true,
                    |_| panic!("no images"),
                    |_, _| Err("display offline".into())
                )
                .is_err()
        );
        let center = renderer.hit_rect(1).unwrap().center();
        assert_eq!(renderer.hit_test(center.x, center.y), None);
        renderer.clear();
        assert_eq!(renderer.texture_count(), 0);
    }

    #[test]
    fn explicit_viewport_transform_preserves_native_pixels_and_slider_coordinates() {
        let mut renderer = empty();
        renderer.sync(&slider_snapshot()).unwrap();
        let mut pixels = 0;
        renderer
            .render_viewport_transformed(
                [200.0, 120.0],
                160,
                100,
                true,
                Rect::from_min_size(Point::ZERO, Point::new(200.0, 120.0)),
                Point::new(11.25, 7.5),
                0.5,
                |_| panic!("no images"),
                |area, bytes| {
                    assert!(area.x2 < 160 && area.y2 < 100);
                    assert_eq!(bytes.len(), area.width() * area.height() * 4);
                    pixels += area.width() * area.height();
                    Ok(())
                },
            )
            .unwrap();
        assert_eq!(pixels, 160 * 100);
        assert_eq!(renderer.scale, 0.5);
        let logical = renderer.node_rect(2).unwrap();
        let hit = Rect::from_min_size(Point::new(16.25, 12.5), Point::new(60.0, 12.0));
        assert_eq!(renderer.hit_rect(2), Some(hit));
        assert_eq!(renderer.native_rect(2), Some(hit));
        assert_eq!(
            renderer.pointer_down(hit.center().x - 0.25, hit.center().y),
            Some(InputEvent::Change {
                widget: 2,
                value: 50
            })
        );
        renderer.cancel_pointer();
        // Host presentation does not leak into the firmware's native-size path.
        frame(&mut renderer, 160, 100, |_| panic!("no images"));
        assert_eq!(renderer.scale, 1.0);
        assert_eq!(renderer.origin, Point::ZERO);
        assert_eq!(renderer.node_rect(2), Some(logical));
    }

    #[test]
    fn explicit_viewport_transform_clips_hit_testing_without_resizing_widgets() {
        let mut renderer = empty();
        renderer
            .sync(&json!({"widgets":[
                node(0,None,"View",json!({})),
                node(1,Some(0),"Button",json!({"width":50,"height":20}))
            ]}))
            .unwrap();
        renderer
            .render_viewport_transformed(
                [80.0, 80.0],
                100,
                100,
                true,
                Rect::from_min_size(Point::new(5.0, 20.0), Point::new(40.0, 30.0)),
                Point::new(-10.0, 15.0),
                2.0,
                |_| panic!("no images"),
                |_, _| Ok(()),
            )
            .unwrap();
        assert_eq!(
            renderer.node_rect(1).unwrap().size(),
            Point::new(50.0, 20.0)
        );
        assert_eq!(
            renderer.hit_rect(1),
            Some(Rect::from_min_max(
                Point::new(5.0, 20.0),
                Point::new(45.0, 50.0)
            ))
        );
        assert_eq!(renderer.hit_test(4.0, 30.0), None);
        assert_eq!(renderer.hit_test(45.0, 30.0), None);
        assert_eq!(renderer.pointer_down(5.0, 20.0), Some(InputEvent::Click(1)));
    }

    #[cfg(feature = "native-controls")]
    #[test]
    fn explicit_viewport_transform_maps_native_control_input() {
        let mut renderer = empty();
        let mut switch = node(1, Some(0), "Switch", json!({"width":44,"height":24}));
        switch["config"] = json!({});
        switch["value"] = json!(false);
        switch["clickable"] = json!(true);
        renderer
            .sync(&json!({"widgets":[node(0,None,"View",json!({"padding":8})),switch]}))
            .unwrap();
        renderer
            .render_viewport_transformed(
                [200.0, 120.0],
                160,
                100,
                true,
                Rect::from_min_size(Point::ZERO, Point::new(200.0, 120.0)),
                Point::new(21.0, 9.0),
                0.5,
                |_| panic!("no images"),
                |_, _| Ok(()),
            )
            .unwrap();
        assert!(renderer.uses_native_input());
        assert_eq!(renderer.pointer_down(20.0, 10.0), None);
        let hit = Rect::from_min_size(Point::new(25.0, 13.0), Point::new(22.0, 12.0));
        assert_eq!(renderer.hit_rect(1), Some(hit));
        let point = hit.center();
        let down = renderer.pointer_down(point.x, point.y);
        let up = renderer.pointer_up(point.x, point.y);
        assert_eq!(
            down.or(up),
            Some(InputEvent::Native {
                widget: 1,
                value: NativeValue::Bool(true)
            })
        );
    }

    #[test]
    fn invalid_explicit_viewport_transforms_disable_input_before_native_rendering() {
        let mut renderer = empty();
        renderer.sync(&slider_snapshot()).unwrap();
        for (origin, scale) in [
            (Point::ZERO, 0.0),
            (Point::ZERO, -1.0),
            (Point::ZERO, f64::NAN),
            (Point::ZERO, f64::INFINITY),
            (Point::new(f64::NAN, 0.0), 1.0),
            (Point::new(0.0, f64::INFINITY), 1.0),
            (Point::ZERO, f64::MAX),
        ] {
            frame(&mut renderer, 160, 100, |_| panic!("no images"));
            let point = renderer.hit_rect(3).unwrap().center();
            assert_eq!(renderer.hit_test(point.x, point.y), Some(3));
            assert!(
                renderer
                    .render_viewport_transformed(
                        [200.0, 120.0],
                        160,
                        100,
                        true,
                        Rect::from_min_size(Point::ZERO, Point::new(200.0, 120.0)),
                        origin,
                        scale,
                        |_| panic!("invalid transforms must not load assets"),
                        |_, _| panic!("invalid transforms must not render"),
                    )
                    .is_err()
            );
            assert_eq!(renderer.hit_test(point.x, point.y), None);
            assert_eq!(renderer.pointer_down(point.x, point.y), None);
        }
    }

    #[test]
    fn malformed_snapshot_preserves_current_tree_and_reset_releases_native_tree() {
        let mut renderer = empty();
        renderer
            .sync(&json!({"widgets":[node(0,None,"View",json!({"backgroundColor":"#ff0000"}))]}))
            .unwrap();
        let before = frame(&mut renderer, 8, 8, |_| panic!("no images"));
        assert!(
            renderer
                .sync(&json!({"widgets":[node(0,None,"Text",json!({}))]}))
                .is_err()
        );
        assert_eq!(before, frame(&mut renderer, 8, 8, |_| panic!("no images")));
        renderer.clear();
        renderer
            .sync(&json!({"widgets":[node(0,None,"View",json!({"backgroundColor":"#0000ff"}))]}))
            .unwrap();
        assert_eq!(
            pixel(
                &frame(&mut renderer, 8, 8, |_| panic!("no images")),
                8,
                4,
                4
            ),
            0xff0000ff
        );
    }
    #[test]
    fn retained_style_preserves_zero_fractional_sizes_stretch_and_inheritance() {
        let mut renderer = empty();
        renderer.sync(&json!({"widgets":[
            node(0,None,"View",json!({"width":200,"height":120,"padding":4,"borderWidth":1,"borderRadius":2,
                "flexDirection":"row","gap":3.5,"alignItems":"stretch","justifyContent":"center",
                "color":"#102030","backgroundColor":"#203040","fontSize":17.5,"fontWeight":"bold"})),
            node(1,Some(0),"View",json!({"width":0,"height":0})),
            node(2,Some(0),"View",json!({"width":20.5,"height":10.25})),
            node(3,Some(0),"View",json!({"width":10})),
            node(4,Some(0),"View",json!({"width":10,"height":0})),
            node(5,Some(3),"Text",json!({"width":10,"height":10,"fontWeight":"normal","color":"#abcdef","textAlign":"right"}))
        ]})).unwrap();
        renderer.update(240, 240, true).unwrap();
        for (id, x, width, height) in [
            (1, 94.0, 1.0, 1.0),
            (2, 98.5, 20.5, 10.25),
            (3, 122.5, 10.0, 112.0),
            (4, 136.0, 10.0, 1.0),
        ] {
            assert_eq!(
                renderer.rects[id],
                Some(Rect::from_min_size(
                    Point::new(x, 64.0),
                    Point::new(width, height)
                ))
            );
        }
        assert_eq!(renderer.nodes[1].font_size, 17.5);
        assert!(renderer.nodes[1].bold);
        assert_eq!(renderer.nodes[1].color, Color::rgb(16, 32, 48));
        assert_eq!(renderer.nodes[5].font_size, 17.5);
        assert!(!renderer.nodes[5].bold);
        assert_eq!(renderer.nodes[5].color, Color::rgb(171, 205, 239));
        assert_eq!(renderer.nodes[5].style.text_align, 2);
    }

    #[test]
    fn progress_style_defaults_remain_independent_of_inherited_colors() {
        let mut scene = json!({"widgets":[
            node(0,None,"View",json!({"color":"#ff0000","backgroundColor":"#0000ff"})),
            {"id":1,"parent":0,"kind":"Progress","text":"","value":42,"style":r#"{"width":80,"height":12}"#},
            {"id":2,"parent":0,"kind":"Slider","text":"","value":60,"style":r#"{"width":80,"height":24}"#}
        ]});
        let mut renderer = empty();
        renderer.sync(&scene).unwrap();
        let implicit = frame(&mut renderer, 100, 60, |_| panic!("no images"));
        scene["widgets"][1]["style"] =
            json!(r##"{"width":80,"height":12,"color":"#64d6b1","backgroundColor":"#304152"}"##);
        scene["widgets"][2]["style"] =
            json!(r##"{"width":80,"height":24,"color":"#64d6b1","backgroundColor":"#304152"}"##);
        renderer.sync(&scene).unwrap();
        assert_eq!(
            frame(&mut renderer, 100, 60, |_| panic!("no images")),
            implicit
        );
        scene["widgets"][1]["style"] =
            json!(r##"{"width":80,"height":12,"color":"#ff0000","backgroundColor":"#0000ff"}"##);
        renderer.sync(&scene).unwrap();
        assert_ne!(
            frame(&mut renderer, 100, 60, |_| panic!("no images")),
            implicit
        );
    }

    #[test]
    fn native_child_geometry_matches_layout_inside_borders() {
        let mut renderer = empty();
        renderer.sync(&json!({"widgets":[node(0,None,"View",json!({"borderWidth":4,"borderColor":"#ff0000","backgroundColor":"#000000"})),node(1,Some(0),"View",json!({"width":8,"height":8,"backgroundColor":"#0000ff"}))]})).unwrap();
        let pixels = frame(&mut renderer, 24, 24, |_| panic!("no images"));
        let rect = renderer.node_rect(1).unwrap();
        assert_eq!(rect.min, Point::new(4.0, 4.0));
        assert_eq!(pixel(&pixels, 24, 4, 4), 0xff0000ff);
        assert_eq!(pixel(&pixels, 24, 11, 11), 0xff0000ff);
        assert_eq!(pixel(&pixels, 24, 12, 12), 0xff000000);
    }
    #[test]
    fn lvgl_composites_straight_alpha_assets_over_the_declared_background() {
        let mut renderer = Renderer::new(&index(1)).unwrap();
        let mut picture = image(1, 0, 0);
        picture["style"] = json!("{\"width\":1,\"height\":1,\"backgroundColor\":\"#0000ff\"}");
        renderer
            .sync(&json!({"widgets":[node(0,None,"View",json!({})),picture]}))
            .unwrap();
        let pixels = frame(&mut renderer, 1, 1, |_| Ok(vec![255, 0, 0, 128]));
        assert!((126..=129).contains(&pixels[0]));
        assert_eq!(pixels[1], 0);
        assert!((126..=129).contains(&pixels[2]));
        assert_eq!(pixels[3], 255);
    }
}
