// SilicTS retained presentation regressions. Project license not yet selected.
use serde_json::{Value, json};
use std::time::{Duration, Instant};
use uvm_lvgl::{Area, InputEvent, NativeValue, PixelFormat, Point, Renderer};

const WIDTH: u32 = 320;
const HEIGHT: u32 = 240;
const FRAME_BYTES: usize = WIDTH as usize * HEIGHT as usize * 2;
const DRAW_BUFFER_BYTES: usize = WIDTH as usize * 32 * 2;

fn node(id: usize, parent: Option<usize>, kind: &str, style: Value) -> Value {
    json!({"id":id,"parent":parent,"kind":kind,"text":"","style":style.to_string()})
}

fn root() -> Value {
    node(
        0,
        None,
        "View",
        json!({"padding":8,"gap":8,"backgroundColor":"#ffffff","color":"#203050"}),
    )
}

fn control(id: usize, kind: &str, style: Value, config: Value, value: Value) -> Value {
    let mut result = node(id, Some(0), kind, style);
    result["config"] = config;
    result["value"] = value;
    result["clickable"] = json!(true);
    result["enabled"] = json!(true);
    result
}

fn image(id: usize, parent: usize, asset: usize) -> Value {
    let mut result = node(id, Some(parent), "Image", json!({"width":96,"height":48}));
    result["asset"] = json!(asset);
    result["fit"] = json!("stretch");
    result
}

fn new_renderer(snapshot: &Value, assets: usize, budget: usize) -> Renderer {
    let index = json!({"type":"asset-index","assets":(0..assets).map(|id| {
        json!({"id":id,"kind":"rgba8","width":1,"height":1,"byteLength":4})
    }).collect::<Vec<_>>()});
    let mut renderer = Renderer::with_cache_budget(&index, budget).unwrap();
    renderer.set_pixel_format(PixelFormat::Rgb565);
    renderer.sync(snapshot).unwrap();
    renderer.update(WIDTH, HEIGHT, true).unwrap();
    renderer
}

#[derive(Default, Debug)]
struct Transfers {
    bytes: usize,
    regions: usize,
}

struct Panel {
    pixels: Vec<u8>,
}

impl Panel {
    fn new() -> Self {
        Self {
            pixels: vec![0; FRAME_BYTES],
        }
    }

    fn flush(&mut self, area: Area, bytes: &[u8], transfers: &mut Transfers) {
        assert!(area.x1 <= area.x2 && area.y1 <= area.y2);
        assert!(area.x2 < WIDTH && area.y2 < HEIGHT);
        assert_eq!(bytes.len(), area.width() * area.height() * 2);
        // A narrow dirty rectangle can be taller than 32 rows while fitting
        // in the buffer reserved for 32 full-width RGB565 rows.
        assert!(bytes.len() <= DRAW_BUFFER_BYTES);
        for row in 0..area.height() {
            let target = ((area.y1 as usize + row) * WIDTH as usize + area.x1 as usize) * 2;
            let source = row * area.width() * 2;
            self.pixels[target..target + area.width() * 2]
                .copy_from_slice(&bytes[source..source + area.width() * 2]);
        }
        transfers.bytes += bytes.len();
        transfers.regions += 1;
    }

    fn present(
        &mut self,
        renderer: &mut Renderer,
        load: impl FnMut(usize) -> Result<Vec<u8>, String>,
    ) -> Transfers {
        let mut transfers = Transfers::default();
        renderer
            .present(load, |area, bytes| {
                self.flush(area, bytes, &mut transfers);
                Ok(())
            })
            .unwrap();
        transfers
    }

    fn pixel(&self, point: Point) -> u16 {
        let offset = (point.y as usize * WIDTH as usize + point.x as usize) * 2;
        u16::from_ne_bytes([self.pixels[offset], self.pixels[offset + 1]])
    }
}

fn no_assets(_: usize) -> Result<Vec<u8>, String> {
    panic!("this scene has no image assets")
}

fn checkbox_snapshot() -> Value {
    json!({"widgets":[
        root(),
        control(1, "Checkbox", json!({"width":160,"height":32}),
            json!({"label":"Enabled"}), json!(false)),
        node(2, Some(0), "View", json!({"width":280,"height":150,"backgroundColor":"#203050"})),
    ]})
}

