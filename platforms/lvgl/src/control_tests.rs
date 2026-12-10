// SilicTS native pointer integration tests. Project license not yet selected.
use super::*;
use serde_json::json;

fn node(
    id: usize,
    parent: Option<usize>,
    kind: &str,
    style: Value,
    config: Value,
    value: Value,
) -> Value {
    let mut n = json!({"id":id,"parent":parent,"kind":kind,"text":"","style":style.to_string(),"clickable":true});
    if controls::kind(kind).is_some() {
        n["config"] = config;
        n["value"] = value;
        n["enabled"] = json!(true);
    }
    n
}
fn renderer(nodes: Vec<Value>) -> (Renderer, Value) {
    let snapshot = json!({"widgets":nodes});
    let mut r = Renderer::new(&json!({"type":"asset-index","assets":[]})).unwrap();
    r.sync(&snapshot).unwrap();
    frame(&mut r);
    (r, snapshot)
}
fn root() -> Value {
    node(
        0,
        None,
        "View",
        json!({"padding":8,"gap":8,"backgroundColor":"#ffffff","color":"#203050"}),
        json!({}),
        Value::Null,
    )
}
fn frame(r: &mut Renderer) -> Vec<u8> {
    let mut pixels = vec![0; 320 * 240 * 4];
    r.render(
        320,
        240,
        true,
        |_| panic!("no assets"),
        |area, bytes| {
            for row in 0..area.height() {
                let start = ((area.y1 as usize + row) * 320 + area.x1 as usize) * 4;
                pixels[start..start + area.width() * 4]
                    .copy_from_slice(&bytes[row * area.width() * 4..(row + 1) * area.width() * 4]);
            }
            Ok(())
        },
    )
    .unwrap();
    pixels
}
fn click(r: &mut Renderer, p: Point) -> Option<InputEvent> {
    let a = r.pointer_down(p.x, p.y);
    let b = r.pointer_up(p.x, p.y);
    a.or(b)
}
fn event(id: usize, value: Value) -> Option<InputEvent> {
    let value = match value {
        Value::Bool(value) => NativeValue::Bool(value),
        Value::Number(value) => NativeValue::Number(value.as_i64().unwrap() as i32),
        Value::String(value) => NativeValue::Text(value),
        value => panic!("unsupported native value {value}"),
    };
    Some(InputEvent::Native { widget: id, value })
}

fn button(id: usize, parent: usize, label: &str) -> Value {
    let mut n = node(
        id,
        Some(parent),
        "Button",
        json!({"width":180,"height":40}),
        json!({}),
        Value::Null,
    );
    n["text"] = json!(label);
    n
}

#[test]
fn native_buttons_deliver_every_rapid_press_release_without_duplicate_clicks() {
    let (mut r, _) = renderer(vec![
        root(),
        node(
            1,
            Some(0),
            "ScrollView",
            json!({"width":304,"height":224}),
            json!({"direction":"vertical"}),
            Value::Null,
        ),
        button(2, 1, "Tap"),
    ]);
    assert!(r.uses_native_input());
    let p = r.native_rect(2).unwrap().center();
    // No delay between samples: an already observed quick press/release must
    // not depend on a later frame/timer tick to deliver its click.
    for attempt in 0..100 {
        assert!(r.pointer_down(p.x, p.y).is_none());
        assert_eq!(
            r.pointer_up(p.x, p.y),
            Some(InputEvent::Click(2)),
            "tap {attempt}"
        );
        assert!(
            r.poll_native_event().is_none(),
            "tap {attempt} emitted a duplicate"
        );
        if attempt % 7 == 0 {
            r.prepare().unwrap();
            frame(&mut r);
        }
    }
}

#[test]
fn unrelated_snapshot_updates_preserve_a_held_native_button() {
    let mut label = node(
        3,
        Some(1),
        "Text",
        json!({"height":24,"fontSize":14}),
        json!({}),
        Value::Null,
    );
    label["text"] = json!("tick 0");
    let (mut r, mut snapshot) = renderer(vec![
        root(),
        node(
            1,
            Some(0),
            "ScrollView",
            json!({"width":304,"height":224,"gap":8}),
            json!({"direction":"vertical"}),
            Value::Null,
        ),
        button(2, 1, "Tap"),
        label,
    ]);
    for tick in 0..20 {
        let p = r.native_rect(2).unwrap().center();
        assert!(r.pointer_down(p.x, p.y).is_none());
        snapshot["widgets"][3]["text"] = json!(format!("tick {tick}"));
        r.sync(&snapshot).unwrap();
        r.prepare().unwrap();
        frame(&mut r);
        assert_eq!(
            r.pointer_up(p.x, p.y),
            Some(InputEvent::Click(2)),
            "snapshot {tick} cancelled the press"
        );
        assert!(r.poll_native_event().is_none());
    }
}

