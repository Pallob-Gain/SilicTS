// SilicTS Music spectrum composition regression. Project license not selected.
// Compile the real Player/Canvas modules, then inspect native RGB565 output.
use serde_json::Value;
use std::{fs, io::BufReader, path::Path, process::Command};
use uvm_lvgl::{PixelFormat, Renderer};
use uvm_runtime::{Package, Runtime};

fn run(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let output = command
        .output()
        .expect("Node and project dependencies are required");
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

fn settle(runtime: &mut Runtime) {
    for _ in 0..64 {
        if !runtime.has_pending_events() {
            return;
        }
        runtime.poll_events();
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    panic!("bounded spectrum continuations did not settle");
}

fn render(renderer: &mut Renderer, runtime: &Runtime) -> Vec<u8> {
    let mut pixels = vec![0; 320 * 240 * 2];
    renderer
        .render(
            320,
            240,
            true,
            |id| runtime.read_asset(id),
            |area, bytes| {
                for row in 0..area.height() {
                    let destination = ((area.y1 as usize + row) * 320 + area.x1 as usize) * 2;
                    let length = area.width() * 2;
                    pixels[destination..destination + length]
                        .copy_from_slice(&bytes[row * length..(row + 1) * length]);
                }
                Ok(())
            },
        )
        .unwrap();
    pixels
}

fn rgb(pixels: &[u8], x: usize, y: usize) -> [u8; 3] {
    let index = (y * 320 + x) * 2;
    let color = u16::from_le_bytes([pixels[index], pixels[index + 1]]);
    [
        (((color >> 11) & 31) * 255 / 31) as u8,
        (((color >> 5) & 63) * 255 / 63) as u8,
        ((color & 31) * 255 / 31) as u8,
    ]
}
/// The ring's colours run from pale lilac (#e9dbfc, silence) to blue (#6f8af6):
/// blue stays saturated while green trails it. White and grey never qualify.
fn ring_color(color: [u8; 3]) -> bool {
    let [_, g, b] = color.map(i32::from);
    b >= 230 && b - g >= 30
}
fn capture(path: &Path, pixels: &[u8]) {
    let mut bmp = vec![0u8; 54];
    bmp[0..2].copy_from_slice(b"BM");
    bmp[2..6].copy_from_slice(&(54u32 + 320 * 240 * 4).to_le_bytes());
    bmp[10..14].copy_from_slice(&54u32.to_le_bytes());
    bmp[14..18].copy_from_slice(&40u32.to_le_bytes());
    bmp[18..22].copy_from_slice(&320i32.to_le_bytes());
    bmp[22..26].copy_from_slice(&(-240i32).to_le_bytes());
    bmp[26..28].copy_from_slice(&1u16.to_le_bytes());
    bmp[28..30].copy_from_slice(&32u16.to_le_bytes());
    for y in 0..240 {
        for x in 0..320 {
            let [r, g, b] = rgb(pixels, x, y);
            bmp.extend([b, g, r, 255]);
        }
    }
    fs::write(path, bmp).unwrap();
}

#[test]
fn music_cover_keeps_all_forty_radial_bars_visible_in_native_rgb565() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let directory = root
        .join(".cache/lvgl-music-tests")
        .join(format!("ring-{}", std::process::id()));
    fs::create_dir_all(&directory).unwrap();
    let entry = directory.join("main.tsx");
    let music = root
        .join("examples/music")
        .canonicalize()
        .unwrap()
        .to_string_lossy()
        .replace('\\', "/");
    let music = music.strip_prefix("//?/").unwrap_or(&music);
    fs::write(&entry,format!(r#"
import {{View,Button,render,state}} from '@silicts/ui';
import {{Player}} from '{music}/screens/player';
import {{display}} from '{music}/display';
import {{drawSpectrum,clearSpectrum}} from '{music}/canvas';
const levels = new Float32Array(8);
function App() {{
 const playing=state(true), cover=state(0), number=state(0), text=state('Test'), yes=state(true);
 return <View style={{{{width:320,height:240,backgroundColor:'#ffffff'}}}}>
  <Player playing={{playing}} stepRequest={{number}} seekRequest={{number}}
   title={{text}} artist={{text}} detail={{text}} cover={{cover}} position={{number}}
   elapsed={{text}} seekable={{yes}} status={{text}} />
  <Button onClick={{()=>{{cover.value=(cover.value+1)%3;levels.fill(100);drawSpectrum(levels);}}}}>Next test cover</Button>
  <Button onClick={{()=>{{levels.fill(100);drawSpectrum(levels);clearSpectrum();}}}}>Cancel test frame</Button>
 </View>;
}}
render(App,{{display}});
drawSpectrum(levels);
"#)).unwrap();
    let package = directory.join("ring.uvm");
    run(Command::new("node")
        .current_dir(&root)
        .args(["tools/silicts.mjs", "build"])
        .arg(&entry)
        .args(["--target", "ES3C28P", "--assets", "embedded", "-o"])
        .arg(&package));
    let package = Package::from_reader(BufReader::new(fs::File::open(package).unwrap())).unwrap();
    let mut runtime = Runtime::new(package, 0).unwrap();
    settle(&mut runtime);
    let mut snapshot: Value = serde_json::from_str(&runtime.snapshot_json().unwrap()).unwrap();
    assert_ne!(snapshot["faulted"], true, "{}", snapshot["failure"]);
    let mut renderer =
        Renderer::from_snapshot_with_cache_budget(&snapshot, 4 * 1024 * 1024).unwrap();
    if let Some(default) = runtime.default_font_family() {
        let fonts = runtime
            .font_descriptors()
            .iter()
            .map(|font| {
                runtime
                    .load_font(font.id)
                    .map(|owner| Box::new(owner) as Box<dyn AsRef<[u8]>>)
            })
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        let families = runtime
            .font_families()
            .iter()
            .map(|font| uvm_lvgl::FontFamily {
                normal: font.normal,
                bold: font.bold,
            })
            .collect();
        // Runtime validates the exact immutable bytes retained by the renderer.
        unsafe {
            renderer.install_fonts(fonts, families, default).unwrap();
        }
    }
    renderer.set_pixel_format(PixelFormat::Rgb565);
    let canvas = snapshot["widgets"]
        .as_array()
        .unwrap()
        .iter()
        .find(|w| w["kind"] == "Canvas")
        .unwrap()["id"]
        .as_u64()
        .unwrap() as usize;
    let advance = snapshot["widgets"]
        .as_array()
        .unwrap()
        .iter()
        .find(|w| w["text"] == "Next test cover")
        .unwrap()["id"]
        .as_u64()
        .unwrap();
    let cancel = snapshot["widgets"]
        .as_array()
        .unwrap()
        .iter()
        .find(|w| w["text"] == "Cancel test frame")
        .unwrap()["id"]
        .as_u64()
        .unwrap();
    let mut baseline = Vec::new();
    let mut active_outer_pixels = 0;
    for sample in 0..4 {
        renderer.sync(&snapshot).unwrap();
        let pixels = render(&mut renderer, &runtime);
        if sample == 0 {
            baseline = pixels.clone();
        }
        let path = directory.join(format!(
            "cover-{}-{}.bmp",
            sample % 3,
            if sample == 0 { "silent" } else { "active" }
        ));
        capture(&path, &pixels);
        let bounds = renderer.native_rect(canvas).unwrap();
        assert_eq!(bounds.width(), 146.0);
        let center = bounds.center();
        // The actual circular cover is 112px across. Bars must remain visible
        // immediately outside it at every angle, including inside its square
        // transparent corners. Checking geometry bytes alone misses occlusion.
        // Bar centres sit 4.5 degrees clockwise of each 9-degree step from the top.
        let mut missing = Vec::new();
        for bar in 0..40 {
            let angle = std::f64::consts::TAU * (bar as f64 + 0.5) / 40.0;
            let x = (center.x + angle.sin() * 57.5).round() as i32;
            let y = (center.y - angle.cos() * 57.5).round() as i32;
            let visible = (-1..=1).any(|dy| {
                (-1..=1).any(|dx| ring_color(rgb(&pixels, (x + dx) as usize, (y + dy) as usize)))
            });
            if !visible {
                missing.push(bar);
            }
        }
        assert!(
            missing.is_empty(),
            "cover{} sample{sample}: bars hidden at indices{missing:?}; capture={}",
            sample % 3,
            path.display()
        );
        let outer = (bounds.min.y as usize..bounds.max.y as usize)
            .flat_map(|y| (bounds.min.x as usize..bounds.max.x as usize).map(move |x| (x, y)))
            .filter(|(x, y)| {
                let radius =
                    ((*x as f64 - center.x).powi(2) + (*y as f64 - center.y).powi(2)).sqrt();
                radius > 61.0 && ring_color(rgb(&pixels, *x, *y))
            })
            .count();
        if sample == 0 {
            assert_eq!(outer, 0, "silence should retain short baseline bars");
        } else {
            active_outer_pixels += outer;
        }
        runtime
            .acknowledge_canvas(canvas, renderer.canvas_sequence(canvas))
            .unwrap();
        if sample != 3 {
            snapshot = serde_json::from_str(&runtime.command(&format!("click {advance}")).unwrap())
                .unwrap();
            assert_ne!(snapshot["faulted"], true, "{}", snapshot["failure"]);
            assert_eq!(
                snapshot["widgets"][canvas]["value"]["commands"]
                    .as_array()
                    .unwrap()
                    .len(),
                0,
                "a yielded partial frame must not submit Canvas geometry"
            );
            settle(&mut runtime);
            snapshot = serde_json::from_str(&runtime.snapshot_json().unwrap()).unwrap();
            assert_ne!(snapshot["faulted"], true, "{}", snapshot["failure"]);
        }
    }
    // A pause/clear during the first chunk publishes cached silence immediately.
    // Later continuations of the cancelled frame may not publish stale bars.
    snapshot = serde_json::from_str(&runtime.command(&format!("click {cancel}")).unwrap()).unwrap();
    renderer.sync(&snapshot).unwrap();
    let cleared = render(&mut renderer, &runtime);
    let bounds = renderer.native_rect(canvas).unwrap();
    for y in bounds.min.y as usize..bounds.max.y as usize {
        let start = (y * 320 + bounds.min.x as usize) * 2;
        let end = (y * 320 + bounds.max.x as usize) * 2;
        assert_eq!(
            &cleared[start..end],
            &baseline[start..end],
            "clear must restore the complete baseline"
        );
    }
    let cleared_sequence = renderer.canvas_sequence(canvas);
    runtime
        .acknowledge_canvas(canvas, cleared_sequence)
        .unwrap();
    settle(&mut runtime);
    snapshot = serde_json::from_str(&runtime.snapshot_json().unwrap()).unwrap();
    assert_ne!(snapshot["faulted"], true, "{}", snapshot["failure"]);
    assert!(
        snapshot["widgets"][canvas]["value"]["commands"]
            .as_array()
            .unwrap()
            .is_empty(),
        "cancelled continuation published stale geometry"
    );
    renderer.sync(&snapshot).unwrap();
    assert_eq!(render(&mut renderer, &runtime), cleared);
    assert_eq!(renderer.canvas_sequence(canvas), cleared_sequence);
    assert!(
        active_outer_pixels > 100,
        "active audio must lengthen the visible bars"
    );
    println!("Native Music ring captures: {}", directory.display());
}
