// uVM safe, serialized LVGL bridge. Project license not yet selected.
use std::{
    ffi::{CString, c_char, c_void},
    marker::PhantomData,
    ptr::NonNull,
    rc::Rc,
    sync::{Mutex, OnceLock},
    time::Instant,
};

static LVGL: Mutex<()> = Mutex::new(());
static CLOCK: OnceLock<Instant> = OnceLock::new();

unsafe extern "C" fn monotonic_tick() -> u32 {
    CLOCK.get_or_init(Instant::now).elapsed().as_millis() as u32
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PixelFormat {
    Bgra8888,
    Rgb565,
}
impl PixelFormat {
    pub fn bytes_per_pixel(self) -> usize {
        if self == Self::Rgb565 { 2 } else { 4 }
    }
}
#[derive(Clone, Copy, Debug)]
pub struct Area {
    pub x1: u32,
    pub y1: u32,
    pub x2: u32,
    pub y2: u32,
}
impl Area {
    pub fn width(self) -> usize {
        (self.x2 - self.x1 + 1) as usize
    }
    pub fn height(self) -> usize {
        (self.y2 - self.y1 + 1) as usize
    }
}

type Flush = unsafe extern "C" fn(*mut c_void, i32, i32, i32, i32, *const u8, usize);
#[repr(C)]
pub(crate) struct Control {
    pub enabled: u32,
    pub interactive: u32,
    pub native_input: u32,
    pub string_value: *const c_char,
    pub placeholder: *const c_char,
    pub options: *const c_char,
    pub label: *const c_char,
    pub max_length: i32,
    pub password: i32,
    pub keyboard: i32,
    pub minimum: i32,
    pub maximum: i32,
    pub selected: i32,
    pub variant: i32,
    pub direction: i32,
    pub series_count: u32,
    pub point_count: u32,
    pub points: *const i32,
    pub series_colors: *const u32,
}
#[repr(C)]
pub(crate) struct Widget {
    pub id: u32,
    pub parent: i32,
    pub kind: u32,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub hidden: u32,
    pub foreground: u32,
    pub background: u32,
    pub border: u32,
    pub font_size: i32,
    pub font_face: u32,
    pub font_fallback: u32,
    pub align: i32,
    pub padding: i32,
    pub radius: i32,
    pub border_width: i32,
    pub value: i32,
    pub fit: i32,
    pub image_width: i32,
    pub image_height: i32,
    /// 0 = straight-alpha BGRA8888, 1 = RGB565, 2 = RGB565A8.
    pub image_format: u32,
    pub text: *const c_char,
    pub pixels: *const u8,
    pub control: *const Control,
}
unsafe extern "C" {
    fn uvm_lvgl_create(
        w: u32,
        h: u32,
        format: u32,
        flush: Flush,
        user: *mut c_void,
        fonts: *const super::fonts::FontData,
        font_count: usize,
        tick: unsafe extern "C" fn() -> u32,
    ) -> *mut c_void;
    fn uvm_lvgl_destroy(ctx: *mut c_void);
    fn uvm_lvgl_clear(ctx: *mut c_void);
    fn uvm_lvgl_clear_images(ctx: *mut c_void);
    fn uvm_lvgl_begin(ctx: *mut c_void, count: u32) -> i32;
    fn uvm_lvgl_ensure_font(ctx: *mut c_void, size: i32, face: u32, fallback: u32) -> i32;
    fn uvm_lvgl_measure(
        ctx: *mut c_void,
        text: *const c_char,
        size: i32,
        face: u32,
        fallback: u32,
        width: *mut i32,
        height: *mut i32,
    ) -> i32;
    fn uvm_lvgl_transfer_canvases(source: *mut c_void, target: *mut c_void) -> i32;
    fn uvm_lvgl_canvas_apply(
        ctx: *mut c_void,
        id: u32,
        first: u64,
        commands: *const super::canvas::Command,
        count: usize,
        draw: i32,
    ) -> i32;
    fn uvm_lvgl_canvas_sequence(ctx: *mut c_void, id: u32) -> u64;
    fn uvm_lvgl_upsert(ctx: *mut c_void, widget: *const Widget) -> i32;
    fn uvm_lvgl_set_flush(ctx: *mut c_void, flush: Flush, user: *mut c_void);
    fn uvm_lvgl_render(ctx: *mut c_void);
    fn uvm_lvgl_prepare(ctx: *mut c_void) -> u32;
    fn lv_timer_get_time_until_next() -> u32;
    fn uvm_lvgl_update_layout(ctx: *mut c_void);
    fn uvm_lvgl_needs_redraw(ctx: *mut c_void) -> i32;
    fn uvm_lvgl_present(ctx: *mut c_void);
    fn uvm_lvgl_set_image(
        ctx: *mut c_void,
        id: u32,
        width: u32,
        height: u32,
        format: u32,
        pixels: *const u8,
    ) -> i32;
    fn uvm_lvgl_pointer(ctx: *mut c_void, x: i32, y: i32, pressed: i32);
    fn uvm_lvgl_cancel_pointer(ctx: *mut c_void);
    fn uvm_lvgl_poll_event(
        ctx: *mut c_void,
        id: *mut u32,
        kind: *mut u32,
        number: *mut i32,
        text: *mut c_char,
        capacity: usize,
        length: *mut usize,
    ) -> i32;
    fn uvm_lvgl_set_video(ctx:*mut c_void,id:u32,width:u32,height:u32,pixels:*const u8)->i32;
    fn uvm_lvgl_rect(
        ctx: *mut c_void,
        id: u32,
        x: *mut i32,
        y: *mut i32,
        width: *mut i32,
        height: *mut i32,
    ) -> i32;
    fn uvm_lvgl_keyboard_rect(
        ctx: *mut c_void,
        x: *mut i32,
        y: *mut i32,
        width: *mut i32,
        height: *mut i32,
    ) -> i32;
}
unsafe extern "C" fn discard(
    _: *mut c_void,
    _: i32,
    _: i32,
    _: i32,
    _: i32,
    _: *const u8,
    _: usize,
) {
}
pub(crate) fn string(text: &str) -> CString {
    CString::new(text.replace('\0', "\u{fffd}")).unwrap()
}

pub(crate) struct Display {
    handle: NonNull<c_void>,
    pub width: u32,
    pub height: u32,
    _fonts: Rc<super::fonts::FontSet>,
    _main_thread: PhantomData<Rc<()>>,
}
impl Display {
    pub unsafe fn video(&self,id:usize,width:u32,height:u32,pixels:&[u8])->Result<(),String>{
        let _guard=LVGL.lock().map_err(|_|"LVGL lock poisoned")?;
        if unsafe { uvm_lvgl_set_video(self.handle.as_ptr(),id as u32,width,height,pixels.as_ptr()) }==0 { return Err("Video surface is not mounted".into()); } Ok(())
    }

    pub fn transfer_canvases_from(&self, source: &Self) -> Result<(), String> {
        let _guard = LVGL.lock().map_err(|_| "LVGL lock poisoned")?;
        if unsafe { uvm_lvgl_transfer_canvases(source.handle.as_ptr(), self.handle.as_ptr()) } == 0
        {
            return Err("Cannot preserve Canvas contexts across display resize".into());
        }
        Ok(())
    }

    pub fn canvas_apply(&self, id: usize, batch: super::canvas::View<'_>) -> Result<(), String> {
        self.canvas_commands(id, batch, true)
    }
    /// Apply a hidden canvas's state and path commands without drawing: its
    /// pixels keep what they showed when it was hidden.
    pub fn canvas_apply_hidden(&self, id: usize, batch: super::canvas::View<'_>) -> Result<(), String> {
        self.canvas_commands(id, batch, false)
    }
    fn canvas_commands(&self, id: usize, batch: super::canvas::View<'_>, draw: bool) -> Result<(), String> {
        batch.validate()?;
        let _guard = LVGL.lock().map_err(|_| "LVGL lock poisoned")?;
        if unsafe {
            uvm_lvgl_canvas_apply(
                self.handle.as_ptr(),
                id as u32,
                batch.first_sequence,
                batch.commands.as_ptr(),
                batch.commands.len(),
                i32::from(draw),
            )
        } == 0
        {
            return Err("Canvas command validation, sequence, or native allocation failed".into());
        }
        Ok(())
    }
    pub fn canvas_sequence(&self, id: usize) -> u64 {
        let _guard = LVGL.lock().unwrap_or_else(|p| p.into_inner());
        unsafe { uvm_lvgl_canvas_sequence(self.handle.as_ptr(), id as u32) }
    }

    pub fn prepare(&self) -> Result<u32, String> {
        let _guard = LVGL.lock().map_err(|_| "LVGL lock poisoned")?;
        Ok(unsafe { uvm_lvgl_prepare(self.handle.as_ptr()) })
    }
    pub fn next_timer(&self) -> u32 {
        let _guard = LVGL.lock().unwrap_or_else(|p| p.into_inner());
        unsafe { lv_timer_get_time_until_next() }
    }
    pub fn update_layout(&self) -> Result<(), String> {
        let _guard = LVGL.lock().map_err(|_| "LVGL lock poisoned")?;
        unsafe { uvm_lvgl_update_layout(self.handle.as_ptr()) };
        Ok(())
    }
    pub fn needs_redraw(&self) -> bool {
        let _guard = LVGL.lock().unwrap_or_else(|p| p.into_inner());
        unsafe { uvm_lvgl_needs_redraw(self.handle.as_ptr()) != 0 }
    }
    pub fn set_image(
        &self,
        id: usize,
        size: [u32; 2],
        format: crate::ImageFormat,
        pixels: Option<&[u8]>,
    ) -> Result<(), String> {
        if let Some(pixels) = pixels {
            let expected = (size[0] as usize)
                .checked_mul(size[1] as usize)
                .and_then(|count| count.checked_mul(format.bytes_per_pixel()));
            if size.contains(&0) || expected != Some(pixels.len()) {
                return Err("Invalid native image dimensions or pixel length".into());
            }
        }
        let _guard = LVGL.lock().map_err(|_| "LVGL lock poisoned")?;
        if unsafe {
            uvm_lvgl_set_image(
                self.handle.as_ptr(),
                id as u32,
                size[0],
                size[1],
                image_format(format),
                pixels.map_or(std::ptr::null(), |pixels| pixels.as_ptr()),
            )
        } == 0
        {
            return Err("Cannot update native image source".into());
        }
        Ok(())
    }
    pub fn pointer(&self, point: super::Point, pressed: bool) {
        let _guard = LVGL.lock().unwrap_or_else(|p| p.into_inner());
        unsafe {
            uvm_lvgl_pointer(
                self.handle.as_ptr(),
                point.x.round() as i32,
                point.y.round() as i32,
                i32::from(pressed),
            );
        }
    }
    pub fn cancel_pointer(&self) {
        let _guard = LVGL.lock().unwrap_or_else(|p| p.into_inner());
        unsafe {
            uvm_lvgl_cancel_pointer(self.handle.as_ptr());
        }
    }
    pub fn poll_event(&self) -> Option<super::InputEvent> {
        use super::{InputEvent, NativeValue};
        let _guard = LVGL.lock().unwrap_or_else(|p| p.into_inner());
        let (mut id, mut kind, mut number, mut length) = (0, 0, 0, 0usize);
        // Ask without a buffer first: most events carry no text, so the common
        // path (including an empty queue) allocates nothing.
        let mut text = Vec::new();
        let mut status = unsafe {
            uvm_lvgl_poll_event(
                self.handle.as_ptr(),
                &mut id,
                &mut kind,
                &mut number,
                std::ptr::null_mut(),
                0,
                &mut length,
            )
        };
        if status == 2 {
            // The queue bounds each text to 4096 bytes before it is stored.
            text = vec![0u8; length + 1];
            status = unsafe {
                uvm_lvgl_poll_event(
                    self.handle.as_ptr(),
                    &mut id,
                    &mut kind,
                    &mut number,
                    text.as_mut_ptr().cast(),
                    text.len(),
                    &mut length,
                )
            };
            text.truncate(length);
        }
        if status != 1 {
            return None;
        }
        let widget = id as usize;
        Some(match kind {
            1 => InputEvent::Click(widget),
            2 => InputEvent::Change {
                widget,
                value: number.clamp(0, 100) as u8,
            },
            3 => InputEvent::Native {
                widget,
                value: NativeValue::Bool(number != 0),
            },
            4 => InputEvent::Native {
                widget,
                value: NativeValue::Number(number),
            },
            5 => InputEvent::Native {
                widget,
                value: NativeValue::Text(String::from_utf8(text).ok()?),
            },
            _ => return None,
        })
    }
    pub fn rect(&self, id: Option<usize>) -> Option<super::Rect> {
        let _guard = LVGL.lock().unwrap_or_else(|p| p.into_inner());
        let (mut x, mut y, mut width, mut height) = (0, 0, 0, 0);
        let found = unsafe {
            match id {
                Some(id) => uvm_lvgl_rect(
                    self.handle.as_ptr(),
                    id as u32,
                    &mut x,
                    &mut y,
                    &mut width,
                    &mut height,
                ),
                None => uvm_lvgl_keyboard_rect(
                    self.handle.as_ptr(),
                    &mut x,
                    &mut y,
                    &mut width,
                    &mut height,
                ),
            }
        };
        (found != 0).then(|| {
            super::Rect::from_min_size(
                super::Point::new(x as f64, y as f64),
                super::Point::new(width as f64, height as f64),
            )
        })
    }
    pub fn new(
        width: u32,
        height: u32,
        format: PixelFormat,
        fonts: Rc<super::fonts::FontSet>,
    ) -> Result<Self, String> {
        if fonts.data.is_empty() {
            return Err("No validated font assets installed".into());
        }
        let _guard = LVGL.lock().map_err(|_| "LVGL lock poisoned")?;
        let handle = unsafe {
            uvm_lvgl_create(
                width,
                height,
                if format == PixelFormat::Rgb565 { 1 } else { 0 },
                discard,
                std::ptr::null_mut(),
                fonts.data.as_ptr(),
                fonts.data.len(),
                monotonic_tick,
            )
        };
        Ok(Self {
            handle: NonNull::new(handle).ok_or("Cannot allocate LVGL display")?,
            width,
            height,
            _fonts: fonts,
            _main_thread: PhantomData,
        })
    }
    pub fn clear(&self) {
        let _guard = LVGL.lock().unwrap_or_else(|p| p.into_inner());
        unsafe {
            uvm_lvgl_clear(self.handle.as_ptr());
        }
    }
    pub fn clear_images(&self) {
        let _guard = LVGL.lock().unwrap_or_else(|p| p.into_inner());
        unsafe {
            uvm_lvgl_clear_images(self.handle.as_ptr());
        }
    }
    /// Preserve eager native font ownership/limits when intrinsic text dimensions
    /// are not needed. This avoids a temporary C string and a discarded metric scan.
    pub fn ensure_font(&self, size: f64, faces: (u32, u32)) -> Result<(), String> {
        let _guard = LVGL.lock().map_err(|_| "LVGL lock poisoned")?;
        if unsafe {
            uvm_lvgl_ensure_font(self.handle.as_ptr(), size.round() as i32, faces.0, faces.1)
        } == 0
        {
            return Err("LVGL font budget exceeded (64 size/face/fallback combinations)".into());
        }
        Ok(())
    }
    pub fn measure(
        &self,
        text: &str,
        size: f64,
        faces: (u32, u32),
    ) -> Result<super::Point, String> {
        let _guard = LVGL.lock().map_err(|_| "LVGL lock poisoned")?;
        let (mut width, mut height) = (0, 0);
        let text = string(text);
        if unsafe {
            uvm_lvgl_measure(
                self.handle.as_ptr(),
                text.as_ptr(),
                size.round() as i32,
                faces.0,
                faces.1,
                &mut width,
                &mut height,
            )
        } == 0
        {
            return Err("LVGL font budget exceeded (64 size/face/fallback combinations)".into());
        }
        Ok(super::Point::new(f64::from(width), f64::from(height)))
    }
    pub fn begin(&self, count: usize) -> Result<(), String> {
        let _guard = LVGL.lock().map_err(|_| "LVGL lock poisoned")?;
        if unsafe { uvm_lvgl_begin(self.handle.as_ptr(), count as u32) } == 0 {
            return Err("LVGL widget limit exceeded".into());
        }
        Ok(())
    }
    pub fn upsert(&self, widget: &Widget) -> Result<(), String> {
        let _guard = LVGL.lock().map_err(|_| "LVGL lock poisoned")?;
        if unsafe { uvm_lvgl_upsert(self.handle.as_ptr(), widget) } == 0 {
            return Err("Cannot update LVGL widget or font budget exceeded".into());
        }
        Ok(())
    }
    pub fn render(
        &self,
        flush: impl FnMut(Area, &[u8]) -> Result<(), String>,
    ) -> Result<(), String> {
        self.flush_frame(true, flush)
    }
    pub fn present(
        &self,
        flush: impl FnMut(Area, &[u8]) -> Result<(), String>,
    ) -> Result<(), String> {
        self.flush_frame(false, flush)
    }
    fn flush_frame(
        &self,
        full: bool,
        mut flush: impl FnMut(Area, &[u8]) -> Result<(), String>,
    ) -> Result<(), String> {
        struct State<F> {
            flush: F,
            error: Option<String>,
        }
        unsafe extern "C" fn callback<F: FnMut(Area, &[u8]) -> Result<(), String>>(
            user: *mut c_void,
            x1: i32,
            y1: i32,
            x2: i32,
            y2: i32,
            pixels: *const u8,
            length: usize,
        ) {
            let state = unsafe { &mut *(user as *mut State<F>) };
            if state.error.is_some() {
                return;
            }
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                (state.flush)(
                    Area {
                        x1: x1 as u32,
                        y1: y1 as u32,
                        x2: x2 as u32,
                        y2: y2 as u32,
                    },
                    unsafe { std::slice::from_raw_parts(pixels, length) },
                )
            }));
            state.error = match result {
                Ok(Ok(())) => None,
                Ok(Err(e)) => Some(e),
                Err(_) => Some("LVGL flush callback panicked".into()),
            };
        }
        fn run<F: FnMut(Area, &[u8]) -> Result<(), String>>(
            display: &Display,
            full: bool,
            flush: F,
        ) -> Result<(), String> {
            let mut state = State { flush, error: None };
            let _guard = LVGL.lock().map_err(|_| "LVGL lock poisoned")?;
            unsafe {
                uvm_lvgl_set_flush(
                    display.handle.as_ptr(),
                    callback::<F>,
                    (&mut state as *mut State<F>).cast(),
                );
                if full {
                    uvm_lvgl_render(display.handle.as_ptr());
                } else {
                    uvm_lvgl_present(display.handle.as_ptr());
                }
                uvm_lvgl_set_flush(display.handle.as_ptr(), discard, std::ptr::null_mut());
            }
            state.error.map_or(Ok(()), Err)
        }
        run(self, full, &mut flush)
    }
}
impl Drop for Display {
    fn drop(&mut self) {
        let _guard = LVGL.lock().unwrap_or_else(|p| p.into_inner());
        unsafe {
            uvm_lvgl_destroy(self.handle.as_ptr());
        }
    }
}

/// The native image format code for a compiled asset format.
pub fn image_format(format: crate::ImageFormat) -> u32 {
    match format {
        crate::ImageFormat::Rgba8 => 0,
        crate::ImageFormat::Rgb565 => 1,
        crate::ImageFormat::Rgb565A8 => 2,
    }
}