#[test]
fn idle_present_and_unchanged_snapshot_transfer_no_pixels_or_assets() {
    let snapshot = json!({"widgets":[
        root(),
        control(1, "ScrollView", json!({"width":280,"height":150}),
            json!({"direction":"vertical"}), Value::Null),
        image(2, 1, 0),
    ]});
    let mut renderer = new_renderer(&snapshot, 1, 4);
    let mut panel = Panel::new();
    let mut reads = Vec::new();
    renderer.prepare().unwrap();
    let first = panel.present(&mut renderer, |id| {
        reads.push(id);
        Ok(vec![255, 0, 0, 255])
    });
    assert_eq!(reads, [0]);
    assert!(first.bytes > 0);
    let original = panel.pixels.clone();

    for _ in 0..3 {
        renderer.prepare().unwrap();
        let idle = panel.present(&mut renderer, |_| panic!("resident image was reloaded"));
        assert_eq!(idle.bytes, 0, "idle presentation: {idle:?}");
        assert_eq!(idle.regions, 0);
    }
    renderer.sync(&snapshot).unwrap();
    renderer.update(WIDTH, HEIGHT, true).unwrap();
    renderer.prepare().unwrap();
    let unchanged = panel.present(&mut renderer, |_| panic!("unchanged image was reloaded"));
    assert_eq!(unchanged.bytes, 0, "unchanged snapshot: {unchanged:?}");
    assert_eq!(panel.pixels, original);
    println!(
        "RGB565 idle: 0 bytes, 0 asset reads; initial frame: {} bytes",
        first.bytes
    );
}

#[test]
fn small_control_callback_flushes_only_changed_pixels() {
    let mut snapshot = checkbox_snapshot();
    let mut renderer = new_renderer(&snapshot, 0, 4);
    let mut panel = Panel::new();
    renderer.prepare().unwrap();
    panel.present(&mut renderer, no_assets);
    let before = panel.pixels.clone();

    let center = renderer.native_rect(1).unwrap().center();
    let down = renderer.pointer_down(center.x, center.y);
    let up = renderer.pointer_up(center.x, center.y);
    assert_eq!(
        down.or(up),
        Some(InputEvent::Native {
            widget: 1,
            value: NativeValue::Bool(true),
        })
    );
    // The application callback accepts the native observation and returns an
    // otherwise unchanged snapshot, as the firmware command path does.
    snapshot["widgets"][1]["value"] = json!(true);
    renderer.sync(&snapshot).unwrap();
    renderer.update(WIDTH, HEIGHT, true).unwrap();
    renderer.prepare().unwrap();
    let changed = panel.present(&mut renderer, no_assets);
    assert!(changed.bytes > 0);
    assert!(
        changed.bytes < FRAME_BYTES / 2,
        "a small control change should not transmit the whole screen: {changed:?}"
    );
    assert_ne!(panel.pixels, before);
    assert_eq!(
        &panel.pixels[WIDTH as usize * 120 * 2..],
        &before[WIDTH as usize * 120 * 2..]
    );

    let mut reference = Panel::new();
    let mut complete = Transfers::default();
    renderer
        .render(WIDTH, HEIGHT, true, no_assets, |area, bytes| {
            reference.flush(area, bytes, &mut complete);
            Ok(())
        })
        .unwrap();
    assert_eq!(
        panel.pixels, reference.pixels,
        "partial and full presentation must agree"
    );
    println!(
        "RGB565 checkbox: {} bytes in {} regions; full frame: {} bytes",
        changed.bytes, changed.regions, complete.bytes
    );
    assert_eq!(panel.present(&mut renderer, no_assets).bytes, 0);
}

#[test]
fn unchanged_controlled_checkbox_snapshot_reverts_the_native_observation() {
    let snapshot = checkbox_snapshot();
    let mut renderer = new_renderer(&snapshot, 0, 4);
    let mut panel = Panel::new();
    renderer.prepare().unwrap();
    panel.present(&mut renderer, no_assets);
    let center = renderer.native_rect(1).unwrap().center();
    let expected = Some(InputEvent::Native {
        widget: 1,
        value: NativeValue::Bool(true),
    });
    let down = renderer.pointer_down(center.x, center.y);
    let up = renderer.pointer_up(center.x, center.y);
    assert_eq!(down.or(up), expected);
    panel.present(&mut renderer, no_assets);
    let observed = panel.pixels.clone();
    assert_eq!(panel.present(&mut renderer, no_assets).bytes, 0);

    // The application may decline the proposed value. Its unchanged snapshot
    // must still restore the controlled value after the observation is read.
    renderer.sync(&snapshot).unwrap();
    renderer.update(WIDTH, HEIGHT, true).unwrap();
    renderer.prepare().unwrap();
    assert!(panel.present(&mut renderer, no_assets).bytes > 0);
    assert_ne!(panel.pixels, observed);
    let down = renderer.pointer_down(center.x, center.y);
    let up = renderer.pointer_up(center.x, center.y);
    assert_eq!(
        down.or(up),
        expected,
        "the rejected checkbox is unchecked again"
    );
}

