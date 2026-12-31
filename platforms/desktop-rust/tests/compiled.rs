// uVM native simulator journeys through compiled packages. Project license not selected.
use gtk::cairo::{Context, Format, ImageSurface};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use uvm_runtime::protocol::{Scalar, WidgetRecord};
use uvm_simulator::{renderer::Renderer, session::Session, viewport::Zoom};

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

    fn smart_hub(size: (u32, u32), assets: &str) -> Self {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let directory = root.join(".cache/rust-simulator-tests").join(format!(
            "{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&directory).unwrap();
        let file = directory.join("app.uvm");
        // Compile the real example and imported pages. Only the display setup
        // changes, so these checks exercise its display-derived layout values.
        let script = r#"
            import fs from 'node:fs';
            import path from 'node:path';
            import { compileFileArtifact } from './compiler/index.mjs';
            const [width, height, assets, output] = process.argv.slice(1);
            const artifact = compileFileArtifact('examples/smart-hub/src/main.ts', {
                target: 'desktop', assets,
                files: { 'display.ts': `
                    import { createDisplay } from '@silicts/display';
                    import { createTouch } from '@silicts/touch';
                    export const touch = createTouch();
                    export const display = createDisplay({ driver: 'virtual',
                        width: ${Number(width)}, height: ${Number(height)}, rotation: 0, touch });
                ` },
            });
            for (const asset of artifact.assets) {
                if (!/^assets\/[0-9a-f]{64}\.(rgba8|bin|ttf)$/.test(asset.path))
                    throw new Error('Invalid generated asset path');
                const file = path.join(path.dirname(output), asset.path);
                fs.mkdirSync(path.dirname(file), { recursive: true });
                fs.writeFileSync(file, asset.data);
            }
            fs.writeFileSync(output, artifact.binary);
        "#;
        let mut command = Command::new("node");
        command
            .current_dir(&root)
            .args(["--input-type=module", "-e", script])
            .arg(size.0.to_string())
            .arg(size.1.to_string())
            .arg(assets)
            .arg(&file);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        let output = command
            .output()
            .expect("Node.js is required for GUI fixtures");
        assert!(
            output.status.success(),
            "Smart Hub {}x{} compilation: {}",
            size.0,
            size.1,
            String::from_utf8_lossy(&output.stderr)
        );
        Self(file)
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

fn state(session: &Session, name: &str) -> Scalar {
    session
        .snapshot
        .states
        .iter()
        .find(|(state, _)| state == name)
        .unwrap()
        .1
        .clone()
}

fn i32_state(value: i32) -> Scalar {
    Scalar::Primitive {
        kind: 6,
        bits: u64::from(value as u32),
    }
}

/// A slider/progress or numeric control value.
fn widget_value(session: &Session, id: usize) -> f64 {
    let widget = &session.snapshot.widgets[id];
    match (&widget.progress, &widget.control) {
        (Some((_, value)), _) => *value,
        (None, Some((_, Scalar::Number(value)))) => *value,
        _ => panic!("widget {id} has no numeric value"),
    }
}

/// Widgets with their IDs (the snapshot lists widgets in ID order).
fn widgets(session: &Session) -> impl Iterator<Item = (usize, &WidgetRecord)> {
    session.snapshot.widgets.iter().enumerate()
}

fn display_size(session: &Session) -> (u32, u32) {
    let display = &session.application["display"];
    (
        display["width"].as_u64().unwrap() as u32,
        display["height"].as_u64().unwrap() as u32,
    )
}

fn new_renderer(session: &Session) -> Renderer {
    let mut renderer = Renderer::new(session.asset_descriptors()).unwrap();
    session.install_fonts(&mut renderer).unwrap();
    renderer
}

fn paint(renderer: &mut Renderer, session: &Session, size: (u32, u32)) {
    renderer.sync(&session.snapshot, session.scene).unwrap();
    draw(renderer, size, true, |id| session.load_asset(id));
}

#[test]
fn hosyond_slider_drags_update_brightness_without_clipping_controls() {
    let fixture = Fixture::compile("examples/display/src/main.ts", "hosyond-esp32s3-2.8cap");
    let mut session = fixture.session();
    let mut renderer = new_renderer(&session);
    paint(&mut renderer, &session, (320, 240));
    for (id, widget) in widgets(&session) {
        let rect = renderer.node_rect(id).unwrap();
        assert!(
            rect.min.x >= 0.0 && rect.min.y >= 0.0 && rect.max.x <= 320.0 && rect.max.y <= 240.0,
            "Widget {id} {} falls outside the display: {rect:?}",
            widget.kind_name()
        );
    }
    assert_eq!(session.snapshot.display_brightness, Some(100.0));
    let slider = renderer.visible_sliders()[0];
    let rect = renderer.hit_rect(slider).unwrap();
    let event = renderer.pointer_down(rect.min.x, rect.center().y).unwrap();
    session.input(event).unwrap();
    assert_eq!(widget_value(&session, slider), 0.0);
    assert_eq!(session.snapshot.display_brightness, Some(0.0));
    paint(&mut renderer, &session, (320, 240));
    let event = renderer
        .pointer_move(rect.max.x + 100.0, rect.center().y)
        .unwrap();
    session.input(event).unwrap();
    assert_eq!(widget_value(&session, slider), 100.0);
    assert_eq!(session.snapshot.display_brightness, Some(100.0));
    paint(&mut renderer, &session, (320, 240));
    let midpoint = rect.center().x - renderer.scale * 0.5;
    let event = renderer.pointer_up(midpoint, rect.center().y).unwrap();
    session.input(event).unwrap();
    assert_eq!(widget_value(&session, slider), 50.0);
    assert_eq!(session.snapshot.display_brightness, Some(50.0));
    assert!(renderer.pointer_move(rect.min.x, rect.center().y).is_none());
    session.command("reset").unwrap();
    assert_eq!(session.snapshot.display_brightness, Some(100.0));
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
    let stride = surface.stride() as usize;
    let pixels = surface.data().unwrap();
    // Inspect only application pixels: the simulator's frame and workspace
    // must not make a blank LVGL framebuffer look like a successful render.
    let panel = Zoom::Native
        .layout([1000.0, 700.0], size.0, size.1, 1.0)
        .panel;
    let mut colors = std::collections::BTreeSet::new();
    for y in panel.min.y.max(0.0) as usize..panel.max.y.min(700.0) as usize {
        for x in panel.min.x.max(0.0) as usize..panel.max.x.min(1000.0) as usize {
            let start = y * stride + x * 4;
            colors.insert(u32::from_ne_bytes(
                pixels[start..start + 4].try_into().unwrap(),
            ));
        }
    }
    assert!(
        colors.len() > 2,
        "The compiled UI must paint content beyond a flat display background"
    );
}

fn has_text(widget: &WidgetRecord, text: &str) -> bool {
    widget.text.split_whitespace().eq(text.split_whitespace())
}

fn button_hit(session: &Session, renderer: &mut Renderer, text: &str) -> usize {
    paint(renderer, session, display_size(session));
    let id = widgets(session)
        .find(|(id, widget)| {
            widget.kind_name() == "Button" && has_text(widget, text) && renderer.is_visible(*id)
        })
        .unwrap_or_else(|| panic!("No visible button {text:?}"))
        .0;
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
    assert!(!session.snapshot.faulted, "{}", session.failure_text());
}

#[test]
fn counter_and_gpio_execute_inside_native_session() {
    let fixture = Fixture::compile("examples/counter/src/main.ts", "uvm-esp32s3-reference");
    let mut session = fixture.session();
    let mut renderer = new_renderer(&session);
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
    assert_eq!(state(&session, "count"), i32_state(1));
    assert!(
        session
            .snapshot
            .widgets
            .iter()
            .any(|widget| widget.text == "Double: 2")
    );
    session.command("reset").unwrap();
    assert_eq!(state(&session, "count"), i32_state(0));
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

    let fixture = Fixture::compile("examples/peripherals/src/main.tsx", "uvm-esp32s3-reference");
    let mut session = fixture.session();
    let mut renderer = new_renderer(&session);
    session.command("gpio 6 0").unwrap();
    click(&mut session, &mut renderer, "Read input and drive LED");
    assert_eq!(state(&session, "output"), Scalar::Bool(false));
    session.command("gpio 6 1").unwrap();
    click(&mut session, &mut renderer, "Read input and drive LED");
    assert_eq!(state(&session, "output"), Scalar::Bool(true));
    assert!(
        session.command("gpio 7 0").is_err(),
        "Output pins cannot be toggled by the host"
    );
}

#[test]
fn native_session_keeps_console_panic_and_reset_behavior() {
    let fixture = Fixture::compile("examples/exceptions/src/main.tsx", "desktop");
    let mut session = fixture.session();
    let mut renderer = new_renderer(&session);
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
    assert!(session.snapshot.faulted);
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
    assert!(!session.snapshot.faulted);
    assert_eq!(state(&session, "status"), Scalar::Text("Ready".into()));
    paint(&mut renderer, &session, (320, 240));
}

#[test]
fn native_serial_session_delivers_binary_buffers_and_consumes_output_once() {
    let fixture = Fixture::compile("examples/serial/src/main.ts", "uvm-esp32s3-reference");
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
    assert_eq!(session.snapshot.serial[0].rx_pending, 0);
    assert!(session.take_serial_tx().is_empty());
    session.command("dispose").unwrap();
    assert!(session.snapshot.serial.is_empty());
    session.command("reset").unwrap();
    assert_eq!(
        session.take_serial_tx(),
        vec![(1, b"SilicTS serial ready\r\n".to_vec())]
    );
}

#[test]
fn smart_hub_pages_render_and_keep_state_assets_and_hidden_input_guards() {
    for size in [(320, 240), (240, 320), (480, 320), (800, 480)] {
        let fixture = Fixture::smart_hub(size, "external");
        let mut session = fixture.session();
        assert_eq!(display_size(&session), size);
        let mut renderer = new_renderer(&session);
        let assets = session.package_assets();
        let initial = session.snapshot.states.clone();
        assert_smart_hub_page(&mut renderer, &session, size, 0);
        for (label, page) in [
            ("Manage charging →", 1),
            ("Your devices →", 2),
            ("Energy insights →", 3),
            ("Find your comfort →", 4),
        ] {
            click(&mut session, &mut renderer, label);
            assert_eq!(state(&session, "page"), i32_state(page));
            assert_smart_hub_page(&mut renderer, &session, size, page);
            match page {
                1 => {
                    click(&mut session, &mut renderer, "Start charging");
                    click(&mut session, &mut renderer, "Advance 15 min →");
                    assert_eq!(state(&session, "battery"), i32_state(67));
                }
                2 => {
                    click(&mut session, &mut renderer, "Turn lights off");
                    click(&mut session, &mut renderer, "Unlock door");
                    click(&mut session, &mut renderer, "Play music");
                    assert_eq!(state(&session, "lights"), Scalar::Bool(false));
                    assert_eq!(state(&session, "locked"), Scalar::Bool(false));
                    assert_eq!(state(&session, "music"), Scalar::Bool(true));
                }
                3 => {
                    click(&mut session, &mut renderer, "This week");
                    assert_eq!(state(&session, "period"), i32_state(1));
                }
                4 => {
                    click(&mut session, &mut renderer, "+");
                    assert_eq!(state(&session, "temperature"), i32_state(230));
                    click(&mut session, &mut renderer, "−");
                    assert_eq!(state(&session, "temperature"), i32_state(225));
                    click(&mut session, &mut renderer, "Switch to comfort mode");
                    assert_eq!(state(&session, "eco"), Scalar::Bool(false));
                }
                _ => unreachable!(),
            }
            assert_smart_hub_page(&mut renderer, &session, size, page);
            click(&mut session, &mut renderer, "← Overview");
            paint(&mut renderer, &session, size);
            let hidden: Vec<_> = widgets(&session)
                .filter(|(_, widget)| has_text(widget, "Advance 15 min →"))
                .map(|(id, _)| id)
                .collect();
            assert!(!hidden.is_empty());
            for id in hidden {
                assert!(!renderer.is_visible(id));
                assert!(renderer.hit_rect(id).is_none());
                assert!(session.command(&format!("click {id}")).is_err());
            }
            assert_eq!(session.package_assets(), assets);
        }
        assert_eq!(state(&session, "battery"), i32_state(67));
        session.command("reset").unwrap();
        assert_eq!(session.snapshot.states, initial);
        paint(&mut renderer, &session, size);
    }
}

fn assert_smart_hub_page(renderer: &mut Renderer, session: &Session, size: (u32, u32), page: i32) {
    paint(renderer, session, size);
    save_smart_hub_preview(renderer, session, size, page);
    for (id, widget) in widgets(session) {
        if !renderer.is_visible(id) {
            continue;
        }
        let rect = renderer.node_rect(id).expect("visible widget has a layout");
        assert!(
            rect.min.x >= -0.1
                && rect.min.y >= -0.1
                && rect.max.x <= size.0 as f64 + 0.1
                && rect.max.y <= size.1 as f64 + 0.1,
            "Smart Hub {size:?} page {page}: widget {id} {} {:?} outside display: {rect:?}",
            widget.kind_name(),
            widget.text,
        );
        if widget.kind_name() == "Button" {
            let hit = renderer
                .hit_rect(id)
                .expect("visible button has a hit area");
            assert_eq!(
                renderer.hit_test(hit.center().x, hit.center().y),
                Some(id),
                "Smart Hub {size:?} page {page}: {} must be reachable",
                widget.text
            );
        }
    }
}

fn save_smart_hub_preview(renderer: &mut Renderer, session: &Session, size: (u32, u32), page: i32) {
    let Some(directory) = std::env::var_os("UVM_SMART_HUB_PREVIEWS") else {
        return;
    };
    // Optional 1:1 real LVGL frames for manual layout review, with no GTK window.
    let directory = PathBuf::from(directory);
    std::fs::create_dir_all(&directory).unwrap();
    let mut surface = ImageSurface::create(Format::ARgb32, size.0 as i32, size.1 as i32).unwrap();
    let context = Context::new(&surface).unwrap();
    renderer
        .paint(
            &context,
            [size.0 as f64, size.1 as f64],
            size.0,
            size.1,
            true,
            100.0,
            |id| session.load_asset(id),
        )
        .unwrap();
    drop(context);
    surface.flush();
    let stride = surface.stride() as usize;
    let data = surface.data().unwrap();
    let mut ppm = format!("P6\n{} {}\n255\n", size.0, size.1).into_bytes();
    for y in 0..size.1 as usize {
        for x in 0..size.0 as usize {
            let start = y * stride + x * 4;
            let pixel = u32::from_ne_bytes(data[start..start + 4].try_into().unwrap());
            ppm.extend_from_slice(&[(pixel >> 16) as u8, (pixel >> 8) as u8, pixel as u8]);
        }
    }
    std::fs::write(
        directory.join(format!("{}x{}-page-{page}.ppm", size.0, size.1)),
        ppm,
    )
    .unwrap();
}

#[test]
fn external_assets_are_metadata_only_until_visible_and_reads_preserve_vm_diagnostics() {
    let fixture = Fixture::smart_hub((800, 480), "external");
    let directory = fixture.0.parent().unwrap();
    let assets_directory = directory.join("assets");
    let parked = directory.join("parked-assets");
    // This generated fixture stays inside the workspace. A successful startup
    // while every sidecar is absent proves package loading never opens pixels.
    std::fs::rename(&assets_directory, &parked).unwrap();
    let result = Session::load(&fixture.0, uvm_runtime::DEFAULT_BUDGET);
    std::fs::rename(&parked, &assets_directory).unwrap();
    let mut session = result.unwrap();
    let records = session.package_assets();
    assert!(records.len() >= 7);
    assert!(
        records
            .iter()
            .all(|asset| matches!(asset.storage, uvm_runtime::AssetStorage::External { .. }))
    );
    let total: usize = records.iter().map(|asset| asset.byte_length).sum();
    let mut renderer = new_renderer(&session);
    assert_eq!(renderer.texture_count(), 0);
    assert_eq!(renderer.resident_bytes(), 0);
    renderer.sync(&session.snapshot, session.scene).unwrap();
    let visible: std::collections::BTreeSet<_> = widgets(&session)
        .filter(|(id, widget)| widget.kind_name() == "Image" && renderer.is_visible(*id))
        .map(|(_, widget)| widget.image.unwrap().0)
        .collect();
    assert!(
        visible.len() < records.len(),
        "Charts on hidden pages must remain unloaded"
    );
    let hidden = records
        .iter()
        .find(|asset| !visible.contains(&asset.id))
        .unwrap();
    let hidden_id = hidden.id;
    let uvm_runtime::AssetStorage::External { path, .. } = &hidden.storage else {
        unreachable!()
    };
    let hidden_path = directory.join(path);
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
    renderer.sync(&session.snapshot, session.scene).unwrap();
    assert_eq!(renderer.resident_bytes(), 0);
    paint(&mut renderer, &session, (800, 480));
    session.command("dispose").unwrap();
    renderer.sync(&session.snapshot, session.scene).unwrap();
    assert_eq!(renderer.texture_count(), 0);
    assert_eq!(renderer.resident_bytes(), 0);
}

#[test]
fn background_canvas_updates_are_acknowledged_without_gtk_paint_callbacks() {
    use std::time::{Duration, Instant};
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let directory = root.join(".cache/rust-simulator-tests").join(format!(
        "canvas-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::create_dir_all(&directory).unwrap();
    let entry = directory.join("main.tsx");
    std::fs::write(
        &entry,
        r#"
        import {createCanvasRef} from '@silicts/canvas';
        import {Canvas} from '@silicts/widgets';
        import {View,render} from '@silicts/ui';
        import {createDisplay} from '@silicts/display';
        const ref=createCanvasRef();
        function App(){return <View><Canvas ref={ref} width={32} height={32} capacity={8}/></View>;}
        const display=createDisplay({driver:'virtual',width:64,height:64});
        render(App,{display});
        const context=ref.current!.getContext('2d')!;
        context.fillStyle='#ff0000';
        let count=0;
        const timer=setInterval(()=>{
            context.fillRect(count%16,0,1,1);
            count++;
            if(count===24){clearInterval(timer);console.log('Canvas complete');}
        },20);
    "#,
    )
    .unwrap();
    let fixture = Fixture::compile(entry.to_str().unwrap(), "desktop");
    std::fs::remove_file(&entry).unwrap();
    std::fs::remove_dir(&directory).unwrap();
    let mut session = Session::load_async(&fixture.0, 0).unwrap();
    let mut renderer = new_renderer(&session);
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if session.poll().unwrap().is_some() {
            assert!(!session.is_faulted(), "{}", session.failure_text());
            renderer.sync(&session.snapshot, session.scene).unwrap();
            // This deliberately never calls paint: a minimized GTK window must
            // consume incremental drawing commands without a redraw callback.
            renderer.apply_staged_canvas(64, 64, true).unwrap();
            session.acknowledge_canvases(&renderer).unwrap();
        }
        if renderer.canvas_sequence(1) >= 25 {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "background Canvas did not finish: {:?}",
            session.snapshot
        );
        std::thread::sleep(Duration::from_millis(1));
    }
    assert!(!renderer.has_pending_canvas());
    assert!(
        session
            .logs
            .iter()
            .any(|entry| entry.text == "Canvas complete")
    );
    // Acknowledge without presenting a framebuffer, then observe runtime memory.
    session.command("snapshot").unwrap();
    while session.is_busy() {
        session.poll().unwrap();
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(1));
    }
    let Some((
        _,
        Scalar::Canvas {
            first_sequence,
            commands,
        },
    )) = &session.snapshot.widgets[1].control
    else {
        panic!("Canvas value");
    };
    assert!(commands.is_empty());
    assert_eq!(*first_sequence, 26);
    session.close();
}
