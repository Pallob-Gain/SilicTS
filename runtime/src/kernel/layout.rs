// SilicTS native layout contract. Project license not selected.
// Cross compilation must never take the build machine's offsets for the target.
use super::{Header, StrHeader};
use core::mem::{offset_of, size_of};

pub const BIGINT: u32 = 1;

// This declaration also fixes the order of the words in the identity. No
// padding, pointer-sized integers or native byte order enter the fingerprint.
macro_rules! layout_fields {
    ($($field:ident),+ $(,)?) => {
        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        pub struct Layout10 { $(pub $field: u32),+ }
        impl Layout10 {
            pub fn fields(&self) -> impl Iterator<Item = (&'static str, u32)> {
                [ $((stringify!($field), self.$field)),+ ].into_iter()
            }
            pub const fn fingerprint(&self) -> u64 {
                let mut hash = 0xcbf29ce484222325_u64;
                let words = [$(self.$field),+];
                let mut i = 0;
                while i < words.len() {
                    let bytes = words[i].to_le_bytes();
                    let mut j = 0;
                    while j < bytes.len() {
                        hash = (hash ^ bytes[j] as u64).wrapping_mul(0x100000001b3);
                        j += 1;
                    }
                    i += 1;
                }
                hash
            }
        }
    };
}

layout_fields!(
    layout_version,
    pointer_bytes,
    features,
    stride,
    tag_number,
    tag_bool,
    tag_string,
    tag_null,
    tag_undefined,
    tag_primitive,
    tag_buffer,
    tag_array_buffer,
    tag_byte_view,
    number_offset,
    bool_offset,
    string_offset,
    primitive_kind,
    primitive_bits,
    view_offset,
    header_size,
    header_rc,
    header_kind,
    header_flags,
    immortal,
    kind_string,
    kind_bytes,
    kind_backing,
    kind_view,
    hash_pending,
    cap_shift,
    str_size,
    str_len,
    str_units,
    str_hash,
    sref_size,
    sref_extra,
    inline_hash,
    bytes_size,
    bytes_len,
    backing_size,
    backing_length,
    backing_borrow,
    backing_data,
    view_size,
    view_elem,
    view_flags,
    view_start,
    view_length,
    view_backing,
    view_data,
    invocation_size,
    invocation_function,
    invocation_pc,
    invocation_slots,
    invocation_base,
    invocation_reserved,
    invocation_register_strings,
    invocation_constants,
);

pub const fn abi10(pointer_bytes: u32, features: u32) -> Layout10 {
    let p = pointer_bytes;
    assert!(p == 4 || p == 8);
    assert!(features & !BIGINT == 0);
    let view_backing = if p == 4 { 20 } else { 24 };
    Layout10 {
        layout_version: 10,
        pointer_bytes,
        features,
        stride: if p == 4 && features & BIGINT == 0 {
            16
        } else {
            24
        },
        tag_number: 1,
        tag_bool: 2,
        tag_string: 3,
        tag_null: 4,
        tag_undefined: 5,
        tag_primitive: 6,
        tag_buffer: 7,
        tag_array_buffer: 8,
        tag_byte_view: 9,
        number_offset: 8,
        bool_offset: 1,
        string_offset: p,
        primitive_kind: 1,
        primitive_bits: 4,
        view_offset: p,
        header_size: 8,
        header_rc: 0,
        header_kind: 4,
        header_flags: 6,
        immortal: super::IMMORTAL,
        kind_string: super::STRING as u32,
        kind_bytes: 2,
        kind_backing: 3,
        kind_view: 4,
        hash_pending: super::HASH_PENDING as u32,
        cap_shift: 2,
        str_size: 20,
        str_len: 8,
        str_units: 12,
        str_hash: 16,
        sref_size: p + 8,
        sref_extra: p,
        inline_hash: 8,
        bytes_size: 12,
        bytes_len: 8,
        backing_size: 16 + p,
        backing_length: 8,
        backing_borrow: 12,
        backing_data: 16,
        view_size: view_backing + 2 * p,
        view_elem: 8,
        view_flags: 9,
        view_start: 12,
        view_length: 16,
        view_backing,
        view_data: view_backing + p,
        invocation_size: 16 + 3 * p,
        invocation_function: 0,
        invocation_pc: 4,
        invocation_slots: 8,
        invocation_base: 8 + p,
        invocation_reserved: 12 + p,
        invocation_register_strings: 16 + p,
        invocation_constants: 16 + 2 * p,
    }
}

pub const TARGET: Layout10 = abi10(
    size_of::<usize>() as u32,
    if cfg!(any(not(target_os = "espidf"), feature = "bigint")) {
        BIGINT
    } else {
        0
    },
);
pub const LAYOUT_FINGERPRINT: u64 = TARGET.fingerprint();

// v9 package identities are checked on the host before target selection. Cover
// all supported layouts there and pin the selected one in the registration.
pub(crate) const IDENTITIES: [u64; 3] = [
    abi10(4, 0).fingerprint(),
    abi10(4, BIGINT).fingerprint(),
    abi10(8, BIGINT).fingerprint(),
];

const _: () = {
    assert!(cfg!(target_endian = "little"));
    assert!(size_of::<Header>() == TARGET.header_size as usize);
    assert!(offset_of!(Header, rc) == TARGET.header_rc as usize);
    assert!(offset_of!(Header, kind) == TARGET.header_kind as usize);
    assert!(offset_of!(Header, flags) == TARGET.header_flags as usize);
    assert!(size_of::<StrHeader>() == TARGET.str_size as usize);
    assert!(offset_of!(StrHeader, header) == 0);
    assert!(offset_of!(StrHeader, len) == TARGET.str_len as usize);
    assert!(offset_of!(StrHeader, units) == TARGET.str_units as usize);
    assert!(offset_of!(StrHeader, hash) == TARGET.str_hash as usize);
};

// Check the bytes a future direct load will observe without assuming that
// today's private v9 Value already has the documented v10 representation.
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layout_identity_covers_both_widths_and_the_optional_bigint_slot() {
        let small = abi10(4, 0);
        let wide = abi10(4, BIGINT);
        let host = abi10(8, BIGINT);
        assert_eq!((small.stride, wide.stride, host.stride), (16, 24, 24));
        assert_eq!((small.invocation_size, host.invocation_size), (28, 40));
        assert_eq!((small.view_size, host.view_size), (28, 40));
        assert_eq!((small.primitive_kind, host.primitive_bits), (1, 4));
        assert_ne!(small.fingerprint(), wide.fingerprint());
        assert_ne!(host.fingerprint(), wide.fingerprint());
        let mut changed = small;
        changed.tag_primitive = 7;
        assert_ne!(small.fingerprint(), changed.fingerprint());
        changed = small;
        changed.primitive_bits = 8;
        assert_ne!(small.fingerprint(), changed.fingerprint());
    }
}
