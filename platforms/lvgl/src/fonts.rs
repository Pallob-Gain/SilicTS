// SilicTS immutable packaged font ownership. Project license not yet selected.
#[cfg(test)]
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FontFamily {
    pub normal: usize,
    pub bold: usize,
}
#[repr(C)]
pub(crate) struct FontData {
    pub data: *const u8,
    pub length: usize,
}
pub(crate) struct FontSet {
    pub data: Vec<FontData>,
    pub families: Vec<FontFamily>,
    pub default: usize,
    // Native font descriptors borrow these allocations until Display is destroyed.
    _owners: Vec<Box<dyn AsRef<[u8]>>>,
    #[cfg_attr(not(test), allow(dead_code))]
    packaged: bool,
}
impl FontSet {
    pub(crate) fn new(
        owners: Vec<Box<dyn AsRef<[u8]>>>,
        families: Vec<FontFamily>,
        default: usize,
    ) -> Result<Self, String> {
        if owners.is_empty()
            || owners.len() > 64
            || families.is_empty()
            || families.len() > 64
            || default >= families.len()
            || families
                .iter()
                .any(|f| f.normal >= owners.len() || f.bold >= owners.len())
        {
            return Err("Invalid packaged font families".into());
        }
        let data: Vec<_> = owners
            .iter()
            .map(|owner| {
                let bytes: &[u8] = owner.as_ref().as_ref();
                FontData {
                    data: bytes.as_ptr(),
                    length: bytes.len(),
                }
            })
            .collect();
        if data
            .iter()
            .any(|face| face.length < 12 || face.length > 16 * 1024 * 1024)
        {
            return Err("Invalid packaged font byte length".into());
        }
        Ok(Self {
            data,
            families,
            default,
            _owners: owners,
            packaged: true,
        })
    }
    pub(crate) fn legacy() -> Self {
        #[cfg(feature = "builtin-fonts")]
        {
            static REGULAR: &[u8] =
                include_bytes!(concat!(env!("UVM_LVGL_SOURCE"), "/fonts/DejaVuSans.ttf"));
            static BOLD: &[u8] = include_bytes!(concat!(
                env!("UVM_LVGL_SOURCE"),
                "/fonts/Montserrat-Bold.ttf"
            ));
            let mut fonts = Self::new(
                vec![Box::new(REGULAR), Box::new(BOLD)],
                vec![FontFamily { normal: 0, bold: 1 }],
                0,
            )
            .unwrap();
            fonts.packaged = false;
            fonts
        }
        #[cfg(not(feature = "builtin-fonts"))]
        Self {
            data: Vec::new(),
            families: Vec::new(),
            default: 0,
            _owners: Vec::new(),
            packaged: false,
        }
    }
    pub(crate) fn faces(&self, family: usize, bold: bool) -> (u32, u32) {
        let family = self.families[family];
        let face = if bold { family.bold } else { family.normal };
        (face as u32, family.normal as u32)
    }
    #[cfg(test)]
    pub(crate) fn check_snapshot(&self, snapshot: &Value) -> Result<(), String> {
        let Some(value) = snapshot.get("fonts") else {
            return Ok(());
        };
        let faces = value.as_array().ok_or("Snapshot fonts must be an array")?;
        if faces.is_empty() && !self.packaged {
            return Ok(());
        }
        if !self.packaged
            || faces.len() != self.data.len()
            || snapshot["defaultFontFamily"].as_u64() != Some(self.default as u64)
        {
            return Err("Snapshot fonts must match the installed validated font assets".into());
        }
        let families = snapshot["fontFamilies"]
            .as_array()
            .ok_or("Missing snapshot font families")?;
        if families.len() != self.families.len()
            || families.iter().zip(&self.families).any(|(v, f)| {
                v["normal"].as_u64() != Some(f.normal as u64)
                    || v["bold"].as_u64() != Some(f.bold as u64)
            })
        {
            return Err("Snapshot font families differ from installed fonts".into());
        }
        if faces
            .iter()
            .zip(&self.data)
            .enumerate()
            .any(|(id, (v, f))| {
                v["id"].as_u64() != Some(id as u64)
                    || v["byteLength"].as_u64() != Some(f.length as u64)
            })
        {
            return Err("Snapshot font descriptors differ from installed fonts".into());
        }
        Ok(())
    }
}