#[test]
fn native_drag_from_button_scrolls_without_activating_the_button() {
    let (mut r, _) = renderer(vec![
        root(),
        node(
            1,
            Some(0),
            "ScrollView",
            json!({"width":304,"height":224,"gap":8}),
            json!({"direction":"vertical"}),
            Value::Null,
        ),
        button(2, 1, "Tap"),
        node(
            3,
            Some(1),
            "View",
            json!({"width":280,"height":500}),
            json!({}),
            Value::Null,
        ),
    ]);
    let before = r.native_rect(2).unwrap();
    let content_before = r.native_rect(3).unwrap();
    let p = before.center();
    assert!(r.pointer_down(p.x, p.y).is_none());
    for distance in [10.0, 20.0, 30.0, 40.0, 50.0, 60.0] {
        assert!(r.pointer_move(p.x, p.y - distance).is_none());
    }
    assert!(r.pointer_up(p.x, p.y - 60.0).is_none());
    // The button can scroll completely out of the visible viewport; use the
    // remaining content to verify that the drag actually moved the parent.
    assert!(r.native_rect(3).unwrap().min.y < content_before.min.y);
    assert!(r.poll_native_event().is_none());
}

#[test]
fn native_button_queue_is_bounded_preserves_order_and_recovers_after_pressure() {
    let (mut r, _) = renderer(vec![
        root(),
        node(
            1,
            Some(0),
            "ScrollView",
            json!({"width":304,"height":224,"gap":8}),
            json!({"direction":"vertical"}),
            Value::Null,
        ),
        button(2, 1, "First"),
        button(3, 1, "Second"),
    ]);
    let positions = [
        r.native_rect(2).unwrap().center(),
        r.native_rect(3).unwrap().center(),
    ];
    let display = r.display.as_ref().unwrap();
    // Feed the driver without its ordinary per-sample drain, simulating an
    // owner that has temporarily stopped consuming native observations.
    for index in 0..40 {
        let p = positions[index % 2];
        display.pointer(p, true);
        display.pointer(p, false);
    }
    for index in 0..32 {
        assert_eq!(
            r.poll_native_event(),
            Some(InputEvent::Click(2 + index % 2))
        );
    }
    assert!(
        r.poll_native_event().is_none(),
        "queue exceeded its 32-event bound"
    );
    assert_eq!(click(&mut r, positions[0]), Some(InputEvent::Click(2)));
    assert!(r.poll_native_event().is_none());
}

fn rgb565_frame(
    renderer: &mut Renderer,
    load: impl FnMut(usize) -> Result<Vec<u8>, String>,
) -> Vec<u16> {
    let mut pixels = vec![0; 320 * 240];
    let mut flushes = 0;
    renderer
        .render(320, 240, true, load, |area, bytes| {
            assert!(area.x2 < 320 && area.y2 < 240);
            assert!(area.height() <= 32, "firmware keeps a bounded draw buffer");
            assert_eq!(bytes.len(), area.width() * area.height() * 2);
            for row in 0..area.height() {
                let start = (area.y1 as usize + row) * 320 + area.x1 as usize;
                let source = row * area.width() * 2;
                for column in 0..area.width() {
                    let offset = source + column * 2;
                    pixels[start + column] = u16::from_ne_bytes([bytes[offset], bytes[offset + 1]]);
                }
            }
            flushes += 1;
            Ok(())
        })
        .unwrap();
    assert!(flushes > 0, "presentation must send pixels to the display");
    pixels
}

