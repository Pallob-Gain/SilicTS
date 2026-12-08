// SilicTS bounded PCM audio contracts. Project license not selected.
use crate::native::Type::{Boolean, Buffer, Data, Handle, Number, String as Text, Void};
use crate::native_async::Binding;
use crate::{add_string_storage, Reader, Result};

pub const AUDIO_HANDLE: u8 = 18;
pub const MAX_CHUNK: usize = 4096;
/// Largest output gain in whole decibels that `silicts.audio.gain` adds above the volume.
pub const MAX_OUTPUT_GAIN_DB: u32 = 24;
pub const SAMPLE_RATES: &[u32] = &[8000, 16000, 32000, 44100, 48000];

macro_rules! binding {
    ($name:literal, [$($parameter:expr),*], $result:expr) => {
        Binding { name: $name, version: 1, parameters: &[$($parameter),*], result: $result }
    };
}
pub static BINDINGS: &[Binding] = &[
    binding!("silicts.audio.mp3.open", [Number], Handle),
    binding!("silicts.audio.aac.open", [Number], Handle),
    binding!(
        "silicts.audio.encoded.write",
        [Handle, Buffer, Number],
        Number
    ),
    binding!("silicts.audio.encoded.finish", [Handle, Number], Void),
    binding!("silicts.audio.encoded.info", [Handle], Text),
    Binding {
        name: "silicts.audio.encoded.info",
        version: 2,
        parameters: &[Handle],
        result: Data,
    },
    binding!("silicts.audio.encoded.pause", [Handle, Boolean], Void),
    binding!("silicts.audio.open", [Number, Number, Number], Handle),
    binding!("silicts.audio.read", [Handle, Number, Number], Buffer),
    binding!("silicts.audio.write", [Handle, Buffer, Number], Number),
    binding!("silicts.audio.volume", [Handle, Number], Void),
    binding!("silicts.audio.gain", [Handle, Number], Void),
    binding!("silicts.audio.close", [Handle], Void),
    binding!("silicts.audio.drain", [Handle, Number], Void),
];

/// Internal decoder status snapshot, shared by host and physical adapters.
/// The application receives a newly owned ordinary record, never this structure.
#[derive(Clone, Debug, PartialEq)]
pub struct DecoderInfo {
    pub state: &'static str,
    pub sample_rate: u32,
    pub channels: u32,
    pub encoded_bytes: u64,
    pub decoded_frames: u64,
    pub played_frames: u64,
    pub buffered_bytes: u32,
    pub underruns: u32,
    pub stack_free: u32,
    pub levels: [u32; 8],
    pub error: String,
}
impl DecoderInfo {
    pub fn metadata(self) -> crate::native_async::OwnedData {
        use crate::native_async::OwnedData as D;
        D::Object(vec![
            ("state".into(), D::String(self.state.into())),
            ("sampleRate".into(), D::Number(self.sample_rate as f64)),
            ("channels".into(), D::Number(self.channels as f64)),
            ("encodedBytes".into(), D::Number(self.encoded_bytes as f64)),
            (
                "decodedFrames".into(),
                D::Number(self.decoded_frames as f64),
            ),
            ("playedFrames".into(), D::Number(self.played_frames as f64)),
            (
                "bufferedBytes".into(),
                D::Number(self.buffered_bytes as f64),
            ),
            ("underruns".into(), D::Number(self.underruns as f64)),
            ("stackFree".into(), D::Number(self.stack_free as f64)),
            (
                "levels".into(),
                D::Array(
                    self.levels
                        .into_iter()
                        .map(|n| D::Number(n as f64))
                        .collect(),
                ),
            ),
            ("error".into(), D::String(self.error)),
        ])
    }
    /// Legacy version-one package compatibility; new SDK calls never use JSON.
    pub fn json(&self) -> String {
        let mut error = String::new();
        crate::json_string(&mut error, &self.error);
        format!("{{\"state\":\"{}\",\"sampleRate\":{},\"channels\":{},\"encodedBytes\":{},\"decodedFrames\":{},\"playedFrames\":{},\"bufferedBytes\":{},\"underruns\":{},\"stackFree\":{},\"levels\":{:?},\"error\":{error}}}",
            self.state,self.sample_rate,self.channels,self.encoded_bytes,self.decoded_frames,self.played_frames,self.buffered_bytes,self.underruns,self.stack_free,self.levels)
    }
}

