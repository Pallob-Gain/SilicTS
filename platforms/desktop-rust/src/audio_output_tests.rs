use super::*;
use std::time::{Duration, Instant};

fn render<T: cpal::Sample + cpal::FromSample<f32>>(
    data: &mut [T],
    channels: usize,
    rate: u32,
    shared: &Shared,
) {
    super::render(data, channels, rate, shared, None);
}

const MP3: &[u8] = include_bytes!("../tests/fixtures/audio/tone.mp3");
const AAC: &[u8] = include_bytes!("../tests/fixtures/audio/tone.aac");

fn model(rate: u32, encoded: bool) -> Output {
    let shared = Shared::new(rate, 100, encoded);
    {
        let mut state = shared.state.lock().unwrap();
        state.ready = true;
        state.output_ready = true;
        state.input_ready = true;
    }
    Output {
        shared,
        thread: None,
    }
}
fn pcm(samples: &[i16]) -> Vec<u8> {
    samples
        .iter()
        .flat_map(|sample| sample.to_le_bytes())
        .collect()
}
fn wait_until(mut check: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(3);
    while !check() {
        assert!(Instant::now() < deadline, "audio worker timed out");
        thread::sleep(Duration::from_millis(1));
    }
}

#[test]
fn playback_conversion_volume_stereo_and_pause_preserve_frames() {
    let output = model(16000, false);
    assert_eq!(
        output.write(&pcm(&[16384, -16384, 8192]), false).unwrap(),
        Some(6)
    );
    output.volume(50);
    output.pause(true);
    let mut muted = [1.0f32; 2];
    render(&mut muted, 2, 16000, &output.shared);
    assert_eq!(muted, [0.0; 2]);
    assert_eq!(output.shared.state.lock().unwrap().played_frames, 0);
    output.pause(false);
    let mut played = [0.0f32; 6];
    render(&mut played, 2, 16000, &output.shared);
    assert_eq!(played, [0.25, 0.25, -0.25, -0.25, 0.125, 0.125]);
    assert_eq!(output.shared.state.lock().unwrap().played_frames, 3);
    assert!(output.drain(false).unwrap());
}

#[test]
fn output_gain_multiplies_the_volume_and_clips_at_full_scale() {
    let output = model(16000, false);
    output.write(&pcm(&[4096, -16384, 0]), false).unwrap();
    output.volume(50);
    output.gain(24);
    let mut played = [0.0f32; 3];
    render(&mut played, 1, 16000, &output.shared);
    // 24 dB is a factor of about 15.85: 0.125 * 0.5 * 15.85, then -0.5 * 0.5 * 15.85 clipped.
    assert!((played[0] - 0.9906).abs() < 0.001, "{played:?}");
    assert_eq!(played[1..], [-1.0, 0.0]);
    output.gain(0);
    output.write(&pcm(&[8192]), false).unwrap();
    let mut level = [0.0f32; 1];
    render(&mut level, 1, 16000, &output.shared);
    assert_eq!(level, [0.125]);
}

#[test]
fn playback_resampling_counts_source_frames_and_silences_underflow() {
    let output = model(8000, false);
    output.write(&pcm(&[0, 16384]), false).unwrap();
    let mut played = [9.0f32; 6];
    render(&mut played, 1, 16000, &output.shared);
    assert_eq!(played, [0.0, 0.25, 0.5, 0.5, 0.0, 0.0]);
    let state = output.shared.state.lock().unwrap();
    assert_eq!(state.played_frames, 2);
    assert_eq!(state.underruns, 1);
}

#[test]
fn full_playback_and_encoded_queues_apply_partial_write_backpressure() {
    let output = model(16000, false);
    assert_eq!(
        output.write(&vec![0; PCM_CAPACITY * 2 + 2], false).unwrap(),
        Some(PCM_CAPACITY * 2)
    );
    assert_eq!(output.write(&[0, 0], false).unwrap(), None);
    assert!(!output.drain(false).unwrap());
    render(&mut [0.0f32; 8], 1, 16000, &output.shared);
    assert_eq!(output.write(&[0; 18], false).unwrap(), Some(16));
    assert_eq!(output.shared.state.lock().unwrap().pcm.len(), PCM_CAPACITY);
    let encoded = model(0, true);
    assert_eq!(
        encoded.write(&vec![0; ENCODED_CAPACITY + 1], true).unwrap(),
        Some(ENCODED_CAPACITY)
    );
    assert_eq!(encoded.write(&[1], true).unwrap(), None);
    assert_eq!(
        encoded.shared.state.lock().unwrap().encoded.len(),
        ENCODED_CAPACITY
    );
}