#[test]
fn native_scroll_without_application_event_presents_rgb565_and_lazy_images() {
    let mut picture = node(
        3,
        Some(1),
        "Image",
        json!({"width":96,"height":48}),
        json!({}),
        Value::Null,
    );
    picture["asset"] = json!(0);
    picture["fit"] = json!("stretch");
    let snapshot = json!({"widgets":[
        root(),
        node(1, Some(0), "ScrollView", json!({"width":304,"height":224,"gap":8}),
            json!({"direction":"vertical"}), Value::Null),
        node(2, Some(1), "View", json!({"width":280,"height":270,"backgroundColor":"#203050"}),
            json!({}), Value::Null),
        picture,
    ]});
    let index = json!({"type":"asset-index","assets":[
        {"id":0,"kind":"rgba8","width":1,"height":1,"byteLength":4}
    ]});
    let mut renderer = Renderer::with_cache_budget(&index, 4).unwrap();
    renderer.set_pixel_format(PixelFormat::Rgb565);
    renderer.sync(&snapshot).unwrap();
    let before = rgb565_frame(&mut renderer, |_| panic!("offscreen asset must stay lazy"));
    assert!(renderer.hit_rect(3).is_none());
    assert_eq!(renderer.resident_bytes(), 0);

    // Scrolling mutates LVGL only. There is deliberately no VM callback or
    // snapshot sync between these pointer samples and the following frame.
    assert!(renderer.pointer_down(200.0, 210.0).is_none());
    for y in (60..200).rev().step_by(15) {
        assert!(renderer.pointer_move(200.0, y as f64).is_none());
    }
    assert!(renderer.pointer_up(200.0, 60.0).is_none());
    assert!(renderer.poll_native_event().is_none());
    let scrolled = renderer.native_rect(2).unwrap();
    assert!(scrolled.min.y < 8.0);
    let mut reads = Vec::new();
    let after = rgb565_frame(&mut renderer, |id| {
        reads.push(id);
        Ok(vec![255, 0, 0, 255])
    });
    assert_ne!(
        before, after,
        "native scroll must reach the physical display"
    );
    assert_eq!(reads, [0], "newly visible images load during presentation");
    assert_eq!(renderer.resident_bytes(), 4);
    let image = renderer
        .hit_rect(3)
        .expect("image must be visible after scrolling");
    let center = image.center();
    let image_pixel = after[center.y as usize * 320 + center.x as usize];
    assert_eq!(image_pixel & 0x07ff, 0, "newly visible image is red");
    assert!(
        image_pixel & 0xf800 >= 0xf000,
        "RGB565 image retains red intensity"
    );
    let presented_scroll = renderer.native_rect(2).unwrap();
    assert!(
        presented_scroll.min.y < 0.0,
        "presentation must not reset native scroll position"
    );
    let repeated = rgb565_frame(&mut renderer, |_| panic!("visible pixels must be cached"));
    let image = renderer
        .hit_rect(3)
        .expect("presentation retains the scrolled image");
    let center = image.center();
    let repeated_pixel = repeated[center.y as usize * 320 + center.x as usize];
    assert_eq!(repeated_pixel & 0x07ff, 0);
    assert!(repeated_pixel & 0xf800 >= 0xf000);
    assert!(renderer.poll_native_event().is_none());

    renderer.clear();
    assert_eq!(renderer.resident_bytes(), 0);
    assert!(renderer.poll_native_event().is_none());
    renderer.sync(&snapshot).unwrap();
    assert_eq!(
        before,
        rgb565_frame(&mut renderer, |_| panic!(
            "reset restores offscreen lazy image"
        ))
    );
    assert!(renderer.hit_rect(3).is_none());
}

#[test]
fn native_keyboard_focus_and_dismiss_present_rgb565_without_application_events() {
    let snapshot = json!({"widgets":[
        root(),
        node(1, Some(0), "TextInput", json!({"width":240,"height":40}),
            json!({"placeholder":"Name","maxLength":16,"keyboard":true}), json!("")),
    ]});
    let mut renderer = Renderer::new(&json!({"type":"asset-index","assets":[]})).unwrap();
    renderer.set_pixel_format(PixelFormat::Rgb565);
    renderer.sync(&snapshot).unwrap();
    let before = rgb565_frame(&mut renderer, |_| panic!("no assets"));
    let field = renderer.native_rect(1).unwrap().center();
    assert!(click(&mut renderer, field).is_none());
    assert!(renderer.poll_native_event().is_none());
    let keyboard = renderer
        .keyboard_rect()
        .expect("focus creates native keyboard");

    // Focus changes no application state. Firmware must still present the
    // native keyboard without obtaining another snapshot or re-syncing it.
    let focused = rgb565_frame(&mut renderer, |_| panic!("no assets"));
    assert_ne!(&before[320 * 120..], &focused[320 * 120..]);
    assert_eq!(renderer.keyboard_rect(), Some(keyboard));
    assert_eq!(
        focused,
        rgb565_frame(&mut renderer, |_| panic!("no assets")),
        "presentation must preserve focus and keyboard pixels"
    );

    // The bottom-right native keyboard key is Done. It hides the keyboard
    // without emitting a text-value callback.
    assert!(click(
        &mut renderer,
        Point::new(keyboard.max.x - 20.0, keyboard.max.y - 15.0)
    )
    .is_none());
    assert!(renderer.keyboard_rect().is_none());
    assert!(renderer.poll_native_event().is_none());
    let dismissed = rgb565_frame(&mut renderer, |_| panic!("no assets"));
    assert_ne!(&focused[320 * 120..], &dismissed[320 * 120..]);
    assert_eq!(&before[320 * 120..], &dismissed[320 * 120..]);

    assert!(click(&mut renderer, field).is_none());
    assert!(renderer.keyboard_rect().is_some());
    renderer.clear();
    assert!(renderer.keyboard_rect().is_none());
    assert!(renderer.poll_native_event().is_none());
    renderer.sync(&snapshot).unwrap();
    assert_eq!(before, rgb565_frame(&mut renderer, |_| panic!("no assets")));
    assert!(
        renderer.keyboard_rect().is_none(),
        "reset releases native focus"
    );
}

