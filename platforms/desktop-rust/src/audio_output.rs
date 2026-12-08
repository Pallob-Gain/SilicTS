// SilicTS bounded desktop PCM output and portable compressed decoding.
// CPAL callbacks own no VM references and never allocate or wait for a mutex.
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use std::collections::VecDeque;
use std::io::{self, Read, Seek, SeekFrom};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use symphonia::core::{
    audio::SampleBuffer,
    codecs::{CODEC_TYPE_AAC, CODEC_TYPE_MP3, DecoderOptions},
    errors::Error,
    formats::FormatOptions,
    io::{MediaSource, MediaSourceStream, MediaSourceStreamOptions},
    meta::{Limit, MetadataOptions},
    probe::Hint,
};
const ENCODED_CAPACITY: usize = 64 * 1024;
const PCM_CAPACITY: usize = 32768;
const MAX_FRAME_SAMPLES: usize = 8192;
#[derive(Clone, Debug, Default)]
pub(super) struct Selection {
    pub input: Option<String>,
    pub output: Option<String>,
}
#[derive(Clone, Copy)]
pub(super) enum Codec {
    Mp3,
    Aac,
}
struct State {
    encoded: VecDeque<u8>,
    pcm: VecDeque<f32>,
    capture: VecDeque<f32>,
    capture_phase: f64,
    capture_previous: f32,
    capture_dropped: u64,
    want_input: bool,
    want_output: bool,
    input_ready: bool,
    output_ready: bool,
    stopped: bool,
    ready: bool,
    eof: bool,
    decoded_done: bool,
    paused: bool,
    volume: f32,
    /// Linear factor of the output gain in decibels; samples clip at full scale.
    gain: f32,
    sample_rate: u32,
    channels: usize,
    encoded_bytes: u64,
    decoded_frames: u64,
    played_frames: u64,
    underruns: u64,
    starved: bool,
    levels: [u8; 8],
    failure: Option<String>,
    phase: f64,
    playback_until: Option<std::time::Instant>,
}
struct Shared {
    state: Mutex<State>,
    changed: Condvar,
}
impl Shared {
    fn new(rate: u32, volume: u8, encoded: bool) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(State {
                encoded: VecDeque::with_capacity(ENCODED_CAPACITY),
                pcm: VecDeque::with_capacity(PCM_CAPACITY),
                capture: VecDeque::with_capacity(PCM_CAPACITY),
                capture_phase: 0.0,
                capture_previous: 0.0,
                capture_dropped: 0,
                want_input: false,
                want_output: false,
                input_ready: false,
                output_ready: false,
                stopped: false,
                ready: false,
                eof: false,
                decoded_done: false,
                paused: false,
                volume: f32::from(volume) / 100.0,
                gain: 1.0,
                sample_rate: if encoded { 0 } else { rate },
                channels: if encoded { 0 } else { 1 },
                encoded_bytes: 0,
                decoded_frames: 0,
                played_frames: 0,
                underruns: 0,
                starved: false,
                levels: [0; 8],
                failure: None,
                phase: 0.0,
                playback_until: None,
            }),
            changed: Condvar::new(),
        })
    }
    fn fail(&self, message: String) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if !state.stopped {
            state.failure = Some(message);
        }
        self.changed.notify_all();
    }
}
pub(super) struct Output {
    shared: Arc<Shared>,
    thread: Option<JoinHandle<()>>,
}
impl Output {
    pub fn open(
        rate: u32,
        volume: u8,
        codec: Option<Codec>,
        selection: Selection,
    ) -> Result<Self, String> {
        let shared = Shared::new(rate, volume, codec.is_some());
        let worker = shared.clone();
        let thread = thread::Builder::new()
            .name("silicts-speaker".into())
            .spawn(move || {
                if let Err(error) = run(worker.clone(), codec, selection) {
                    worker.fail(error);
                }
            })
            .map_err(|e| format!("ENODEV: Cannot start host speaker worker: {e}"))?;
        Ok(Self {
            shared,
            thread: Some(thread),
        })
    }
    pub fn ready(&self) -> Result<bool, String> {
        let state = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(error) = &state.failure {
            return Err(error.clone());
        }
        Ok(state.ready)
    }
    pub fn storage_bytes(&self) -> usize {
        // Fixed queue allocations, plus bounded parser/decoder working storage.
        ENCODED_CAPACITY + PCM_CAPACITY * 8 + 64 * 1024 + MAX_FRAME_SAMPLES * 2 * 4
    }
    pub fn write(&self, bytes: &[u8], encoded: bool) -> Result<Option<usize>, String> {
        let mut state = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(error) = &state.failure {
            return Err(error.clone());
        }
        if state.eof {
            return Err("EINVAL: Audio stream is already finishing".into());
        }
        if state.paused {
            return Ok(None);
        }
        if bytes.is_empty() && !encoded {
            return Ok(Some(0));
        }
        if !state.output_ready {
            state.want_output = true;
            self.shared.changed.notify_all();
            return Ok(None);
        }
        let accepted = if encoded {
            let count = bytes.len().min(ENCODED_CAPACITY - state.encoded.len());
            if count == 0 {
                return Ok(None);
            }
            state.encoded.extend(bytes[..count].iter().copied());
            state.encoded_bytes += count as u64;
            count
        } else {
            let samples = (bytes.len() / 2).min(PCM_CAPACITY - state.pcm.len());
            if samples == 0 && !bytes.is_empty() {
                return Ok(None);
            }
            state.pcm.extend(
                bytes[..samples * 2]
                    .chunks_exact(2)
                    .map(|b| f32::from(i16::from_le_bytes([b[0], b[1]])) / 32768.0),
            );
            state.decoded_frames += samples as u64;
            samples * 2
        };
        self.shared.changed.notify_all();
        Ok(Some(accepted))
    }
    pub fn read(&self, count: usize) -> Result<Option<Vec<u8>>, String> {
        self.read_inner(count, false)
    }
    pub fn read_partial(&self, count: usize) -> Result<Option<Vec<u8>>, String> {
        self.read_inner(count, true)
    }
    fn read_inner(&self, count: usize, partial: bool) -> Result<Option<Vec<u8>>, String> {
        let mut state = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(error) = &state.failure {
            return Err(error.clone());
        }
        if !state.input_ready {
            state.want_input = true;
            self.shared.changed.notify_all();
            return Ok(None);
        }
        if state.capture.is_empty() || (!partial && state.capture.len() < count / 2) {
            return Ok(None);
        }
        let count = count.min(state.capture.len() * 2);
        let mut bytes = Vec::with_capacity(count);
        for _ in 0..count / 2 {
            let sample = state.capture.pop_front().unwrap();
            bytes.extend_from_slice(
                &((sample.clamp(-1.0, 1.0) * 32768.0)
                    .round()
                    .clamp(-32768.0, 32767.0) as i16)
                    .to_le_bytes(),
            );
        }
        Ok(Some(bytes))
    }
    pub fn drain(&self, encoded: bool) -> Result<bool, String> {
        let mut state = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(error) = &state.failure {
            return Err(error.clone());
        }
        if encoded && state.encoded_bytes == 0 {
            return Err("EINVAL: Compressed stream contained no audio data".into());
        }
        if encoded {
            state.eof = true;
            self.shared.changed.notify_all();
        }
        Ok(state.pcm.is_empty()
            && (!encoded || state.decoded_done)
            && state
                .playback_until
                .is_none_or(|until| std::time::Instant::now() >= until))
    }
    pub fn volume(&self, percent: u8) {
        self.shared
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .volume = f32::from(percent) / 100.0;
    }
    pub fn gain(&self, decibels: u8) {
        self.shared
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .gain = 10f32.powf(f32::from(decibels) / 20.0);
    }
    pub fn pause(&self, paused: bool) {
        self.shared
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .paused = paused;
        self.shared.changed.notify_all();
    }
    pub fn snapshot(&self) -> uvm_runtime::audio::DecoderInfo {
        let state = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        let label = if state.failure.is_some() {
            "error"
        } else if state.decoded_done && state.pcm.is_empty() {
            "ended"
        } else if state.paused {
            "paused"
        } else if state.decoded_frames == 0 {
            "buffering"
        } else {
            "playing"
        };
        uvm_runtime::audio::DecoderInfo {
            state: label,
            sample_rate: state.sample_rate,
            channels: state.channels as u32,
            encoded_bytes: state.encoded_bytes,
            decoded_frames: state.decoded_frames,
            played_frames: state.played_frames,
            buffered_bytes: state.encoded.len() as u32,
            underruns: state.underruns.min(u32::MAX as u64) as u32,
            stack_free: 0,
            levels: state.levels.map(u32::from),
            error: state.failure.clone().unwrap_or_default(),
        }
    }
    #[cfg(test)]
    pub fn info(&self) -> String {
        self.snapshot().json()
    }
}
impl Drop for Output {
    fn drop(&mut self) {
        {
            let mut state = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            state.stopped = true;
            self.shared.changed.notify_all();
        }
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}
fn render<T: cpal::Sample + cpal::FromSample<f32>>(
    data: &mut [T],
    channels: usize,
    rate: u32,
    shared: &Shared,
    playback: Option<std::time::Instant>,
) {
    data.fill(T::EQUILIBRIUM);
    let Ok(mut state) = shared.state.try_lock() else {
        return;
    };
    if state.stopped || state.paused || state.failure.is_some() || state.sample_rate == 0 {
        return;
    }
    let step = f64::from(state.sample_rate) / f64::from(rate);
    let mut written = 0usize;
    for frame in data.chunks_exact_mut(channels) {
        let Some(&first) = state.pcm.front() else {
            if state.decoded_frames != 0 && !state.decoded_done && !state.starved {
                state.underruns += 1;
                state.starved = true;
            }
            break;
        };
        written += 1;
        state.starved = false;
        let second = state.pcm.get(1).copied().unwrap_or(first);
        let sample = (first + (second - first) * state.phase as f32) * state.volume * state.gain;
        frame.fill(T::from_sample(sample.clamp(-1.0, 1.0)));
        state.phase += step;
        while state.phase >= 1.0 && !state.pcm.is_empty() {
            state.pcm.pop_front();
            state.played_frames += 1;
            state.phase -= 1.0;
        }
        if state.pcm.is_empty() {
            state.phase = 0.0;
        }
    }
    if written != 0 {
        if let Some(playback) = playback {
            // CPAL's timestamp identifies the first sample in this OS buffer.
            // Queue exhaustion alone does not mean its tail has reached output.
            if let Some(until) = playback.checked_add(std::time::Duration::from_secs_f64(
                written as f64 / f64::from(rate),
            )) {
                state.playback_until =
                    Some(state.playback_until.map_or(until, |prior| prior.max(until)));
            }
        }
    }
    // Wake a decoder blocked on the bounded PCM ring; no application callbacks.
    shared.changed.notify_all();
}
fn render_output<T: cpal::Sample + cpal::FromSample<f32>>(
    data: &mut [T],
    channels: usize,
    rate: u32,
    shared: &Shared,
    info: &cpal::OutputCallbackInfo,
) {
    let timestamp = info.timestamp();
    let delay = timestamp
        .playback
        .duration_since(&timestamp.callback)
        .unwrap_or_default();
    let now = std::time::Instant::now();
    render(
        data,
        channels,
        rate,
        shared,
        Some(now.checked_add(delay).unwrap_or(now)),
    );
}
fn stream(shared: Arc<Shared>, selection: &Selection) -> Result<cpal::Stream, String> {
    let device = select_device(false, selection.output.as_deref())?;
    let supported = device
        .default_output_config()
        .map_err(|e| format!("ENODEV: Host output configuration: {e}"))?;
    let config = supported.config();
    let channels = usize::from(config.channels);
    let rate = config.sample_rate.0;
    if !(1..=8).contains(&channels) || !(8000..=192000).contains(&rate) {
        return Err("ENOTSUP: Host speaker format exceeds supported channel/rate limits".into());
    }
    let errors = shared.clone();
    let on_error = move |e| errors.fail(format!("EIO: Host speaker stream: {e}"));
    let result = match supported.sample_format() {
        cpal::SampleFormat::F32 => device.build_output_stream(
            &config,
            move |data: &mut [f32], info| render_output(data, channels, rate, &shared, info),
            on_error,
            None,
        ),
        cpal::SampleFormat::I16 => device.build_output_stream(
            &config,
            move |data: &mut [i16], info| render_output(data, channels, rate, &shared, info),
            on_error,
            None,
        ),
        cpal::SampleFormat::U16 => device.build_output_stream(
            &config,
            move |data: &mut [u16], info| render_output(data, channels, rate, &shared, info),
            on_error,
            None,
        ),
        _ => return Err("ENOTSUP: Host speaker needs float32 or16-bit samples".into()),
    };
    let output = result.map_err(|e| format!("ENODEV: Cannot open host speaker: {e}"))?;
    output
        .play()
        .map_err(|e| format!("ENODEV: Cannot start host speaker: {e}"))?;
    Ok(output)
}
fn capture<T: cpal::Sample>(data: &[T], channels: usize, rate: u32, shared: &Shared)
where
    f32: cpal::FromSample<T>,
{
    let Ok(mut state) = shared.state.try_lock() else {
        return;
    };
    if state.stopped || state.failure.is_some() {
        return;
    }
    let ratio = f64::from(state.sample_rate) / f64::from(rate);
    for frame in data.chunks_exact(channels) {
        let current = frame
            .iter()
            .map(|&sample| sample.to_sample::<f32>())
            .sum::<f32>()
            / channels as f32;
        let current = if current.is_finite() {
            current.clamp(-1.0, 1.0)
        } else {
            0.0
        };
        state.capture_phase += ratio;
        while state.capture_phase >= 1.0 {
            state.capture_phase -= 1.0;
            let fraction = (1.0 - state.capture_phase / ratio) as f32;
            let value = state.capture_previous + (current - state.capture_previous) * fraction;
            if state.capture.len() == PCM_CAPACITY {
                state.capture.pop_front();
                state.capture_dropped += 1;
            }
            state.capture.push_back(value);
        }
        state.capture_previous = current;
    }
    shared.changed.notify_all();
}
fn input_stream(shared: Arc<Shared>, selection: &Selection) -> Result<cpal::Stream, String> {
    let device = select_device(true, selection.input.as_deref())?;
    let supported = device
        .default_input_config()
        .map_err(|e| format!("ENODEV: Host input configuration: {e}"))?;
    let config = supported.config();
    let channels = usize::from(config.channels);
    let rate = config.sample_rate.0;
    if !(1..=8).contains(&channels) || !(8000..=192000).contains(&rate) {
        return Err("ENOTSUP: Host microphone format exceeds channel/rate limits".into());
    }
    let errors = shared.clone();
    let on_error = move |e| errors.fail(format!("EIO: Host microphone stream: {e}"));
    let result = match supported.sample_format() {
        cpal::SampleFormat::F32 => device.build_input_stream(
            &config,
            move |data: &[f32], _| capture(data, channels, rate, &shared),
            on_error,
            None,
        ),
        cpal::SampleFormat::I16 => device.build_input_stream(
            &config,
            move |data: &[i16], _| capture(data, channels, rate, &shared),
            on_error,
            None,
        ),
        cpal::SampleFormat::U16 => device.build_input_stream(
            &config,
            move |data: &[u16], _| capture(data, channels, rate, &shared),
            on_error,
            None,
        ),
        _ => return Err("ENOTSUP: Host microphone needs float32 or 16-bit samples".into()),
    };
    let input = result.map_err(|e| format!("ENODEV: Cannot open host microphone: {e}"))?;
    input
        .play()
        .map_err(|e| format!("ENODEV: Cannot start host microphone: {e}"))?;
    Ok(input)
}
fn select_device(input: bool, selector: Option<&str>) -> Result<cpal::Device, String> {
    let host = cpal::default_host();
    let direction = if input { "input" } else { "output" };
    if selector.is_none_or(|value| value == "default") {
        return (if input{host.default_input_device()}else{host.default_output_device()})
            .ok_or_else(||format!("ENODEV: No default host audio {direction}; use --list-audio-devices or --audio silent"));
    }
    let selector = selector.unwrap();
    let devices = if input {
        host.input_devices()
    } else {
        host.output_devices()
    }
    .map_err(|e| format!("ENODEV: Cannot enumerate audio {direction}: {e}"))?;
    if let Some(index) = selector.strip_prefix(&format!("{direction}:")) {
        let index = index
            .parse::<usize>()
            .map_err(|_| format!("EINVAL: Invalid audio device ID: {selector}"))?;
        return devices.into_iter().nth(index).ok_or_else(|| {
            format!("ENODEV: Audio device {selector} is unavailable; list devices again")
        });
    }
    let mut matches = devices.filter(|device| device.name().ok().as_deref() == Some(selector));
    let found = matches
        .next()
        .ok_or_else(|| format!("ENODEV: Audio {direction} device not found: {selector}"))?;
    if matches.next().is_some() {
        return Err(format!(
            "EINVAL: Audio name is ambiguous; select a {direction}:N ID"
        ));
    }
    Ok(found)
}
pub(super) fn list_devices() -> Result<String, String> {
    let host = cpal::default_host();
    let mut text = String::from("System audio devices (IDs reflect the current device list):\n");
    for input in [false, true] {
        let direction = if input { "input" } else { "output" };
        let default = (if input {
            host.default_input_device()
        } else {
            host.default_output_device()
        })
        .and_then(|d| d.name().ok());
        let devices = if input {
            host.input_devices()
        } else {
            host.output_devices()
        }
        .map_err(|e| format!("Cannot enumerate audio {direction}: {e}"))?;
        for (index, device) in devices.enumerate() {
            let name = device
                .name()
                .unwrap_or_else(|_| "<unavailable name>".into());
            text.push_str(&format!(
                "{direction}:{index}  {name}{}\n",
                if default.as_ref() == Some(&name) {
                    " [OS default]"
                } else {
                    ""
                }
            ));
        }
    }
    Ok(text)
}
fn run(shared: Arc<Shared>, codec: Option<Codec>, selection: Selection) -> Result<(), String> {
    let (mut output, mut input) = (None, None);
    let mut state = shared.state.lock().unwrap_or_else(|e| e.into_inner());
    state.ready = true;
    shared.changed.notify_all();
    loop {
        if state.stopped {
            return Ok(());
        }
        if state.want_output && output.is_none() {
            drop(state);
            output = Some(stream(shared.clone(), &selection)?);
            state = shared.state.lock().unwrap_or_else(|e| e.into_inner());
            state.output_ready = true;
            shared.changed.notify_all();
        }
        if state.want_input && input.is_none() {
            drop(state);
            input = Some(input_stream(shared.clone(), &selection)?);
            state = shared.state.lock().unwrap_or_else(|e| e.into_inner());
            state.input_ready = true;
            shared.changed.notify_all();
        }
        if let Some(codec) = codec {
            if state.output_ready {
                drop(state);
                decode(shared.clone(), codec)?;
                state = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                while !state.stopped {
                    state = shared
                        .changed
                        .wait(state)
                        .unwrap_or_else(|e| e.into_inner());
                }
                return Ok(());
            }
        }
        state = shared
            .changed
            .wait(state)
            .unwrap_or_else(|e| e.into_inner());
    }
}
struct Source(Arc<Shared>);
impl Read for Source {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        if bytes.is_empty() {
            return Ok(0);
        }
        let mut state = self.0.state.lock().unwrap_or_else(|e| e.into_inner());
        while state.encoded.is_empty() && !state.eof && !state.stopped && state.failure.is_none() {
            state = self
                .0
                .changed
                .wait(state)
                .unwrap_or_else(|e| e.into_inner());
        }
        if state.stopped || state.failure.is_some() {
            return Err(io::Error::other("Audio decoding cancelled"));
        }
        let count = bytes.len().min(state.encoded.len()).min(4096);
        for byte in &mut bytes[..count] {
            *byte = state.encoded.pop_front().unwrap();
        }
        self.0.changed.notify_all();
        Ok(count)
    }
}
impl Seek for Source {
    fn seek(&mut self, _: SeekFrom) -> io::Result<u64> {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "Live audio is not seekable",
        ))
    }
}
impl MediaSource for Source {
    fn is_seekable(&self) -> bool {
        false
    }
    fn byte_len(&self) -> Option<u64> {
        None
    }
}
fn decode(shared: Arc<Shared>, codec: Codec) -> Result<(), String> {
    let source = MediaSourceStream::new(
        Box::new(Source(shared.clone())),
        MediaSourceStreamOptions {
            buffer_len: 64 * 1024,
        },
    );
    let mut hint = Hint::new();
    hint.with_extension(match codec {
        Codec::Mp3 => "mp3",
        Codec::Aac => "aac",
    });
    let metadata = MetadataOptions {
        limit_metadata_bytes: Limit::Maximum(4096),
        limit_visual_bytes: Limit::Maximum(0),
    };
    let probed = symphonia::default::get_probe()
        .format(&hint, source, &FormatOptions::default(), &metadata)
        .map_err(|e| format!("EINVAL: Cannot read compressed audio: {e}"))?;
    let mut format = probed.format;
    let track = format
        .default_track()
        .ok_or("EINVAL: Compressed stream has no audio track")?;
    let wanted = match codec {
        Codec::Mp3 => CODEC_TYPE_MP3,
        Codec::Aac => CODEC_TYPE_AAC,
    };
    if track.codec_params.codec != wanted {
        return Err("EINVAL: Stream codec does not match the opened decoder".into());
    }
    let track_id = track.id;
    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|e| format!("ENOTSUP: Cannot create audio decoder: {e}"))?;
    loop {
        if shared
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .stopped
        {
            return Ok(());
        }
        let packet = match format.next_packet() {
            Ok(packet) => packet,
            Err(Error::IoError(e)) if e.kind() == io::ErrorKind::UnexpectedEof => break,
            Err(e) => return Err(format!("EINVAL: Compressed audio framing: {e}")),
        };
        if packet.track_id() != track_id {
            continue;
        }
        if packet.data.len() > 8192 {
            return Err("EINVAL: Compressed audio frame exceeds8192 bytes".into());
        }
        let decoded = decoder
            .decode(&packet)
            .map_err(|e| format!("EINVAL: Compressed audio decode: {e}"))?;
        let spec = *decoded.spec();
        let channels = spec.channels.count();
        let frames = decoded.frames();
        if !(1..=2).contains(&channels)
            || !(8000..=48000).contains(&spec.rate)
            || frames > MAX_FRAME_SAMPLES
            || decoded.capacity() > MAX_FRAME_SAMPLES
        {
            return Err("ENOTSUP: Decoder supports mono/stereo8..48kHz bounded frames".into());
        }
        let mut samples = SampleBuffer::<f32>::new(decoded.capacity() as u64, spec);
        samples.copy_interleaved_ref(decoded);
        let mut state = shared.state.lock().unwrap_or_else(|e| e.into_inner());
        while PCM_CAPACITY - state.pcm.len() < frames && !state.stopped && state.failure.is_none() {
            state = shared
                .changed
                .wait(state)
                .unwrap_or_else(|e| e.into_inner());
        }
        if state.stopped {
            return Ok(());
        }
        if let Some(error) = &state.failure {
            return Err(error.clone());
        }
        if state.sample_rate != 0 && (state.sample_rate != spec.rate || state.channels != channels)
        {
            return Err("ENOTSUP: Midstream audio format changes are unsupported".into());
        }
        state.sample_rate = spec.rate;
        state.channels = channels;
        state.levels = [0; 8];
        for (index, frame) in samples.samples().chunks_exact(channels).enumerate() {
            let mono = frame.iter().copied().sum::<f32>() / channels as f32;
            let mono = if mono.is_finite() {
                mono.clamp(-1.0, 1.0)
            } else {
                0.0
            };
            state.pcm.push_back(mono);
            if frames != 0 {
                let band = (index * 8 / frames).min(7);
                state.levels[band] = state.levels[band].max((mono.abs() * 100.0) as u8);
            }
        }
        state.decoded_frames += frames as u64;
        shared.changed.notify_all();
    }
    let mut state = shared.state.lock().unwrap_or_else(|e| e.into_inner());
    if state.decoded_frames == 0 && !state.stopped {
        return Err("EINVAL: Compressed stream contained no complete audio frames".into());
    }
    state.decoded_done = true;
    shared.changed.notify_all();
    Ok(())
}

#[cfg(test)]
#[path = "audio_output_tests.rs"]
mod tests;
