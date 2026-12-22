// SilicTS native RegExp string operations. Project license not selected.
// Programs are compiled by the build host. This module only matches programs,
// copies bounded UTF-8 slices and assembles results; it never parses a pattern.
use crate::{
    regexp::{self, Match, Program, GLOBAL, STICKY},
    Result, MAX_STRING_BYTES,
};
const UNSET: u32 = u32::MAX;
const MAX_ITEMS: usize = 65536;
pub(super) const PLAN_ARGUMENTS: usize = 11; // full match + 8 captures + offset + input
pub(super) type Range = [u32; 2];
pub(super) const MISSING: Range = [UNSET; 2];
pub(super) struct RangeResult {
    pub ranges: Vec<Range>,
    pub remaining: usize,
}

#[derive(Debug)]
pub(super) struct ReplacePlan {
    pub input: String,
    // Per match: full-match byte range, UTF-16 offset, then capture byte ranges.
    pub ranges: Vec<u32>,
    pub captures: usize,
    pub cursor: usize,
    pub source_end: usize,
    pub output: String,
    pub remaining: usize,
    pub until_check: usize,
    pub finished: bool,
}
impl ReplacePlan {
    pub fn storage_bytes(&self) -> usize {
        std::mem::size_of::<Self>()
            + self.input.capacity()
            + self.ranges.capacity() * 4
            + self.output.capacity()
    }
    pub fn stride(&self) -> usize {
        3 + 2 * self.captures
    }
    pub fn current(&self) -> Option<&[u32]> {
        if self.finished {
            None
        } else {
            self.ranges.get(self.cursor..self.cursor + self.stride())
        }
    }
    pub fn argument_range(&self, index: usize) -> Range {
        let row = self.current().expect("validated current replacement");
        if index == 0 {
            [row[0], row[1]]
        } else {
            [row[3 + (index - 1) * 2], row[4 + (index - 1) * 2]]
        }
    }
    pub fn append(
        &mut self,
        replacement: &str,
        available_growth: usize,
        checkpoint: &mut impl FnMut() -> Result<()>,
    ) -> Result<()> {
        if self.finished {
            return Err("RegExp replacement plan is closed".into());
        }
        let row = self
            .current()
            .ok_or("RegExp replacement has no pending match")?;
        let start = row[0] as usize;
        let end = row[1] as usize;
        let cap = self.output.capacity().saturating_add(available_growth);
        let mut charge = |amount| {
            regexp::charge_work(
                &mut self.remaining,
                &mut self.until_check,
                amount,
                checkpoint,
            )
        };
        append(
            &mut self.output,
            &self.input[self.source_end..start],
            cap,
            &mut charge,
        )?;
        append(&mut self.output, replacement, cap, &mut charge)?;
        self.source_end = end;
        self.cursor += self.stride();
        Ok(())
    }
    pub fn finish(
        &mut self,
        available_growth: usize,
        checkpoint: &mut impl FnMut() -> Result<()>,
    ) -> Result<String> {
        if self.finished || self.current().is_some() {
            return Err("RegExp replacement plan is not complete".into());
        }
        let cap = self.output.capacity().saturating_add(available_growth);
        let mut charge = |amount| {
            regexp::charge_work(
                &mut self.remaining,
                &mut self.until_check,
                amount,
                checkpoint,
            )
        };
        append(
            &mut self.output,
            &self.input[self.source_end..],
            cap,
            &mut charge,
        )?;
        self.finished = true;
        self.input = String::new();
        self.ranges = Vec::new();
        Ok(std::mem::take(&mut self.output))
    }
}