#[test]
fn dropping_a_scrolling_display_cancels_its_native_animation_before_other_frames() {
    let snapshot = json!({"widgets":[
        root(),
        node(1, Some(0), "ScrollView", json!({"width":304,"height":224}),
            json!({"direction":"vertical"}), Value::Null),
        node(2, Some(1), "View", json!({"width":280,"height":640,"backgroundColor":"#203050"}),
            json!({}), Value::Null),
    ]});
    let survivor_snapshot = json!({"widgets":[
        root(),
        node(1, Some(0), "TextInput", json!({"width":240,"height":40}),
            json!({"keyboard":true}), json!("")),
    ]});
    let index = json!({"type":"asset-index","assets":[]});
    let mut survivor = Renderer::new(&index).unwrap();
    survivor.set_pixel_format(PixelFormat::Rgb565);
    survivor.sync(&survivor_snapshot).unwrap();
    let stable = rgb565_frame(&mut survivor, |_| panic!("no assets"));
    for _ in 0..8 {
        let mut scrolling = Renderer::new(&index).unwrap();
        scrolling.set_pixel_format(PixelFormat::Rgb565);
        scrolling.sync(&snapshot).unwrap();
        rgb565_frame(&mut scrolling, |_| panic!("no assets"));
        assert!(scrolling.pointer_down(200.0, 210.0).is_none());
        for y in (60..200).rev().step_by(15) {
            assert!(scrolling.pointer_move(200.0, y as f64).is_none());
        }
        assert!(scrolling.pointer_up(200.0, 60.0).is_none());
        assert!(scrolling.native_rect(2).unwrap().min.y < 0.0);
        // Release starts native scroll momentum. Dropping this display must
        // cancel it before another display advances LVGL's global animations.
        drop(scrolling);
        assert!(click(&mut survivor, Point::new(300.0, 100.0)).is_none());
        assert_eq!(stable, rgb565_frame(&mut survivor, |_| panic!("no assets")));
        assert!(survivor.poll_native_event().is_none());
    }
}

#[test]
fn native_switch_checkbox_and_dropdown_emit_owned_typed_values() {
    let (mut r, mut s) = renderer(vec![
        root(),
        node(
            1,
            Some(0),
            "Switch",
            json!({"width":50,"height":26}),
            json!({}),
            json!(false),
        ),
        node(
            2,
            Some(0),
            "Checkbox",
            json!({"width":240,"height":32}),
            json!({"label":"Notifications"}),
            json!(false),
        ),
        node(
            3,
            Some(0),
            "Dropdown",
            json!({"width":180,"height":36}),
            json!({"options":["One","Two","Three"]}),
            json!(0),
        ),
    ]);
    let p = r.native_rect(1).unwrap().center();
    assert_eq!(click(&mut r, p), event(1, json!(true)));
    let p = r.native_rect(2).unwrap().center();
    assert_eq!(click(&mut r, p), event(2, json!(true)));
    assert!(r.poll_native_event().is_none());
    let rect = r.native_rect(3).unwrap();
    assert_eq!(click(&mut r, rect.center()), None);
    let mut selected = None;
    for y in ((rect.max.y + 28.0) as i32..230).step_by(5) {
        if let Some(e) = click(&mut r, Point::new(rect.min.x + 40.0, y as f64)) {
            selected = Some(e);
            break;
        }
    }
    assert!(
        matches!(selected, Some(InputEvent::Native { widget: 3, .. })),
        "dropdown selection must use real pointer: {selected:?}"
    );
    s["widgets"][1]["value"] = json!(true);
    s["widgets"][2]["value"] = json!(true);
    r.sync(&s).unwrap();
    frame(&mut r);
    assert!(
        r.poll_native_event().is_none(),
        "binding updates must not echo input"
    );
    s["widgets"][1]["enabled"] = json!(false);
    r.sync(&s).unwrap();
    frame(&mut r);
    let p = r.native_rect(1).unwrap().center();
    assert!(click(&mut r, p).is_none());
}