/// Frozen physical wiring. Driver selection and validation happen during build.
#[derive(Clone, Debug, PartialEq)]
pub struct Config {
    pub driver: String,
    pub control_port: u8,
    pub sda: usize,
    pub scl: usize,
    pub address: u8,
    pub control_hz: usize,
    pub i2s_port: u8,
    pub mclk: Option<usize>,
    pub bclk: usize,
    pub ws: usize,
    pub data_out: Option<usize>,
    pub data_in: Option<usize>,
    pub amplifier_pin: Option<usize>,
    pub amplifier_active_level: u8,
    pub speaker_channels: u8,
    pub mic_channels: u8,
}
impl Config {
    pub(crate) fn read(reader: &mut Reader<'_>, strings: &mut usize) -> Result<Option<Self>> {
        match reader.u8()? {
            0 => return Ok(None),
            1 => {}
            _ => return Err("audio presence must be 0 or 1".into()),
        }
        let length = reader.u32()?;
        if length == 0 || length > 128 {
            return Err("invalid audio driver identifier length".into());
        }
        let driver =
            String::from_utf8(reader.bytes(length)?).map_err(|_| "invalid audio driver UTF-8")?;
        add_string_storage(strings, driver.len())?;
        fn pin(reader: &mut Reader<'_>) -> Result<Option<usize>> {
            Ok(match reader.u16()? {
                65535 => None,
                pin => Some(pin),
            })
        }
        Ok(Some(Self {
            driver,
            control_port: reader.u8()?,
            sda: reader.u8()? as usize,
            scl: reader.u8()? as usize,
            address: reader.u8()?,
            control_hz: reader.u32()?,
            i2s_port: reader.u8()?,
            mclk: pin(reader)?,
            bclk: reader.u8()? as usize,
            ws: reader.u8()? as usize,
            data_out: pin(reader)?,
            data_in: pin(reader)?,
            amplifier_pin: pin(reader)?,
            amplifier_active_level: reader.u8()?,
            speaker_channels: reader.u8()?,
            mic_channels: reader.u8()?,
        }))
    }
    #[cfg(not(target_os = "espidf"))]
    pub(crate) fn json(&self, out: &mut String) {
        use std::fmt::Write;
        fn pin(out: &mut String, value: Option<usize>) {
            if let Some(value) = value {
                let _ = write!(out, "{value}");
            } else {
                out.push_str("null");
            }
        }
        out.push_str(",\"audio\":{\"driver\":");
        crate::json_string(out, &self.driver);
        let _ = write!(out, ",\"control\":{{\"port\":{},\"sda\":{},\"scl\":{},\"address\":{},\"frequencyHz\":{}}},\"i2s\":{{\"port\":{},\"mclk\":", self.control_port, self.sda, self.scl, self.address, self.control_hz, self.i2s_port);
        pin(out, self.mclk);
        let _ = write!(
            out,
            ",\"bclk\":{},\"ws\":{},\"dataOut\":",
            self.bclk, self.ws
        );
        pin(out, self.data_out);
        out.push_str(",\"dataIn\":");
        pin(out, self.data_in);
        out.push_str("},\"amplifier\":");
        if let Some(value) = self.amplifier_pin {
            let _ = write!(
                out,
                "{{\"pin\":{value},\"activeLevel\":{}}}",
                self.amplifier_active_level
            );
        } else {
            out.push_str("null");
        }
        let _ = write!(
            out,
            ",\"speakerChannels\":{},\"microphoneChannels\":{}}}",
            self.speaker_channels, self.mic_channels
        );
    }
}

#[cfg(not(target_os = "espidf"))]
#[path = "audio_host.rs"]
mod host;
#[cfg(not(target_os = "espidf"))]
pub use host::Service;

#[cfg(test)]
pub(crate) fn test_config() -> Config {
    Config {
        driver: "external-maker/audio".into(),
        control_port: 0,
        sda: 16,
        scl: 15,
        address: 0x18,
        control_hz: 400_000,
        i2s_port: 0,
        mclk: Some(4),
        bclk: 5,
        ws: 7,
        data_out: Some(8),
        data_in: Some(6),
        amplifier_pin: Some(1),
        amplifier_active_level: 0,
        speaker_channels: 1,
        mic_channels: 1,
    }
}
#[cfg(test)]
#[path = "audio_tests.rs"]
mod tests;
