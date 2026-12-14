// SilicTS bounded persistent Canvas2D bridge. Project license not yet selected.
#[cfg(test)]
use serde_json::Value;

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Command {
    pub opcode: u32,
    pub flags: u32,
    pub args: [f32; 8],
    pub color: u32,
}
const _: () = assert!(std::mem::size_of::<Command>() == 44);
const _: () = assert!(std::mem::align_of::<Command>() == 4);

#[derive(Clone, Copy, Debug)]
pub struct View<'a> {
    pub first_sequence: u64,
    pub commands: &'a [Command],
}
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Batch {
    pub first_sequence: u64,
    pub commands: Vec<Command>,
}
impl View<'_> {
    pub fn through_sequence(self) -> u64 {
        self.first_sequence
            .saturating_add(self.commands.len() as u64)
            .saturating_sub(1)
    }
    pub(crate) fn validate(self) -> Result<(), String> {
        if self.first_sequence == 0
            || self.commands.len() > 1024
            || self
                .first_sequence
                .checked_add(self.commands.len() as u64)
                .is_none()
        {
            return Err("Invalid Canvas command sequence or capacity".into());
        }
        for c in self.commands {
            if c.opcode > 30 || c.args.iter().any(|n| !n.is_finite()) || c.color > 0xffffff {
                return Err("Invalid Canvas command".into());
            }
        }
        Ok(())
    }
    pub(crate) fn owned(self) -> Result<Batch, String> {
        self.validate()?;
        Ok(Batch {
            first_sequence: self.first_sequence,
            commands: self.commands.to_vec(),
        })
    }
}
impl Batch {
    #[cfg(test)]
    pub(crate) fn parse(value: &Value) -> Result<Self, String> {
        let first_sequence = value["firstSequence"]
            .as_u64()
            .ok_or("Invalid Canvas sequence")?;
        let list = value["commands"]
            .as_array()
            .ok_or("Invalid Canvas commands")?;
        if list.len() > 1024 {
            return Err("Canvas command capacity exceeded".into());
        }
        let mut commands = Vec::with_capacity(list.len());
        for item in list {
            let num = |key: &str| {
                item[key]
                    .as_u64()
                    .and_then(|n| u32::try_from(n).ok())
                    .ok_or_else(|| "Invalid Canvas command field".to_string())
            };
            let row = item["args"]
                .as_array()
                .filter(|a| a.len() == 8)
                .ok_or("Invalid Canvas command arguments")?;
            let mut args = [0.; 8];
            for (i, n) in row.iter().enumerate() {
                args[i] = n.as_f64().ok_or("Invalid Canvas number")? as f32;
            }
            commands.push(Command {
                opcode: num("opcode")?,
                flags: num("flags")?,
                args,
                color: num("color")?,
            });
        }
        let batch = Self {
            first_sequence,
            commands,
        };
        batch.view().validate()?;
        Ok(batch)
    }
    pub(crate) fn view(&self) -> View<'_> {
        View {
            first_sequence: self.first_sequence,
            commands: &self.commands,
        }
    }
}
impl super::Renderer {
    /// Last command rendered successfully. A host may acknowledge through this
    /// number only after update(), never merely after copying a typed snapshot.
    pub fn canvas_sequence(&self, id: usize) -> u64 {
        self.display.as_ref().map_or(0, |d| d.canvas_sequence(id))
    }
}

