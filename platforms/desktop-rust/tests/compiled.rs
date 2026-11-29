// uVM native simulator journeys through compiled packages. Project license not selected.
use gtk::cairo::{Context, Format, ImageSurface};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use uvm_simulator::{renderer::Renderer, session::Session};

static NEXT: AtomicUsize = AtomicUsize::new(0);

struct Fixture(PathBuf);
impl Fixture {
    fn compile(source: &str, target: &str) -> Self {
        Self::compile_with_assets(source, target, "embedded")
    }

    fn compile_with_assets(source: &str, target: &str, assets: &str) -> Self {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let directory = root.join(".cache/rust-simulator-tests").join(format!(
            "{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&directory).unwrap();
        let file = directory.join("app.uvm");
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
                assets,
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
            .expect("Node.js and npm dependencies are required for compiled simulator tests");
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        Self(file)
    }
    fn session(&self) -> Session {
        Session::load(&self.0, uvm_runtime::DEFAULT_BUDGET).unwrap()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
        if let Some(parent) = self.0.parent() {
            for directory in ["assets", "parked-assets"] {
                let directory = parent.join(directory);
                if let Ok(entries) = std::fs::read_dir(&directory) {
                    for entry in entries.flatten() {
                        let _ = std::fs::remove_file(entry.path());
                    }
                    let _ = std::fs::remove_dir(directory);
                }
            }
            let _ = std::fs::remove_dir(parent);
        }
    }
}

fn state<'a>(session: &'a Session, name: &str) -> &'a Value {
    &session.snapshot["states"]
        .as_array()
        .unwrap()
        .iter()
        .find(|value| value["name"] == name)
        .unwrap()["value"]
}

fn paint(renderer: &mut Renderer, session: &Session, size: (u32, u32)) {
    renderer.sync(&session.snapshot).unwrap();
    draw(renderer, size, true, |id| session.load_asset(id));
}

#[test]
fn hosyond_slider_drags_update_brightness_without_clipping_controls() {
    let fixture = Fixture::compile("examples/hosyond-display/main.ts", "hosyond-esp32s3-2.8cap");
    let mut session = fixture.session();
    let mut renderer = Renderer::new(&session.assets).unwrap();
    paint(&mut renderer, &session, (320, 240));
    for widget in session.snapshot["widgets"].as_array().unwrap() {
        let id = widget["id"].as_u64().unwrap() as usize;
        let rect = renderer.node_rect(id).unwrap();
        assert!(
            rect.min.x >= 0.0 && rect.min.y >= 0.0 && rect.max.x <= 320.0 && rect.max.y <= 240.0,
            "Widget {id} {} falls outside the display: {rect:?}",
            widget["kind"]
        );
    }
    assert_eq!(session.snapshot["displayBrightness"], 100);
    let slider = renderer.visible_sliders()[0];
    let rect = renderer.hit_rect(slider).unwrap();
    let event = renderer.pointer_down(rect.min.x, rect.center().y).unwrap();
    session.command(&event.command()).unwrap();
    assert_eq!(session.snapshot["widgets"][slider]["value"], 0);
    assert_eq!(session.snapshot["displayBrightness"], 0);
    paint(&mut renderer, &session, (320, 240));
    let event = renderer
        .pointer_move(rect.max.x + 100.0, rect.center().y)
        .unwrap();
    session.command(&event.command()).unwrap();
    assert_eq!(session.snapshot["widgets"][slider]["value"], 100);
    assert_eq!(session.snapshot["displayBrightness"], 100);
    paint(&mut renderer, &session, (320, 240));
    let midpoint = rect.center().x - renderer.scale * 0.5;
    let event = renderer.pointer_up(midpoint, rect.center().y).unwrap();
    session.command(&event.command()).unwrap();
    assert_eq!(session.snapshot["widgets"][slider]["value"], 50);
    assert_eq!(session.snapshot["displayBrightness"], 50);
    assert!(renderer.pointer_move(rect.min.x, rect.center().y).is_none());
    session.command("reset").unwrap();
    assert_eq!(session.snapshot["displayBrightness"], 100);
}

