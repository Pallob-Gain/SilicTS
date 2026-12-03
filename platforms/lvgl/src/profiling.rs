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