pub(super) fn range_text<'a>(input: &'a str, range: Range) -> Option<&'a str> {
    (range != MISSING).then(|| &input[range[0] as usize..range[1] as usize])
}
fn room(bytes: usize, available: usize) -> Result<()> {
    if bytes > available {
        Err("managed value storage exceeds 4 MiB".into())
    } else {
        Ok(())
    }
}
fn grow<T>(values: &mut Vec<T>, count: usize, available: usize) -> Result<()> {
    let needed = values
        .len()
        .checked_add(count)
        .ok_or("RegExp result size overflow")?;
    if needed > values.capacity() {
        let target = needed.next_power_of_two();
        room(target.saturating_mul(std::mem::size_of::<T>()), available)?;
        values
            .try_reserve_exact(target - values.len())
            .map_err(|_| "RegExp allocation failed")?;
    }
    Ok(())
}
fn append(
    output: &mut String,
    text: &str,
    available: usize,
    charge: &mut impl FnMut(usize) -> Result<()>,
) -> Result<()> {
    let needed = output
        .len()
        .checked_add(text.len())
        .ok_or("RegExp result size overflow")?;
    if needed > MAX_STRING_BYTES {
        return Err("produced string exceeds 65536 bytes".into());
    }
    if needed > output.capacity() {
        let target = needed.next_power_of_two().min(MAX_STRING_BYTES);
        room(target, available)?;
        output
            .try_reserve_exact(target - output.len())
            .map_err(|_| "RegExp allocation failed")?;
    }
    // Copy at bounded checkpoints; do not split UTF-8 scalar values.
    let mut start = 0;
    while start < text.len() {
        let mut end = (start + 256).min(text.len());
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        charge(end - start)?;
        output.push_str(&text[start..end]);
        start = end;
    }
    Ok(())
}

struct Resolved {
    ranges: [Range; 9],
    offset: usize,
}
struct Mapper {
    unit: usize,
    byte: usize,
    ascii: bool,
}
impl Mapper {
    fn new(input: &str) -> Self {
        Self {
            unit: 0,
            byte: 0,
            ascii: input.is_ascii(),
        }
    }
    fn point(
        &mut self,
        input: &str,
        unit: usize,
        charge: &mut impl FnMut(usize) -> Result<()>,
    ) -> Result<u32> {
        if self.ascii {
            return Ok(unit as u32);
        }
        if unit < self.unit {
            return Err("RegExp match range moved backwards".into());
        }
        while self.unit < unit {
            let ch = input[self.byte..]
                .chars()
                .next()
                .ok_or("RegExp range exceeds input")?;
            charge(1)?;
            self.unit += ch.len_utf16();
            self.byte += ch.len_utf8();
        }
        if self.unit != unit {
            return Err("RegExp result splits a UTF-16 surrogate pair".into());
        }
        Ok(self.byte as u32)
    }
    fn resolve(
        &mut self,
        input: &str,
        found: &Match,
        charge: &mut impl FnMut(usize) -> Result<()>,
    ) -> Result<Resolved> {
        let mut ranges = [MISSING; 9];
        let mut points = [(0usize, 0usize); 18];
        let mut count = 0;
        for (index, range) in std::iter::once(Some((found.start, found.end)))
            .chain(found.captures.iter().copied())
            .enumerate()
        {
            if let Some((start, end)) = range {
                points[count] = (start, index * 2);
                points[count + 1] = (end, index * 2 + 1);
                count += 2;
            }
        }
        super::key_order::sort(&mut points[..count], |a, b| a < b);
        for &(unit, slot) in &points[..count] {
            ranges[slot / 2][slot % 2] = self.point(input, unit, charge)?;
        }
        Ok(Resolved {
            ranges,
            offset: found.start,
        })
    }
}