#[test]
fn unchanged_controlled_tab_snapshot_restores_the_application_selection() {
    let mut first_tab = node(2, Some(1), "Tab", json!({}));
    first_tab["config"] = json!({"title":"First"});
    let mut second_tab = node(4, Some(1), "Tab", json!({}));
    second_tab["config"] = json!({"title":"Second"});
    let snapshot = json!({"widgets":[
        root(),
        control(1, "TabView", json!({"width":304,"height":224}), json!({}), json!(0)),
        first_tab,
        node(3, Some(2), "View", json!({"width":100,"height":80,"backgroundColor":"#ff0000"})),
        second_tab,
        node(5, Some(4), "View", json!({"width":100,"height":80,"backgroundColor":"#00ff00"})),
    ]});
    let mut renderer = new_renderer(&snapshot, 0, 4);
    let mut panel = Panel::new();
    renderer.prepare().unwrap();
    panel.present(&mut renderer, no_assets);
    assert!(renderer.hit_rect(3).is_some());
    assert!(renderer.hit_rect(5).is_none());
    let tabs = renderer.native_rect(1).unwrap();
    let point = Point::new(tabs.min.x + tabs.width() * 0.75, tabs.min.y + 20.0);
    let expected = Some(InputEvent::Native {
        widget: 1,
        value: NativeValue::Number(1),
    });
    let down = renderer.pointer_down(point.x, point.y);
    let up = renderer.pointer_up(point.x, point.y);
    assert_eq!(down.or(up), expected);
    panel.present(&mut renderer, no_assets);
    assert!(renderer.hit_rect(5).is_some());

    renderer.sync(&snapshot).unwrap();
    renderer.update(WIDTH, HEIGHT, true).unwrap();
    renderer.prepare().unwrap();
    panel.present(&mut renderer, no_assets);
    assert!(renderer.hit_rect(3).is_some());
    assert!(renderer.hit_rect(5).is_none());
    let down = renderer.pointer_down(point.x, point.y);
    let up = renderer.pointer_up(point.x, point.y);
    assert_eq!(
        down.or(up),
        expected,
        "the rejected tab selection returns to the first tab"
    );
}

#[test]
fn focused_caret_redraws_from_timers_without_another_pointer_sample() {
    let snapshot = json!({"widgets":[
        root(),
        control(1, "TextInput", json!({"width":240,"height":40}),
            json!({"placeholder":"Name","maxLength":16,"keyboard":false}), json!("")),
    ]});
    let mut renderer = new_renderer(&snapshot, 0, 4);
    let mut panel = Panel::new();
    renderer.prepare().unwrap();
    panel.present(&mut renderer, no_assets);
    let center = renderer.native_rect(1).unwrap().center();
    assert!(renderer.pointer_down(center.x, center.y).is_none());
    assert!(renderer.pointer_up(center.x, center.y).is_none());
    renderer.prepare().unwrap();
    panel.present(&mut renderer, no_assets);
    let focused = panel.pixels.clone();

    let deadline = Instant::now() + Duration::from_secs(2);
    let mut blink_bytes = 0;
    while Instant::now() < deadline && panel.pixels == focused {
        std::thread::sleep(Duration::from_millis(25));
        renderer.prepare().unwrap();
        blink_bytes += panel.present(&mut renderer, no_assets).bytes;
    }
    assert_ne!(
        panel.pixels, focused,
        "the focused caret must blink while touch is idle"
    );
    assert!(
        blink_bytes > 0 && blink_bytes < FRAME_BYTES / 8,
        "caret traffic: {blink_bytes} bytes"
    );
    println!("RGB565 caret blink: {blink_bytes} bytes; full frame: {FRAME_BYTES} bytes");
    assert!(renderer.poll_native_event().is_none());
    assert!(renderer.keyboard_rect().is_none());
}

