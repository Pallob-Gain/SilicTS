// SilicTS renderer tests that run with and without native controls. Project
// license not yet selected.
use super::*;
use serde_json::json;

fn node(id: usize, parent: Option<usize>, kind: &str, style: Value) -> Value {
    json!({"id":id,"parent":parent,"kind":kind,"text":"","style":style.to_string()})
}
fn frame(renderer: &mut Renderer) -> Vec<u8> {
    let mut pixels = vec![0; 320 * 240 * 4];
    renderer
        .render(
            320,
            240,
            true,
            |_| panic!("no assets"),
            |area, bytes| {
                for row in 0..area.height() {
                    let start = ((area.y1 as usize + row) * 320 + area.x1 as usize) * 4;
                    pixels[start..start + area.width() * 4].copy_from_slice(
                        &bytes[row * area.width() * 4..(row + 1) * area.width() * 4],
                    );
                }
                Ok(())
            },
        )
        .unwrap();
    pixels
}
fn basic_scene() -> Value {
    let mut bar = node(3, Some(0), "Progress", json!({"width":160,"height":12}));
    bar["value"] = json!(40);
    bar["variant"] = json!("bar");
    let mut ring = node(4, Some(0), "Progress", json!({"width":96,"height":96}));
    ring["value"] = json!(65);
    ring["variant"] = json!("ring");
    let mut slider = node(5, Some(0), "Slider", json!({"width":160,"height":24}));
    slider["value"] = json!(25);
    slider["variant"] = json!("bar");
    let mut text = node(1, Some(0), "Text", json!({"color":"#203050"}));
    text["text"] = json!("Basic widgets");
    let mut button = node(2, Some(0), "Button", json!({"width":96,"height":32}));
    button["text"] = json!("Press");
    json!({"widgets":[
        node(0, None, "View", json!({"padding":8,"gap":8,"backgroundColor":"#ffffff"})),
        text, button, bar, ring, slider,
    ]})
}

#[test]
fn basic_widgets_render_without_native_control_configuration() {
    let mut renderer = Renderer::new(&json!({"type":"asset-index","assets":[]})).unwrap();
    renderer.sync(&basic_scene()).unwrap();
    let first = frame(&mut renderer);
    let mut scene = basic_scene();
    scene["widgets"][4]["value"] = json!(90);
    renderer.sync(&scene).unwrap();
    assert_ne!(
        first,
        frame(&mut renderer),
        "ring Progress must redraw its new value"
    );
}

#[test]
fn native_controls_mount_only_with_their_renderer_feature() {
    let mut renderer = Renderer::new(&json!({"type":"asset-index","assets":[]})).unwrap();
    let mut gauge = node(1, Some(0), "Gauge", json!({"width":100,"height":100}));
    gauge["config"] = json!({"label":"RPM","minimum":0,"maximum":100});
    gauge["value"] = json!(10);
    gauge["enabled"] = json!(true);
    let scene = json!({"widgets":[node(0, None, "View", json!({})), gauge]});
    let result = renderer.sync(&scene);
    if cfg!(feature = "native-controls") {
        result.unwrap();
        frame(&mut renderer);
    } else {
        assert_eq!(
            result.unwrap_err(),
            "Native controls are not linked in this firmware"
        );
    }
}