#[test]
fn native_text_input_uses_touch_keyboard_and_survives_snapshot_updates() {
    let (mut r, mut s) = renderer(vec![
        root(),
        node(
            1,
            Some(0),
            "TextInput",
            json!({"width":240,"height":40}),
            json!({"placeholder":"Name","maxLength":16,"password":false,"keyboard":true}),
            json!(""),
        ),
    ]);
    let p = r.native_rect(1).unwrap().center();
    assert_eq!(click(&mut r, p), None);
    let keyboard = r
        .keyboard_rect()
        .expect("focusing input must show real keyboard");
    assert_eq!(keyboard.height(), 120.0);
    let typed = click(
        &mut r,
        Point::new(keyboard.min.x + 43.0, keyboard.min.y + 15.0),
    )
    .expect("keyboard must emit text input");
    let InputEvent::Native {
        widget,
        value: NativeValue::Text(text),
    } = typed
    else {
        panic!("expected text input")
    };
    assert_eq!(widget, 1);
    assert!(!text.is_empty());
    s["widgets"][1]["value"] = json!(text);
    r.sync(&s).unwrap();
    frame(&mut r);
    assert!(
        r.keyboard_rect().is_some(),
        "sync must retain focused keyboard"
    );
    assert!(r.poll_native_event().is_none());
    let typed = click(
        &mut r,
        Point::new(keyboard.min.x + 43.0, keyboard.min.y + 15.0),
    )
    .unwrap();
    let InputEvent::Native {
        value: NativeValue::Text(text),
        ..
    } = typed
    else {
        panic!("expected text input")
    };
    assert_eq!(text.chars().count(), 2);
    r.clear();
    assert!(r.keyboard_rect().is_none());
    assert!(r.poll_native_event().is_none());
}

#[test]
fn native_tabs_and_scroll_view_own_child_geometry_and_input() {
    let (mut r, mut s) = renderer(vec![
        root(),
        node(
            1,
            Some(0),
            "TabView",
            json!({"width":304,"height":224}),
            json!({}),
            json!(0),
        ),
        node(
            2,
            Some(1),
            "Tab",
            json!({}),
            json!({"title":"Form"}),
            Value::Null,
        ),
        node(
            3,
            Some(2),
            "ScrollView",
            json!({"width":304,"height":188,"gap":12}),
            json!({"direction":"vertical"}),
            Value::Null,
        ),
        node(
            4,
            Some(3),
            "Switch",
            json!({"height":26,"width":50}),
            json!({}),
            json!(false),
        ),
        node(
            5,
            Some(3),
            "View",
            json!({"height":280,"width":280}),
            json!({}),
            Value::Null,
        ),
        node(
            6,
            Some(3),
            "Checkbox",
            json!({"height":32,"width":240}),
            json!({"label":"At bottom"}),
            json!(false),
        ),
        node(
            7,
            Some(1),
            "Tab",
            json!({}),
            json!({"title":"Settings"}),
            Value::Null,
        ),
        node(
            8,
            Some(7),
            "Checkbox",
            json!({"height":32,"width":240}),
            json!({"label":"Second"}),
            json!(false),
        ),
    ]);
    assert!(r.hit_rect(4).is_some());
    assert!(
        r.hit_rect(8).is_none(),
        "inactive tab must not be reachable"
    );
    assert!(
        r.hit_rect(6).is_none(),
        "offscreen scroll contents must be clipped"
    );
    let tab = r.native_rect(1).unwrap();
    assert_eq!(
        click(
            &mut r,
            Point::new(tab.min.x + tab.width() * 0.75, tab.min.y + 18.0)
        ),
        event(1, json!(1))
    );
    s["widgets"][1]["value"] = json!(1);
    r.sync(&s).unwrap();
    frame(&mut r);
    let p = r
        .hit_rect(8)
        .expect("selected tab child must be reachable")
        .center();
    assert_eq!(click(&mut r, p), event(8, json!(true)));
    s["widgets"][1]["value"] = json!(0);
    r.sync(&s).unwrap();
    frame(&mut r);
    let before = r.native_rect(4).unwrap().min.y;
    r.pointer_down(200.0, 210.0);
    for y in (60..200).rev().step_by(15) {
        r.pointer_move(200.0, y as f64);
    }
    r.pointer_up(200.0, 60.0);
    let after = r.native_rect(4).map_or(-1.0, |v| v.min.y);
    assert!(
        after < before,
        "scroll child positions: {before} -> {after}"
    );
}

#[test]
fn native_canvas_draws_commands_and_updates_without_input_echo() {
    let (mut r, mut s) = renderer(vec![
        root(),
        node(
            1,
            Some(0),
            "Canvas",
            json!({"width":160,"height":160}),
            json!({"capacity":8}),
            json!([
                [1, 10, 10, 150, 20, 0, 0x8673ff, 3],
                [2, 20, 40, 60, 30, 6, 0x22aa55, 0],
                [3, 80, 110, 30, 0, 180, 0xff6633, 4],
                [0, 0, 0, 0, 0, 0, 0, 0]
            ]),
        ),
    ]);
    let empty_reference = {
        let (mut blank, _) = renderer(vec![
            root(),
            node(
                1,
                Some(0),
                "Canvas",
                json!({"width":160,"height":160}),
                json!({"capacity":8}),
                serde_json::Value::Null,
            ),
        ]);
        frame(&mut blank)
    };
    let first = frame(&mut r);
    // Commands must actually paint pixels compared with an empty canvas.
    assert_ne!(first, empty_reference);
    s["widgets"][1]["value"] = json!([[1, 10, 10, 150, 90, 0, 0x8673ff, 3]]);
    r.sync(&s).unwrap();
    let second = frame(&mut r);
    assert_ne!(first, second);
    assert!(r.poll_native_event().is_none());
}

