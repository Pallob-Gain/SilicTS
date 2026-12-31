// SilicTS mount-bound native video surfaces. Project license not selected.
use crate::native::Type;
use crate::native_async::Binding;
pub const HANDLE_KIND: u8 = 20;
#[cfg(feature = "native-widgets")]
#[path = "video_framing.rs"]
mod framing;
const H264_PRESENT: &str = "silicts.video.h264.present";
const H264_ADVANCE: &str = "silicts.video.h264.advance";

#[cfg(not(all(target_os = "espidf", feature = "fixed-no-native-async")))]
pub(crate) fn is_h264(operation: &str) -> bool {
    matches!(operation, H264_PRESENT | H264_ADVANCE)
}

pub const BINDINGS: &[Binding] = &[
    Binding {
        name: "silicts.video.jpeg.present",
        version: 1,
        parameters: &[Type::Handle, Type::Buffer],
        result: Type::Void,
    },
    Binding {
        name: H264_PRESENT,
        version: 1,
        parameters: &[Type::Handle, Type::Buffer],
        result: Type::Void,
    },
    Binding {
        name: H264_ADVANCE,
        version: 1,
        parameters: &[Type::Handle, Type::Buffer],
        result: Type::Void,
    },
];
#[cfg(feature = "native-widgets")]
mod surface {
    use crate::native_async::NativeHandle;
    use crate::{NativeState, Result, Value, Widget};
    const FRAMER_KIND: u8 = 21;
    #[derive(Debug, Clone, Copy)]
    pub(crate) enum Operation {
        Acquire,
        Mounted,
        FindMarker,
        OpenFramer,
        NextFrame,
        FramerError,
        FinishFramer,
        CloseFramer,
    }
    impl Operation {
        pub const fn name(self) -> &'static str {
            match self {
                Self::Acquire => "silicts.video.jpeg.acquire",
                Self::Mounted => "silicts.video.jpeg.mounted",
                Self::FindMarker => "silicts.video.jpeg.findMarker",
                Self::OpenFramer => "silicts.video.jpeg.openFramer",
                Self::NextFrame => "silicts.video.jpeg.nextFrame",
                Self::FramerError => "silicts.video.jpeg.framerError",
                Self::FinishFramer => "silicts.video.jpeg.finishFramer",
                Self::CloseFramer => "silicts.video.jpeg.closeFramer",
            }
        }
        pub fn arity(self) -> usize {
            if matches!(self, Self::OpenFramer) {
                0
            } else if matches!(self, Self::FindMarker | Self::NextFrame) {
                2
            } else {
                1
            }
        }
        pub const fn lookup(name: &str, version: usize) -> Option<Self> {
            if version != 1 {
                return None;
            }
            let operations = [
                Self::Acquire,
                Self::Mounted,
                Self::FindMarker,
                Self::OpenFramer,
                Self::NextFrame,
                Self::FramerError,
                Self::FinishFramer,
                Self::CloseFramer,
            ];
            let mut i = 0;
            while i < operations.len() {
                let op = operations[i];
                if crate::native::same_name(op.name(), name) { return Some(op); }
                i += 1;
            }
            None
        }
    }
    #[derive(Default)]
    pub(crate) struct State {
        slots: Vec<(usize, u32, u32)>,
        next_framer: u64,
        framer: Option<(NativeHandle, super::framing::Framer)>,
    }
    impl State {
        pub fn configure(widgets: &[Widget]) -> Self {
            Self {
                slots: widgets
                    .iter()
                    .enumerate()
                    .filter(|(_, w)| w.kind == 17)
                    .map(|(id, w)| {
                        let c = w.control.as_ref().unwrap();
                        (id, c.minimum as u32, c.maximum as u32)
                    })
                    .collect(),
                ..Self::default()
            }
        }
        pub(crate) fn storage_bytes(&self) -> usize {
            self.framer.as_ref().map_or(0, |(_, f)| f.storage_bytes())
        }
        fn framer(&mut self, token: NativeHandle) -> Result<&mut super::framing::Framer> {
            self.framer
                .as_mut()
                .filter(|(id, _)| *id == token)
                .map(|(_, framer)| framer)
                .ok_or_else(|| "MJPEG framer is closed or stale".into())
        }
        fn token(&self, id: usize) -> Result<NativeHandle> {
            let (_, w, h) = self
                .slots
                .iter()
                .find(|(i, _, _)| *i == id)
                .ok_or("Video requires a mounted native surface")?;
            Ok(NativeHandle {
                kind: super::HANDLE_KIND,
                id: id as u64 + 1,
                generation: ((*w as u64) << 16) | *h as u64,
            })
        }
    }
    pub(crate) fn invoke(
        op: Operation,
        args: &[&Value],
        native: &mut NativeState,
    ) -> Result<Value> {
        match op {
            Operation::OpenFramer => {
                if native.video.framer.is_some() {
                    return Err("Only one MJPEG stream may be framed at a time".into());
                }
                if native
                    .retained_storage_bytes()
                    .saturating_add(super::framing::STORAGE)
                    > crate::MAX_STRING_STORAGE_BYTES
                {
                    return Err("MJPEG framer exceeds managed storage budget".into());
                }
                let generation = native
                    .video
                    .next_framer
                    .checked_add(1)
                    .ok_or("MJPEG framer identity exhausted")?;
                let token = NativeHandle {
                    kind: FRAMER_KIND,
                    id: 1,
                    generation,
                };
                let value = native.native_async.capability(token)?;
                let framer = super::framing::Framer::new()?;
                native.video.next_framer = generation;
                native.video.framer = Some((token, framer));
                Ok(value)
            }
            Operation::NextFrame => {
                let token = native
                    .native_async
                    .checked_capability(args[0], FRAMER_KIND)?;
                let bytes = crate::buffers::bytes(args[1])?;
                let other = native
                    .retained_storage_bytes()
                    .saturating_sub(native.buffers.storage_bytes());
                // Parse failures are inspected by executable SDK code and
                // thrown as normal application errors, preserving finally.
                let frame = native
                    .video
                    .framer(token)?
                    .next(bytes.as_ref())
                    .unwrap_or(&[]);
                native.buffers.copy_bytes(frame, 10, other)
            }
            Operation::FramerError => {
                let token = native
                    .native_async
                    .checked_capability(args[0], FRAMER_KIND)?;
                Ok(Value::String(
                    native.video.framer(token)?.error().into(),
                ))
            }
            Operation::FinishFramer => {
                let token = native
                    .native_async
                    .checked_capability(args[0], FRAMER_KIND)?;
                let error = native
                    .video
                    .framer(token)?
                    .finish()
                    .err()
                    .unwrap_or_default();
                Ok(Value::String(error.into()))
            }
            Operation::CloseFramer => {
                let token = native
                    .native_async
                    .checked_capability(args[0], FRAMER_KIND)?;
                native.video.framer(token)?;
                native.video.framer = None;
                Ok(Value::Undefined)
            }
            Operation::FindMarker => {
                let bytes = crate::buffers::bytes(args[0])?;
                let start = args[1].number()?;
                if bytes.as_ref().len() > 4096
                    || !start.is_finite()
                    || start.fract() != 0.0
                    || start < 0.0
                    || start > bytes.as_ref().len() as f64
                {
                    return Err("Invalid bounded JPEG marker search".into());
                }
                let offset = start as usize;
                Ok(Value::from(
                    bytes.as_ref()[offset..]
                        .iter()
                        .position(|byte| *byte == 255)
                        .map_or(-1, |found| (offset + found) as i32),
                ))
            }
            Operation::Acquire => {
                let id = args[0].number()?;
                if !id.is_finite() || id.fract() != 0.0 || !(0.0..=4095.0).contains(&id) {
                    return Err("Invalid Video widget".into());
                }
                let token = native.video.token(id as usize)?;
                native.native_async.capability(token)
            }
            Operation::Mounted => {
                let valid = native
                    .native_async
                    .checked_capability(args[0], super::HANDLE_KIND)
                    .ok()
                    .is_some_and(|h| {
                        h.id > 0 && native.video.token((h.id - 1) as usize).ok() == Some(h)
                    });
                Ok(Value::Bool(valid))
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        #[test]
        fn framer_storage_is_accounted_and_old_capabilities_cannot_reopen() {
            let mut native = NativeState::default();
            let before = native.retained_storage_bytes();
            let first = invoke(Operation::OpenFramer, &[], &mut native).unwrap();
            assert_eq!(
                native.retained_storage_bytes() - before,
                super::super::framing::STORAGE
            );
            assert!(invoke(Operation::OpenFramer, &[], &mut native).is_err());
            invoke(Operation::CloseFramer, &[&first], &mut native).unwrap();
            assert_eq!(native.retained_storage_bytes(), before);
            let second = invoke(Operation::OpenFramer, &[], &mut native).unwrap();
            assert!(invoke(Operation::CloseFramer, &[&first], &mut native).is_err());
            invoke(Operation::CloseFramer, &[&second], &mut native).unwrap();
            let mut replacement = NativeState::default();
            invoke(Operation::OpenFramer, &[], &mut replacement).unwrap();
            assert!(invoke(Operation::CloseFramer, &[&second], &mut replacement).is_err());
        }
    }
}
#[cfg(feature = "native-widgets")]
pub(crate) use surface::*;
