// SilicTS fixed-image section readers. No project license selected.
//! Package sections that a verified fixed image proves absent.
//!
//! The trusted builder reads the counts of the exact package snapshot
//! (`fixedSections` in the host description) and selects one
//! `fixed-no-<section>` feature for each section that is absent. Fixed
//! firmware then links a reader that accepts only that absent section, an
//! empty count or a zero presence byte, and rejects anything else, instead of
//! the full parser. Parsing stays bounded and in order. Host builds, the
//! simulator and VM firmware always use the full readers.
use super::assets::Assets;
use super::hardware::Hardware;
use super::{fonts, resources, storage_config, Reader, Result, Widget};

/// Read a count (or presence byte) that must be zero in this image.
#[cfg(any(
    test,
    all(
        target_os = "espidf",
        any(
            feature = "fixed-no-assets",
            feature = "fixed-no-resources",
            feature = "fixed-no-storage",
            feature = "fixed-no-fonts",
            feature = "fixed-no-peripherals",
            feature = "fixed-no-widget-records",
        )
    )
))]
pub(super) fn absent(reader: &mut Reader<'_>, label: &str) -> Result<()> {
    if reader.u16()? != 0 {
        return Err(format!("fixed firmware omits {label}"));
    }
    Ok(())
}

#[cfg(any(
    test,
    all(
        target_os = "espidf",
        any(
            feature = "fixed-no-audio-config",
            feature = "fixed-no-touch",
            feature = "fixed-no-display-orientation",
        )
    )
))]
fn absent_byte(reader: &mut Reader<'_>, label: &str) -> Result<()> {
    if reader.u8()? != 0 {
        return Err(format!("fixed firmware omits {label}"));
    }
    Ok(())
}

#[cfg(not(all(target_os = "espidf", feature = "fixed-no-assets")))]
pub(super) fn assets<const CHECKED: bool>(
    reader: &mut Reader<'_>,
    widgets: &[Widget],
    version: usize,
) -> Result<Assets> {
    Assets::read::<CHECKED>(reader, widgets, version)
}
#[cfg(all(target_os = "espidf", feature = "fixed-no-assets"))]
pub(super) fn assets<const CHECKED: bool>(
    reader: &mut Reader<'_>,
    widgets: &[Widget],
    _version: usize,
) -> Result<Assets> {
    absent_assets(reader, widgets)
}
/// No assets and no image references, so no Image widget.
#[cfg(any(test, all(target_os = "espidf", feature = "fixed-no-assets")))]
fn absent_assets(reader: &mut Reader<'_>, widgets: &[Widget]) -> Result<Assets> {
    absent(reader, "image assets")?;
    absent(reader, "image references")?;
    if widgets.iter().any(|widget| widget.kind == 3) {
        return Err("every Image needs exactly one asset reference".into());
    }
    Ok(Assets {
        images: (0..widgets.len()).map(|_| None).collect(),
        ..Assets::default()
    })
}

#[cfg(not(all(target_os = "espidf", feature = "fixed-no-resources")))]
pub(super) fn resources<const CHECKED: bool>(
    reader: &mut Reader<'_>,
) -> Result<Vec<resources::Resource>> {
    resources::Resource::read_table::<CHECKED>(reader)
}
#[cfg(all(target_os = "espidf", feature = "fixed-no-resources"))]
pub(super) fn resources<const CHECKED: bool>(
    reader: &mut Reader<'_>,
) -> Result<Vec<resources::Resource>> {
    absent(reader, "raw resources")?;
    Ok(Vec::new())
}

#[cfg(not(all(target_os = "espidf", feature = "fixed-no-storage")))]
pub(super) fn drives(
    reader: &mut Reader<'_>,
    strings: &mut usize,
) -> Result<Vec<storage_config::DriveConfig>> {
    storage_config::read(reader, strings)
}
#[cfg(all(target_os = "espidf", feature = "fixed-no-storage"))]
pub(super) fn drives(
    reader: &mut Reader<'_>,
    _strings: &mut usize,
) -> Result<Vec<storage_config::DriveConfig>> {
    absent(reader, "storage drives")?;
    Ok(Vec::new())
}