#[test]
fn native_chart_and_gauge_frames_update_without_input_echo() {
    let (mut r, mut s) = renderer(vec![
        root(),
        node(
            1,
            Some(0),
            "Chart",
            json!({"width":260,"height":100}),
            json!({"variant":"line","minimum":0,"maximum":100,"series":[{"name":"Temperature","color":"#ff0000","points":[0,20,80]}]}),
            json!([[0, 20, 80]]),
        ),
        node(
            2,
            Some(0),
            "Gauge",
            json!({"width":100,"height":100}),
            json!({"label":"RPM","minimum":0,"maximum":100}),
            json!(10),
        ),
    ]);
    let first = frame(&mut r);
    s["widgets"][1]["value"] = json!([[90, 10, 40]]);
    s["widgets"][2]["value"] = json!(90);
    r.sync(&s).unwrap();
    let second = frame(&mut r);
    assert_ne!(first, second);
    assert!(r.poll_native_event().is_none());
}

#[test]
fn native_calendar_selects_an_iso_date_by_touch() {
    let (mut r, _) = renderer(vec![
        root(),
        node(
            1,
            Some(0),
            "Calendar",
            json!({"width":280,"height":220}),
            json!({"minYear":1900,"maxYear":2100}),
            json!("2026-11-29"),
        ),
    ]);
    let mut found = None;
    for y in (90..220).step_by(15) {
        if let Some(event) = click(&mut r, Point::new(50.0, y as f64)) {
            found = Some(event);
            break;
        }
    }
    let Some(InputEvent::Native {
        widget,
        value: NativeValue::Text(date),
    }) = found
    else {
        panic!("calendar must emit a date from native day cells")
    };
    assert_eq!(widget, 1);
    assert_eq!(date.len(), 10);
    assert!(date.starts_with("2026-11-"));
}

#[test]
fn native_calendar_updates_dates_and_rejects_malformed_native_values() {
    let (mut r, mut snapshot) = renderer(vec![
        root(),
        node(
            1,
            Some(0),
            "Calendar",
            json!({"width":280,"height":220}),
            json!({"minYear":1900,"maxYear":2100}),
            json!("2000-02-29"),
        ),
    ]);
    let leap_day = frame(&mut r);
    // Exercise the C boundary directly through existing rendering, rather than
    // letting snapshot validation reject malformed inputs before they reach it.
    let invalid = [
        "",
        "2",
        "2000",
        "2000-",
        "2000-02",
        "2000-02-",
        "2000-02-2",
        "2000-02-290",
        "2000-02-29 ",
        "2000/02/29",
        "2000-2-029",
        "+000-02-29",
        "2000-0x-29",
        "2000-00-01",
        "2000-13-01",
        "2000-02-00",
        "2000-02-30",
        "2000-04-31",
        "1900-02-29",
        "2100-02-29",
        "2023-02-29",
        "1899-12-31",
        "2101-01-01",
    ];
    for date in invalid {
        r.nodes[1].control_value = crate::records::ControlValue::Text(date.into());
        r.dirty_nodes[1] = true;
        assert_eq!(
            frame(&mut r),
            leap_day,
            "invalid date changed calendar: {date}"
        );
        assert!(r.poll_native_event().is_none());
    }
    let mut previous = leap_day;
    for date in ["1900-02-28", "2100-02-28", "2024-02-29", "2000-02-29"] {
        snapshot["widgets"][1]["value"] = json!(date);
        r.sync(&snapshot).unwrap();
        let current = frame(&mut r);
        assert_ne!(
            current, previous,
            "valid date did not update calendar: {date}"
        );
        assert!(
            r.poll_native_event().is_none(),
            "programmatic date update echoed an input"
        );
        previous = current;
    }
}

