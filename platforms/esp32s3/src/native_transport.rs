// SilicTS borrowed native descriptors; C owns one deep copy after submit.
// Project license not yet selected. Keep layouts in sync with uvm_native_transport.h.
use uvm_runtime::native_async::{NativeHandle, OwnedValue, StartError};

const MAX_ARGUMENTS: usize = 8;
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Handle {
    id: u64,
    generation: u64,
    kind: u32,
}
#[repr(C)]
#[derive(Clone, Copy)]
pub union Value {
    number: f64,
    boolean: u32,
    bytes: *const u8,
    handle: Handle,
}
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Argument {
    tag: u32,
    length: u32,
    value: Value,
}
const NULL: Argument = Argument {
    tag: 0,
    length: 0,
    value: Value {
        handle: Handle {
            id: 0,
            generation: 0,
            kind: 0,
        },
    },
};

// Stack descriptors borrow only immutable bytes from the owned request. The
// lifetime prevents dropping its strings/buffer until the C deep copy returns.
pub struct Arguments<'a> {
    values: [Argument; MAX_ARGUMENTS],
    count: u32,
    _owner: std::marker::PhantomData<&'a [OwnedValue]>,
}
impl<'a> Arguments<'a> {
    pub fn new(
        values: &'a [OwnedValue],
        text_limit: usize,
        total_text_limit: usize,
    ) -> Result<Self, StartError> {
        if values.len() > MAX_ARGUMENTS {
            return Err(StartError::Rejected(
                "Native request exceeds eight arguments".into(),
            ));
        }
        let mut result = Self {
            values: [NULL; MAX_ARGUMENTS],
            count: values.len() as u32,
            _owner: std::marker::PhantomData,
        };
        let mut text_bytes = 0usize;
        let mut has_buffer = false;
        for (index, value) in values.iter().enumerate() {
            result.values[index] = match value {
                OwnedValue::Data(_) => {
                    return Err(StartError::Rejected(
                        "Native metadata cannot be used as a hardware argument".into(),
                    ))
                }
                OwnedValue::Null => NULL,
                OwnedValue::Number(number) => Argument {
                    tag: 1,
                    value: Value { number: *number },
                    ..NULL
                },
                OwnedValue::Boolean(boolean) => Argument {
                    tag: 2,
                    value: Value {
                        boolean: u32::from(*boolean),
                    },
                    ..NULL
                },
                OwnedValue::String(text) => {
                    if text.len() > text_limit
                        || text.len() > total_text_limit.saturating_sub(text_bytes)
                        || text.as_bytes().contains(&0)
                    {
                        return Err(StartError::Rejected("Native text exceeds its bounded limit or contains NUL; use a Buffer for binary data".into()));
                    }
                    text_bytes += text.len();
                    Argument {
                        tag: 3,
                        length: text.len() as u32,
                        value: Value {
                            bytes: text.as_ptr(),
                        },
                    }
                }
                OwnedValue::Buffer(bytes) => {
                    if has_buffer || bytes.len() > 4096 {
                        return Err(StartError::Rejected(
                            "Native requests permit one buffer of at most 4096 bytes".into(),
                        ));
                    }
                    has_buffer = true;
                    Argument {
                        tag: 4,
                        length: bytes.len() as u32,
                        value: Value {
                            bytes: bytes.as_ptr(),
                        },
                    }
                }
                OwnedValue::Handle(handle) => Argument {
                    tag: 5,
                    value: Value {
                        handle: Handle {
                            kind: handle.kind as u32,
                            id: handle.id,
                            generation: handle.generation,
                        },
                    },
                    ..NULL
                },
            };
        }
        Ok(result)
    }
    pub fn as_ptr(&self) -> *const Argument {
        self.values.as_ptr()
    }
    pub fn len(&self) -> u32 {
        self.count
    }
}

pub fn decode_handle(bytes: &[u8]) -> Result<NativeHandle, String> {
    if bytes.len() != 17 {
        return Err("Invalid native handle completion length".into());
    }
    Ok(NativeHandle {
        kind: bytes[0],
        id: u64::from_le_bytes(bytes[1..9].try_into().unwrap()),
        generation: u64::from_le_bytes(bytes[9..17].try_into().unwrap()),
    })
}
