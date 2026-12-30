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
    json_plain,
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
    cell_offset,
    cell_value,
    invocation_size,
    invocation_function,
    invocation_pc,
    invocation_slots,
    invocation_base,
    invocation_control,
    invocation_register_strings,
    invocation_constants,
    invocation_states,
    invocation_reads,
    invocation_writes,
    tag_record,
    tag_object,
    tag_primitive_list,
    record_body,
    record_block,
    block_form,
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
        // A closed heap object points to its body, count and block. On
        // LP64 these three words plus the tag need 32 bytes, not 24.
        stride: if p == 8 { 32 } else if features & BIGINT == 0 { 16 } else { 24 },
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
        json_plain: super::JSON_PLAIN as u32,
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
        // A slot with a captured variable points at its value.
        cell_offset: p,
        cell_value: 0,
        invocation_size: 8 + 8 * p,
        invocation_function: 0,
        invocation_pc: 4,
        invocation_slots: 8,
        invocation_base: 8 + p,
        invocation_control: 8 + 2 * p,
        invocation_register_strings: 8 + 3 * p,
        invocation_constants: 8 + 4 * p,
        invocation_states: 8 + 5 * p,
        invocation_reads: 8 + 6 * p,
        invocation_writes: 8 + 7 * p,
        // The elements of a list that generated code can borrow. Every tag
        // from the buffer to the primitive list is an object.
        tag_record: 10,
        tag_object: 11,
        tag_primitive_list: 14,
        record_body: p,
        record_block: 3 * p,
        // Names the layout of all records in a block.
        block_form: 0,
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