fn draw(
    renderer: &mut Renderer,
    size: (u32, u32),
    enabled: bool,
    loader: impl FnMut(usize) -> Result<Vec<u8>, String>,
) {
    // Independent Cairo surfaces exercise actual painting without GTK init or
    // GTK widgets on parallel test threads. No window or graphics device opens.
    let mut surface = ImageSurface::create(Format::ARgb32, 1000, 700).unwrap();
    {
        let context = Context::new(&surface).unwrap();
        renderer
            .paint(
                &context,
                [1000.0, 700.0],
                size.0,
                size.1,
                enabled,
                100.0,
                loader,
            )
            .unwrap();
    }
    surface.flush();
    let pixels = surface.data().unwrap();
    let colors: std::collections::BTreeSet<_> = pixels
        .chunks_exact(4)
        .map(|pixel| u32::from_ne_bytes(pixel.try_into().unwrap()))
        .collect();
    assert!(
        colors.len() > 2,
        "The compiled UI must paint content beyond a flat display background"
    );
}

fn button_hit(session: &Session, renderer: &mut Renderer, text: &str) -> usize {
    let display = &session.snapshot["application"]["display"];
    let size = (
        display["width"].as_u64().unwrap() as u32,
        display["height"].as_u64().unwrap() as u32,
    );
    paint(renderer, session, size);
    let id = session.snapshot["widgets"]
        .as_array()
        .unwrap()
        .iter()
        .find(|widget| {
            widget["kind"] == "Button"
                && widget["text"] == text
                && renderer.is_visible(widget["id"].as_u64().unwrap() as usize)
        })
        .unwrap_or_else(|| panic!("No visible button {text:?}"))
        .get("id")
        .unwrap()
        .as_u64()
        .unwrap() as usize;
    let position = renderer.hit_rect(id).unwrap().center();
    assert_eq!(
        renderer.hit_test(position.x, position.y),
        Some(id),
        "Scaled Cairo hit testing must deliver the visible button {text:?}"
    );
    id
}

fn click(session: &mut Session, renderer: &mut Renderer, text: &str) {
    let id = button_hit(session, renderer, text);
    session.command(&format!("click {id}")).unwrap();
    assert_ne!(session.snapshot["faulted"], true);
}

#[test]
fn counter_and_gpio_execute_inside_native_session() {
    let fixture = Fixture::compile("examples/counter/main.ts", "uvm-esp32s3-reference");
    let mut session = fixture.session();
    let mut renderer = Renderer::new(&session.assets).unwrap();
    let button = button_hit(&session, &mut renderer, "Increase");
    let position = renderer.hit_rect(button).unwrap().center();
    assert_eq!(renderer.hit_test(-1.0, -1.0), None);
    draw(&mut renderer, (320, 240), false, |id| {
        session.load_asset(id)
    });
    assert_eq!(renderer.hit_test(position.x, position.y), None);
    paint(&mut renderer, &session, (320, 240));
    let clicked = renderer.hit_test(position.x, position.y).unwrap();
    assert_eq!(clicked, button);
    session.command(&format!("click {clicked}")).unwrap();
    assert_eq!(state(&session, "count"), 1);
    assert!(
        session.snapshot["widgets"]
            .as_array()
            .unwrap()
            .iter()
            .any(|widget| widget["text"] == "Double: 2")
    );
    session.command("reset").unwrap();
    assert_eq!(state(&session, "count"), 0);
    for (width, height) in [(320, 240), (240, 240)] {
        paint(&mut renderer, &session, (width, height));
        let buttons = renderer.visible_buttons();
        assert_eq!(buttons.len(), 3);
        for id in buttons {
            let rect = renderer.node_rect(id).unwrap();
            assert!(
                rect.min.x >= 0.0
                    && rect.min.y >= 0.0
                    && rect.max.x <= f64::from(width)
                    && rect.max.y <= f64::from(height),
                "Counter button {id} must fit the {width}x{height} logical display: {rect:?}"
            );
            let point = renderer.hit_rect(id).unwrap().center();
            assert_eq!(renderer.hit_test(point.x, point.y), Some(id));
        }
    }

    let fixture = Fixture::compile("examples/peripherals/main.tsx", "uvm-esp32s3-reference");
    let mut session = fixture.session();
    let mut renderer = Renderer::new(&session.assets).unwrap();
    session.command("gpio 6 0").unwrap();
    click(&mut session, &mut renderer, "Read input and drive LED");
    assert_eq!(state(&session, "output"), false);
    session.command("gpio 6 1").unwrap();
    click(&mut session, &mut renderer, "Read input and drive LED");
    assert_eq!(state(&session, "output"), true);
    assert!(
        session.command("gpio 7 0").is_err(),
        "Output pins cannot be toggled by the host"
    );
}