#[cfg(all(test, feature = "native-controls"))]
mod tests {
    use super::*;
    use crate::{
        Renderer,
        host_view::{WidgetState, WidgetValue},
    };
    use serde_json::json;
    fn command(opcode: u32, args: &[f32]) -> Command {
        let mut values = [0.; 8];
        values[..args.len()].copy_from_slice(args);
        Command {
            opcode,
            flags: 0,
            args: values,
            color: 0,
        }
    }
    fn style(color: u32, alpha: f32) -> Command {
        let mut c = command(19, &[alpha]);
        c.color = color;
        c
    }
    fn scene() -> Renderer {
        let mut r = Renderer::new(&json!({"type":"asset-index","assets":[]})).unwrap();
        r.sync(&json!({"widgets":[
            {"id":0,"parent":null,"kind":"View","text":"","style":"{\"backgroundColor\":\"#ffffff\",\"width\":64,\"height\":64}","clickable":false},
            {"id":1,"parent":0,"kind":"Canvas","text":"","style":"{\"width\":64,\"height\":64}","config":{"mode":"2d","width":64,"height":64,"capacity":256},"value":null,"enabled":true,"clickable":false}
        ]})).unwrap();
        r.update(64, 64, true).unwrap();
        r
    }
    fn frame(r: &mut Renderer) -> Vec<u8> {
        let mut out = vec![0; 64 * 64 * 4];
        r.render(
            64,
            64,
            true,
            |_| panic!("no image"),
            |a, b| {
                for row in 0..a.height() {
                    let start = ((a.y1 as usize + row) * 64 + a.x1 as usize) * 4;
                    out[start..start + a.width() * 4]
                        .copy_from_slice(&b[row * a.width() * 4..(row + 1) * a.width() * 4]);
                }
                Ok(())
            },
        )
        .unwrap();
        out
    }
    fn pixel(p: &[u8], x: usize, y: usize) -> [u8; 3] {
        let i = (y * 64 + x) * 4;
        [p[i + 2], p[i + 1], p[i]]
    }
    fn apply(r: &Renderer, commands: &[Command]) {
        let first = r.canvas_sequence(1) + 1;
        r.display
            .as_ref()
            .unwrap()
            .canvas_apply(
                1,
                View {
                    first_sequence: first,
                    commands,
                },
            )
            .unwrap();
    }
    fn batch(first: u64, commands: &[Command]) -> serde_json::Value {
        json!({"firstSequence":first,"commands":commands.iter().map(|c| json!({"opcode":c.opcode,"flags":c.flags,"args":c.args,"color":c.color})).collect::<Vec<_>>()})
    }
    fn hidden_scene(visible: bool, value: serde_json::Value) -> serde_json::Value {
        json!({"widgets":[
            {"id":0,"parent":null,"kind":"View","text":"","style":"{\"backgroundColor\":\"#ffffff\",\"width\":64,\"height\":64}","clickable":false},
            {"id":1,"parent":0,"kind":"View","text":"","style":"{\"width\":64,\"height\":64}","clickable":false,"visible":visible},
            {"id":2,"parent":1,"kind":"Canvas","text":"","style":"{\"width\":64,\"height\":64}","config":{"mode":"2d","width":64,"height":64,"capacity":256},"value":value,"enabled":true,"clickable":false}
        ]})
    }
    #[test]
    fn hidden_canvas_keeps_state_but_draws_nothing() {
        let mut r = Renderer::new(&json!({"type":"asset-index","assets":[]})).unwrap();
        let hidden = [style(0xff0000, 1.), command(11, &[2., 2., 20., 20.])];
        r.sync(&hidden_scene(false, batch(1, &hidden))).unwrap();
        r.update(64, 64, true).unwrap();
        // Applied and acknowledged, but nothing was drawn into the bitmap.
        assert_eq!(r.canvas_sequence(2), 2);
        r.sync(&hidden_scene(true, batch(3, &[command(11, &[30., 2., 20., 20.])]))).unwrap();
        r.update(64, 64, true).unwrap();
        assert_eq!(r.canvas_sequence(2), 3);
        let shown = frame(&mut r);
        assert_eq!(pixel(&shown, 10, 10), [255, 255, 255]);
        // The fill colour set while hidden still applies.
        assert_eq!(pixel(&shown, 40, 10), [255, 0, 0]);
    }
    #[test]
    fn persistent_canvas_alpha_clear_and_duplicate_sequences() {
        let mut r = scene();
        let commands = [style(0xff0000, 0.5), command(11, &[2., 2., 20., 20.])];
        apply(&r, &commands);
        let a = frame(&mut r);
        let red = pixel(&a, 10, 10);
        assert!(red[0] >= 254 && (126..=127).contains(&red[1]) && red[1] == red[2]);
        r.display
            .as_ref()
            .unwrap()
            .canvas_apply(
                1,
                View {
                    first_sequence: 1,
                    commands: &commands,
                },
            )
            .unwrap();
        assert_eq!(a, frame(&mut r));
        apply(
            &r,
            &[
                style(0x0000ff, 1.),
                command(11, &[30., 2., 20., 20.]),
                command(13, &[5., 5., 5., 5.]),
            ],
        );
        let b = frame(&mut r);
        assert_eq!(pixel(&b, 6, 6), [255, 255, 255]);
        assert_eq!(pixel(&b, 12, 12), red);
        assert_eq!(pixel(&b, 35, 5), [0, 0, 255]);
    }
    #[test]
    fn native_canvas_concave_evenodd_paths_and_clip() {
        let mut r = scene();
        apply(
            &r,
            &[
                style(0x00aa00, 1.),
                command(0, &[]),
                command(2, &[2., 2.]),
                command(3, &[30., 2.]),
                command(3, &[30., 10.]),
                command(3, &[10., 10.]),
                command(3, &[10., 30.]),
                command(3, &[2., 30.]),
                command(1, &[]),
                command(9, &[]),
            ],
        );
        let p = frame(&mut r);
        assert_eq!(pixel(&p, 5, 20), [0, 170, 0]);
        assert_eq!(pixel(&p, 20, 20), [255, 255, 255]);
        let mut fill = command(9, &[]);
        fill.flags = 1;
        apply(
            &r,
            &[
                command(27, &[]),
                style(0xaa0000, 1.),
                command(0, &[]),
                command(8, &[2., 2., 50., 50.]),
                command(8, &[15., 15., 20., 20.]),
                fill,
            ],
        );
        let p = frame(&mut r);
        assert_eq!(pixel(&p, 5, 5), [170, 0, 0]);
        assert_eq!(pixel(&p, 20, 20), [255, 255, 255]);
        apply(
            &r,
            &[
                command(27, &[]),
                command(14, &[]),
                command(0, &[]),
                command(8, &[5., 5., 10., 10.]),
                command(26, &[]),
                style(0x0000aa, 1.),
                command(11, &[0., 0., 64., 64.]),
                command(15, &[]),
                style(0x00aa00, 1.),
                command(11, &[40., 40., 5., 5.]),
            ],
        );
        let p = frame(&mut r);
        assert_eq!(pixel(&p, 8, 8), [0, 0, 170]);
        assert_eq!(pixel(&p, 20, 20), [255, 255, 255]);
        assert_eq!(pixel(&p, 42, 42), [0, 170, 0]);
    }
    #[test]
    fn native_canvas_batch_preflight_prevents_partial_drawing_and_rejects_gaps() {
        let mut r = scene();
        let before = frame(&mut r);
        let commands = [
            style(0xff0000, 1.),
            command(11, &[0., 0., 64., 64.]),
            command(22, &[-1.]),
        ];
        assert!(
            r.display
                .as_ref()
                .unwrap()
                .canvas_apply(
                    1,
                    View {
                        first_sequence: 1,
                        commands: &commands
                    }
                )
                .is_err()
        );
        assert_eq!(r.canvas_sequence(1), 0);
        assert_eq!(before, frame(&mut r));
        assert!(
            r.display
                .as_ref()
                .unwrap()
                .canvas_apply(
                    1,
                    View {
                        first_sequence: 2,
                        commands: &[]
                    }
                )
                .is_err()
        );
        let commands = vec![command(14, &[]); 33];
        assert!(
            r.display
                .as_ref()
                .unwrap()
                .canvas_apply(
                    1,
                    View {
                        first_sequence: 1,
                        commands: &commands
                    }
                )
                .is_err()
        );
        assert_eq!(before, frame(&mut r));
    }
    #[test]
    fn native_canvas_curves_ellipse_and_affine_transform() {
        let mut r = scene();
        let mut stroke = command(20, &[1.]);
        stroke.color = 0x0000ff;
        apply(
            &r,
            &[
                stroke,
                command(22, &[2.]),
                command(0, &[]),
                command(2, &[2., 30.]),
                command(4, &[15., 0., 30., 30.]),
                command(5, &[35., 60., 45., 0., 60., 30.]),
                command(10, &[]),
                command(0, &[]),
                command(7, &[32., 32., 20., 10., 0.4, 0., 6.2831855]),
                command(10, &[]),
            ],
        );
        let p = frame(&mut r);
        assert!(
            p.chunks_exact(4)
                .filter(|p| u16::from(p[0]) > u16::from(p[2]) + 20)
                .count()
                > 100
        );
        apply(
            &r,
            &[
                command(27, &[]),
                style(0xff0000, 1.),
                command(28, &[32., 32.]),
                command(29, &[0.7853982]),
                command(11, &[-10., -10., 20., 20.]),
            ],
        );
        let p = frame(&mut r);
        assert_eq!(pixel(&p, 32, 32), [255, 0, 0]);
        assert_eq!(pixel(&p, 20, 20), [255, 255, 255]);
    }
    #[test]
    fn empty_clip_and_rotated_clear_respect_transparency_and_path_lifetime() {
        let mut r = scene();
        apply(
            &r,
            &[
                command(0, &[]),
                command(26, &[]),
                style(0xff0000, 1.),
                command(11, &[0., 0., 64., 64.]),
            ],
        );
        assert_eq!(pixel(&frame(&mut r), 20, 20), [255, 255, 255]);
        apply(
            &r,
            &[
                command(27, &[]),
                style(0xff0000, 1.),
                command(11, &[0., 0., 64., 64.]),
                command(28, &[32., 32.]),
                command(29, &[0.7853982]),
                command(13, &[-10., -10., 20., 20.]),
            ],
        );
        let p = frame(&mut r);
        assert_eq!(pixel(&p, 32, 32), [255, 255, 255]);
        assert_eq!(pixel(&p, 20, 20), [255, 0, 0]);
        // Path coordinates are transformed when appended; later transforms do
        // not move existing segments, and save/restore never restores the path.
        apply(
            &r,
            &[
                command(27, &[]),
                style(0x0000ff, 1.),
                command(0, &[]),
                command(14, &[]),
                command(28, &[10., 0.]),
                command(8, &[0., 0., 10., 10.]),
                command(15, &[]),
                command(9, &[]),
            ],
        );
        let p = frame(&mut r);
        assert_eq!(pixel(&p, 12, 4), [0, 0, 255]);
        assert_eq!(pixel(&p, 4, 4), [255, 255, 255]);
    }
    #[test]
    fn native_canvas_context_survives_display_resolution_changes() {
        let mut r = scene();
        apply(
            &r,
            &[
                style(0x00ff00, 1.),
                command(11, &[0., 0., 20., 20.]),
                command(28, &[20., 20.]),
            ],
        );
        r.update(80, 80, true).unwrap();
        assert_eq!(r.canvas_sequence(1), 3);
        apply(&r, &[command(11, &[0., 0., 10., 10.])]);
        r.update(64, 64, true).unwrap();
        assert_eq!(r.canvas_sequence(1), 4);
        let p = frame(&mut r);
        assert_eq!(pixel(&p, 5, 5), [0, 255, 0]);
        assert_eq!(pixel(&p, 25, 25), [0, 255, 0]);
    }
    #[test]
    fn typed_canvas_batches_apply_after_update_and_ack_sequence_is_native() {
        let mut r = scene();
        let commands = [style(0x00ff00, 1.), command(11, &[0., 0., 20., 20.])];
        r.sync_widget_values([
            WidgetState {
                id: 0,
                text: "",
                style: &[0],
                style_revision: 0,
                visible: None,
                enabled: true,
                clickable: false,
                value: WidgetValue::None,
            },
            WidgetState {
                id: 1,
                text: "",
                style: &[0],
                style_revision: 0,
                visible: None,
                enabled: true,
                clickable: false,
                value: WidgetValue::Canvas(View {
                    first_sequence: 1,
                    commands: &commands,
                }),
            },
        ])
        .unwrap();
        assert_eq!(r.canvas_sequence(1), 0);
        r.update(64, 64, true).unwrap();
        assert_eq!(r.canvas_sequence(1), 2);
        assert_eq!(pixel(&frame(&mut r), 10, 10), [0, 255, 0]);
    }
    #[test]
    fn leading_clear_discards_old_alpha_and_offscreen_update_preserves_mapping() {
        let mut r = scene();
        apply(
            &r,
            &[style(0xff0000, 0.5), command(11, &[0., 0., 64., 64.])],
        );
        let commands = [
            command(13, &[0., 0., 64., 64.]),
            style(0x0000ff, 0.5),
            command(11, &[4., 4., 8., 8.]),
        ];
        r.nodes[1].canvas_pending = Some(Batch {
            first_sequence: 3,
            commands: commands.to_vec(),
        });
        assert!(r.has_pending_canvas());
        r.update_viewport_transformed(
            [160., 160.],
            64,
            64,
            true,
            crate::Rect::from_min_size(crate::Point::ZERO, crate::Point::splat(160.)),
            crate::Point::splat(16.),
            2.,
        )
        .unwrap();
        assert!(!r.has_pending_canvas());
        assert_eq!(r.canvas_sequence(1), 5);
        assert_eq!(r.origin, crate::Point::splat(16.));
        assert_eq!(r.scale, 2.);
        let p = frame(&mut r);
        assert_eq!(pixel(&p, 20, 20), [255, 255, 255]);
        let blue = pixel(&p, 8, 8);
        assert!(blue[2] >= 254 && (126..=127).contains(&blue[0]) && blue[0] == blue[1]);
    }
    #[test]
    fn legacy_canvas_rejects_out_of_bounds_commands_before_native_casts() {
        use crate::records::{ControlConfig, ControlValue};
        let config = ControlConfig {
            capacity: 1,
            ..ControlConfig::default()
        };
        let good = vec![vec![1., 0., 0., 20., 20., 0., 0xff0000 as f64, 3.]];
        assert!(
            crate::controls::validate("Canvas", &config, &ControlValue::Rows(good.clone())).is_ok()
        );
        for (column, value) in [
            (0, 4.),
            (0, 1.5),
            (1, 4097.),
            (5, -4097.),
            (6, 16777216.),
            (6, 0.5),
            (7, 257.),
            (7, 1.5),
        ] {
            let mut bad = good.clone();
            bad[0][column] = value;
            assert!(crate::controls::validate("Canvas", &config, &ControlValue::Rows(bad)).is_err());
        }
    }
    #[test]
    fn degenerate_stroke_rect_draws_a_line_and_collinear_clips_are_empty() {
        let mut r = scene();
        let mut stroke = command(20, &[1.]);
        stroke.color = 0xff0000;
        apply(
            &r,
            &[stroke, command(22, &[4.]), command(12, &[10., 2., 0., 30.])],
        );
        assert_eq!(pixel(&frame(&mut r), 10, 10), [255, 0, 0]);
        let mut cap = command(23, &[]);
        cap.flags = 1;
        apply(
            &r,
            &[
                command(27, &[]),
                stroke,
                cap,
                command(22, &[6.]),
                command(12, &[10., 10., 0., 20.]),
            ],
        );
        assert_eq!(pixel(&frame(&mut r), 10, 9), [255, 0, 0]);
        apply(
            &r,
            &[
                command(27, &[]),
                stroke,
                cap,
                command(22, &[6.]),
                command(12, &[10., 10., 0., 0.]),
            ],
        );
        assert!(
            frame(&mut r)
                .chunks_exact(4)
                .all(|p| p[0] == 255 && p[1] == 255 && p[2] == 255)
        );
        apply(
            &r,
            &[
                command(27, &[]),
                command(0, &[]),
                command(2, &[2., 2.]),
                command(3, &[20., 20.]),
                command(3, &[30., 30.]),
                command(26, &[]),
                style(0xff0000, 1.),
                command(11, &[0., 0., 64., 64.]),
            ],
        );
        assert!(
            frame(&mut r)
                .chunks_exact(4)
                .all(|p| p[0] == 255 && p[1] == 255 && p[2] == 255)
        );
        // Noncollinear Bezier control points must retain a real curved clip.
        apply(
            &r,
            &[
                command(27, &[]),
                command(0, &[]),
                command(2, &[5., 5.]),
                command(5, &[40., 5., 40., 40., 5., 40.]),
                command(1, &[]),
                command(26, &[]),
                style(0x0000ff, 1.),
                command(11, &[0., 0., 64., 64.]),
            ],
        );
        assert_eq!(pixel(&frame(&mut r), 15, 20), [0, 0, 255]);
    }
}