#[cfg(not(all(target_os = "espidf", feature = "fixed-no-fonts")))]
pub(super) fn fonts<const CHECKED: bool>(
    reader: &mut Reader<'_>,
    widgets: usize,
    allow_absent: bool,
) -> Result<fonts::Fonts> {
    fonts::Fonts::read::<CHECKED>(reader, widgets, allow_absent)
}
#[cfg(all(target_os = "espidf", feature = "fixed-no-fonts"))]
pub(super) fn fonts<const CHECKED: bool>(
    reader: &mut Reader<'_>,
    widgets: usize,
    allow_absent: bool,
) -> Result<fonts::Fonts> {
    absent_fonts(reader, widgets, allow_absent)
}
/// A headless UVM28+ image: no faces and no widget to use them.
#[cfg(any(test, all(target_os = "espidf", feature = "fixed-no-fonts")))]
fn absent_fonts(
    reader: &mut Reader<'_>,
    widgets: usize,
    allow_absent: bool,
) -> Result<fonts::Fonts> {
    absent(reader, "font faces")?;
    if widgets != 0 || !allow_absent {
        return Err("font table requires faces and a GUI".into());
    }
    Ok(fonts::Fonts::default())
}

#[cfg(not(all(target_os = "espidf", feature = "fixed-no-audio-config")))]
pub(super) fn audio(
    reader: &mut Reader<'_>,
    strings: &mut usize,
) -> Result<Option<crate::audio::Config>> {
    crate::audio::Config::read(reader, strings)
}
#[cfg(all(target_os = "espidf", feature = "fixed-no-audio-config"))]
pub(super) fn audio(
    reader: &mut Reader<'_>,
    _strings: &mut usize,
) -> Result<Option<crate::audio::Config>> {
    absent_byte(reader, "audio wiring")?;
    Ok(None)
}

#[cfg(not(all(target_os = "espidf", feature = "fixed-no-peripherals")))]
pub(super) fn peripherals(
    reader: &mut Reader<'_>,
    hardware: &mut Hardware,
    version: usize,
) -> Result<()> {
    super::peripherals::read(reader, hardware, version)
}
#[cfg(all(target_os = "espidf", feature = "fixed-no-peripherals"))]
pub(super) fn peripherals(
    reader: &mut Reader<'_>,
    _hardware: &mut Hardware,
    _version: usize,
) -> Result<()> {
    absent(reader, "peripheral resources")?;
    absent(reader, "GPIO interrupt callbacks")
}

#[cfg(not(all(target_os = "espidf", feature = "fixed-no-touch")))]
pub(super) fn touch(
    hardware: &mut Hardware,
    reader: &mut Reader<'_>,
    strings: &mut usize,
) -> Result<()> {
    hardware.read_touch(reader, strings)
}
#[cfg(all(target_os = "espidf", feature = "fixed-no-touch"))]
pub(super) fn touch(
    hardware: &mut Hardware,
    reader: &mut Reader<'_>,
    _strings: &mut usize,
) -> Result<()> {
    absent_touch(hardware, reader)
}
/// An explicit absence, as the full reader records it.
#[cfg(any(test, all(target_os = "espidf", feature = "fixed-no-touch")))]
fn absent_touch(hardware: &mut Hardware, reader: &mut Reader<'_>) -> Result<()> {
    absent_byte(reader, "touch input")?;
    hardware.touch = None;
    hardware.touch_explicit = true;
    Ok(())
}

#[cfg(not(all(target_os = "espidf", feature = "fixed-no-touch")))]
pub(super) fn touch_orientation(
    hardware: &mut Hardware,
    reader: &mut Reader<'_>,
    generic: bool,
) -> Result<()> {
    hardware.read_touch_orientation(reader, generic)
}
/// Without touch the calibration flags must all be clear.
#[cfg(all(target_os = "espidf", feature = "fixed-no-touch"))]
pub(super) fn touch_orientation(
    _hardware: &mut Hardware,
    reader: &mut Reader<'_>,
    _generic: bool,
) -> Result<()> {
    absent_byte(reader, "touch orientation")
}

