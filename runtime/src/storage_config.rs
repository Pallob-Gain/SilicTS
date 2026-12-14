// SilicTS verified board storage metadata. Project license not selected.
use crate::{add_string_storage, json_string, Reader, Result};
use std::collections::BTreeSet;
use std::fmt::Write;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FlashPartition {
    pub label: String,
    pub offset: u32,
    pub size: u32,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DriveConnection {
    pub kind: String,
    pub port: u8,
    pub width: u8,
    pub frequency_hz: u32,
    /// SDMMC: CLK, CMD, D0..; SPI: SCK, MOSI, MISO, CS.
    pub pins: Vec<u8>,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DriveConfig {
    pub name: String,
    pub kind: String,
    pub filesystem: String,
    pub partition: Option<FlashPartition>,
    pub connection: Option<DriveConnection>,
}
fn text(reader: &mut Reader<'_>, strings: &mut usize, max: usize) -> Result<String> {
    let value = reader.string()?;
    if value.is_empty() || value.len() > max {
        return Err("invalid storage metadata string".into());
    }
    add_string_storage(strings, value.len())?;
    Ok(value)
}
// Out of line so verify-firmware can tell a linked reader from a fixed_sections stub.
#[cfg_attr(target_os = "espidf", inline(never))]
pub(crate) fn read(reader: &mut Reader<'_>, strings: &mut usize) -> Result<Vec<DriveConfig>> {
    let mut result = Vec::new();
    for _ in 0..reader.count(4, "storage drives")? {
        let name = text(reader, strings, 16)?;
        let kind = text(reader, strings, 16)?;
        let filesystem = text(reader, strings, 16)?;
        let partition = match reader.u8()? {
            0 => None,
            1 => Some(FlashPartition {
                label: text(reader, strings, 16)?,
                offset: reader.u32()? as u32,
                size: reader.u32()? as u32,
            }),
            _ => return Err("invalid storage partition presence".into()),
        };
        let connection = match reader.u8()? {
            0 => None,
            1 => {
                let kind = text(reader, strings, 16)?;
                let port = reader.u8()?;
                let width = reader.u8()?;
                let frequency_hz = reader.u32()? as u32;
                let count = reader.u8()?;
                if count > 10 {
                    return Err("too many storage bus pins".into());
                }
                let mut pins = Vec::new();
                for _ in 0..count {
                    pins.push(reader.u8()?);
                }
                Some(DriveConnection {
                    kind,
                    port,
                    width,
                    frequency_hz,
                    pins,
                })
            }
            _ => return Err("invalid storage connection presence".into()),
        };
        result.push(DriveConfig {
            name,
            kind,
            filesystem,
            partition,
            connection,
        });
    }
    Ok(result)
}
fn identifier(value: &str, hyphen: bool) -> bool {
    !value.is_empty()
        && value.len() <= 16
        && value.as_bytes()[0].is_ascii_lowercase()
        && value.bytes().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || (hyphen && b == b'-')
        })
}
pub(crate) fn validate(
    drives: &[DriveConfig],
    target: &str,
    desktop: bool,
    flash_size_mib: Option<u8>,
    ports: &mut BTreeSet<(u8, u8)>,
    mut claim: impl FnMut(usize) -> Result<()>,
) -> Result<()> {
    if drives.len() > 4 {
        return Err("too many storage drives".into());
    }
    let mut names = BTreeSet::new();
    let mut labels = BTreeSet::new();
    let mut partitions: Vec<(u32, u32)> = Vec::new();
    for drive in drives {
        let reserved = matches!(drive.name.as_str(), "con" | "prn" | "aux" | "nul")
            || (drive.name.len() == 4
                && (drive.name.starts_with("com") || drive.name.starts_with("lpt"))
                && matches!(drive.name.as_bytes()[3], b'1'..=b'9'));
        if !identifier(&drive.name, true) || reserved || !names.insert(&drive.name) {
            return Err("invalid or duplicate drive name".into());
        }
        match drive.kind.as_str() {
            "directory"
                if desktop
                    && drive.filesystem == "host"
                    && drive.partition.is_none()
                    && drive.connection.is_none() => {}
            "flash" if !desktop && drive.filesystem == "fatfs" && drive.connection.is_none() => {
                let p = drive
                    .partition
                    .as_ref()
                    .ok_or("flash drive requires partition")?;
                let end = p
                    .offset
                    .checked_add(p.size)
                    .ok_or("storage partition overflow")?;
                let flash_size = if let Some(size) = flash_size_mib {
                    u32::from(size) * 1024 * 1024
                } else if target == "hosyond-esp32s3-2.8cap" {
                    16 * 1024 * 1024
                } else {
                    8 * 1024 * 1024
                };
                if !identifier(&p.label, false)
                    || ["nvs", "phy_init", "factory", "uvm_assets"].contains(&p.label.as_str())
                    || !labels.insert(&p.label)
                    || p.offset < 0x800000
                    || p.size < 65536
                    || p.size > 0x800000
                    || p.offset % 4096 != 0
                    || p.size % 4096 != 0
                    || end > flash_size
                {
                    return Err("invalid storage partition or overlap with firmware/assets".into());
                }
                if partitions
                    .iter()
                    .any(|&(start, other_end)| p.offset < other_end && start < end)
                {
                    return Err("overlapping storage partitions".into());
                }
                partitions.push((p.offset, end));
            }
            "sdcard" | "emmc"
                if !desktop && drive.filesystem == "fatfs" && drive.partition.is_none() =>
            {
                let c = drive
                    .connection
                    .as_ref()
                    .ok_or("storage device requires connection")?;
                if !(400000..=40000000).contains(&c.frequency_hz) {
                    return Err("invalid storage frequency".into());
                }
                let kind = match c.kind.as_str() {
                    "spi"
                        if drive.kind == "sdcard"
                            && matches!(c.port, 2 | 3)
                            && c.width == 0
                            && c.pins.len() == 4 =>
                    {
                        0
                    }
                    "sdmmc"
                        if c.port <= 1
                            && (matches!(c.width, 1 | 4)
                                || (drive.kind == "emmc" && c.width == 8))
                            && c.pins.len() == c.width as usize + 2 =>
                    {
                        3
                    }
                    _ => return Err("invalid storage bus controller, width or pins".into()),
                };
                if !ports.insert((kind, c.port)) {
                    return Err("storage bus conflicts with another resource".into());
                }
                for &pin in &c.pins {
                    claim(pin as usize)?;
                }
            }
            _ => return Err("unsupported drive or filesystem configuration".into()),
        }
    }
    Ok(())
}
pub(crate) fn json(drives: &[DriveConfig], output: &mut String) {
    if drives.is_empty() {
        return;
    }
    output.push_str(",\"drives\":[");
    for (index, drive) in drives.iter().enumerate() {
        if index != 0 {
            output.push(',');
        }
        output.push_str("{\"name\":");
        json_string(output, &drive.name);
        output.push_str(",\"type\":");
        json_string(output, &drive.kind);
        output.push_str(",\"filesystem\":");
        json_string(output, &drive.filesystem);
        if let Some(p) = &drive.partition {
            output.push_str(",\"partition\":{\"label\":");
            json_string(output, &p.label);
            let _ = write!(output, ",\"offset\":{},\"size\":{}}}", p.offset, p.size);
        }
        if let Some(c) = &drive.connection {
            output.push_str(",\"connection\":{\"kind\":");
            json_string(output, &c.kind);
            let _ = write!(
                output,
                ",\"port\":{},\"frequencyHz\":{}",
                c.port, c.frequency_hz
            );
            if c.kind == "sdmmc" {
                let _ = write!(output, ",\"width\":{}", c.width);
            }
            output.push_str(",\"pins\":{");
            for (index, pin) in c.pins.iter().enumerate() {
                if index != 0 {
                    output.push(',');
                }
                let key = if c.kind == "spi" {
                    ["sck", "mosi", "miso", "cs"][index].to_string()
                } else if index == 0 {
                    "clk".into()
                } else if index == 1 {
                    "cmd".into()
                } else {
                    format!("d{}", index - 2)
                };
                json_string(output, &key);
                let _ = write!(output, ":{pin}");
            }
            output.push_str("}}");
        }
        output.push('}');
    }
    output.push(']');
}