pub(super) fn global_matches(
    program: &Program,
    input: &str,
    available: usize,
    checkpoint: &mut impl FnMut() -> Result<()>,
) -> Result<RangeResult> {
    let scratch = program.scratch_bytes(input, false);
    room(scratch, available)?;
    let mut session = program.session(input, false, checkpoint)?;
    let mut ranges = Vec::new();
    let mut mapper = Mapper::new(input);
    let mut cursor = 0;
    while let Some(found) = session.find(cursor, program.flags & STICKY != 0, checkpoint)? {
        if ranges.len() == MAX_ITEMS {
            return Err("RegExp match result exceeds 65536 elements".into());
        }
        grow(&mut ranges, 1, available - scratch)?;
        let range = if found.start == found.end {
            [0, 0]
        } else {
            mapper
                .resolve(input, &found, &mut |n| session.charge(n, checkpoint))?
                .ranges[0]
        };
        ranges.push(range);
        cursor = found.end + usize::from(found.start == found.end);
    }
    Ok(RangeResult {
        ranges,
        remaining: session.remaining_work(),
    })
}

pub(super) fn split(
    program: &Program,
    input: &str,
    limit: usize,
    available: usize,
    checkpoint: &mut impl FnMut() -> Result<()>,
) -> Result<RangeResult> {
    let mut output = Vec::new();
    if limit == 0 {
        return Ok(RangeResult {
            ranges: output,
            remaining: regexp::MAX_TRANSITIONS,
        });
    }
    let scratch = program.scratch_bytes(input, true);
    room(scratch, available)?;
    let mut session = program.session(input, true, checkpoint)?;
    if session.len() == 0 {
        if session.find(0, true, checkpoint)?.is_none() {
            grow(&mut output, 1, available - scratch)?;
            output.push([0, 0]);
        }
        return Ok(RangeResult {
            ranges: output,
            remaining: session.remaining_work(),
        });
    }
    let mut mapper = Mapper::new(input);
    let mut previous_unit = 0;
    let mut previous_byte = 0;
    let mut cursor = 0;
    while cursor < session.len() {
        // One ordered unanchored search is equivalent to failed sticky attempts
        // at each preceding position, without repeatedly allocating/restarting.
        let Some(found) = session.find(cursor, false, checkpoint)? else {
            break;
        };
        if found.start == session.len() {
            break;
        }
        if found.end == previous_unit {
            cursor = found.start + 1;
            continue;
        }
        let resolved = mapper.resolve(input, &found, &mut |n| session.charge(n, checkpoint))?;
        let mut push = |range| -> Result<bool> {
            if output.len() == MAX_ITEMS {
                return Err("RegExp split result exceeds 65536 elements".into());
            }
            grow(&mut output, 1, available - scratch)?;
            output.push(range);
            Ok(output.len() == limit)
        };
        if push([previous_byte, resolved.ranges[0][0]])? {
            return Ok(RangeResult {
                ranges: output,
                remaining: session.remaining_work(),
            });
        }
        previous_unit = found.end;
        previous_byte = resolved.ranges[0][1];
        for range in resolved
            .ranges
            .iter()
            .skip(1)
            .take(program.captures as usize)
        {
            if push(*range)? {
                return Ok(RangeResult {
                    ranges: output,
                    remaining: session.remaining_work(),
                });
            }
        }
        cursor = previous_unit;
    }
    if output.len() == MAX_ITEMS {
        return Err("RegExp split result exceeds 65536 elements".into());
    }
    grow(&mut output, 1, available - scratch)?;
    output.push([previous_byte, input.len() as u32]);
    Ok(RangeResult {
        ranges: output,
        remaining: session.remaining_work(),
    })
}