#[cfg(not(all(target_os = "espidf", feature = "fixed-no-display-orientation")))]
pub(super) fn display_orientation(hardware: &mut Hardware, reader: &mut Reader<'_>) -> Result<()> {
    hardware.read_display_orientation(reader)
}
#[cfg(all(target_os = "espidf", feature = "fixed-no-display-orientation"))]
pub(super) fn display_orientation(hardware: &mut Hardware, reader: &mut Reader<'_>) -> Result<()> {
    absent_display(hardware, reader)
}
/// A headless image: no display, so no orientation record.
#[cfg(any(
    test,
    all(target_os = "espidf", feature = "fixed-no-display-orientation")
))]
fn absent_display(hardware: &mut Hardware, reader: &mut Reader<'_>) -> Result<()> {
    absent_byte(reader, "display orientation")?;
    if hardware.display.is_some() {
        return Err("display orientation presence must match display presence".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn reader(cursor: &mut Cursor<Vec<u8>>) -> Reader<'_> {
        let limit = cursor.get_ref().len();
        Reader {
            source: cursor,
            position: 0,
            limit,
            boundary_error: "truncated package",
            indexed_pixels: false,
            fixed_image: true,
            checksum: u32::MAX,
        }
    }

    // Run the full reader and the absent-section reader on the same bytes:
    // both accept exactly the absent section, with the same result and the
    // same position, and the stub rejects any present section.
    fn compare<T: std::fmt::Debug>(
        bytes: &[u8],
        full: impl Fn(&mut Reader<'_>) -> Result<T>,
        stub: impl Fn(&mut Reader<'_>) -> Result<T>,
    ) -> (Result<String>, Result<String>) {
        let run = |read: &dyn Fn(&mut Reader<'_>) -> Result<T>| {
            let mut cursor = Cursor::new(bytes.to_vec());
            let mut reader = reader(&mut cursor);
            read(&mut reader).map(|value| format!("{value:?} at {}", reader.position))
        };
        (run(&full), run(&stub))
    }

    fn hardware() -> Hardware {
        Hardware {
            target: "es3c28p".into(),
            chip: "esp32s3".into(),
            revision: "1".into(),
            buses: Vec::new(),
            gpios: Vec::new(),
            display: None,
            touch: None,
            touch_explicit: false,
            uarts: Vec::new(),
            peripherals: Vec::new(),
            interrupts: Vec::new(),
            drives: Vec::new(),
            audio: None,
            board_policy: None,
        }
    }

    fn widget(kind: u8) -> Widget {
        Widget {
            kind,
            parent: None,
            text: Default::default(),
            style: crate::widget_records::StyleRecord::new(vec![0]).unwrap(),
            style_revision: 0,
            visible: None,
            progress: None,
            enabled: true,
            control: None,
        }
    }

    #[test]
    fn absent_sections_match_the_full_readers() {
        let views = [widget(0), widget(1)];
        for widgets in [&[][..], &views[..]] {
            let (full, stub) = compare(
                &[0, 0, 0, 0],
                |reader| Assets::read::<false>(reader, widgets, 38),
                |reader| absent_assets(reader, widgets),
            );
            assert_eq!(full.unwrap(), stub.unwrap());
        }
        let (full, stub) = compare(
            &[0, 0],
            |reader| resources::Resource::read_table::<false>(reader),
            |reader| absent(reader, "raw resources").map(|()| Vec::<resources::Resource>::new()),
        );
        assert_eq!(full.unwrap(), stub.unwrap());
        let (full, stub) = compare(
            &[0, 0],
            |reader| storage_config::read(reader, &mut 0),
            |reader| {
                absent(reader, "storage drives").map(|()| Vec::<storage_config::DriveConfig>::new())
            },
        );
        assert_eq!(full.unwrap(), stub.unwrap());
        let (full, stub) = compare(
            &[0, 0],
            |reader| fonts::Fonts::read::<false>(reader, 0, true),
            |reader| absent_fonts(reader, 0, true),
        );
        assert_eq!(full.unwrap(), stub.unwrap());
        let (full, stub) = compare(
            &[0],
            |reader| crate::audio::Config::read(reader, &mut 0),
            |reader| absent_byte(reader, "audio wiring").map(|()| None),
        );
        assert_eq!(full.unwrap(), stub.unwrap());
        let (full, stub) = compare(
            &[0, 0, 0, 0],
            |reader| {
                let mut hardware = hardware();
                super::super::peripherals::read(reader, &mut hardware, 38).map(|()| hardware)
            },
            |reader| {
                absent(reader, "peripheral resources")?;
                absent(reader, "GPIO interrupt callbacks").map(|()| hardware())
            },
        );
        assert_eq!(full.unwrap(), stub.unwrap());
        // Touch absence stays explicit, and its orientation flags are clear.
        let (full, stub) = compare(
            &[0, 0],
            |reader| {
                let mut hardware = hardware();
                hardware.read_touch(reader, &mut 0)?;
                hardware
                    .read_touch_orientation(reader, true)
                    .map(|()| hardware)
            },
            |reader| {
                let mut hardware = hardware();
                absent_touch(&mut hardware, reader)?;
                absent_byte(reader, "touch orientation").map(|()| hardware)
            },
        );
        let (full, stub) = (full.unwrap(), stub.unwrap());
        assert!(full.contains("touch_explicit: true"));
        assert_eq!(full, stub);
        let (full, stub) = compare(
            &[0],
            |reader| {
                let mut hardware = hardware();
                hardware.read_display_orientation(reader).map(|()| hardware)
            },
            |reader| {
                let mut hardware = hardware();
                absent_display(&mut hardware, reader).map(|()| hardware)
            },
        );
        assert_eq!(full.unwrap(), stub.unwrap());
    }

    #[test]
    fn absent_section_readers_reject_present_sections() {
        let rejected = |bytes: &[u8], read: &dyn Fn(&mut Reader<'_>) -> Result<()>| {
            let mut cursor = Cursor::new(bytes.to_vec());
            read(&mut reader(&mut cursor)).unwrap_err()
        };
        assert_eq!(
            rejected(&[1, 0], &|reader| absent_assets(reader, &[]).map(drop)),
            "fixed firmware omits image assets"
        );
        assert_eq!(
            rejected(&[0, 0, 1, 0], &|reader| absent_assets(reader, &[widget(0)])
                .map(drop)),
            "fixed firmware omits image references"
        );
        // An Image widget needs a reference, which this image cannot carry.
        assert!(rejected(&[0, 0, 0, 0], &|reader| absent_assets(
            reader,
            &[widget(0), widget(3)]
        )
        .map(drop))
        .contains("asset reference"));
        assert_eq!(
            rejected(&[0, 1], &|reader| absent(reader, "raw resources")),
            "fixed firmware omits raw resources"
        );
        assert!(
            rejected(&[1, 0], &|reader| absent_fonts(reader, 0, true).map(drop))
                .contains("font faces")
        );
        assert!(
            rejected(&[0, 0], &|reader| absent_fonts(reader, 1, true).map(drop))
                .contains("requires faces")
        );
        assert!(
            rejected(&[0, 0], &|reader| absent_fonts(reader, 0, false).map(drop))
                .contains("requires faces")
        );
        assert!(rejected(&[1], &|reader| absent_byte(reader, "audio wiring")).contains("audio"));
        assert!(rejected(&[1], &|reader| absent_touch(&mut hardware(), reader)).contains("touch"));
        assert!(
            rejected(&[4], &|reader| absent_byte(reader, "touch orientation"))
                .contains("touch orientation")
        );
        assert!(
            rejected(&[1], &|reader| absent_display(&mut hardware(), reader)).contains("display")
        );
        let mut display = hardware();
        display.display = hardware_display();
        assert!(
            rejected(&[0], &|reader| absent_display(&mut display.clone(), reader))
                .contains("display presence")
        );
        // Truncated sections stay bounded.
        assert_eq!(
            rejected(&[0], &|reader| absent(reader, "storage drives")),
            "truncated package"
        );
    }

    fn hardware_display() -> Option<crate::hardware::Display> {
        Some(crate::hardware::Display {
            driver: "ili9341".into(),
            width: 240,
            height: 320,
            connection: crate::hardware::Connection::Virtual,
            orientation: None,
        })
    }
}
