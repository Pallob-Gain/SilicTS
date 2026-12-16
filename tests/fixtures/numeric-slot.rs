// SilicTS N1 / NG5 numeric slot code-generation probe. Project license not selected.
// Compile as a stand-alone library. These candidates are not runtime types.
#![no_std]

#[repr(C, packed)]
#[derive(Clone, Copy)]
pub struct BytePrimitive {
    pub kind: u8,
    pub pad: [u8; 2],
    pub bits: u64,
}

#[repr(C, packed(4))]
#[derive(Clone, Copy)]
pub struct Bits(u64);

#[repr(C)]
struct PaddedView {
    tag: u8,
    primitive: BytePrimitive,
}

#[repr(C)]
struct FieldsView {
    tag: u8,
    kind: u8,
    bits: Bits,
}

const _: () = {
    use core::mem::offset_of;
    assert!(offset_of!(PaddedView, primitive) == 1);
    assert!(offset_of!(BytePrimitive, bits) == 3);
    assert!(offset_of!(FieldsView, kind) == 1);
    assert!(offset_of!(FieldsView, bits) == 4);
};

macro_rules! probe {
    ($name:ident, $read:ident, $write:ident, $wide:literal, $($extra:tt)*) => {
        pub mod $name {
            use super::{Bits, BytePrimitive};
            #[repr(u8)]
            pub enum Packed {
                Number(f64) = 1,
                Text([u32; 3]) = 3,
                Primitive(BytePrimitive) = 6,
                $($extra)*
            }
            #[repr(u8)]
            pub enum Fields {
                Number(f64) = 1,
                Text([u32; 3]) = 3,
                Primitive(u8, Bits) = 6,
                $($extra)*
            }
            const _: () = {
                assert!(core::mem::size_of::<Option<Packed>>() == $wide);
                assert!(core::mem::size_of::<Option<Fields>>() == $wide);
            };

            // Use the full width in both directions. Keep the two loads
            // observable and distinguish failure from a zero payload.
            #[no_mangle]
            pub fn $read(slot: &Option<Packed>, dst: &mut u64) -> bool {
                if let Some(Packed::Primitive(p)) = slot {
                    if p.kind == 7 {
                        *dst = p.bits;
                        return true;
                    }
                }
                false
            }

            #[no_mangle]
            pub fn $write(slot: &mut Option<Packed>, x: u64) {
                *slot = Some(Packed::Primitive(BytePrimitive { kind: 7, pad: [0; 2], bits: x }));
            }

            #[export_name = concat!(stringify!($read), "_fields")]
            pub fn read_fields(slot: &Option<Fields>, dst: &mut u64) -> bool {
                if let Some(Fields::Primitive(7, bits)) = slot {
                    *dst = bits.0;
                    return true;
                }
                false
            }

            #[export_name = concat!(stringify!($write), "_fields")]
            pub fn write_fields(slot: &mut Option<Fields>, x: u64) {
                *slot = Some(Fields::Primitive(7, Bits(x)));
            }
        }
    };
}

probe!(normal, read16, write16, 16,);
probe!(big, read24, write24, 24, BigInt([u64; 2]) = 16,);