#[test]
fn preparing_another_display_does_not_consume_pending_dirty_regions() {
    let mut snapshot = checkbox_snapshot();
    let mut first = new_renderer(&snapshot, 0, 4);
    let mut second = new_renderer(&snapshot, 0, 4);
    let mut first_panel = Panel::new();
    let mut second_panel = Panel::new();
    first.prepare().unwrap();
    first_panel.present(&mut first, no_assets);
    second.prepare().unwrap();
    second_panel.present(&mut second, no_assets);
    let before = first_panel.pixels.clone();
    let untouched = second_panel.pixels.clone();

    snapshot["widgets"][1]["value"] = json!(true);
    first.sync(&snapshot).unwrap();
    first.update(WIDTH, HEIGHT, true).unwrap();
    // Make the old LVGL auto-refresh timer eligible before processing global
    // timers for the other display. Its discard callback must not eat pixels.
    std::thread::sleep(Duration::from_millis(50));
    second.prepare().unwrap();
    assert_eq!(second_panel.present(&mut second, no_assets).bytes, 0);
    assert_eq!(second_panel.pixels, untouched);

    let pending = first_panel.present(&mut first, no_assets);
    assert!(
        pending.bytes > 0,
        "the first display still owes its own panel a redraw"
    );
    assert!(pending.bytes < FRAME_BYTES / 2);
    assert_ne!(first_panel.pixels, before);
    drop(first);
    second.prepare().unwrap();
    assert_eq!(second_panel.present(&mut second, no_assets).bytes, 0);
}

#[test]
fn scrolling_and_kinetic_ticks_load_newly_visible_images_without_snapshot_updates() {
    let snapshot = json!({"widgets":[
        root(),
        control(1, "ScrollView", json!({"width":304,"height":224,"gap":8}),
            json!({"direction":"vertical"}), Value::Null),
        node(2, Some(1), "View", json!({"width":280,"height":270,"backgroundColor":"#203050"})),
        image(3, 1, 0),
        node(4, Some(1), "View", json!({"width":280,"height":500,"backgroundColor":"#305020"})),
    ]});
    let mut renderer = new_renderer(&snapshot, 1, 4);
    let mut panel = Panel::new();
    renderer.prepare().unwrap();
    panel.present(&mut renderer, |_| panic!("offscreen image must stay lazy"));
    assert!(renderer.hit_rect(3).is_none());
    assert_eq!(renderer.resident_bytes(), 0);

    assert!(renderer.pointer_down(200.0, 210.0).is_none());
    for y in (60..200).rev().step_by(15) {
        assert!(renderer.pointer_move(200.0, y as f64).is_none());
    }
    assert!(renderer.pointer_up(200.0, 60.0).is_none());
    let mut reads = Vec::new();
    let scrolled = panel.present(&mut renderer, |id| {
        reads.push(id);
        Ok(vec![255, 0, 0, 255])
    });
    assert!(scrolled.bytes > 0);
    assert_eq!(reads, [0]);
    let visible = renderer.hit_rect(3).expect("the dragged image is visible");
    let red = panel.pixel(visible.center());
    assert_eq!(red & 0x07ff, 0);
    assert!(red & 0xf800 >= 0xf000);
    let position = renderer.native_rect(3);
    let before_tick = panel.pixels.clone();

    // LVGL animations are process-global: a test running in parallel may
    // advance this inertia from its own prepare(). Always present at least
    // once so the moved area this display has invalidated is still flushed.
    let deadline = Instant::now() + Duration::from_secs(1);
    let mut kinetic_bytes = 0;
    loop {
        std::thread::sleep(Duration::from_millis(25));
        renderer.prepare().unwrap();
        kinetic_bytes += panel
            .present(&mut renderer, |_| panic!("resident image was reloaded"))
            .bytes;
        if renderer.native_rect(3) != position || Instant::now() >= deadline {
            break;
        }
    }
    assert_ne!(
        renderer.native_rect(3),
        position,
        "scroll inertia must progress without touch"
    );
    assert!(kinetic_bytes > 0);
    assert_ne!(panel.pixels, before_tick);
    assert!(renderer.poll_native_event().is_none());
    assert_eq!(renderer.resident_bytes(), 4);
}

