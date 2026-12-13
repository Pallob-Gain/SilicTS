// SilicTS precompiled regular-expression matcher. Project license not selected.
// Source parsing and case folding are build-only. This module validates and
// executes bounded ordered Thompson programs over UTF-16 code units.
use super::{Result, Value};
use std::borrow::Cow;
use std::rc::Rc;

type Ranges = Cow<'static, [(u16, u16)]>;

pub(super) const GLOBAL: u8 = 1;
pub(super) const IGNORE_CASE: u8 = 2;
pub(super) const MULTILINE: u8 = 4;
pub(super) const DOT_ALL: u8 = 8;
pub(super) const STICKY: u8 = 16;
const MAX_STATES: usize = 256;
const MAX_CAPTURES: usize = 8;
const MAX_RANGES: usize = 4096;
const MAX_SOURCE: usize = 4096;
const MAX_INPUT: usize = 65536;
pub(super) const MAX_TRANSITIONS: usize = 4_000_000;
const CHECK_INTERVAL: usize = 256;
const UNSET: usize = usize::MAX;
const FULL_SLOTS: usize = (MAX_CAPTURES + 1) * 2;

#[derive(Debug, Clone, Copy)]
pub struct Instruction {
    op: u8,
    a: u16,
    b: u16,
    c: u16,
}
#[derive(Debug)]
pub(super) struct Program {
    pub source: Cow<'static, str>,
    pub flags: u8,
    pub captures: u8,
    start: u16,
    instructions: Cow<'static, [Instruction]>,
    classes: Cow<'static, [Ranges]>,
}
/// Only the immutable matcher is shared. Each literal evaluation creates
/// its own Instance with a mutable lastIndex.
#[derive(Debug, Clone)]
pub(super) enum ProgramRef {
    Local(Rc<Program>),
    Fixed(&'static Program),
}
impl std::ops::Deref for ProgramRef {
    type Target = Program;
    fn deref(&self) -> &Program {
        match self {
            Self::Local(program) => program,
            Self::Fixed(program) => program,
        }
    }
}
impl ProgramRef {
    pub(super) fn local(program: Program) -> Self {
        Self::Local(Rc::new(program))
    }
}

impl Instruction {
    pub const fn new(op: u8, a: u16, b: u16, c: u16) -> Self {
        Self { op, a, b, c }
    }
}

/// The host verifies all targets, disjoint ranges, capture indices and
/// size bounds. Only the trusted fixed loader can install this descriptor.
#[derive(Debug)]
pub struct FixedRegExp(pub(crate) Program);
impl FixedRegExp {
    pub const fn new(
        source: &'static str, flags: u8, captures: u8, start: u16,
        instructions: &'static [Instruction], classes: &'static [Ranges],
    ) -> Self {
        Self(Program {
            source: Cow::Borrowed(source), flags, captures, start,
            instructions: Cow::Borrowed(instructions), classes: Cow::Borrowed(classes),
        })
    }

    #[cfg(not(target_os = "espidf"))]
    pub fn leak_for_probe(constants: &[crate::aot::Constant]) -> Result<&'static [Self]> {
        let rows: Result<Vec<_>> = constants.iter().filter_map(|c| match c {
            crate::aot::Constant::RegExp(bytes) => Some(Program::decode(bytes).map(Self)),
            _ => None,
        }).collect();
        Ok(Box::leak(rows?.into_boxed_slice()))
    }

    // Keep the binary format private to the checked decoder. The emitter
    // only sees the validated scalar operands and character intervals.
    #[cfg(not(target_os = "espidf"))]
    pub fn describe(bytes: &[u8]) -> Result<PatternTables> {
        let p = Program::decode(bytes)?;
        Ok(PatternTables {
            source: p.source.into_owned(), flags: p.flags, captures: p.captures, start: p.start,
            instructions: p.instructions.iter().map(|i| (i.op, i.a, i.b, i.c)).collect(),
            classes: p.classes.into_owned().into_iter().map(Cow::into_owned).collect(),
        })
    }
}

