// SilicTS typed register representations. Project license not selected.
use crate::{primitives, Result};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Rep {
    Dyn,
    Number,
    Bool,
    String,
    Null,
    Undefined,
    Primitive(u8),
    // The object originated at a checked STRUCT_NEW for this layout.
    // Its current physical storage may have changed through an alias.
    Record(u16),
}

impl Rep {
    pub(super) fn decode(id: usize) -> Result<Self> {
        match id {
            0 => Ok(Self::Dyn),
            1 => Ok(Self::Number),
            2 => Ok(Self::Bool),
            3 => Ok(Self::String),
            4 => Ok(Self::Null),
            5 => Ok(Self::Undefined),
            6..=15 if primitives::width((id - 5) as u8).is_some() => {
                Ok(Self::Primitive((id - 5) as u8))
            }
            _ => Err(format!("invalid register representation {id}")),
        }
    }

    pub(super) const RECORD: usize = 0x8000;

    pub(crate) fn managed(self) -> bool {
        matches!(self, Self::Dyn | Self::Record(_))
    }

    #[cfg(not(target_os = "espidf"))]
    pub(crate) fn wire_id(self) -> usize {
        match self {
            Self::Record(descriptor) => Self::RECORD | usize::from(descriptor),
            _ => usize::from(self.id()),
        }
    }

    // Representation IDs double as runtime tags only for the listed scalars.
    // An opaque slot can hold any of them. Runtime tag 0 is for other values.
    pub(crate) fn id(self) -> u8 {
        match self {
            Self::Dyn | Self::Record(_) => 0,
            Self::Number => 1,
            Self::Bool => 2,
            Self::String => 3,
            Self::Null => 4,
            Self::Undefined => 5,
            Self::Primitive(kind) => 5 + kind,
        }
    }

    pub(crate) fn of(value: &crate::Value) -> Self {
        use crate::Value;
        match value {
            Value::Number(_) => Self::Number,
            Value::Bool(_) => Self::Bool,
            Value::String(_) => Self::String,
            Value::Null => Self::Null,
            Value::Undefined => Self::Undefined,
            Value::Primitive(k, _) => Self::Primitive(*k),
            _ => Self::Dyn,
        }
    }
}
