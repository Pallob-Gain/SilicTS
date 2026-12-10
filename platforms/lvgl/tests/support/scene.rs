// SilicTS typed renderer mounting for runtime-driven tests and examples.
// Project license not yet selected. Mirrors the firmware host: the renderer
// receives `Runtime::host_widgets` views, never serialized snapshots.
#![allow(dead_code)]
use uvm_lvgl::host_view::{AssetDescriptor, WidgetDescriptor, WidgetState, WidgetValue as RenderValue};
use uvm_lvgl::Renderer;
use uvm_runtime::host_view::{WidgetValue, WidgetView};
use uvm_runtime::Runtime;

type CanvasBatch = (usize, u64, Vec<uvm_lvgl::canvas::Command>);

pub fn assets(runtime: &Runtime) -> Vec<AssetDescriptor> {
    runtime
        .asset_descriptors()
        .into_iter()
        .map(|asset| AssetDescriptor {
            id: asset.id,
            width: asset.width,
            height: asset.height,
            format: match asset.format {
                uvm_runtime::PixelFormat::Rgba8 => uvm_lvgl::ImageFormat::Rgba8,
                uvm_runtime::PixelFormat::Rgb565 => uvm_lvgl::ImageFormat::Rgb565,
                uvm_runtime::PixelFormat::Rgb565A8 => uvm_lvgl::ImageFormat::Rgb565A8,
            },
            byte_length: asset.byte_length,
            external: matches!(asset.storage, uvm_runtime::AssetStorage::External { .. }),
        })
        .collect()
}

/// A renderer with the package's lazy image metadata and validated fonts.
pub fn renderer(runtime: &Runtime, cache_bytes: usize) -> Renderer {
    let mut renderer = Renderer::with_asset_descriptors(assets(runtime), cache_bytes).unwrap();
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
            .map(|family| uvm_lvgl::FontFamily {
                normal: family.normal,
                bold: family.bold,
            })
            .collect();
        // Runtime validation established the native parser profile.
        unsafe { renderer.install_fonts(fonts, families, default).unwrap() };
    }
    renderer
}

fn canvas_batches(runtime: &Runtime) -> Vec<CanvasBatch> {
    runtime
        .host_widgets()
        .filter_map(|widget| match widget.value {
            WidgetValue::Canvas(view) => Some((
                widget.id,
                view.first_sequence,
                view.commands
                    .iter()
                    .map(|command| uvm_lvgl::canvas::Command {
                        opcode: command.opcode,
                        flags: command.flags,
                        args: command.args,
                        color: command.color,
                    })
                    .collect(),
            )),
            _ => None,
        })
        .collect()
}

fn state<'a>(widget: WidgetView<'a>, canvas: &'a [CanvasBatch]) -> WidgetState<'a> {
    WidgetState {
        id: widget.id,
        text: widget.text,
        style: widget.style,
        style_revision: widget.style_revision,
        visible: widget.visible,
        enabled: widget.enabled,
        clickable: widget.clickable,
        value: match widget.value {
            WidgetValue::None => RenderValue::None,
            WidgetValue::Bool(value) => RenderValue::Bool(value),
            WidgetValue::Number(value) => RenderValue::Number(value),
            WidgetValue::Text(value) => RenderValue::Text(value),
            WidgetValue::Chart(value) => RenderValue::Chart(value),
            WidgetValue::Canvas(_) => {
                let (_, first_sequence, commands) =
                    canvas.iter().find(|(id, _, _)| *id == widget.id).unwrap();
                RenderValue::Canvas(uvm_lvgl::canvas::View {
                    first_sequence: *first_sequence,
                    commands,
                })
            }
        },
    }
}

/// Mount the runtime's current scene, as firmware does after startup/reset.
pub fn mount(renderer: &mut Renderer, runtime: &Runtime) -> Result<(), String> {
    let canvas = canvas_batches(runtime);
    renderer.mount_widgets(runtime.host_widgets().map(|widget| WidgetDescriptor {
        state: state(widget, &canvas),
        parent: widget.parent,
        kind: widget.kind,
        config: widget.config,
        variant: widget.variant,
        font_family: widget.font_family,
        asset: widget.asset,
        fit: widget.fit,
    }))
}

/// Apply typed value/style updates to a mounted scene.
pub fn sync(renderer: &mut Renderer, runtime: &Runtime) -> Result<(), String> {
    let canvas = canvas_batches(runtime);
    renderer.sync_widget_values(runtime.host_widgets().map(|widget| state(widget, &canvas)))
}

/// The ID of the first widget matching `kind` and `text`.
/// Deliver one renderer event typed, exactly as firmware does.
pub fn deliver(runtime: &mut Runtime, event: uvm_lvgl::InputEvent) -> Result<(), String> {
    use uvm_lvgl::{InputEvent, NativeValue};
    use uvm_runtime::host_view::{HostInput, InputValue};
    runtime.host_input(match event {
        InputEvent::Click(widget) => HostInput::Click(widget),
        InputEvent::Change { widget, value } => HostInput::Change {
            widget,
            value: value.into(),
        },
        InputEvent::Native { widget, value } => HostInput::Input {
            widget,
            value: match value {
                NativeValue::Bool(value) => InputValue::Bool(value),
                NativeValue::Number(value) => InputValue::Number(value.into()),
                NativeValue::Text(value) => InputValue::Text(value),
            },
        },
    })
}

pub fn widget(runtime: &Runtime, kind: Option<&str>, text: Option<&str>) -> usize {
    runtime
        .host_widgets()
        .find(|widget| kind.is_none_or(|kind| widget.kind == kind) && text.is_none_or(|text| widget.text == text))
        .unwrap()
        .id
}
