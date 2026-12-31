// SilicTS owner-thread video publication; worker owns only compressed/native bytes.
// Project license not selected.
use std::ffi::{c_char, CStr};
use uvm_runtime::native_async::{
    CompletionSender, OperationId, Outcome, OwnedValue, Request, SendErrorKind, StartError,
};
extern "C" {
    fn uvm_video_prepare() -> i32;
    fn uvm_video_submit(
        token: u64,
        widget: u32,
        width: u32,
        height: u32,
        jpeg: *const u8,
        length: u32,
    ) -> i32;
    #[cfg(uvm_h264)]
    fn uvm_video_submit_h264(
        token: u64,
        widget: u32,
        width: u32,
        height: u32,
        data: *const u8,
        length: u32,
    ) -> i32;
    #[cfg(uvm_h264)]
    fn uvm_video_advance_h264(
        token: u64,
        widget: u32,
        width: u32,
        height: u32,
        data: *const u8,
        length: u32,
    ) -> i32;
    fn uvm_video_take(
        token: *mut u64,
        widget: *mut u32,
        width: *mut u32,
        height: *mut u32,
        pixels: *mut *const u8,
        slot: *mut u32,
        error: *mut c_char,
        capacity: usize,
    ) -> i32;
    fn uvm_video_release(slot: u32);
    fn uvm_video_cancel(token: u64);
    fn uvm_video_shutdown() -> i32;
    fn uvm_video_ready() -> i32;
}
pub fn prepare() -> Result<(), String> {
    if unsafe { uvm_video_prepare() } == 0 {
        Ok(())
    } else {
        Err("Video worker allocation failed".into())
    }
}
struct Frame {
    slot: u32,
    pixels: *const u8,
    length: usize,
}
impl AsRef<[u8]> for Frame {
    fn as_ref(&self) -> &[u8] {
        unsafe { std::slice::from_raw_parts(self.pixels, self.length) }
    }
}
impl Drop for Frame {
    fn drop(&mut self) {
        unsafe { uvm_video_release(self.slot) }
    }
}
#[derive(Default)]
pub struct Video {
    next: u64,
    pending: Option<(u64, OperationId, CompletionSender)>,
    ready: Option<Outcome>,
}
impl Video {
    pub fn ready(&self) -> bool {
        unsafe { uvm_video_ready() == 1 }
    }
    pub fn start(&mut self, request: Request, sender: CompletionSender) -> Result<(), StartError> {
        let submit: unsafe extern "C" fn(u64, u32, u32, u32, *const u8, u32) -> i32 =
            match request.operation {
                "silicts.video.jpeg.present" => uvm_video_submit,
                #[cfg(uvm_h264)]
                "silicts.video.h264.present" => uvm_video_submit_h264,
                #[cfg(uvm_h264)]
                "silicts.video.h264.advance" => uvm_video_advance_h264,
                _ => return Err(StartError::Rejected("EINVAL: unknown video codec".into())),
            };
        if request.version != 1 || request.arguments.len() != 2 {
            return Err(StartError::Rejected(
                "EINVAL: invalid video operation".into(),
            ));
        }
        if self.pending.is_some() {
            return Err(StartError::Rejected(
                "EBUSY: video frame is already in flight".into(),
            ));
        }
        let [OwnedValue::Handle(h), OwnedValue::Buffer(data)] = request.arguments.as_slice() else {
            return Err(StartError::Rejected(
                "EINVAL: invalid video arguments".into(),
            ));
        };
        if h.kind != 20 || h.id == 0 || h.id > 4096 || h.generation > u32::MAX as u64 {
            return Err(StartError::Rejected(
                "EBADF: invalid Video capability".into(),
            ));
        }
        #[cfg(uvm_h264)]
        if request.operation == "silicts.video.h264.advance" && data.is_empty() {
            return Err(StartError::Rejected(
                "EINVAL: missing H.264 access unit".into(),
            ));
        }
        let width = (h.generation >> 16) as u32;
        let height = (h.generation & 65535) as u32;
        self.next = self
            .next
            .checked_add(1)
            .ok_or_else(|| StartError::Trap("Video sequence exhausted".into()))?;
        if unsafe {
            submit(
                self.next,
                (h.id - 1) as u32,
                width,
                height,
                data.as_ptr(),
                data.len() as u32,
            )
        } != 0
        {
            return Err(StartError::Rejected(
                "EBUSY: video worker unavailable, invalid frame size, or allocation failed".into(),
            ));
        }
        self.pending = Some((self.next, request.id, sender));
        Ok(())
    }
    pub fn cancel(&mut self, id: OperationId) {
        if self.pending.as_ref().is_some_and(|p| p.1 == id) {
            let (token, _, _) = self.pending.take().unwrap();
            unsafe { uvm_video_cancel(token) };
            self.ready = None;
        }
    }
    /// True while a decoded frame's completion waits for room in the
    /// runtime's queue: the owner polls again at once.
    pub fn backlog(&self) -> bool {
        self.ready.is_some()
    }
    pub fn poll(&mut self) -> Result<(), String> {
        if let Some(outcome) = self.ready.take() {
            if let Some((_, _, sender)) = &self.pending {
                match sender.complete(outcome) {
                    Ok(()) => self.pending = None,
                    Err(error) if error.kind == SendErrorKind::Full => {
                        self.ready = Some(error.outcome)
                    }
                    Err(_) => {
                        self.pending = None;
                    }
                }
            }
        }
        Ok(())
    }
    pub fn present(&mut self, renderer: &mut uvm_lvgl::Renderer) -> Result<(), String> {
        if self.ready.is_some() || self.pending.is_none() {
            return Ok(());
        }
        let (mut token, mut widget, mut width, mut height, mut slot) = (0, 0, 0, 0, 0);
        let mut pixels = std::ptr::null();
        let mut error = [0 as c_char; 128];
        let status = unsafe {
            uvm_video_take(
                &mut token,
                &mut widget,
                &mut width,
                &mut height,
                &mut pixels,
                &mut slot,
                error.as_mut_ptr(),
                error.len(),
            )
        };
        if status == 0 {
            return Ok(());
        }
        let frame = if status == 1 || status == 3 {
            if pixels.is_null()
                || width == 0
                || height == 0
                || width > 640
                || height > 480
                || width * height > 153600
            {
                return Err("Invalid native Video frame".into());
            }
            Some(Frame {
                slot,
                pixels,
                length: width as usize * height as usize * 2,
            })
        } else {
            None
        };
        if self.pending.as_ref().is_none_or(|p| p.0 != token) {
            drop(frame);
            return Ok(());
        }
        self.ready = Some(if status == 2 {
            // Late, reordered and exhausted inputs have no picture to publish.
            Outcome::Resolved(OwnedValue::Null)
        } else if let Some(frame) = frame {
            match unsafe {
                renderer.set_video_frame(widget as usize, width, height, Box::new(frame))
            } {
                #[cfg(uvm_h264)]
                Ok(()) if status == 3 => {
                    // Present each delayed picture before asking for the next. Keep the
                    // original close operation pending until the decoder reports EOF.
                    if unsafe {
                        uvm_video_submit_h264(token, widget, width, height, std::ptr::null(), 0)
                    } == 0
                    {
                        return Ok(());
                    }
                    Outcome::Rejected("EIO: cannot drain H.264 decoder".into())
                }
                Ok(()) => Outcome::Resolved(OwnedValue::Null),
                Err(error) => Outcome::Rejected(error),
            }
        } else {
            Outcome::Rejected(
                unsafe { CStr::from_ptr(error.as_ptr()) }
                    .to_string_lossy()
                    .into_owned(),
            )
        });
        Ok(())
    }
    pub fn shutdown(&mut self) -> bool {
        if let Some((token, _, _)) = self.pending.take() {
            unsafe { uvm_video_cancel(token) }
        }
        self.ready = None;
        unsafe { uvm_video_shutdown() == 1 }
    }
}
