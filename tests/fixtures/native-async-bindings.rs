// SilicTS trusted native async regression fixture. No project license selected.
use uvm_runtime::{native::Type, native_async::Binding};
pub static BINDINGS: &[Binding] = &[
    Binding {
        name: "test.async.read",
        version: 1,
        parameters: &[Type::Number],
        result: Type::Number,
    },
    Binding {
        name: "test.async.exchange",
        version: 1,
        parameters: &[Type::Buffer],
        result: Type::Buffer,
    },
    Binding {
        name: "test.async.fail",
        version: 1,
        parameters: &[],
        result: Type::Void,
    },
];