pub(super) fn replacement(
    program: &Program,
    input: &str,
    start: usize,
    replacement: Option<&str>,
    available: usize,
    checkpoint: &mut impl FnMut() -> Result<()>,
) -> Result<(String, Option<ReplacePlan>, Option<usize>)> {
    let captures =
        replacement.is_none() || replacement.is_some_and(|text| text.as_bytes().contains(&b'$'));
    let scratch = program.scratch_bytes(input, captures);
    room(scratch, available)?;
    let global = program.flags & GLOBAL != 0;
    let sticky = program.flags & STICKY != 0;
    let stateful = global || sticky;
    let mut session = program.session(input, captures, checkpoint)?;
    let mut cursor = if global {
        0
    } else if sticky {
        start
    } else {
        0
    };
    let mut last_index = None;
    let mut source_end = 0;
    let mut output = String::new();
    let mut ranges = Vec::new();
    let mut mapper = Mapper::new(input);
    let retained = if replacement.is_none() {
        input.len() + std::mem::size_of::<ReplacePlan>()
    } else {
        0
    };
    room(scratch + retained, available)?;
    let available = available - scratch - retained;
    loop {
        let Some(found) = session.find(cursor, sticky, checkpoint)? else {
            if stateful {
                last_index = Some(0);
            }
            break;
        };
        if stateful {
            last_index = Some(found.end);
        }
        let resolved = mapper.resolve(input, &found, &mut |n| session.charge(n, checkpoint))?;
        if let Some(template) = replacement {
            let mut charge = |n| session.charge(n, checkpoint);
            append(
                &mut output,
                &input[source_end..resolved.ranges[0][0] as usize],
                available,
                &mut charge,
            )?;
            substitute(
                &mut output,
                input,
                &resolved,
                program.captures as usize,
                template,
                available,
                &mut charge,
            )?;
            source_end = resolved.ranges[0][1] as usize;
        } else {
            let stride = 3 + 2 * program.captures as usize;
            if ranges.len() / stride == MAX_ITEMS {
                return Err("RegExp replacement exceeds 65536 matches".into());
            }
            grow(&mut ranges, stride, available)?;
            ranges.extend_from_slice(&[
                resolved.ranges[0][0],
                resolved.ranges[0][1],
                resolved.offset as u32,
            ]);
            for range in resolved
                .ranges
                .iter()
                .skip(1)
                .take(program.captures as usize)
            {
                ranges.extend_from_slice(range);
            }
        }
        if !global {
            break;
        }
        cursor = found.end + usize::from(found.start == found.end);
    }
    if replacement.is_some() {
        append(&mut output, &input[source_end..], available, &mut |n| {
            session.charge(n, checkpoint)
        })?;
        Ok((output, None, last_index))
    } else {
        Ok((
            String::new(),
            Some(ReplacePlan {
                input: input.into(),
                ranges,
                captures: program.captures as usize,
                cursor: 0,
                source_end: 0,
                output,
                remaining: session.remaining_work(),
                until_check: 1,
                finished: false,
            }),
            last_index,
        ))
    }
}