#[test]
fn fractional_chart_and_gauge_ranges_use_normalized_native_coordinates() {
    let (mut r, mut s) = renderer(vec![
        root(),
        node(
            1,
            Some(0),
            "Chart",
            json!({"width":200,"height":90}),
            json!({"minimum":0.1,"maximum":0.2,"series":[{"name":"Volts","color":"#ff0000","points":[0.1,0.2]}]}),
            json!([[0.1, 0.2]]),
        ),
        node(
            2,
            Some(0),
            "Gauge",
            json!({"width":100,"height":100}),
            json!({"minimum":0.1,"maximum":0.2,"label":"V"}),
            json!(0.15),
        ),
    ]);
    let chart = controls::Data::new(&r.nodes[1], true, true);
    assert_eq!((chart.raw.minimum, chart.raw.maximum), (0, 10000));
    let gauge = controls::Data::new(&r.nodes[2], true, true);
    assert_eq!(gauge.raw.selected, 5000);
    let first = frame(&mut r);
    s["widgets"][1]["value"] = json!([[0.2, 0.1]]);
    s["widgets"][2]["value"] = json!(0.2);
    r.sync(&s).unwrap();
    assert_ne!(first, frame(&mut r));
    s["widgets"][1]["value"] = json!([[1e300, -1e300]]);
    r.sync(&s).unwrap();
    frame(&mut r);
    assert!(r.poll_native_event().is_none());
}

#[test]
fn native_disabled_or_read_only_tab_view_cannot_switch_or_emit() {
    for disabled in [false, true] {
        let mut tabview = node(
            1,
            Some(0),
            "TabView",
            json!({"width":304,"height":224}),
            json!({}),
            json!(0),
        );
        tabview[if disabled { "enabled" } else { "clickable" }] = json!(false);
        let (mut r, _) = renderer(vec![
            root(),
            tabview,
            node(
                2,
                Some(1),
                "Tab",
                json!({}),
                json!({"title":"First"}),
                Value::Null,
            ),
            node(
                3,
                Some(2),
                "Switch",
                json!({"width":50,"height":26}),
                json!({}),
                json!(false),
            ),
            node(
                4,
                Some(1),
                "Tab",
                json!({}),
                json!({"title":"Second"}),
                Value::Null,
            ),
            node(
                5,
                Some(4),
                "Switch",
                json!({"width":50,"height":26}),
                json!({}),
                json!(false),
            ),
        ]);
        let rect = r.native_rect(1).unwrap();
        assert!(click(
            &mut r,
            Point::new(rect.min.x + rect.width() * 0.75, rect.min.y + 22.0)
        )
        .is_none());
        assert!(r.hit_rect(3).is_some());
        assert!(r.hit_rect(5).is_none());
        assert!(r.poll_native_event().is_none());
    }
}

// Exercise the MCU update path against the same native focus/scroll/input
// contracts as the simulator snapshot path.
fn sync_typed_values(renderer: &mut Renderer, snapshot: &Value) {
    use crate::host_view::{WidgetState, WidgetValue};
    renderer
        .sync_widget_values(
            snapshot["widgets"]
                .as_array()
                .unwrap()
                .iter()
                .map(|record| {
                    let value = match &record["value"] {
                        Value::Null => WidgetValue::None,
                        Value::Bool(value) => WidgetValue::Bool(*value),
                        Value::Number(value) => WidgetValue::Number(value.as_f64().unwrap()),
                        Value::String(value) => WidgetValue::Text(value),
                        _ => panic!("test helper does not use charts"),
                    };
                    WidgetState {
                        id: record["id"].as_u64().unwrap() as usize,
                        text: record["text"].as_str().unwrap(),
                        style: &[0],
                        style_revision: 0,
                        visible: record.get("visible").and_then(Value::as_bool),
                        enabled: record
                            .get("enabled")
                            .and_then(Value::as_bool)
                            .unwrap_or(true),
                        clickable: record
                            .get("clickable")
                            .and_then(Value::as_bool)
                            .unwrap_or(false),
                        value,
                    }
                }),
        )
        .unwrap();
}

#[test]
fn typed_unrelated_snapshot_updates_preserve_a_held_native_button() {
    let mut label = node(
        3,
        Some(1),
        "Text",
        json!({"height":24,"fontSize":14}),
        json!({}),
        Value::Null,
    );
    label["text"] = json!("tick 0");
    let (mut r, mut snapshot) = renderer(vec![
        root(),
        node(
            1,
            Some(0),
            "ScrollView",
            json!({"width":304,"height":224,"gap":8}),
            json!({"direction":"vertical"}),
            Value::Null,
        ),
        button(2, 1, "Tap"),
        label,
    ]);
    for tick in 0..20 {
        let p = r.native_rect(2).unwrap().center();
        assert!(r.pointer_down(p.x, p.y).is_none());
        snapshot["widgets"][3]["text"] = json!(format!("tick {tick}"));
        sync_typed_values(&mut r, &snapshot);
        r.prepare().unwrap();
        frame(&mut r);
        assert_eq!(
            r.pointer_up(p.x, p.y),
            Some(InputEvent::Click(2)),
            "snapshot {tick} cancelled the press"
        );
        assert!(r.poll_native_event().is_none());
    }
}

