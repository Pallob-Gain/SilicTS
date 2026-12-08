// uVM firmware renderer snapshot regressions. Project license not selected.
use serde_json::Value;
use std::cell::Cell;
use std::io::{self, Cursor, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::rc::Rc;
use std::sync::atomic::{AtomicUsize, Ordering};
use uvm_lvgl::{PixelFormat, Renderer};
use uvm_runtime::{DEFAULT_BUDGET, ExternalAssetSource, Package, Runtime};

static NEXT: AtomicUsize = AtomicUsize::new(0);

struct Fixture(PathBuf);
impl Fixture {
    fn compile(source: &str, storage: &str) -> Self {
        Self::compile_for(source, storage, "uvm-esp32s3-reference")
    }
    fn compile_for(source: &str, storage: &str, target: &str) -> Self {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let directory = root.join(".cache/lvgl-firmware-tests").join(format!(
            "{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&directory).unwrap();
        let file = directory.join("application.uvm");
        let mut command = Command::new("node");
        command
            .current_dir(&root)
            .args([
                "tools/silicts.mjs",
                "build",
                source,
                "--target",
                target,
                "--assets",
                storage,
                "-o",
            ])
            .arg(&file);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        let output = command
            .output()
            .expect("Node.js and project dependencies are required");
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        Self(file)
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
        if let Some(directory) = self.0.parent() {
            let assets = directory.join("assets");
            if let Ok(entries) = std::fs::read_dir(&assets) {
                for entry in entries.flatten() {
                    let _ = std::fs::remove_file(entry.path());
                }
                let _ = std::fs::remove_dir(assets);
            }
            let _ = std::fs::remove_dir(directory);
        }
    }
}

struct PackageReads {
    bytes: Cursor<Vec<u8>>,
    read_bytes: Rc<Cell<usize>>,
}
impl Read for PackageReads {
    fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
        let count = self.bytes.read(output)?;
        self.read_bytes.set(self.read_bytes.get() + count);
        Ok(count)
    }
}
impl Seek for PackageReads {
    fn seek(&mut self, position: SeekFrom) -> io::Result<u64> {
        self.bytes.seek(position)
    }
}
struct FileAssets {
    directory: PathBuf,
    opens: Rc<Cell<usize>>,
}
impl ExternalAssetSource for FileAssets {
    fn open(&self, path: &str) -> Result<Box<dyn Read>, String> {
        self.opens.set(self.opens.get() + 1);
        std::fs::File::open(self.directory.join(path))
            .map(|file| Box::new(file) as Box<dyn Read>)
            .map_err(|error| error.to_string())
    }
}

fn install_fonts(renderer: &mut Renderer, runtime: &Runtime) {
    if let Some(default) = runtime.default_font_family() {
        let fonts = runtime
            .font_descriptors()
            .iter()
            .map(|f| Box::new(runtime.load_font(f.id).unwrap()) as Box<dyn AsRef<[u8]>>)
            .collect();
        let families = runtime
            .font_families()
            .iter()
            .map(|f| uvm_lvgl::FontFamily {
                normal: f.normal,
                bold: f.bold,
            })
            .collect();
        // Runtime validates the complete supported TTF profile and owns stable bytes.
        unsafe { renderer.install_fonts(fonts, families, default).unwrap() };
    }
}

fn rgb565_frame(renderer: &mut Renderer, runtime: &Runtime) -> Vec<u8> {
    let mut pixels = Vec::new();
    renderer
        .render(
            320,
            240,
            !runtime.is_faulted(),
            |id| runtime.read_asset(id),
            |area, bytes| {
                assert!(area.y2 - area.y1 + 1 <= 32);
                assert_eq!(
                    bytes.len(),
                    ((area.x2 - area.x1 + 1) * (area.y2 - area.y1 + 1) * 2) as usize
                );
                pixels.extend_from_slice(bytes);
                Ok(())
            },
        )
        .unwrap();
    assert!(!pixels.is_empty());
    assert!(pixels.chunks_exact(2).any(|pixel| pixel != &pixels[..2]));
    pixels
}

fn snapshot(runtime: &Runtime) -> Value {
    serde_json::from_str(&runtime.snapshot_json().unwrap()).unwrap()
}

fn firmware_render(storage: &str) {
    let fixture = Fixture::compile("examples/firmware/main.tsx", storage);
    let reads = Rc::new(Cell::new(0));
    let opens = Rc::new(Cell::new(0));
    let mut package = Package::from_reader(PackageReads {
        bytes: Cursor::new(std::fs::read(&fixture.0).unwrap()),
        read_bytes: reads.clone(),
    })
    .unwrap();
    package.set_asset_source(Box::new(FileAssets {
        directory: fixture.0.parent().unwrap().to_owned(),
        opens: opens.clone(),
    }));
    let mut runtime = Runtime::new(package, DEFAULT_BUDGET).unwrap();
    let initial = snapshot(&runtime);
    assert_eq!(initial["assets"].as_array().unwrap().len(), 1);
    assert!(initial["assets"][0].get("data").is_none());
    // This is the original firmware mistake: the array has no protocol envelope.
    assert!(Renderer::with_cache_budget(&initial["assets"], 1024 * 1024).is_err());
    let mut renderer = Renderer::from_snapshot_with_cache_budget(&initial, 1024 * 1024).unwrap();
    install_fonts(&mut renderer, &runtime);
    let before = reads.get();
    let font_opens = opens.get();
    renderer.set_pixel_format(PixelFormat::Rgb565);
    renderer.sync(&initial).unwrap();
    assert_eq!(renderer.resident_bytes(), 0);
    assert_eq!(reads.get(), before);
    assert_eq!(opens.get(), font_opens);
    let first_frame = rgb565_frame(&mut renderer, &runtime);
    // Board targets compile the 24x24 translucent image to RGB565A8 (3 bytes per pixel).
    assert_eq!(initial["assets"][0]["kind"], "rgb565a8");
    assert_eq!(renderer.resident_bytes(), 1728);
    assert_eq!(opens.get(), font_opens + usize::from(storage == "external"));
    if storage == "external" {
        assert_eq!(reads.get(), before);
    } else {
        assert!(reads.get() >= before + 1728);
    }
    let read_after_frame = reads.get();
    let increase = initial["widgets"]
        .as_array()
        .unwrap()
        .iter()
        .find(|widget| widget["kind"] == "Button" && widget["text"] == "Increase")
        .unwrap()["id"]
        .as_u64()
        .unwrap();
    runtime.command(&format!("click {increase}"));
    renderer.sync(&snapshot(&runtime)).unwrap();
    let changed = rgb565_frame(&mut renderer, &runtime);
    assert_ne!(
        first_frame, changed,
        "The compiled callback must change rendered pixels"
    );
    assert_eq!(reads.get(), read_after_frame);
    assert_eq!(opens.get(), font_opens + usize::from(storage == "external"));
    renderer.clear();
    assert_eq!(renderer.resident_bytes(), 0);
    runtime.command("reset");
    let reset = snapshot(&runtime);
    let mut remounted = Renderer::from_snapshot_with_cache_budget(&reset, 1024 * 1024).unwrap();
    install_fonts(&mut remounted, &runtime);
    let before_reset = reads.get();
    let reset_opens = opens.get();
    remounted.set_pixel_format(PixelFormat::Rgb565);
    remounted.sync(&reset).unwrap();
    assert_eq!(reads.get(), before_reset);
    assert_eq!(rgb565_frame(&mut remounted, &runtime), first_frame);
    assert_eq!(
        opens.get(),
        reset_opens + usize::from(storage == "external")
    );
}

#[test]
fn external_firmware_snapshot_renders_without_preloading_assets() {
    firmware_render("external");
}

#[test]
fn embedded_firmware_snapshot_renders_without_preloading_assets() {
    firmware_render("embedded");
}

#[test]
fn firmware_snapshot_without_assets_initializes_and_renders() {
    let fixture = Fixture::compile("examples/counter/main.ts", "embedded");
    let package = Package::from_reader(std::fs::File::open(&fixture.0).unwrap()).unwrap();
    let runtime = Runtime::new(package, DEFAULT_BUDGET).unwrap();
    let snapshot = snapshot(&runtime);
    assert_eq!(snapshot["assets"].as_array().unwrap().len(), 0);
    let mut renderer = Renderer::from_snapshot_with_cache_budget(&snapshot, 1024 * 1024).unwrap();
    install_fonts(&mut renderer, &runtime);
    renderer.set_pixel_format(PixelFormat::Rgb565);
    renderer.sync(&snapshot).unwrap();
    rgb565_frame(&mut renderer, &runtime);
    assert_eq!(renderer.asset_count(), 0);
    assert_eq!(renderer.resident_bytes(), 0);
    let mut invalid = snapshot.clone();
    invalid["type"] = Value::from("asset-index");
    assert!(Renderer::from_snapshot_with_cache_budget(&invalid, 1024 * 1024).is_err());
}

/// Board targets compile images to the panel's RGB565 format at build time. On
/// an RGB565 frame they must draw what the runtime-converted RGBA8 image drew.
/// Every image in the example is scaled. LVGL scales in strips of rows sized by
/// bytes per pixel (8 rows of ARGB8888 or 10 of RGB565A8 here), and each strip
/// rounds its source-row step separately, so a few rows inside the images may
/// sample the neighbouring source row and differ by more than one step;
/// everything else must match.
#[test]
fn panel_format_images_match_rgba8_on_rgb565_frames() {
    let frame = |target: &str| {
        let fixture = Fixture::compile_for("examples/assets/main.tsx", "embedded", target);
        let package = Package::from_reader(std::fs::File::open(&fixture.0).unwrap()).unwrap();
        let runtime = Runtime::new(package, DEFAULT_BUDGET).unwrap();
        let snapshot = snapshot(&runtime);
        let mut renderer =
            Renderer::from_snapshot_with_cache_budget(&snapshot, 1024 * 1024).unwrap();
        install_fonts(&mut renderer, &runtime);
        renderer.set_pixel_format(PixelFormat::Rgb565);
        renderer.sync(&snapshot).unwrap();
        let kinds: Vec<_> = snapshot["assets"]
            .as_array()
            .unwrap()
            .iter()
            .map(|asset| asset["kind"].as_str().unwrap().to_owned())
            .collect();
        (kinds, rgb565_frame(&mut renderer, &runtime))
    };
    // A translucent chip and an opaque landscape drawn at its size, contained,
    // covered and stretched.
    let (rgba_kinds, rgba) = frame("desktop");
    let (panel_kinds, panel) = frame("uvm-esp32s3-reference");
    assert_eq!(rgba_kinds, ["rgba8", "rgba8"]);
    assert_eq!(panel_kinds, ["rgb565a8", "rgb565"]);
    assert_eq!(rgba.len(), panel.len());
    let channels = |pixel: &[u8]| {
        let value = u16::from_le_bytes([pixel[0], pixel[1]]);
        [value >> 11, (value >> 5) & 63, value & 31]
    };
    // Padding 16: the 24px chip drawn 40 wide, then after a 10px gap a row of
    // three 80x64 landscape boxes 12px apart.
    let images = [(16, 16, 40, 40), (16, 66, 80 * 3 + 12 * 2, 64)];
    let inside = |x: usize, y: usize| {
        images.iter().any(|&(left, top, width, height)| {
            (left..left + width).contains(&x) && (top..top + height).contains(&y)
        })
    };
    let area: usize = images
        .iter()
        .map(|&(_, _, width, height)| width * height)
        .sum();
    let (mut differing, mut large) = (0, 0);
    for (index, (a, b)) in rgba.chunks_exact(2).zip(panel.chunks_exact(2)).enumerate() {
        if a == b {
            continue;
        }
        let (x, y) = (index % 320, index / 320);
        assert!(inside(x, y), "pixel {x},{y} outside the images differs");
        differing += 1;
        let (a, b) = (channels(a), channels(b));
        if (0..3).any(|channel| a[channel].abs_diff(b[channel]) > 1) {
            large += 1;
        }
    }
    assert!(
        large * 100 <= area,
        "{large} of {area} image pixels differ by more than one step"
    );
    assert!(
        differing * 4 <= area,
        "{differing} of {area} image pixels differ"
    );
}
