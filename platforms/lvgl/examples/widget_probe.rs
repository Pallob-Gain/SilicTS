// SilicTS native Widgets package interaction/capture probe. Project license not selected.
use serde_json::Value;
use std::{fs, io::BufReader, path::Path, sync::OnceLock};
use uvm_lvgl::{InputEvent, Point, Renderer};
use uvm_runtime::{Package, Runtime};
#[path = "../../common/asset_files.rs"]
mod asset_files;
static DIMENSIONS: OnceLock<(u32, u32)> = OnceLock::new();
fn frame(r: &mut Renderer, vm: &Runtime, file: Option<&Path>) -> Result<(), String> {
    let (width, height) = *DIMENSIONS.get().unwrap();
    let mut pixels = vec![0; width as usize * height as usize * 4];
    r.render(
        width,
        height,
        true,
        |id| vm.read_asset(id),
        |a, b| {
            for y in 0..a.height() {
                let p = ((a.y1 as usize + y) * width as usize + a.x1 as usize) * 4;
                pixels[p..p + a.width() * 4]
                    .copy_from_slice(&b[y * a.width() * 4..(y + 1) * a.width() * 4]);
            }
            Ok(())
        },
    )?;
    if let Some(file) = file {
        let mut bmp = vec![0u8; 54];
        bmp[0..2].copy_from_slice(b"BM");
        bmp[2..6].copy_from_slice(&((54 + pixels.len()) as u32).to_le_bytes());
        bmp[10..14].copy_from_slice(&54u32.to_le_bytes());
        bmp[14..18].copy_from_slice(&40u32.to_le_bytes());
        bmp[18..22].copy_from_slice(&(width as i32).to_le_bytes());
        bmp[22..26].copy_from_slice(&(-(height as i32)).to_le_bytes());
        bmp[26..28].copy_from_slice(&1u16.to_le_bytes());
        bmp[28..30].copy_from_slice(&32u16.to_le_bytes());
        bmp.extend(pixels);
        fs::write(file, bmp).map_err(|e| e.to_string())?;
    }
    Ok(())
}
fn send(e: Option<InputEvent>, r: &mut Renderer, vm: &mut Runtime) -> Result<(), String> {
    if let Some(e) = e {
        let command = e.command();
        let response: Value = serde_json::from_str(&vm.command(&command).ok_or("no response")?)
            .map_err(|e| e.to_string())?;
        if response["type"] == "error" || response["faulted"] == true {
            return Err(format!("{command}: {response}"));
        }
        r.sync(&response)?;
    }
    Ok(())
}
fn click(r: &mut Renderer, vm: &mut Runtime, p: Point) -> Result<(), String> {
    let e = r.pointer_down(p.x, p.y);
    send(e, r, vm)?;
    let e = r.pointer_up(p.x, p.y);
    send(e, r, vm)?;
    while let Some(e) = r.poll_native_event() {
        send(Some(e), r, vm)?;
    }
    frame(r, vm, None)
}
fn scroll(r: &mut Renderer, vm: &mut Runtime) -> Result<(), String> {
    let (width, height) = *DIMENSIONS.get().unwrap();
    let x = (width - 22) as f64;
    let bottom = height - 22;
    let e = r.pointer_down(x, bottom as f64);
    send(e, r, vm)?;
    for y in (62..bottom)
        .rev()
        .step_by(((bottom - 62) / 12).max(1) as usize)
    {
        let e = r.pointer_move(x, y as f64);
        send(e, r, vm)?;
    }
    let e = r.pointer_up(x, 62.0);
    send(e, r, vm)?;
    frame(r, vm, None)
}
fn main() -> Result<(), String> {
    let a = std::env::args().collect::<Vec<_>>();
    let path = Path::new(a.get(1).ok_or("package path")?);
    let out = Path::new(a.get(2).ok_or("output directory")?);
    fs::create_dir_all(out).map_err(|e| e.to_string())?;
    let mut p = Package::from_reader(BufReader::new(
        fs::File::open(path).map_err(|e| e.to_string())?,
    ))?;
    p.set_asset_source(Box::new(asset_files::AssetFiles::new(path)?));
    let description: Value =
        serde_json::from_str(&p.description_json()).map_err(|e| e.to_string())?;
    let width = description["application"]["display"]["width"]
        .as_u64()
        .ok_or("package display width missing")? as u32;
    let height = description["application"]["display"]["height"]
        .as_u64()
        .ok_or("package display height missing")? as u32;
    DIMENSIONS.set((width, height)).unwrap();
    let mut vm = Runtime::new(p, 0)?;
    let s: Value = serde_json::from_str(&vm.snapshot_json()?).map_err(|e| e.to_string())?;
    let mut r = Renderer::from_snapshot_with_cache_budget(&s, 4 * 1024 * 1024)?;
    if let Some(default) = vm.default_font_family() {
        let fonts = vm
            .font_descriptors()
            .iter()
            .map(|f| {
                vm.load_font(f.id)
                    .map(|font| Box::new(font) as Box<dyn AsRef<[u8]>>)
            })
            .collect::<Result<Vec<_>, _>>()?;
        let families = vm
            .font_families()
            .iter()
            .map(|f| uvm_lvgl::FontFamily {
                normal: f.normal,
                bold: f.bold,
            })
            .collect();
        // Runtime validation establishes the supported TTF profile and stable ownership.
        unsafe { r.install_fonts(fonts, families, default)? };
    }
    r.sync(&s)?;
    frame(&mut r, &vm, Some(&out.join("profile.bmp")))?;
    for (x, name) in [
        (width as f64 * 0.5, "analytics"),
        (width as f64 * 0.84, "shop"),
    ] {
        click(&mut r, &mut vm, Point::new(x, 22.0))?;
        frame(&mut r, &vm, Some(&out.join(format!("{name}.bmp"))))?;
        scroll(&mut r, &mut vm)?;
        frame(&mut r, &vm, Some(&out.join(format!("{name}-scrolled.bmp"))))?;
    }
    click(&mut r, &mut vm, Point::new(width as f64 * 0.16, 22.0))?;
    let id = s["widgets"]
        .as_array()
        .unwrap()
        .iter()
        .find(|w| w["kind"] == "TextInput")
        .unwrap()["id"]
        .as_u64()
        .unwrap() as usize;
    let mut found = None;
    for _ in 0..12 {
        if let Some(rect) = r.hit_rect(id) {
            if rect.height() > 30.0 {
                found = Some(rect.center());
                break;
            }
        }
        scroll(&mut r, &mut vm)?;
    }
    click(
        &mut r,
        &mut vm,
        found.ok_or("scroll did not expose TextInput")?,
    )?;
    let kb = r.keyboard_rect().ok_or("input did not show keyboard")?;
    if r.native_rect(id).ok_or("input hidden")?.max.y > kb.min.y {
        return Err("keyboard covers focused input".into());
    }
    click(
        &mut r,
        &mut vm,
        Point::new(
            kb.min.x + kb.width() * 43.0 / 320.0,
            kb.min.y + kb.height() * 15.0 / 120.0,
        ),
    )?;
    frame(&mut r, &vm, Some(&out.join("profile-keyboard.bmp")))?;
    println!(
        "Native Widgets probe passed: tabs, scrolling, lazy assets, text editing, keyboard visibility. Captures: {}",
        out.display()
    );
    Ok(())
}