#[test]
fn callbacks_never_block_on_owner_mutex() {
    let output = model(16000, false);
    let locked = output.shared.state.lock().unwrap();
    let mut played = [1.0f32; 8];
    render(&mut played, 1, 16000, &output.shared);
    capture(&[0.5f32; 8], 1, 16000, &output.shared);
    assert_eq!(played, [0.0; 8]);
    assert!(locked.capture.is_empty());
}

#[test]
fn microphone_downmix_resample_and_pcm_read_are_real_samples() {
    let output = model(16000, false);
    capture(
        &[0.25f32, 0.75, 0.5, 0.5, -0.75, -0.25, -0.5, -0.5],
        2,
        32000,
        &output.shared,
    );
    assert_eq!(output.read(6).unwrap(), None);
    let bytes = output.read(4).unwrap().unwrap();
    assert_eq!(bytes, pcm(&[16384, -16384]));
    assert!(output.shared.state.lock().unwrap().capture.is_empty());
}

#[test]
fn microphone_upsampling_nan_and_bounded_oldest_drop() {
    let output = model(16000, false);
    capture(&[0.5f32, f32::NAN], 1, 8000, &output.shared);
    let values: Vec<_> = output
        .shared
        .state
        .lock()
        .unwrap()
        .capture
        .drain(..)
        .collect();
    assert_eq!(values, [0.25, 0.5, 0.25, 0.0]);
    capture(&vec![0.5f32; PCM_CAPACITY + 17], 1, 16000, &output.shared);
    let state = output.shared.state.lock().unwrap();
    assert_eq!(state.capture.len(), PCM_CAPACITY);
    assert_eq!(state.capture_dropped, 17);
}

#[test]
fn streams_are_requested_lazily_and_empty_encoded_finish_rejects() {
    let output = Output {
        shared: Shared::new(16000, 100, false),
        thread: None,
    };
    assert!(!output.shared.state.lock().unwrap().want_input);
    assert!(!output.shared.state.lock().unwrap().want_output);
    assert_eq!(output.write(&[], false).unwrap(), Some(0));
    assert!(!output.shared.state.lock().unwrap().want_output);
    assert_eq!(output.read(2).unwrap(), None);
    assert!(output.shared.state.lock().unwrap().want_input);
    assert!(!output.shared.state.lock().unwrap().want_output);
    assert_eq!(output.write(&[0, 0], false).unwrap(), None);
    assert!(output.shared.state.lock().unwrap().want_output);
    let encoded = model(0, true);
    assert!(encoded.drain(true).unwrap_err().contains("no audio data"));
}

#[test]
fn decoder_produces_nonzero_pcm_for_mp3_and_adts_aac() {
    for (codec, bytes) in [(Codec::Mp3, MP3), (Codec::Aac, AAC)] {
        let output = model(0, true);
        for chunk in bytes.chunks(113) {
            assert_eq!(output.write(chunk, true).unwrap(), Some(chunk.len()));
        }
        assert!(!output.drain(true).unwrap());
        decode(output.shared.clone(), codec).unwrap();
        let state = output.shared.state.lock().unwrap();
        assert!(state.decoded_done);
        assert!([44100, 48000].contains(&state.sample_rate));
        let rate = state.sample_rate;
        assert!(state.decoded_frames >= 1024);
        assert!(state.pcm.iter().any(|value| value.abs() > 0.01));
        assert!(
            state
                .pcm
                .iter()
                .all(|value| value.is_finite() && value.abs() <= 1.0)
        );
        assert!(state.levels.iter().any(|&value| value > 0));
        drop(state);
        let mut samples = vec![0.0f32; PCM_CAPACITY];
        render(&mut samples, 1, rate, &output.shared);
        assert!(output.drain(true).unwrap());
        let info: serde_json::Value = serde_json::from_str(&output.info()).unwrap();
        assert_eq!(info["state"], "ended");
    }
}

#[test]
fn decoder_rejects_wrong_codec_and_malformed_data() {
    for (codec, bytes) in [
        (Codec::Aac, MP3),
        (Codec::Mp3, b"not compressed audio".as_slice()),
    ] {
        let output = model(0, true);
        output.write(bytes, true).unwrap();
        output.drain(true).unwrap();
        assert!(
            decode(output.shared.clone(), codec)
                .unwrap_err()
                .starts_with("EINVAL:")
        );
    }
}

#[test]
fn dropping_output_cancels_decoder_waiting_for_input() {
    let mut output = model(0, true);
    let shared = output.shared.clone();
    let (send, done) = std::sync::mpsc::channel();
    output.thread = Some(thread::spawn(move || {
        let result = decode(shared, Codec::Mp3);
        send.send(result).unwrap();
    }));
    drop(output);
    assert!(done.recv_timeout(Duration::from_secs(2)).is_ok());
}

