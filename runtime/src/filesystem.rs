// SilicTS bounded filesystem contracts. Project license not selected.
use crate::native::Type::{Buffer, Data, Handle, Number, Primitive, String as Text, Void};
use crate::native_async::Binding;

pub const FILE_HANDLE: u8 = 17;
pub const MAX_FILES: usize = 8;
pub const MAX_CHUNK: usize = 4096;
pub const MAX_FILE_BYTES: u64 = 16 * 1024 * 1024;
pub const MAX_READ_BYTES: u64 = i32::MAX as u64;
pub const MAX_DRIVE_BYTES: u64 = 64 * 1024 * 1024;
pub const MAX_PATH_BYTES: usize = 256;
pub const MAX_NAME_BYTES: usize = 128;
pub const MAX_ENTRIES: usize = 64;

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
    binding!("silicts.fs.write", [Handle, Buffer, Number], Primitive(6)),
    binding!("silicts.fs.sync", [Handle], Void),
    binding!("silicts.fs.close", [Handle], Void),
    // Metadata is typed native data; the JSON-text version 1 is gone.
    Binding {
        name: "silicts.fs.stat",
        version: 2,
        parameters: &[Text],
        result: Data,
    },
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
    // Directory and file cursors share the filesystem handle namespace.
    // Backends check the resource type before moving or closing a cursor.
    binding!("silicts.fs.opendir", [Text], Handle),
    Binding {
        name: "silicts.fs.dirread",
        version: 2,
        parameters: &[Handle, Number],
        result: Data,
    },
    binding!("silicts.fs.closedir", [Handle], Void),
];

#[cfg(not(target_os = "espidf"))]
#[path = "filesystem_host.rs"]
mod host;
#[cfg(not(target_os = "espidf"))]
pub(crate) use host::Source;
#[cfg(not(target_os = "espidf"))]
pub use host::{DriveFolder, Service};