#[cfg(not(target_os = "espidf"))]
pub struct PatternTables {
    pub source: String,
    pub flags: u8,
    pub captures: u8,
    pub start: u16,
    pub instructions: Vec<(u8, u16, u16, u16)>,
    pub classes: Vec<Vec<(u16, u16)>>,
}
#[derive(Debug)]
pub(super) struct Instance {
    pub program: ProgramRef,
    pub last_index: Value,
}
impl Instance {
    pub fn new(program: ProgramRef) -> Self {
        Self {
            program,
            last_index: Value::Number(0.0),
        }
    }
    pub fn storage_bytes(&self) -> usize {
        std::mem::size_of::<Self>() + self.last_index.string_bytes() + self.program.storage_bytes()
    }
    pub fn display(&self) -> String {
        format!("/{}/{}", self.program.source, self.program.flags_string())
    }
}
#[derive(Debug, PartialEq, Eq)]
pub(super) struct Match {
    pub start: usize,
    pub end: usize,
    /// Capturing groups 1..N; the full match is represented by start/end.
    pub captures: Vec<Option<(usize, usize)>>,
}

struct Reader<'a> {
    bytes: &'a [u8],
    position: usize,
}
impl<'a> Reader<'a> {
    fn bytes(&mut self, count: usize) -> Result<&'a [u8]> {
        let end = self
            .position
            .checked_add(count)
            .ok_or("RegExp program length overflow")?;
        let result = self
            .bytes
            .get(self.position..end)
            .ok_or("truncated RegExp program")?;
        self.position = end;
        Ok(result)
    }
    fn u8(&mut self) -> Result<u8> {
        Ok(self.bytes(1)?[0])
    }
    fn u16(&mut self) -> Result<u16> {
        let bytes = self.bytes(2)?;
        Ok(u16::from_le_bytes([bytes[0], bytes[1]]))
    }
}
impl Program {
    pub fn decode(bytes: &[u8]) -> Result<Self> {
        if bytes.len() > 32768 {
            return Err("RegExp program exceeds 32768 bytes".into());
        }
        let mut reader = Reader { bytes, position: 0 };
        if reader.bytes(4)? != b"RXP1" {
            return Err("invalid RegExp program header".into());
        }
        let flags = reader.u8()?;
        let captures = reader.u8()?;
        let start = reader.u16()?;
        let count = reader.u16()? as usize;
        let class_count = reader.u16()? as usize;
        let source_length = reader.u16()? as usize;
        if flags & !31 != 0
            || captures as usize > MAX_CAPTURES
            || count == 0
            || count > MAX_STATES
            || start as usize >= count
            || class_count > MAX_STATES
            || source_length > MAX_SOURCE
        {
            return Err("RegExp program metadata exceeds supported bounds".into());
        }
        let source = std::str::from_utf8(reader.bytes(source_length)?)
            .map_err(|_| "RegExp source is not valid UTF-8")?
            .to_owned();
        let mut instructions = Vec::with_capacity(count);
        for _ in 0..count {
            let op = reader.u8()?;
            if reader.u8()? != 0 {
                return Err("invalid RegExp instruction reserved byte".into());
            }
            let a = reader.u16()?;
            let b = reader.u16()?;
            let c = reader.u16()?;
            let target = |index: u16| (index as usize) < count;
            let valid = match op {
                0 => a == 0 && b == 0 && c == 0,
                1 => (a as usize) < class_count && target(b) && c == 0,
                2 => target(a) && target(b) && c == 0,
                3 => a >= 2 && (a as usize) < (captures as usize + 1) * 2 && target(b) && c == 0,
                4 => {
                    a > 0 && b > 0 && a as usize + b as usize <= captures as usize + 1 && target(c)
                }
                5..=8 => target(a) && b == 0 && c == 0,
                _ => false,
            };
            if !valid {
                return Err("invalid RegExp instruction or target".into());
            }
            instructions.push(Instruction { op, a, b, c });
        }
        let mut classes = Vec::with_capacity(class_count);
        let mut total_ranges = 0usize;
        for _ in 0..class_count {
            let length = reader.u16()? as usize;
            total_ranges += length;
            if total_ranges > MAX_RANGES {
                return Err("RegExp character ranges exceed supported bounds".into());
            }
            let mut ranges = Vec::with_capacity(length);
            let mut previous = None;
            for _ in 0..length {
                let low = reader.u16()?;
                let high = reader.u16()?;
                if low > high || previous.is_some_and(|value| value >= low) {
                    return Err("RegExp character ranges must be sorted and disjoint".into());
                }
                previous = Some(high);
                ranges.push((low, high));
            }
            classes.push(Cow::Owned(ranges));
        }
        if reader.position != bytes.len() {
            return Err("trailing RegExp program bytes".into());
        }
        if !instructions.iter().any(|instruction| instruction.op == 0) {
            return Err("RegExp program has no accept state".into());
        }
        Ok(Self {
            source: Cow::Owned(source),
            flags,
            captures,
            start,
            instructions: Cow::Owned(instructions),
            classes: Cow::Owned(classes),
        })
    }
    // Preserve the worker template's wire charge for linked matchers.
    pub(super) fn encoded_len(&self) -> usize {
        14 + self.source.len() + 8 * self.instructions.len()
            + self.classes.iter().map(|ranges| 2 + 4 * ranges.len()).sum::<usize>()
    }

