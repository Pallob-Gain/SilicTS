// SilicTS bounded native MJPEG framing. Project license not selected.
// No decoder or renderer calls: each invocation consumes at most one 4 KiB
// chunk. Marker lengths protect APP/COM payloads containing apparent EOIs.
use crate::Result;
pub(super) const MAX_FRAME: usize = 61440;
pub(super) const MAX_CHUNK: usize = 4096;
pub(super) const STORAGE: usize = MAX_FRAME + MAX_CHUNK;

pub(super) struct Framer {
    frame: Vec<u8>,
    input: Vec<u8>,
    cursor: usize,
    previous_ff: bool,
    state: u8,
    length: usize,
    remaining: usize,
    failed: Option<String>,
}
impl Framer {
    pub(super) fn new() -> Result<Self> {
        let mut frame = Vec::new();
        let mut input = Vec::new();
        frame
            .try_reserve_exact(MAX_FRAME)
            .map_err(|_| "Cannot allocate JPEG frame buffer")?;
        input
            .try_reserve_exact(MAX_CHUNK)
            .map_err(|_| "Cannot allocate JPEG input buffer")?;
        Ok(Self {
            frame,
            input,
            cursor: 0,
            previous_ff: false,
            state: 0,
            length: 0,
            remaining: 0,
            failed: None,
        })
    }
    pub(super) fn storage_bytes(&self) -> usize {
        self.frame.capacity()
            + self.input.capacity()
            + self.failed.as_ref().map_or(0, |s| s.capacity())
    }
    pub(super) fn error(&self) -> &str {
        self.failed.as_deref().unwrap_or("")
    }
    pub(super) fn finish(&self) -> Result<()> {
        if let Some(error) = &self.failed {
            return Err(error.clone());
        }
        if self.cursor < self.input.len() {
            return Err("MJPEG input must be drained before finishing".into());
        }
        if !self.frame.is_empty() {
            return Err("Truncated MJPEG frame".into());
        }
        Ok(())
    }
    // Empty input drains an already owned chunk. A returned frame is borrowed
    // only until the next call; the runtime copies it into a separately owned VM Buffer.
    pub(super) fn next(&mut self, chunk: &[u8]) -> Result<&[u8]> {
        if let Some(error) = &self.failed {
            return Err(error.clone());
        }
        match self.advance(chunk) {
            Ok(complete) => Ok(if complete { &self.frame } else { &[] }),
            Err(error) => {
                self.failed = Some(error.clone());
                Err(error)
            }
        }
    }
    fn advance(&mut self, chunk: &[u8]) -> Result<bool> {
        if chunk.len() > MAX_CHUNK {
            return Err("MJPEG source exceeded its requested chunk size".into());
        }
        if !chunk.is_empty() {
            if self.cursor < self.input.len() {
                return Err("MJPEG input must be drained before another chunk".into());
            }
            self.input.clear();
            self.input.extend_from_slice(chunk);
            self.cursor = 0;
        }
        // State 4 means the previously returned complete frame is released.
        if self.state == 4 {
            self.frame.clear();
            self.state = 0;
        }
        while self.cursor < self.input.len() {
            if self.frame.is_empty() {
                let byte = self.input[self.cursor];
                self.cursor += 1;
                if self.previous_ff && byte == 0xd8 {
                    self.frame.extend_from_slice(&[0xff, 0xd8]);
                    self.previous_ff = false;
                    self.state = 0;
                } else {
                    self.previous_ff = byte == 0xff;
                }
                continue;
            }
            // Skip/copy complete marker payloads or entropy spans natively.
            let count = if self.remaining > 0 {
                self.remaining.min(self.input.len() - self.cursor)
            } else if self.state == 0 {
                self.input[self.cursor..]
                    .iter()
                    .position(|b| *b == 0xff)
                    .unwrap_or(self.input.len() - self.cursor)
            } else {
                0
            };
            if self.frame.len() + count > MAX_FRAME {
                return Err("MJPEG frame exceeds 61440 bytes".into());
            }
            if count > 0 {
                self.frame
                    .extend_from_slice(&self.input[self.cursor..self.cursor + count]);
                self.cursor += count;
                self.remaining = self.remaining.saturating_sub(count);
                continue;
            }
            if self.frame.len() == MAX_FRAME {
                return Err("MJPEG frame exceeds 61440 bytes".into());
            }
            let byte = self.input[self.cursor];
            self.cursor += 1;
            self.frame.push(byte);
            match self.state {
                0 => {
                    if byte == 0xff {
                        self.state = 1;
                    }
                }
                1 => match byte {
                    0xd9 => {
                        self.previous_ff = false;
                        self.state = 4;
                        return Ok(true);
                    }
                    0xff => {}
                    0 | 1 | 0xd0..=0xd7 => self.state = 0,
                    0xd8 => return Err("Nested JPEG start marker".into()),
                    _ => self.state = 2,
                },
                2 => {
                    self.length = (byte as usize) << 8;
                    self.state = 3;
                }
                3 => {
                    self.length += byte as usize;
                    if self.length < 2 {
                        return Err("Invalid JPEG marker length".into());
                    }
                    self.remaining = self.length - 2;
                    if self.remaining > MAX_FRAME - self.frame.len() {
                        return Err("MJPEG marker exceeds frame limit".into());
                    }
                    self.state = 0;
                }
                _ => unreachable!(),
            }
        }
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const FRAME: &[u8] = &[
        255, 216, 255, 224, 0, 6, 42, 255, 217, 42, 255, 218, 0, 2, 12, 255, 0, 1, 255, 208, 1,
        255, 217,
    ];
    fn scan(data: &[u8], chunk: usize) -> Result<Vec<Vec<u8>>> {
        let mut scanner = Framer::new()?;
        let mut output = Vec::new();
        for bytes in data.chunks(chunk) {
            let frame = scanner.next(bytes)?;
            if !frame.is_empty() {
                output.push(frame.to_vec());
            }
            loop {
                let frame = scanner.next(&[])?;
                if frame.is_empty() {
                    break;
                }
                output.push(frame.to_vec());
            }
        }
        scanner.finish()?;
        Ok(output)
    }
    #[test]
    fn every_split_preserves_metadata_entropy_and_multiple_frames() {
        let data = [
            b"--part\r\nContent-Type: image/jpeg\r\n\r\n".as_slice(),
            FRAME,
            b"\r\n--part\r\n",
            FRAME,
        ]
        .concat();
        for chunk in 1..=data.len() {
            assert_eq!(
                scan(&data, chunk).unwrap(),
                [FRAME.to_vec(), FRAME.to_vec()],
                "chunk {chunk}"
            );
        }
    }
    #[test]
    fn rejects_truncation_nested_markers_lengths_and_frame_overflow() {
        for data in [
            FRAME[..FRAME.len() - 1].to_vec(),
            vec![255, 216, 255, 216, 255, 217],
            vec![255, 216, 255, 224, 0, 1],
            vec![255, 216, 255, 224, 255, 255],
            [vec![255, 216], vec![0; MAX_FRAME]].concat(),
        ] {
            assert!(scan(&data, MAX_CHUNK).is_err());
        }
        let exact = [vec![255, 216], vec![1; MAX_FRAME - 4], vec![255, 217]].concat();
        assert_eq!(scan(&exact, MAX_CHUNK).unwrap(), [exact]);
    }
    #[test]
    fn owns_input_bounds_storage_and_requires_drain() {
        let mut scanner = Framer::new().unwrap();
        let mut input = [FRAME, FRAME].concat();
        assert_eq!(scanner.storage_bytes(), STORAGE);
        assert_eq!(scanner.next(&input).unwrap(), FRAME);
        input.fill(0);
        assert_eq!(scanner.next(&[]).unwrap(), FRAME);
        assert!(scanner.next(&[]).unwrap().is_empty());
        scanner.finish().unwrap();
        assert!(scanner.next(&vec![0; MAX_CHUNK + 1]).is_err());
        assert!(scanner.next(FRAME).is_err());
        let mut scanner = Framer::new().unwrap();
        scanner.next(&[FRAME, FRAME].concat()).unwrap();
        assert!(scanner.finish().is_err());
        assert!(scanner.next(FRAME).is_err());
    }
}
