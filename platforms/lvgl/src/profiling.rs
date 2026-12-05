// SilicTS bounded native text benchmark. Project license not yet selected.
use super::{PixelFormat, Renderer};
use serde_json::json;
use std::time::Instant;

#[derive(Debug)]
pub struct TextBenchmark {
    pub iterations: u32,
    pub cold_us: u64,
    pub redraw_us: u64,
    pub update_us: u64,
    pub flushed_bytes: u64,
}

impl Renderer {
    /// Measures CPU text/layout/raster work with a discard sink, excluding SPI.
    /// Creates an isolated scene: the application scene and input stay unchanged.
    pub fn benchmark_text(&self, iterations: u32) -> Result<TextBenchmark, String> {
        if !(1..=100).contains(&iterations) {
            return Err("Text benchmark iterations must be within 1..100".into());
        }
        let mut nodes = vec![json!({"id":0,"parent":null,"kind":"View","text":"",
            "style":r##"{"padding":4,"gap":2,"backgroundColor":"#102030"}"##})];
        for row in 0..6 {
            let parent = nodes.len();
            nodes.push(json!({"id":parent,"parent":0,"kind":"View","text":"",
                "style":r#"{"height":36,"gap":2,"flexDirection":"row"}"#}));
            for column in 0..3 {
                let id = nodes.len();
                nodes.push(json!({"id":id,"parent":parent,"kind":"Text",
                    "text":format!("Text {} AV 42",row * 3 + column),
                    "style":json!({"width":102,"height":34,"fontSize":([12,16,20][column]),
                    "fontWeight":if row%2==0 {"normal"} else {"bold"},"textAlign":"left"}).to_string()}));
            }
        }
        let mut snapshot = json!({"widgets":nodes});
        let mut bytes = 0u64;
        let start = Instant::now();
        let mut renderer = Renderer::new(&json!({"type":"asset-index","assets":[]}))?;
        renderer.fonts = self.fonts.clone();
        renderer.set_pixel_format(PixelFormat::Rgb565);
        renderer.sync(&snapshot)?;
        let mut frame = |renderer: &mut Renderer| {
            renderer.render(
                320,
                240,
                true,
                |_| Err("Text benchmark has no images".into()),
                |_, pixels| {
                    bytes += pixels.len() as u64;
                    Ok(())
                },
            )
        };
        frame(&mut renderer)?;
        let cold_us = start.elapsed().as_micros() as u64;
        let start = Instant::now();
        for _ in 0..iterations {
            frame(&mut renderer)?;
        }
        let redraw_us = start.elapsed().as_micros() as u64;
        let start = Instant::now();
        for value in 0..iterations {
            snapshot["widgets"][2]["text"] = json!(format!("Count {}", value));
            renderer.sync(&snapshot)?;
            frame(&mut renderer)?;
        }
        let update_us = start.elapsed().as_micros() as u64;
        Ok(TextBenchmark {
            iterations,
            cold_us,
            redraw_us,
            update_us,
            flushed_bytes: bytes,
        })
    }
}

/// Bounded native music-spectrum comparison. Excludes source-language execution
/// and physical transfer; includes typed host update, layout and native raster.
#[derive(Debug)]
pub struct CanvasBenchmark {
    pub iterations: u32,
    pub width: u32,
    pub height: u32,
    pub commands_per_frame: u32,
    pub bitmap_bytes: u32,
    pub context_update_us: u64,
    pub context_present_us: u64,
    pub legacy_update_us: u64,
    pub legacy_present_us: u64,
    pub context_flushed_bytes: u64,
    pub legacy_flushed_bytes: u64,
}
impl Renderer {
    pub fn benchmark_canvas(&self, iterations: u32) -> Result<CanvasBenchmark, String> {
        use super::{
            canvas::{Command, View},
            host_view::{WidgetState, WidgetValue},
        };
        if !(1..=100).contains(&iterations) {
            return Err("Canvas benchmark iterations must be within 1..100".into());
        }
        fn cmd(opcode: u32, args: &[f32]) -> Command {
            let mut a = [0.; 8];
            a[..args.len()].copy_from_slice(args);
            Command {
                opcode,
                flags: 0,
                args: a,
                color: 0,
            }
        }
        fn state<'a>(id: usize, value: WidgetValue<'a>) -> WidgetState<'a> {
            WidgetState {
                id,
                text: "",
                visible: None,
                enabled: true,
                clickable: false,
                value,
            }
        }
        let mut out = CanvasBenchmark {
            iterations,
            width: 146,
            height: 146,
            commands_per_frame: 39,
            bitmap_bytes: 146 * 146 * 4,
            context_update_us: 0,
            context_present_us: 0,
            legacy_update_us: 0,
            legacy_present_us: 0,
            context_flushed_bytes: 0,
            legacy_flushed_bytes: 0,
        };
        for context in [false, true] {
            let mut renderer = Renderer::new(&json!({"type":"asset-index","assets":[]}))?;
            renderer.fonts = self.fonts.clone();
            renderer.set_pixel_format(PixelFormat::Rgb565);
            renderer.sync(&json!({"widgets":[
                {"id":0,"parent":null,"kind":"View","text":"","style":r##"{"width":146,"height":146,"backgroundColor":"#ffffff"}"##},
                {"id":1,"parent":0,"kind":"Canvas","text":"","style":r#"{"width":146,"height":146}"#,"config":if context{json!({"mode":"2d","capacity":256,"width":146,"height":146})}else{json!({"capacity":16})},"value":null,"enabled":true}
            ]}))?;
            renderer.update(146, 146, true)?;
            if context {
                let mut cap = cmd(23, &[]);
                cap.flags = 1;
                renderer.display.as_ref().unwrap().canvas_apply(
                    1,
                    View {
                        first_sequence: 1,
                        commands: &[cmd(22, &[3.]), cap],
                    },
                )?;
            }
            let dx: [f32; 16] = [
                0., 0.382683, 0.707107, 0.92388, 1., 0.92388, 0.707107, 0.382683, 0., -0.382683,
                -0.707107, -0.92388, -1., -0.92388, -0.707107, -0.382683,
            ];
            let dy: [f32; 16] = [
                -1., -0.92388, -0.707107, -0.382683, 0., 0.382683, 0.707107, 0.92388, 1., 0.92388,
                0.707107, 0.382683, 0., -0.382683, -0.707107, -0.92388,
            ];
            for sample in 0..=iterations {
                let mut commands = vec![cmd(13, &[0., 0., 146., 146.])];
                let mut rows = Vec::with_capacity(16);
                for group in 0..2 {
                    let color = if group == 0 { 0x8673ff } else { 0xcfc8f0 };
                    let mut style = cmd(20, &[1.]);
                    style.color = color;
                    commands.push(style);
                    commands.push(cmd(0, &[]));
                    for index in (group..16).step_by(2) {
                        let level = ((index as u32 * 11 + sample * 7) % 100) as f32;
                        let outer = 64. + level * 0.07;
                        let a = [
                            73. + dx[index] * 61.,
                            73. + dy[index] * 61.,
                            73. + dx[index] * outer,
                            73. + dy[index] * outer,
                        ];
                        commands.push(cmd(2, &a[..2]));
                        commands.push(cmd(3, &a[2..]));
                        rows.push(vec![
                            1.,
                            a[0] as f64,
                            a[1] as f64,
                            a[2] as f64,
                            a[3] as f64,
                            0.,
                            color as f64,
                            3.,
                        ]);
                    }
                    commands.push(cmd(10, &[]));
                }
                let value = if context {
                    WidgetValue::Canvas(View {
                        first_sequence: renderer.canvas_sequence(1) + 1,
                        commands: &commands,
                    })
                } else {
                    WidgetValue::Chart(&rows)
                };
                let start = Instant::now();
                renderer.sync_widget_values([state(0, WidgetValue::None), state(1, value)])?;
                renderer.update(146, 146, true)?;
                let update = start.elapsed().as_micros() as u64;
                let mut bytes = 0u64;
                let start = Instant::now();
                renderer.display.as_ref().unwrap().render(|_, pixels| {
                    bytes += pixels.len() as u64;
                    Ok(())
                })?;
                let present = start.elapsed().as_micros() as u64;
                if sample > 0 {
                    if context {
                        out.context_update_us += update;
                        out.context_present_us += present;
                        out.context_flushed_bytes += bytes;
                    } else {
                        out.legacy_update_us += update;
                        out.legacy_present_us += present;
                        out.legacy_flushed_bytes += bytes;
                    }
                }
            }
        }
        Ok(out)
    }
}
#[cfg(test)]
#[test]
fn bounded_native_music_canvas_benchmark() {
    let renderer = Renderer::new(&json!({"type":"asset-index","assets":[]})).unwrap();
    let result = renderer.benchmark_canvas(20).unwrap();
    println!("Canvas benchmark: {result:?}");
    assert_eq!(result.context_flushed_bytes, result.legacy_flushed_bytes);
    assert_eq!(result.context_flushed_bytes, 20 * 146 * 146 * 2);
    assert_eq!(result.bitmap_bytes, 85264);
}
