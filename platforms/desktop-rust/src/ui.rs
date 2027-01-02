// SilicTS desktop simulator controls and runtime inspector. MIT.
use super::{Simulator, label, note, padded_box, scroll};
use gtk::{glib, prelude::*};

pub(super) fn brand(window: &gtk::ApplicationWindow) -> gtk::Image {
    // The same rasterized SilicTS mark shipped by the editor, embedded so
    // the standalone simulator never needs to find the checkout or a theme.
    let bytes =
        glib::Bytes::from_static(include_bytes!("../../../tools/vscode-extension/icon.png"));
    let icon = gtk::gdk::Texture::from_bytes(&bytes).expect("bundled SilicTS icon");
    let image = gtk::Image::from_paintable(Some(&icon));
    image.set_pixel_size(32);
    image.set_tooltip_text(Some("SilicTS Simulator"));
    window.connect_realize(move |window| {
        if let Some(top) = window.surface().and_downcast::<gtk::gdk::Toplevel>() {
            top.set_icon_list(std::slice::from_ref(&icon));
        }
    });
    image
}

pub(super) fn tab(title: &str, icon: &str) -> gtk::Box {
    let content = gtk::Box::new(gtk::Orientation::Vertical, 4);
    content.set_halign(gtk::Align::Center);
    content.append(&gtk::Image::from_icon_name(icon));
    content.append(&label(title));
    content
}

pub(super) fn action(title: &str, icon: &str, hint: &str) -> gtk::Button {
    let button = gtk::Button::new();
    let content = gtk::Box::new(gtk::Orientation::Horizontal, 6);
    content.set_halign(gtk::Align::Center);
    content.append(&gtk::Image::from_icon_name(icon));
    content.append(&label(title));
    button.set_child(Some(&content));
    button.set_tooltip_text(Some(hint));
    button
}

pub(super) fn divider() -> gtk::Separator {
    let line = gtk::Separator::new(gtk::Orientation::Vertical);
    line.set_margin_top(6);
    line.set_margin_bottom(6);
    line
}

pub(super) fn section(title: &str) -> gtk::Label {
    let text = label(title);
    text.add_css_class("section-title");
    text
}

fn row(parent: &gtk::Box, name: &str) -> gtk::Label {
    let line = gtk::Box::new(gtk::Orientation::Horizontal, 10);
    let key = label(name);
    key.add_css_class("key");
    key.set_hexpand(true);
    line.append(&key);
    let value = label("");
    value.add_css_class("value");
    value.set_selectable(true);
    line.append(&value);
    parent.append(&line);
    value
}

fn display_bytes(bytes: usize) -> String {
    if bytes == 0 {
        "0 B".into()
    } else if bytes < 1024 {
        format!("{bytes} B")
    } else if bytes < 1024 * 1024 {
        format!("{:.1} KiB", bytes as f64 / 1024.0)
    } else {
        format!("{:.1} MiB", bytes as f64 / (1024.0 * 1024.0))
    }
}

pub(super) fn update(label: &gtk::Label, value: &str) {
    if label.text() != value {
        label.set_text(value);
    }
}

// Don't put common credential fields into screenshots of the inspector.
fn sensitive(name: &str) -> bool {
    let key = name.to_ascii_lowercase();
    ["password", "passwd", "secret", "token", "apikey", "api_key"]
        .iter()
        .any(|part| key.contains(part))
}

pub(super) struct RuntimePanel {
    pub(super) page: gtk::ScrolledWindow,
    widgets: gtk::Label,
    cache: gtk::Label,
    images: gtk::Label,
    frame: gtk::Label,
    instructions: gtk::Label,
    bindings: gtk::Label,
    subscriptions: gtk::Label,
    details: gtk::Label,
    states: gtk::Label,
    failure: gtk::Label,
}

impl RuntimePanel {
    pub(super) fn new(has_display: bool) -> Self {
        let panel = padded_box();
        let frame = if has_display {
            panel.append(&section("Display"));
            row(&panel, "RGB565 frame")
        } else {
            label("")
        };
        let widgets = row(&panel, "Widgets");
        let images = row(&panel, "Loaded images");
        let cache = row(&panel, "Image cache");
        cache.set_tooltip_text(Some(
            "Resident image pixels / cache budget. Excludes other process memory.",
        ));
        panel.append(&gtk::Separator::new(gtk::Orientation::Horizontal));
        panel.append(&section("Execution"));
        let instructions = row(&panel, "Instructions");
        let bindings = row(&panel, "Bindings evaluated");
        let subscriptions = row(&panel, "Subscriptions");
        let details = section("State");
        let states = note("");
        let failure = note("");
        failure.add_css_class("error");
        panel.append(&details);
        for text in [&states, &failure] {
            text.set_wrap_mode(gtk::pango::WrapMode::WordChar);
            text.set_selectable(true);
            text.add_css_class("monospace");
            panel.append(text);
        }
        Self {
            page: scroll(&panel),
            widgets,
            cache,
            images,
            frame,
            instructions,
            bindings,
            subscriptions,
            details,
            states,
            failure,
        }
    }

    pub(super) fn refresh(&self, state: &Simulator) {
        if !self.page.is_mapped() {
            return;
        }
        let snapshot = &state.session.snapshot;
        let renderer = &state.renderer;
        if let Some(p) = &state.preview {
            update(
                &self.frame,
                &format!(
                    "{} × {}  ·  {}",
                    p.width,
                    p.height,
                    display_bytes(p.width as usize * p.height as usize * 2)
                ),
            );
        }
        update(&self.widgets, &snapshot.widgets.len().to_string());
        update(
            &self.images,
            &format!("{} / {}", renderer.texture_count(), renderer.asset_count()),
        );
        update(
            &self.cache,
            &format!(
                "{} / {}",
                display_bytes(renderer.resident_bytes()),
                display_bytes(renderer.cache_budget())
            ),
        );
        update(&self.instructions, &snapshot.instructions.to_string());
        update(&self.bindings, &snapshot.bindings_evaluated.to_string());
        update(&self.subscriptions, &snapshot.subscriptions.to_string());
        let has_states = !snapshot.states.is_empty();
        self.details.set_visible(has_states);
        self.states.set_visible(has_states);
        if has_states {
            use std::fmt::Write;
            let mut text = String::new();
            for (name, value) in &snapshot.states {
                if sensitive(name) {
                    let _ = writeln!(text, "{name} = ••••");
                } else {
                    let _ = writeln!(text, "{name} = {value}");
                }
            }
            update(&self.states, text.trim_end());
        }
        self.failure.set_visible(snapshot.failure.is_some());
        if let Some(failure) = &snapshot.failure {
            update(&self.failure, &failure.to_string());
        }
    }
}