// Validate the actual enum and its optional register representation on each
// target. No generated load can depend on rustc's choice of a particular
// empty discriminant. Const evaluation must be able to read the first byte
// of None, and that byte must not be any of the public slot tags.
const _: () = {
    use crate::{Value, primitives::Bits};
    use core::mem::{ManuallyDrop, align_of};
    const fn tag(value: Option<Value>) -> u8 {
        let value = ManuallyDrop::new(value);
        // SAFETY: an uninitialized or unreadable tag fails constant evaluation.
        unsafe { core::ptr::from_ref(&value).cast::<u8>().read() }
    }
    assert!(size_of::<Value>() == TARGET.stride as usize);
    assert!(size_of::<Option<Value>>() == size_of::<Value>());
    assert!(align_of::<Option<Value>>() == align_of::<Value>());
    let empty = tag(None) as u32;
    assert!(empty == 0 || empty > TARGET.tag_primitive_list);
    assert!(tag(Some(Value::Uninitialized)) == 16);
    assert!(tag(Some(Value::Undefined)) as u32 == TARGET.tag_undefined);
    assert!(tag(Some(Value::Null)) as u32 == TARGET.tag_null);
    assert!(tag(Some(Value::Bool(true))) as u32 == TARGET.tag_bool);
    assert!(tag(Some(Value::Number(1.0))) as u32 == TARGET.tag_number);
    assert!(tag(Some(Value::Primitive(7, Bits(0)))) as u32 == TARGET.tag_primitive);

    static LABEL: crate::text::FixedString = crate::text::FixedString::from_record(
        &crate::text::FixedText::<1>::new("a"),
    );
    assert!(tag(Some(Value::String(crate::text::Str::fixed(&LABEL)))) as u32 == TARGET.tag_string);

    // Each repr(u8) enum variant has a C-layout payload prefixed by the tag.
    #[repr(C)]
    struct Payload<T>(u8, T);
    #[repr(C)]
    struct Primitive(u8, u8, Bits);
    assert!(offset_of!(Payload<f64>, 1) == TARGET.number_offset as usize);
    assert!(offset_of!(Payload<bool>, 1) == TARGET.bool_offset as usize);
    assert!(offset_of!(Payload<crate::text::Str>, 1) == TARGET.string_offset as usize);
    assert!(offset_of!(Payload<crate::variable::CellRef>, 1) == TARGET.cell_offset as usize);
    assert!(crate::variable::VALUE_OFFSET == TARGET.cell_value as usize);
    assert!(offset_of!(Primitive, 1) == TARGET.primitive_kind as usize);
    assert!(offset_of!(Primitive, 2) == TARGET.primitive_bits as usize);
    assert!(size_of::<Bits>() == 8 && align_of::<Bits>() == 4);

    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    {
        use crate::typed::heap::{ObjRef, FORM};
        assert!(offset_of!(Payload<ObjRef>, 1) + ObjRef::BODY == TARGET.record_body as usize);
        assert!(offset_of!(Payload<ObjRef>, 1) + ObjRef::BLOCK == TARGET.record_block as usize);
        assert!(FORM == TARGET.block_form as usize);
    }

    // Check payloads in Some as well. These reads are evaluated by the
    // target compiler and emit no code or data on the MCU.
    let number = ManuallyDrop::new(Some(Value::Number(-0.0)));
    let scalar = ManuallyDrop::new(Some(Value::Primitive(8, Bits(0xfedc_ba98_7654_3210))));
    let flag = ManuallyDrop::new(Some(Value::Bool(true)));
    // SAFETY: read only initialized fields through raw byte pointers.
    unsafe {
        let n = core::ptr::from_ref(&number).cast::<u8>();
        assert!(n.add(TARGET.number_offset as usize).cast::<f64>().read().to_bits() == (-0.0f64).to_bits());
        let p = core::ptr::from_ref(&scalar).cast::<u8>();
        assert!(p.add(TARGET.primitive_kind as usize).read() == 8);
        assert!(p.add(TARGET.primitive_bits as usize).cast::<Bits>().read().0 == 0xfedc_ba98_7654_3210);
        assert!(core::ptr::from_ref(&flag).cast::<u8>().add(TARGET.bool_offset as usize).read() == 1);
    }
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_list_element_names_its_object_in_the_slot_tag() {
        use crate::{record_layout::{Layout, LayoutRef}, typed, values, Value};
        use std::{cell::RefCell, rc::Rc};
        type Lists = typed::list::Lists;
        let tag = |value: &Value| u32::from(unsafe { std::ptr::from_ref(value).cast::<u8>().read() });
        let layout = LayoutRef::new(Layout::new(vec![("x".into(), 6)]).unwrap());
        let field = [Some(Value::primitive(crate::primitives::Primitive { kind: 6, bits: 7 }))];
        let mut values = values::Registry::default();
        let record = values.new_struct(&layout, &Value::Undefined, &field, 0).unwrap();
        assert_eq!(tag(&record), TARGET.tag_record);
        let slot = std::ptr::from_ref(&record).cast::<u8>();
        // SAFETY: These are the offsets that the assertions above check.
        unsafe {
            let body = slot.add(TARGET.record_body as usize).cast::<*const i32>().read();
            assert_eq!(body.read(), 7);
            let other = values.new_struct(&layout, &Value::Undefined, &field, 0).unwrap();
            let form = |slot: *const u8| slot.add(TARGET.record_block as usize).cast::<*const *const u8>().read()
                .byte_add(TARGET.block_form as usize).read();
            assert!(!form(slot).is_null());
            assert_eq!(form(slot), form(std::ptr::from_ref(&other).cast()));
        }
        assert_eq!(tag(&Value::Object(Rc::new(RefCell::new(values::Object::default())))), TARGET.tag_object);
        let zero = Value::primitive(crate::primitives::Primitive { kind: 6, bits: 0 });
        let lanes = Value::PrimitiveList(typed::list::PrimitiveList::new(&mut Lists::default(), &zero, 1).unwrap());
        assert_eq!(tag(&lanes), TARGET.tag_primitive_list);
    }

    #[test]
    fn layout_identity_covers_both_widths_and_the_optional_bigint_slot() {
        let small = abi10(4, 0);
        let wide = abi10(4, BIGINT);
        let host = abi10(8, BIGINT);
        assert_eq!((small.stride, wide.stride, host.stride), (16, 24, 32));
        assert_eq!((small.invocation_size, host.invocation_size), (40, 72));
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