#[test]
fn native_session_keeps_console_panic_and_reset_behavior() {
    let fixture = Fixture::compile("examples/exceptions/main.tsx", "desktop");
    let mut session = fixture.session();
    let mut renderer = Renderer::new(&session.assets).unwrap();
    click(&mut session, &mut renderer, "Catch an error");
    assert!(
        session
            .logs
            .iter()
            .any(|entry| entry.level == "error" && entry.text.contains("recoverable"))
    );
    assert_eq!(
        session.logs.back().unwrap().text,
        "Caught-error cleanup complete"
    );
    let id = button_hit(&session, &mut renderer, "Throw uncaught error");
    session.command(&format!("click {id}")).unwrap();
    assert_eq!(session.snapshot["faulted"], true);
    assert!(
        session
            .logs
            .iter()
            .any(|entry| entry.level == "error" && entry.text.contains("uncaught"))
    );
    let cleanup = session
        .logs
        .iter()
        .position(|entry| entry.text == "Uncaught-error cleanup complete")
        .unwrap();
    let panic = session
        .logs
        .iter()
        .position(|entry| entry.text.starts_with("PANIC:"))
        .unwrap();
    assert!(
        cleanup < panic,
        "Finally output must appear before the host panic diagnostic"
    );
    session.command("reset").unwrap();
    assert_eq!(session.snapshot["faulted"], false);
    assert_eq!(state(&session, "status"), "Ready");
    paint(&mut renderer, &session, (320, 240));
}

#[test]
fn native_serial_session_delivers_binary_buffers_and_consumes_output_once() {
    let fixture = Fixture::compile("examples/serial/main.ts", "uvm-esp32s3-reference");
    let mut session = fixture.session();
    assert_eq!(
        session.take_serial_tx(),
        vec![(1, b"SilicTS serial ready\r\n".to_vec())]
    );
    assert!(session.take_serial_tx().is_empty());
    let bytes: Vec<u8> = (0..=255).collect();
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    session.command(&format!("serial 1 {hex}")).unwrap();
    assert_eq!(session.take_serial_tx(), vec![(1, bytes)]);
    assert_eq!(session.snapshot["serial"][0]["rxPending"], 0);
    assert!(session.take_serial_tx().is_empty());
    session.command("dispose").unwrap();
    assert!(session.snapshot["serial"].as_array().unwrap().is_empty());
    session.command("reset").unwrap();
    assert_eq!(
        session.take_serial_tx(),
        vec![(1, b"SilicTS serial ready\r\n".to_vec())]
    );
}

#[test]
fn smart_hub_pages_render_and_keep_state_assets_and_hidden_input_guards() {
    let fixture = Fixture::compile("examples/smart-hub/main.ts", "desktop");
    let mut session = fixture.session();
    let mut renderer = Renderer::new(&session.assets).unwrap();
    let assets = session.assets.clone();
    let initial = session.snapshot["states"].clone();
    paint(&mut renderer, &session, (800, 480));
    for (label, page) in [
        ("Manage charging →", 1),
        ("Your devices →", 2),
        ("Energy insights →", 3),
        ("Find your comfort →", 4),
    ] {
        click(&mut session, &mut renderer, label);
        assert_eq!(state(&session, "page"), page);
        paint(&mut renderer, &session, (800, 480));
        for id in renderer.visible_buttons() {
            let rect = renderer
                .node_rect(id)
                .expect("visible button has a layout rectangle");
            assert!(
                rect.min.x >= -0.1
                    && rect.min.y >= -0.1
                    && rect.max.x <= 800.1
                    && rect.max.y <= 480.1,
                "button {id} outside display: {rect:?}"
            );
        }
        if page == 1 {
            click(&mut session, &mut renderer, "Start charging");
            click(&mut session, &mut renderer, "Advance 15 min →");
            assert_eq!(state(&session, "battery"), 67);
        } else if page == 3 {
            click(&mut session, &mut renderer, "This week");
            assert_eq!(state(&session, "period"), 1);
        }
        click(&mut session, &mut renderer, "← Overview");
        paint(&mut renderer, &session, (800, 480));
        let hidden = session.snapshot["widgets"]
            .as_array()
            .unwrap()
            .iter()
            .find(|widget| widget["text"] == "Advance 15 min →")
            .unwrap()["id"]
            .as_u64()
            .unwrap();
        assert!(!renderer.is_visible(hidden as usize));
        assert!(renderer.hit_rect(hidden as usize).is_none());
        assert!(session.command(&format!("click {hidden}")).is_err());
        assert_eq!(session.assets, assets);
    }
    assert_eq!(state(&session, "battery"), 67);
    session.command("reset").unwrap();
    assert_eq!(session.snapshot["states"], initial);
    paint(&mut renderer, &session, (800, 480));
}