#[test]
fn dropping_a_scrolling_display_removes_animations_before_other_displays_tick() {
    let mut survivor = new_renderer(&checkbox_snapshot(), 0, 4);
    let mut panel = Panel::new();
    survivor.prepare().unwrap();
    panel.present(&mut survivor, no_assets);
    let original = panel.pixels.clone();
    let snapshot = json!({"widgets":[
        root(),
        control(1, "ScrollView", json!({"width":304,"height":224}),
            json!({"direction":"vertical"}), Value::Null),
        node(2, Some(1), "View", json!({"width":280,"height":900,"backgroundColor":"#203050"})),
    ]});
    let mut scrolling = new_renderer(&snapshot, 0, 4);
    scrolling.prepare().unwrap();
    Panel::new().present(&mut scrolling, no_assets);
    assert!(scrolling.pointer_down(200.0, 210.0).is_none());
    for y in (60..200).rev().step_by(15) {
        assert!(scrolling.pointer_move(200.0, y as f64).is_none());
    }
    assert!(scrolling.pointer_up(200.0, 60.0).is_none());
    drop(scrolling);

    // LVGL owns a global animation list. Servicing the surviving display must
    // never invoke a scroll callback with the deleted display's input device.
    for _ in 0..3 {
        std::thread::sleep(Duration::from_millis(40));
        survivor.prepare().unwrap();
        assert_eq!(panel.present(&mut survivor, no_assets).bytes, 0);
    }
    assert_eq!(panel.pixels, original);
}

#[test]
fn incremental_visibility_changes_evict_and_reload_images_without_stale_sources() {
    let mut first = node(2, Some(1), "View", json!({"width":110,"height":60}));
    first["visible"] = json!(true);
    let mut second = node(4, Some(1), "View", json!({"width":110,"height":60}));
    second["visible"] = json!(false);
    let mut snapshot = json!({"widgets":[
        root(),
        control(1, "ScrollView", json!({"width":280,"height":150}),
            json!({"direction":"vertical"}), Value::Null),
        first,
        image(3, 2, 0),
        second,
        image(5, 4, 1),
    ]});
    let mut renderer = new_renderer(&snapshot, 2, 4);
    let mut panel = Panel::new();
    for asset in [0, 1, 0, 1] {
        snapshot["widgets"][2]["visible"] = json!(asset == 0);
        snapshot["widgets"][4]["visible"] = json!(asset == 1);
        renderer.sync(&snapshot).unwrap();
        renderer.update(WIDTH, HEIGHT, true).unwrap();
        renderer.prepare().unwrap();
        let mut reads = Vec::new();
        panel.present(&mut renderer, |id| {
            reads.push(id);
            Ok(if id == 0 {
                vec![255, 0, 0, 255]
            } else {
                vec![0, 255, 0, 255]
            })
        });
        assert_eq!(reads, [asset], "only the newly visible asset is loaded");
        assert_eq!(renderer.resident_bytes(), 4);
        assert_eq!(renderer.texture_count(), 1);
        let (visible, hidden) = if asset == 0 { (3, 5) } else { (5, 3) };
        assert!(renderer.hit_rect(hidden).is_none());
        let center = renderer.hit_rect(visible).unwrap().center();
        let pixel = panel.pixel(center);
        if asset == 0 {
            assert!(pixel & 0xf800 >= 0xf000);
            assert_eq!(pixel & 0x07ff, 0);
        } else {
            assert!(pixel & 0x07e0 >= 0x0780);
            assert_eq!(pixel & 0xf81f, 0);
        }

        let mut reference = Panel::new();
        let mut transfers = Transfers::default();
        renderer
            .render(
                WIDTH,
                HEIGHT,
                true,
                |_| panic!("the current visible asset must remain cached"),
                |area, bytes| {
                    reference.flush(area, bytes, &mut transfers);
                    Ok(())
                },
            )
            .unwrap();
        assert_eq!(
            panel.pixels, reference.pixels,
            "eviction must preserve exact panel pixels"
        );
    }
}

#[test]
fn failed_incremental_flush_disables_input() {
    let mut snapshot = checkbox_snapshot();
    let mut renderer = new_renderer(&snapshot, 0, 4);
    renderer.prepare().unwrap();
    Panel::new().present(&mut renderer, no_assets);
    let center = renderer.native_rect(1).unwrap().center();
    snapshot["widgets"][1]["value"] = json!(true);
    renderer.sync(&snapshot).unwrap();
    renderer.update(WIDTH, HEIGHT, true).unwrap();
    renderer.prepare().unwrap();
    let error = renderer
        .present(no_assets, |_, _| Err("panel offline".into()))
        .unwrap_err();
    assert!(error.contains("panel offline"));
    assert!(renderer.pointer_down(center.x, center.y).is_none());
    assert!(renderer.pointer_up(center.x, center.y).is_none());
    assert!(renderer.poll_native_event().is_none());
}
