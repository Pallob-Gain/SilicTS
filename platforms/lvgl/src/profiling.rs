// SilicTS bounded native text benchmark. Project license not yet selected.
use super::host_view::{WidgetDescriptor, WidgetState, WidgetValue};
use super::records::{StyleInput, encode_style};
use super::{DEFAULT_CACHE_BYTES, PixelFormat, Renderer};
use std::time::Instant;

fn state<'a>(id: usize, text: &'a str, value: WidgetValue<'a>) -> WidgetState<'a> {
    WidgetState {
        id,
        text,
        style: &[0],
        style_revision: 0,
        visible: None,
        enabled: true,
        clickable: false,
        value,
    }
}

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
        use StyleInput::{Color, Number, Word};
        // (parent, kind, text, style record): typed compiled records, as firmware mounts.
        let mut scene = vec![(
            None,
            "View",
            String::new(),
            encode_style(&[
                ("padding", Number(4.)),
                ("gap", Number(2.)),
                ("backgroundColor", Color([0x10, 0x20, 0x30, 255])),
            ])?,
        )];
        for row in 0..6 {
            let parent = scene.len();
            scene.push((
                Some(0),
                "View",
                String::new(),
                encode_style(&[
                    ("height", Number(36.)),
                    ("gap", Number(2.)),
                    ("flexDirection", Word("row")),
                ])?,
            ));
            for column in 0..3 {
                scene.push((
                    Some(parent),
                    "Text",
                    format!("Text {} AV 42", row * 3 + column),
                    encode_style(&[
                        ("width", Number(102.)),
                        ("height", Number(34.)),
                        ("fontSize", Number([12., 16., 20.][column])),
                        ("fontWeight", Word(if row % 2 == 0 { "normal" } else { "bold" })),
                        ("textAlign", Word("left")),
                    ])?,
                ));
            }
        }
        let mut bytes = 0u64;
        let start = Instant::now();
        let mut renderer = Renderer::with_asset_descriptors([], DEFAULT_CACHE_BYTES)?;
        renderer.fonts = self.fonts.clone();
        renderer.set_pixel_format(PixelFormat::Rgb565);
        renderer.mount_widgets(scene.iter().enumerate().map(|(id, (parent, kind, text, style))| {
            WidgetDescriptor {
                state: WidgetState { style, ..state(id, text, WidgetValue::None) },
                parent: *parent,
                kind,
                config: None,
                variant: None,
                font_family: None,
                asset: None,
                fit: None,
            }
        }))?;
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
            let count = format!("Count {}", value);
            renderer.sync_widget_values(scene.iter().enumerate().map(|(id, (_, _, text, _))| {
                state(id, if id == 2 { &count } else { text }, WidgetValue::None)
            }))?;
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
        use super::canvas::{Command, View};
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
            let mut renderer = Renderer::with_asset_descriptors([], DEFAULT_CACHE_BYTES)?;
            renderer.fonts = self.fonts.clone();
            renderer.set_pixel_format(PixelFormat::Rgb565);
            let size = [("width", StyleInput::Number(146.)), ("height", StyleInput::Number(146.))];
            let root = encode_style(&[size[0], size[1], ("backgroundColor", StyleInput::Color([255; 4]))])?;
            let surface = encode_style(&size)?;
            // Compiled Canvas records: 2D (mode 1, 256 commands, 146x146) or data rows (16).
            let config: &[u8] = if context { &[1, 0, 1, 146, 0, 146, 0] } else { &[0, 16, 0] };
            let widget = |id, parent, kind, style| WidgetDescriptor {
                state: WidgetState { style, ..state(id, "", WidgetValue::None) },
                parent,
                kind,
                config: (id == 1).then_some(config),
                variant: None,
                font_family: None,
                asset: None,
                fit: None,
            };
            renderer.mount_widgets([widget(0, None, "View", &root[..]), widget(1, Some(0), "Canvas", &surface[..])])?;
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
                renderer.sync_widget_values([state(0, "", WidgetValue::None), state(1, "", value)])?;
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
    let renderer = Renderer::with_asset_descriptors([], DEFAULT_CACHE_BYTES).unwrap();
    let result = renderer.benchmark_canvas(20).unwrap();
    println!("Canvas benchmark: {result:?}");
    assert_eq!(result.context_flushed_bytes, result.legacy_flushed_bytes);
    assert_eq!(result.context_flushed_bytes, 20 * 146 * 146 * 2);
    assert_eq!(result.bitmap_bytes, 85264);
}