#[test]
fn external_assets_are_metadata_only_until_visible_and_reads_preserve_vm_diagnostics() {
    let fixture = Fixture::compile_with_assets("examples/smart-hub/main.ts", "desktop", "external");
    let directory = fixture.0.parent().unwrap();
    let assets_directory = directory.join("assets");
    let parked = directory.join("parked-assets");
    // This generated fixture stays inside the workspace. A successful startup
    // while every sidecar is absent proves package loading never opens pixels.
    std::fs::rename(&assets_directory, &parked).unwrap();
    let result = Session::load(&fixture.0, uvm_runtime::DEFAULT_BUDGET);
    std::fs::rename(&parked, &assets_directory).unwrap();
    let mut session = result.unwrap();
    let records = session.assets["assets"].as_array().unwrap();
    assert!(records.len() >= 7);
    assert!(
        records
            .iter()
            .all(|asset| asset["storage"] == "external" && asset.get("data").is_none())
    );
    assert!(session.assets.to_string().len() < 4096);
    let total: usize = records
        .iter()
        .map(|asset| asset["byteLength"].as_u64().unwrap() as usize)
        .sum();
    let mut renderer = Renderer::new(&session.assets).unwrap();
    assert_eq!(renderer.texture_count(), 0);
    assert_eq!(renderer.resident_bytes(), 0);
    renderer.sync(&session.snapshot).unwrap();
    let visible: std::collections::BTreeSet<_> = session.snapshot["widgets"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|widget| {
            widget["kind"] == "Image"
                && renderer.is_visible(widget["id"].as_u64().unwrap() as usize)
        })
        .map(|widget| widget["asset"].as_u64().unwrap() as usize)
        .collect();
    assert!(
        visible.len() < records.len(),
        "Charts on hidden pages must remain unloaded"
    );
    let hidden = records
        .iter()
        .find(|asset| !visible.contains(&(asset["id"].as_u64().unwrap() as usize)))
        .unwrap();
    let hidden_id = hidden["id"].as_u64().unwrap() as usize;
    let hidden_path = directory.join(hidden["path"].as_str().unwrap());
    let hidden_bytes = std::fs::read(&hidden_path).unwrap();
    std::fs::remove_file(&hidden_path).unwrap();

    let snapshot = session.snapshot.clone();
    let logs = session.logs.clone();
    let mut reads = Vec::new();
    draw(&mut renderer, (800, 480), true, |id| {
        reads.push(id);
        session.load_asset(id)
    });
    assert_eq!(
        reads.into_iter().collect::<std::collections::BTreeSet<_>>(),
        visible
    );
    assert_eq!(renderer.texture_count(), visible.len());
    assert!(renderer.resident_bytes() < total);
    assert_eq!(session.snapshot, snapshot);
    assert_eq!(session.logs, logs);
    assert!(session.take_serial_tx().is_empty());
    assert!(
        session.load_asset(hidden_id).is_err(),
        "Missing external files must fail only on demand"
    );
    std::fs::write(&hidden_path, &hidden_bytes).unwrap();
    assert_eq!(session.load_asset(hidden_id).unwrap(), hidden_bytes);

    // Page navigation brings charts into the resident set; reset/disposal must
    // release those textures while retaining small, immutable asset metadata.
    click(&mut session, &mut renderer, "Energy insights →");
    paint(&mut renderer, &session, (800, 480));
    assert!(renderer.texture_count() > visible.len());
    session.command("reset").unwrap();
    renderer.clear();
    renderer.sync(&session.snapshot).unwrap();
    assert_eq!(renderer.resident_bytes(), 0);
    paint(&mut renderer, &session, (800, 480));
    session.command("dispose").unwrap();
    renderer.sync(&session.snapshot).unwrap();
    assert_eq!(renderer.texture_count(), 0);
    assert_eq!(renderer.resident_bytes(), 0);
}