#[test]
fn dropping_output_cancels_decoder_waiting_for_pcm_space() {
    let mut output = model(0, true);
    output.write(MP3, true).unwrap();
    output.drain(true).unwrap();
    output
        .shared
        .state
        .lock()
        .unwrap()
        .pcm
        .resize(PCM_CAPACITY, 0.0);
    let shared = output.shared.clone();
    let (send, done) = std::sync::mpsc::channel();
    output.thread = Some(thread::spawn(move || {
        send.send(decode(shared, Codec::Mp3)).unwrap();
    }));
    wait_until(|| output.shared.state.lock().unwrap().encoded.len() < MP3.len());
    drop(output);
    assert!(done.recv_timeout(Duration::from_secs(2)).is_ok());
}

#[test]
#[ignore = "Requires explicit access to OS audio endpoints; no recording is retained"]
fn system_devices_and_ephemeral_microphone_capture() {
    eprintln!("{}", list_devices().unwrap());
    let output = Output::open(16000, 10, None, Selection::default()).unwrap();
    wait_until(|| output.ready().unwrap());
    let mut captured = None;
    wait_until(|| {
        captured = output.read(4096).unwrap();
        captured.is_some()
    });
    let bytes = captured.unwrap();
    let square_sum: f64 = bytes
        .chunks_exact(2)
        .map(|b| {
            let n = f64::from(i16::from_le_bytes([b[0], b[1]])) / 32768.0;
            n * n
        })
        .sum();
    eprintln!(
        "Microphone: {} samples; RMS={:.6}; samples discarded",
        bytes.len() / 2,
        (square_sum / (bytes.len() / 2) as f64).sqrt()
    );
    drop(bytes);
}

#[test]
fn drain_waits_for_submitted_os_buffer_tail_before_close() {
    let output = model(16000, false);
    output.write(&pcm(&[16384; 16]), false).unwrap();
    let future = Instant::now() + Duration::from_millis(50);
    super::render(&mut [0.0f32; 16], 1, 16000, &output.shared, Some(future));
    assert!(output.shared.state.lock().unwrap().pcm.is_empty());
    assert!(!output.drain(false).unwrap());
    output.shared.state.lock().unwrap().playback_until =
        Some(Instant::now() - Duration::from_millis(1));
    assert!(output.drain(false).unwrap());
}

#[test]
fn capture_preserves_signed_pcm_endpoints_and_roundtrip() {
    let output = model(16000, false);
    capture(&[-32768i16, -1, 0, 1, 32767], 1, 16000, &output.shared);
    assert_eq!(
        output.read(10).unwrap().unwrap(),
        pcm(&[-32768, -1, 0, 1, 32767])
    );
}

#[test]
fn timed_out_microphone_read_preserves_aligned_partial_progress() {
    let output = model(16000, false);
    capture(&[1i16, 2, 3], 1, 16000, &output.shared);
    assert!(output.read(8).unwrap().is_none());
    assert_eq!(output.read_partial(8).unwrap().unwrap(), pcm(&[1, 2, 3]));
    assert!(output.read_partial(8).unwrap().is_none());
}

#[test]
fn live_decoder_makes_progress_before_end_of_input() {
    let mut output = model(0, true);
    let shared = output.shared.clone();
    output.thread = Some(thread::spawn(move || {
        let _ = decode(shared, Codec::Mp3);
    }));
    for bytes in MP3.chunks(97) {
        output.write(bytes, true).unwrap();
    }
    wait_until(|| output.shared.state.lock().unwrap().decoded_frames > 0);
    assert!(!output.shared.state.lock().unwrap().eof);
    drop(output);
}

#[test]
#[ignore = "Opens the default OS output and plays a brief quiet synthetic tone"]
fn system_speaker_playback_and_drain() {
    let output = Output::open(16000, 10, None, Selection::default()).unwrap();
    wait_until(|| output.ready().unwrap());
    let bytes = pcm(&(0..3200)
        .map(|i| ((i as f32 * 440.0 * std::f32::consts::TAU / 16000.0).sin() * 3000.0) as i16)
        .collect::<Vec<_>>());
    for chunk in bytes.chunks(4096) {
        wait_until(|| output.write(chunk, false).unwrap().is_some());
    }
    wait_until(|| output.drain(false).unwrap());
    assert_eq!(output.shared.state.lock().unwrap().played_frames, 3200);
    eprintln!("OS speaker callback consumed 3,200 frames and playback tail completed");
}
