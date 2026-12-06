// SilicTS bounded filesystem contracts. Project license not selected.
use crate::native::Type::{Buffer, Data, Handle, Number, String as Text, Void};
use crate::native_async::Binding;

pub const FILE_HANDLE: u8 = 17;
pub const MAX_FILES: usize = 8;
pub const MAX_CHUNK: usize = 4096;
pub const MAX_FILE_BYTES: u64 = 16 * 1024 * 1024;
pub const MAX_DRIVE_BYTES: u64 = 64 * 1024 * 1024;
pub const MAX_PATH_BYTES: usize = 256;
pub const MAX_NAME_BYTES: usize = 128;
pub const MAX_ENTRIES: usize = 64;
pub const MAX_JSON_BYTES: usize = 16384;

macro_rules! binding {
    ($name:literal, [$($parameter:expr),*], $result:expr) => {
        Binding { name: $name, version: 1, parameters: &[$($parameter),*], result: $result }
    };
}
pub static BINDINGS: &[Binding] = &[
    binding!("silicts.fs.mount", [Text], Void),
    binding!("silicts.fs.unmount", [Text], Void),
    binding!("silicts.fs.format", [Text], Void),
    binding!("silicts.fs.open", [Text, Text], Handle),
    binding!("silicts.fs.read", [Handle, Number, Number], Buffer),
    binding!("silicts.fs.write", [Handle, Buffer, Number], Number),
    binding!("silicts.fs.sync", [Handle], Void),
    binding!("silicts.fs.close", [Handle], Void),
    binding!("silicts.fs.stat", [Text], Text),
    Binding {
        name: "silicts.fs.stat",
        version: 2,
        parameters: &[Text],
        result: Data,
    },
    binding!("silicts.fs.readdir", [Text], Text),
    Binding {
        name: "silicts.fs.readdir",
        version: 2,
        parameters: &[Text],
        result: Data,
    },
    binding!("silicts.fs.mkdir", [Text], Void),
    binding!("silicts.fs.unlink", [Text], Void),
    binding!("silicts.fs.rmdir", [Text], Void),
    binding!("silicts.fs.rename", [Text, Text], Void),
];

#[cfg(not(target_os = "espidf"))]
#[path = "filesystem_host.rs"]
mod host;
#[cfg(not(target_os = "espidf"))]
pub use host::Service;