fn substitute(
    output: &mut String,
    input: &str,
    found: &Resolved,
    captures: usize,
    template: &str,
    available: usize,
    charge: &mut impl FnMut(usize) -> Result<()>,
) -> Result<()> {
    let bytes = template.as_bytes();
    let mut cursor = 0;
    while cursor < bytes.len() {
        let Some(delta) = template[cursor..].find('$') else {
            return append(output, &template[cursor..], available, charge);
        };
        let dollar = cursor + delta;
        append(output, &template[cursor..dollar], available, charge)?;
        charge(1)?;
        let Some(&next) = bytes.get(dollar + 1) else {
            return append(output, "$", available, charge);
        };
        let mut consumed = 2;
        let text = match next {
            b'$' => "$",
            b'&' => range_text(input, found.ranges[0]).unwrap(),
            b'`' => &input[..found.ranges[0][0] as usize],
            b'\'' => &input[found.ranges[0][1] as usize..],
            b'0'..=b'9' => {
                let first = (next - b'0') as usize;
                let mut index = first;
                if let Some(&second @ b'0'..=b'9') = bytes.get(dollar + 2) {
                    let both = first * 10 + (second - b'0') as usize;
                    if both <= captures {
                        index = both;
                        consumed = 3;
                    }
                }
                if index > 0 && index <= captures {
                    range_text(input, found.ranges[index]).unwrap_or("")
                } else {
                    consumed = 1;
                    "$"
                }
            }
            _ => {
                consumed = 1;
                "$"
            }
        };
        append(output, text, available, charge)?;
        cursor = dollar + consumed;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn empty() -> Program {
        let mut bytes = b"RXP1".to_vec();
        bytes.extend_from_slice(&[GLOBAL, 0, 0, 0, 1, 0, 0, 0, 0, 0]);
        bytes.extend_from_slice(&[0; 8]);
        Program::decode(&bytes).unwrap()
    }
    #[test]
    fn native_replacement_plan_reuses_compact_ranges_and_finishes_once() {
        let (_, plan, index) =
            replacement(&empty(), "ab", 99, None, 1024 * 1024, &mut || Ok(())).unwrap();
        assert_eq!(index, Some(0));
        let mut plan = plan.unwrap();
        assert_eq!(plan.ranges, [0, 0, 0, 1, 1, 1, 2, 2, 2]);
        assert!(plan.finish(1024, &mut || Ok(())).is_err());
        for _ in 0..3 {
            plan.append("#", 1024, &mut || Ok(())).unwrap();
        }
        assert_eq!(plan.finish(1024, &mut || Ok(())).unwrap(), "#a#b#");
        assert!(plan.input.is_empty());
        assert!(plan.ranges.is_empty());
        assert!(plan.append("x", 1024, &mut || Ok(())).is_err());
        assert!(plan.finish(1024, &mut || Ok(())).is_err());
    }
    #[test]
    fn global_session_preserves_remaining_work_between_matches() {
        let program = empty();
        let mut session = program.session("abc", false, &mut || Ok(())).unwrap();
        let before = session.remaining_work();
        session.find(0, false, &mut || Ok(())).unwrap();
        let first = session.remaining_work();
        session.find(1, false, &mut || Ok(())).unwrap();
        assert!(first < before);
        assert!(session.remaining_work() < first);
        assert!(session
            .charge(regexp::MAX_TRANSITIONS, &mut || Ok(()))
            .unwrap_err()
            .contains("work limit"));
    }
    #[test]
    fn output_capacity_and_total_work_are_bounded_before_growth() {
        let mut output = String::new();
        assert!(append(&mut output, "abcd", 3, &mut |_| Ok(()))
            .unwrap_err()
            .contains("4 MiB"));
        assert_eq!(output.capacity(), 0);
        assert!(append(
            &mut output,
            &"x".repeat(MAX_STRING_BYTES + 1),
            usize::MAX,
            &mut |_| Ok(())
        )
        .unwrap_err()
        .contains("65536"));
        assert_eq!(output.capacity(), 0);
        let (_, plan, _) =
            replacement(&empty(), "a", 0, None, 1024 * 1024, &mut || Ok(())).unwrap();
        let mut plan = plan.unwrap();
        plan.remaining = 2;
        assert!(plan
            .append("abcd", 1024, &mut || Ok(()))
            .unwrap_err()
            .contains("work limit"));
    }
    #[test]
    fn output_copy_observes_cancellation_checkpoints() {
        let mut calls = 0;
        let error = replacement(
            &empty(),
            "a",
            0,
            Some(&"x".repeat(8192)),
            1024 * 1024,
            &mut || {
                calls += 1;
                if calls == 12 {
                    Err("cancelled".into())
                } else {
                    Ok(())
                }
            },
        )
        .unwrap_err();
        assert_eq!(error, "cancelled");
        assert_eq!(calls, 12);
    }
    #[test]
    fn empty_global_match_does_not_materialize_a_surrogate_half() {
        let matches = global_matches(&empty(), "\u{1f600}", 1024 * 1024, &mut || Ok(())).unwrap();
        assert_eq!(matches.ranges, [[0, 0]; 3]);
        assert!(
            split(&empty(), "\u{1f600}", usize::MAX, 1024 * 1024, &mut || Ok(
                ()
            ))
            .is_err()
        );
    }
}