#[test]
fn typed_native_text_input_uses_touch_keyboard_and_survives_snapshot_updates() {
    let (mut r, mut s) = renderer(vec![
        root(),
        node(
            1,
            Some(0),
            "TextInput",
            json!({"width":240,"height":40}),
            json!({"placeholder":"Name","maxLength":16,"password":false,"keyboard":true}),
            json!(""),
        ),
    ]);
    let p = r.native_rect(1).unwrap().center();
    assert_eq!(click(&mut r, p), None);
    let keyboard = r
        .keyboard_rect()
        .expect("focusing input must show real keyboard");
    assert_eq!(keyboard.height(), 120.0);
    let typed = click(
        &mut r,
        Point::new(keyboard.min.x + 43.0, keyboard.min.y + 15.0),
    )
    .expect("keyboard must emit text input");
    let InputEvent::Native {
        widget,
        value: NativeValue::Text(text),
    } = typed
    else {
        panic!("expected text input")
    };
    assert_eq!(widget, 1);
    assert!(!text.is_empty());
    s["widgets"][1]["value"] = json!(text);
    sync_typed_values(&mut r, &s);
    frame(&mut r);
    assert!(
        r.keyboard_rect().is_some(),
        "sync must retain focused keyboard"
    );
    assert!(r.poll_native_event().is_none());
    let typed = click(
        &mut r,
        Point::new(keyboard.min.x + 43.0, keyboard.min.y + 15.0),
    )
    .unwrap();
    let InputEvent::Native {
        value: NativeValue::Text(text),
        ..
    } = typed
    else {
        panic!("expected text input")
    };
    assert_eq!(text.chars().count(), 2);
    r.clear();
    assert!(r.keyboard_rect().is_none());
    assert!(r.poll_native_event().is_none());
}

#[test]
fn typed_native_tabs_and_scroll_view_own_child_geometry_and_input() {
    let (mut r, mut s) = renderer(vec![
        root(),
        node(
            1,
            Some(0),
            "TabView",
            json!({"width":304,"height":224}),
            json!({}),
            json!(0),
        ),
        node(
            2,
            Some(1),
            "Tab",
            json!({}),
            json!({"title":"Form"}),
            Value::Null,
        ),
        node(
            3,
            Some(2),
            "ScrollView",
            json!({"width":304,"height":188,"gap":12}),
            json!({"direction":"vertical"}),
            Value::Null,
        ),
        node(
            4,
            Some(3),
            "Switch",
            json!({"height":26,"width":50}),
            json!({}),
            json!(false),
        ),
        node(
            5,
            Some(3),
            "View",
            json!({"height":280,"width":280}),
            json!({}),
            Value::Null,
        ),
        node(
            6,
            Some(3),
            "Checkbox",
            json!({"height":32,"width":240}),
            json!({"label":"At bottom"}),
            json!(false),
        ),
        node(
            7,
            Some(1),
            "Tab",
            json!({}),
            json!({"title":"Settings"}),
            Value::Null,
        ),
        node(
            8,
            Some(7),
            "Checkbox",
            json!({"height":32,"width":240}),
            json!({"label":"Second"}),
            json!(false),
        ),
    ]);
    assert!(r.hit_rect(4).is_some());
    assert!(
        r.hit_rect(8).is_none(),
        "inactive tab must not be reachable"
    );
    assert!(
        r.hit_rect(6).is_none(),
        "offscreen scroll contents must be clipped"
    );
    let tab = r.native_rect(1).unwrap();
    assert_eq!(
        click(
            &mut r,
            Point::new(tab.min.x + tab.width() * 0.75, tab.min.y + 18.0)
        ),
        event(1, json!(1))
    );
    s["widgets"][1]["value"] = json!(1);
    sync_typed_values(&mut r, &s);
    frame(&mut r);
    let p = r
        .hit_rect(8)
        .expect("selected tab child must be reachable")
        .center();
    assert_eq!(click(&mut r, p), event(8, json!(true)));
    s["widgets"][1]["value"] = json!(0);
    sync_typed_values(&mut r, &s);
    frame(&mut r);
    let before = r.native_rect(4).unwrap().min.y;
    r.pointer_down(200.0, 210.0);
    for y in (60..200).rev().step_by(15) {
        r.pointer_move(200.0, y as f64);
    }
    r.pointer_up(200.0, 60.0);
    let after = r.native_rect(4).map_or(-1.0, |v| v.min.y);
    assert!(
        after < before,
        "scroll child positions: {before} -> {after}"
    );
    let before_update = r.native_rect(5).unwrap();
    sync_typed_values(&mut r, &s);
    frame(&mut r);
    let after_update = r.native_rect(5).unwrap();
    assert!(
        after_update.min.y <= before_update.min.y + 2.0,
        "typed update reset scroll"
    );
}