    /// Canonical wire bytes for host-side identity/fingerprinting. This is not a
    /// pattern compiler and is unreferenced by MCU execution.
    pub fn encode(&self) -> Vec<u8> {
        let mut bytes = Vec::with_capacity(self.encoded_len());
        bytes.extend_from_slice(b"RXP1");
        bytes.push(self.flags);
        bytes.push(self.captures);
        for value in [
            self.start,
            self.instructions.len() as u16,
            self.classes.len() as u16,
            self.source.len() as u16,
        ] {
            bytes.extend_from_slice(&value.to_le_bytes());
        }
        bytes.extend_from_slice(self.source.as_bytes());
        for instruction in self.instructions.iter() {
            bytes.push(instruction.op);
            bytes.push(0);
            for value in [instruction.a, instruction.b, instruction.c] {
                bytes.extend_from_slice(&value.to_le_bytes());
            }
        }
        for ranges in self.classes.iter() {
            bytes.extend_from_slice(&(ranges.len() as u16).to_le_bytes());
            for (low, high) in ranges.iter() {
                bytes.extend_from_slice(&low.to_le_bytes());
                bytes.extend_from_slice(&high.to_le_bytes());
            }
        }
        bytes
    }
    pub fn flags_string(&self) -> String {
        [
            (GLOBAL, 'g'),
            (IGNORE_CASE, 'i'),
            (MULTILINE, 'm'),
            (DOT_ALL, 's'),
            (STICKY, 'y'),
        ]
        .into_iter()
        .filter_map(|(flag, letter)| (self.flags & flag != 0).then_some(letter))
        .collect()
    }
    pub const fn storage_bytes(&self) -> usize {
        let source = match &self.source { Cow::Borrowed(s) => s.len(), Cow::Owned(s) => s.len() };
        let ops = match &self.instructions { Cow::Borrowed(s) => s.len(), Cow::Owned(s) => s.len() };
        let rows = match &self.classes { Cow::Borrowed(s) => *s, Cow::Owned(s) => s.as_slice() };
        let mut total = std::mem::size_of::<Self>() + source
            + ops * std::mem::size_of::<Instruction>() + rows.len() * std::mem::size_of::<Ranges>();
        let mut i = 0;
        while i < rows.len() {
            let n = match &rows[i] { Cow::Borrowed(s) => s.len(), Cow::Owned(s) => s.len() };
            total += n * std::mem::size_of::<(u16, u16)>();
            i += 1;
        }
        total
    }
    /// Conservative temporary-memory charge, including the UTF-16 slow path and
    /// both priority lists plus the bounded epsilon stack. Charge before find.
    pub fn scratch_bytes(&self, input: &str, captures: bool) -> usize {
        let thread = if captures {
            std::mem::size_of::<Thread<FULL_SLOTS>>()
        } else {
            std::mem::size_of::<Thread<2>>()
        };
        self.instructions.len() * (3 * thread + std::mem::size_of::<bool>())
            + if input.is_ascii() { 0 } else { input.len() * 2 }
            + if captures {
                self.captures as usize * std::mem::size_of::<Option<(usize, usize)>>()
            } else {
                0
            }
    }
    pub fn find(
        &self,
        input: &str,
        start: usize,
        sticky: bool,
        captures: bool,
        mut checkpoint: impl FnMut() -> Result<()>,
    ) -> Result<Option<Match>> {
        let mut session = self.session(input, captures, &mut checkpoint)?;
        session.find(start, sticky, &mut checkpoint)
    }
    /// Prepare input/workspace once. All finds in this session share one work
    /// limit, so global string methods cannot reset their budget per match.
    pub fn session<'a>(
        &'a self,
        input: &'a str,
        captures: bool,
        checkpoint: &mut impl FnMut() -> Result<()>,
    ) -> Result<Session<'a>> {
        checkpoint()?;
        if input.len() > MAX_INPUT {
            return Err("RegExp input exceeds 65536 bytes".into());
        }
        let mut remaining = MAX_TRANSITIONS;
        let mut until_check = CHECK_INTERVAL;
        let input = if input.is_ascii() {
            Input::Ascii(input.as_bytes())
        } else {
            let mut units = Vec::with_capacity(input.len());
            let mut budget = Budget {
                remaining: &mut remaining,
                until_check: &mut until_check,
                checkpoint,
            };
            for unit in input.encode_utf16() {
                budget.step()?;
                units.push(unit);
            }
            Input::Wide(units)
        };
        let count = self.instructions.len();
        Ok(Session {
            program: self,
            input,
            remaining,
            until_check,
            workspace: if captures {
                Workspaces::Full(Workspace::new(count))
            } else {
                Workspaces::Search(Workspace::new(count))
            },
        })
    }
    fn run<const SLOTS: usize>(
        &self,
        input: &Input<'_>,
        start: usize,
        sticky: bool,
        budget: &mut Budget<'_, impl FnMut() -> Result<()>>,
        workspace: &mut Workspace<SLOTS>,
    ) -> Result<Option<Match>> {
        let Workspace {
            seeds,
            active,
            stack,
            seen,
        } = workspace;
        seeds.clear();
        active.clear();
        stack.clear();
        seeds.push(Thread::<SLOTS>::new(self.start as usize, start));
        let mut candidate = None;
        for position in start..=input.len() {
            active.clear();
            seen.fill(false);
            let mut matched_here = false;
            for seed in seeds.drain(..) {
                if let Some(found) =
                    self.expand(seed, input, position, active, stack, seen, budget)?
                {
                    candidate = Some(found);
                    matched_here = true;
                    break;
                }
            }
            // Seed unanchored search in priority order, after all paths whose
            // start is earlier. Once a candidate exists only higher-priority
            // paths remain; a later start must not replace it.
            if !matched_here && candidate.is_none() && !sticky && position > start {
                if let Some(found) = self.expand(
                    Thread::new(self.start as usize, position),
                    input,
                    position,
                    active,
                    stack,
                    seen,
                    budget,
                )? {
                    candidate = Some(found);
                }
            }
            if active.is_empty() && (candidate.is_some() || sticky) {
                break;
            }
            if position == input.len() {
                break;
            }
            let unit = input.get(position).unwrap();
            for mut thread in active.drain(..) {
                budget.step()?;
                let instruction = self.instructions[thread.pc];
                let ranges = &self.classes[instruction.a as usize];
                let index = ranges.partition_point(|(_, high)| *high < unit);
                if ranges.get(index).is_some_and(|(low, _)| *low <= unit) {
                    thread.pc = instruction.b as usize;
                    seeds.push(thread);
                }
            }
        }
        let Some(thread) = candidate else {
            return Ok(None);
        };
        let mut captures = Vec::new();
        if SLOTS > 2 {
            for group in 1..=self.captures as usize {
                let first = thread.positions[group * 2];
                let last = thread.positions[group * 2 + 1];
                if first != UNSET && last != UNSET {
                    if first > last || last > input.len() {
                        return Err("RegExp program produced invalid capture bounds".into());
                    }
                    captures.push(Some((first, last)));
                } else {
                    captures.push(None);
                }
            }
        }
        Ok(Some(Match {
            start: thread.positions[0],
            end: thread.positions[1],
            captures,
        }))
    }
    #[allow(clippy::too_many_arguments)]
    fn expand<const SLOTS: usize>(
        &self,
        seed: Thread<SLOTS>,
        input: &Input<'_>,
        position: usize,
        active: &mut Vec<Thread<SLOTS>>,
        stack: &mut Vec<Thread<SLOTS>>,
        seen: &mut [bool],
        budget: &mut Budget<'_, impl FnMut() -> Result<()>>,
    ) -> Result<Option<Thread<SLOTS>>> {
        stack.clear();
        stack.push(seed);
        while let Some(mut thread) = stack.pop() {
            loop {
                budget.step()?;
                if seen[thread.pc] {
                    break;
                }
                seen[thread.pc] = true;
                let instruction = self.instructions[thread.pc];
                match instruction.op {
                    0 => {
                        thread.positions[1] = position;
                        return Ok(Some(thread));
                    }
                    1 => {
                        active.push(thread);
                        break;
                    }
                    2 => {
                        let mut second = thread;
                        second.pc = instruction.b as usize;
                        if stack.len() >= self.instructions.len() {
                            return Err("RegExp epsilon stack exceeds program bound".into());
                        }
                        stack.push(second);
                        thread.pc = instruction.a as usize;
                    }
                    3 => {
                        if (instruction.a as usize) < SLOTS {
                            thread.positions[instruction.a as usize] = position;
                        }
                        thread.pc = instruction.b as usize;
                    }
                    4 => {
                        if SLOTS > 2 {
                            for group in instruction.a as usize
                                ..instruction.a as usize + instruction.b as usize
                            {
                                thread.positions[group * 2] = UNSET;
                                thread.positions[group * 2 + 1] = UNSET;
                            }
                        }
                        thread.pc = instruction.c as usize;
                    }
                    5 => {
                        if position != 0
                            && !(self.flags & MULTILINE != 0 && is_line(input.get(position - 1)))
                        {
                            break;
                        }
                        thread.pc = instruction.a as usize;
                    }
                    6 => {
                        if position != input.len()
                            && !(self.flags & MULTILINE != 0 && is_line(input.get(position)))
                        {
                            break;
                        }
                        thread.pc = instruction.a as usize;
                    }
                    7 | 8 => {
                        let boundary =
                            is_word(position.checked_sub(1).and_then(|index| input.get(index)))
                                != is_word(input.get(position));
                        if boundary != (instruction.op == 7) {
                            break;
                        }
                        thread.pc = instruction.a as usize;
                    }
                    _ => return Err("invalid RegExp state".into()),
                }
            }
        }
        Ok(None)
    }
}
pub(super) struct Session<'a> {
    program: &'a Program,
    input: Input<'a>,
    workspace: Workspaces,
    remaining: usize,
    until_check: usize,
}
impl Session<'_> {
    pub fn len(&self) -> usize {
        self.input.len()
    }
    pub fn remaining_work(&self) -> usize {
        self.remaining
    }
    pub fn charge(
        &mut self,
        amount: usize,
        checkpoint: &mut impl FnMut() -> Result<()>,
    ) -> Result<()> {
        charge_work(
            &mut self.remaining,
            &mut self.until_check,
            amount,
            checkpoint,
        )
    }
    pub fn find(
        &mut self,
        start: usize,
        sticky: bool,
        checkpoint: &mut impl FnMut() -> Result<()>,
    ) -> Result<Option<Match>> {
        checkpoint()?;
        // A failed out-of-range attempt still consumes work (empty global matches).
        self.charge(1, checkpoint)?;
        if start > self.input.len() {
            return Ok(None);
        }
        let mut budget = Budget {
            remaining: &mut self.remaining,
            until_check: &mut self.until_check,
            checkpoint,
        };
        let result = match &mut self.workspace {
            Workspaces::Search(workspace) => {
                self.program
                    .run(&self.input, start, sticky, &mut budget, workspace)
            }
            Workspaces::Full(workspace) => {
                self.program
                    .run(&self.input, start, sticky, &mut budget, workspace)
            }
        };
        checkpoint()?;
        result
    }
}
pub(super) fn charge_work(
    remaining: &mut usize,
    until_check: &mut usize,
    mut amount: usize,
    checkpoint: &mut impl FnMut() -> Result<()>,
) -> Result<()> {
    while amount > 0 {
        let step = amount.min(*until_check).min(*remaining);
        if step == 0 {
            return Err("RegExp matching work limit exceeded".into());
        }
        *remaining -= step;
        *until_check -= step;
        amount -= step;
        if *until_check == 0 {
            checkpoint()?;
            *until_check = CHECK_INTERVAL;
        }
    }
    Ok(())
}
struct Workspace<const SLOTS: usize> {
    seeds: Vec<Thread<SLOTS>>,
    active: Vec<Thread<SLOTS>>,
    stack: Vec<Thread<SLOTS>>,
    seen: Vec<bool>,
}
impl<const SLOTS: usize> Workspace<SLOTS> {
    fn new(count: usize) -> Self {
        Self {
            seeds: Vec::with_capacity(count),
            active: Vec::with_capacity(count),
            stack: Vec::with_capacity(count),
            seen: vec![false; count],
        }
    }
}
enum Workspaces {
    Search(Workspace<2>),
    Full(Workspace<FULL_SLOTS>),
}
#[derive(Clone, Copy)]
struct Thread<const SLOTS: usize> {
    pc: usize,
    positions: [usize; SLOTS],
}
impl<const SLOTS: usize> Thread<SLOTS> {
    fn new(pc: usize, start: usize) -> Self {
        let mut positions = [UNSET; SLOTS];
        positions[0] = start;
        Self { pc, positions }
    }
}
enum Input<'a> {
    Ascii(&'a [u8]),
    Wide(Vec<u16>),
}
impl Input<'_> {
    fn len(&self) -> usize {
        match self {
            Self::Ascii(bytes) => bytes.len(),
            Self::Wide(units) => units.len(),
        }
    }
    fn get(&self, index: usize) -> Option<u16> {
        match self {
            Self::Ascii(bytes) => bytes.get(index).copied().map(u16::from),
            Self::Wide(units) => units.get(index).copied(),
        }
    }
}
fn is_line(unit: Option<u16>) -> bool {
    matches!(unit, Some(10 | 13 | 0x2028 | 0x2029))
}
fn is_word(unit: Option<u16>) -> bool {
    matches!(unit, Some(48..=57 | 65..=90 | 95 | 97..=122))
}
struct Budget<'a, F: FnMut() -> Result<()>> {
    remaining: &'a mut usize,
    until_check: &'a mut usize,
    checkpoint: &'a mut F,
}
impl<F: FnMut() -> Result<()>> Budget<'_, F> {
    fn step(&mut self) -> Result<()> {
        if *self.remaining == 0 {
            return Err("RegExp matching work limit exceeded".into());
        }
        *self.remaining -= 1;
        *self.until_check -= 1;
        if *self.until_check == 0 {
            (self.checkpoint)()?;
            *self.until_check = CHECK_INTERVAL;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn literal() -> Program {
        Program {
            source: "ab".into(),
            flags: 0,
            captures: 0,
            start: 2,
            instructions: vec![
                Instruction {
                    op: 0,
                    a: 0,
                    b: 0,
                    c: 0,
                },
                Instruction {
                    op: 1,
                    a: 1,
                    b: 0,
                    c: 0,
                },
                Instruction {
                    op: 1,
                    a: 0,
                    b: 1,
                    c: 0,
                },
            ].into(),
            classes: vec![vec![(97, 97)].into(), vec![(98, 98)].into()].into(),
        }
    }
    #[test]
    fn ordered_match_utf16_offsets_and_sticky() {
        let program = literal();
        assert_eq!(
            program.find("xxab", 0, false, false, || Ok(())).unwrap(),
            Some(Match {
                start: 2,
                end: 4,
                captures: vec![]
            })
        );
        assert_eq!(
            program.find("xxab", 0, true, false, || Ok(())).unwrap(),
            None
        );
        assert_eq!(
            program
                .find("\u{1f600}ab", 0, false, false, || Ok(()))
                .unwrap(),
            Some(Match {
                start: 2,
                end: 4,
                captures: vec![]
            })
        );
        assert_eq!(
            program.find("xxab", 2, true, false, || Ok(())).unwrap(),
            Some(Match {
                start: 2,
                end: 4,
                captures: vec![]
            })
        );
    }
    #[test]
    fn portable_program_roundtrip_and_reject_bad_targets() {
        let program = literal();
        let bytes = program.encode();
        assert_eq!(Program::decode(&bytes).unwrap().encode(), bytes);
        let mut bad = bytes.clone();
        bad[6] = 255;
        assert!(Program::decode(&bad).is_err());
        let mut bad = bytes.clone();
        bad.push(0);
        assert!(Program::decode(&bad).is_err());
        let mut bad = bytes.clone();
        bad[4] = 128;
        assert!(Program::decode(&bad).is_err());
        for length in 0..bytes.len() {
            assert!(Program::decode(&bytes[..length]).is_err());
        }
    }
    #[test]
    fn matching_observes_cancellation_within_bounded_work() {
        let mut calls = 0;
        let error = literal()
            .find(&"x".repeat(4096), 0, false, false, || {
                calls += 1;
                if calls == 2 {
                    Err("cancelled".into())
                } else {
                    Ok(())
                }
            })
            .unwrap_err();
        assert_eq!(error, "cancelled");
        assert_eq!(calls, 2);
    }
    #[test]
    fn untrusted_program_cannot_return_reversed_capture_ranges() {
        let program = Program {
            source: "(a)".into(),
            flags: 0,
            captures: 1,
            start: 3,
            instructions: vec![
                Instruction {
                    op: 0,
                    a: 0,
                    b: 0,
                    c: 0,
                },
                Instruction {
                    op: 3,
                    a: 2,
                    b: 0,
                    c: 0,
                },
                Instruction {
                    op: 1,
                    a: 0,
                    b: 1,
                    c: 0,
                },
                Instruction {
                    op: 3,
                    a: 3,
                    b: 2,
                    c: 0,
                },
            ].into(),
            classes: vec![vec![(97, 97)].into()].into(),
        };
        let program = Program::decode(&program.encode()).unwrap();
        assert!(program
            .find("a", 0, false, true, || Ok(()))
            .unwrap_err()
            .contains("capture bounds"));
    }
    #[test]
    fn epsilon_cycles_are_bounded_even_for_untrusted_programs() {
        let mut program = literal();
        program.start = 3;
        program.instructions.to_mut().push(Instruction {
            op: 2,
            a: 3,
            b: 2,
            c: 0,
        });
        let program = Program::decode(&program.encode()).unwrap();
        assert!(program
            .find("ab", 0, false, false, || Ok(()))
            .unwrap()
            .is_some());
    }
}
