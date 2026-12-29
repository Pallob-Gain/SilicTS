// SilicTS integer loop emission (stage NG1). Project license not selected.
//! Integer versions of counted loop nests in fast native bodies (decision
//! D1; `intloop` finds them, this module lowers them).
//!
//! `scalar::emit` writes a fast body exactly as before and records where
//! each native group and each pure instruction's text starts (`Layout`).
//! For every nest that `intloop::analyze` versions, the integer copy is
//! derived from that text:
//!
//! - the same blocks in the same order: charges, conditional checkpoints,
//!   position stores, polls, helper calls, traps and error exits are copied
//!   unchanged, so instruction counts, check sites, trap PCs and pending
//!   charges are those of the binary64 blocks;
//! - every kept Number register lives in an `i32`/`i64` shadow local. The
//!   pure instructions of `Version::ops` become integer instructions. Any
//!   other native read of a kept register converts its shadow with an exact
//!   `sitofp`, and an element read stores its result with an exact integer
//!   conversion;
//! - each exit edge converts the kept registers live at its target back
//!   into their binary64 locals before it reaches the original block.
//!
//! A `Static` nest is rewritten in place: no guard and no binary64 copy. A
//! `Guarded` nest gets a preheader that evaluates the analysis guard once
//! per nest entry, in checked `i64` arithmetic over the entry values, and
//! enters either the integer copy or the untouched binary64 blocks. Nothing
//! transfers between the two afterwards. The preheader makes no charge and
//! no position store; its only call is the read-only byte window query of a
//! `Leaf::Window`. Every entry edge of the nest is redirected to it.
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fmt::Write as _;

use crate::intloop::{
    analyze, analyze_with, Class, CompareMode, Cond, Guard, Input, IntOp, Leaf, Node, Options, Outcome, Reason,
    Rep, Source, Version, Width, BYTE_VIEWS,
};
use crate::ir::Operation;

/// One share of the IR text that the integer copies of guarded nests can add
/// to a function. Later guarded nests keep only their binary64 lowering.
pub(crate) const MAX_FUNCTION_COPY_BYTES: usize = 24 * 1024;

/// Text offsets that `scalar::emit` records while it writes one body.
#[derive(Default)]
pub(crate) struct Layout {
    /// (first pc, offset of its first block, offset of its `pc_N:` label)
    /// of every native group. A group's first block may be the failed-read
    /// block (`read_trap_N`) that its predecessor branches to.
    groups: Vec<(usize, usize, usize)>,
    /// Offset after the last group, before the shared exit blocks.
    end: usize,
    /// Text of one pure instruction inside its group, by pc.
    instructions: HashMap<usize, (usize, usize)>,
}

impl Layout {
    pub(crate) fn group(&mut self, start: usize, begin: usize, label: usize) {
        self.groups.push((start, begin, label));
    }

    pub(crate) fn finish(&mut self, offset: usize) {
        self.end = offset;
    }

    pub(crate) fn instruction(&mut self, pc: usize, start: usize, end: usize) {
        self.instructions.insert(pc, (start, end));
    }
}

/// Integer loop versions for the fast body of one function. `scalar::emit`
/// applies them to a verified single body and leaves the outcomes of its
/// last call here for the coverage report.
pub(crate) struct Request<'a> {
    pub(crate) options: Options,
    /// Per function id: a verified scalar kernel (`intloop::Input::kernels`).
    pub(crate) kernels: &'a [bool],
    /// Also analyze bodies that cannot be versioned, for the report.
    pub(crate) record: bool,
    pub(crate) outcomes: Vec<Outcome>,
}

impl<'a> Request<'a> {
    pub(crate) fn new(options: Options, kernels: &'a [bool], record: bool) -> Self {
        Self {
            options,
            kernels,
            record,
            outcomes: Vec::new(),
        }
    }
}

fn bits(width: Width) -> u32 {
    match width {
        Width::I32 => 32,
        Width::I64 => 64,
    }
}

fn identifier(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'$' | b'-')
}

/// Split one line into its code and its `;` comment (with the newline).
fn split_comment(line: &str) -> (&str, &str) {
    match line.find(';') {
        Some(at) => (&line[..at], &line[at..]),
        None => (line, ""),
    }
}

/// Column-zero label definition of a line.
fn label(code: &str) -> Option<&str> {
    let bytes = code.as_bytes();
    let length = bytes.iter().take_while(|&&b| identifier(b)).count();
    (length > 0 && bytes.get(length) == Some(&b':')).then(|| &code[..length])
}

/// Where a local name occurs.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Role {
    /// `name:` at column zero, or `%name = ...`.
    Definition,
    /// Any other `%name`.
    Use,
}

/// Rewrite local names: `%name` operands and `name:` label definitions.
/// Comments are copied unchanged.
fn scan(text: &str, mut rename: impl FnMut(&str, Role) -> Option<String>) -> String {
    let mut out = String::with_capacity(text.len() + text.len() / 4);
    for line in text.split_inclusive('\n') {
        let (code, comment) = split_comment(line);
        let mut at = 0;
        if let Some(name) = label(code) {
            out.push_str(&rename(name, Role::Definition).unwrap_or_else(|| name.to_string()));
            at = name.len();
        }
        // `%name = ...` defines its first name.
        let mut first = code.trim_start().starts_with('%') && code.contains(" = ");
        let bytes = code.as_bytes();
        while at < bytes.len() {
            if bytes[at] == b'%' {
                let length = bytes[at + 1..]
                    .iter()
                    .take_while(|&&b| identifier(b))
                    .count();
                let name = &code[at + 1..at + 1 + length];
                let role = if std::mem::take(&mut first) {
                    Role::Definition
                } else {
                    Role::Use
                };
                out.push('%');
                out.push_str(&rename(name, role).unwrap_or_else(|| name.to_string()));
                at += 1 + length;
            } else {
                let next = code[at..].find('%').map_or(bytes.len(), |k| at + k);
                out.push_str(&code[at..next]);
                at = next;
            }
        }
        out.push_str(comment);
    }
    out
}

pub(crate) fn map_names(text: &str, mut rename: impl FnMut(&str) -> Option<String>) -> String {
    scan(text, |name, _| rename(name))
}

/// Local names (labels and SSA values) defined in the text.
pub(crate) fn definitions(text: &str) -> HashSet<String> {
    let mut names = HashSet::new();
    let _ = scan(text, |name, role| {
        if role == Role::Definition {
            names.insert(name.to_string());
        }
        None
    });
    names
}

/// How often each local name is used (not defined) in the text.
fn references(text: &str) -> HashMap<String, usize> {
    let mut uses = HashMap::new();
    let _ = scan(text, |name, role| {
        if role == Role::Use {
            *uses.entry(name.to_string()).or_insert(0) += 1;
        }
        None
    });
    uses
}

fn kept_register(name: &str, widths: &HashMap<usize, Width>) -> Option<usize> {
    let register = name.strip_prefix('r')?.parse::<usize>().ok()?;
    widths.contains_key(&register).then_some(register)
}

/// Exact integer of a binary64 literal written by the emitter.
fn literal(value: &str) -> Option<i64> {
    let bits = u64::from_str_radix(value.strip_prefix("0x")?, 16).ok()?;
    crate::intloop::integer_bits(bits)
}

/// Integer type width of `iN`.
fn integer_type(text: &str) -> Option<u32> {
    text.strip_prefix('i')?.parse().ok()
}

/// Convert an `iN` value to the shadow width, signed or unsigned.
fn resize(out: &mut String, name: &str, value: &str, from: u32, to: u32, signed: bool) -> String {
    use std::cmp::Ordering::*;
    let op = match from.cmp(&to) {
        Equal => return value.to_string(),
        Less if signed => "sext",
        Less => "zext",
        Greater => "trunc",
    };
    writeln!(out, "  %{name} = {op} i{from} {value} to i{to}").unwrap();
    format!("%{name}")
}

/// Rewrite every remaining native use of a kept register's binary64 local
/// to its integer shadow. Loads convert with `sitofp`; stores of an
/// integer-to-binary64 conversion take the integer directly, other stores
/// convert with `fptosi`. Both are exact for the values the analysis keeps.
fn rewrite_native(
    text: &str,
    header: usize,
    widths: &HashMap<usize, Width>,
) -> Result<String, Reason> {
    // Integer sources of binary64 values defined in this text.
    let mut converted: HashMap<String, (bool, u32, String)> = HashMap::new();
    for line in text.lines() {
        let (code, _) = split_comment(line);
        let Some(rest) = code.trim().strip_prefix('%') else {
            continue;
        };
        let Some((name, value)) = rest.split_once(" = ") else {
            continue;
        };
        let (signed, value) = if let Some(value) = value.strip_prefix("sitofp ") {
            (true, value)
        } else if let Some(value) = value.strip_prefix("uitofp ") {
            (false, value)
        } else {
            continue;
        };
        let Some((source, target)) = value.split_once(" to ") else {
            continue;
        };
        let Some((ty, operand)) = source.split_once(' ') else {
            continue;
        };
        if target.trim() == "double" {
            if let Some(from) = integer_type(ty) {
                converted.insert(name.to_string(), (signed, from, operand.trim().to_string()));
            }
        }
    }
    let shadow = |register: usize| format!("%ng1_s{header}_{register}");
    let mut out = String::with_capacity(text.len() + text.len() / 8);
    let mut temporaries = 0usize;
    let mut index_widths = HashMap::new();
    for line in text.split_inclusive('\n') {
        let (code, comment) = split_comment(line);
        // Change the call only when this same loop version loaded its
        // operand from an integer shadow. The ordinary Number path remains
        // valid for fractions, NaN and ranges that the entry guard refused.
        if let Some((_, suffix)) = code.split_once(", double %index_arg_") {
            if let Some((pc, _)) = suffix.split_once(',') {
                if let Some(&width) = index_widths.get(pc) {
                    let Some(name) = ["view_read", "dataview_get", "sequence_read"].into_iter()
                        .find(|name| code.contains(&format!("@uvm_aot_{name}_number(")))
                    else { return Err(Reason::EmitShape) };
                    let arg = format!("%index_arg_{pc}");
                    let wide = resize(&mut out, &format!("ng1_index_{pc}"), &format!("{arg}.iv"), width, 64, true);
                    out.push_str(&line.replace(&format!("@uvm_aot_{name}_number("), &format!("@uvm_aot_{name}("))
                        .replace(&format!(", double {arg},"), &format!(", i64 {wide},")));
                    continue;
                }
            }
        }
        let mut kept = None;
        let _ = map_names(code, |name| {
            if let Some(register) = kept_register(name, widths) {
                kept.get_or_insert(register);
            }
            None
        });
        let Some(register) = kept else {
            out.push_str(line);
            continue;
        };
        let width = widths[&register];
        let ty = format!("i{}", bits(width));
        let trimmed = code.trim();
        let local = format!("%r{register}");
        if let Some((name, source)) = trimmed
            .strip_prefix('%')
            .and_then(|rest| rest.split_once(" = load double, ptr "))
        {
            if let Some(pc) = name.strip_prefix("index_arg_") {
                index_widths.insert(pc.to_owned(), bits(width));
            }
            if source.split(',').next().map(str::trim) != Some(local.as_str()) {
                return Err(Reason::EmitShape);
            }
            writeln!(
                out,
                "  %{name}.iv = load {ty}, ptr {}\n  %{name} = sitofp {ty} %{name}.iv to double",
                shadow(register)
            )
            .unwrap();
            if !comment.is_empty() {
                write!(out, "  {comment}").unwrap();
            }
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("store double ") {
            let Some((value, target)) = rest.split_once(", ptr ") else {
                return Err(Reason::EmitShape);
            };
            if target.split(',').next().map(str::trim) != Some(local.as_str()) {
                return Err(Reason::EmitShape);
            }
            temporaries += 1;
            let stored = if let Some(exact) = literal(value) {
                let fits = match width {
                    Width::I32 => i32::try_from(exact).is_ok(),
                    Width::I64 => true,
                };
                if !fits {
                    return Err(Reason::EmitShape);
                }
                exact.to_string()
            } else if let Some((signed, from, operand)) =
                value.strip_prefix('%').and_then(|name| converted.get(name))
            {
                resize(
                    &mut out,
                    &format!("ng1_t{header}_{temporaries}"),
                    operand,
                    *from,
                    bits(width),
                    *signed,
                )
            } else if value.starts_with('%') {
                writeln!(
                    out,
                    "  %ng1_t{header}_{temporaries} = fptosi double {value} to {ty}"
                )
                .unwrap();
                format!("%ng1_t{header}_{temporaries}")
            } else {
                return Err(Reason::EmitShape);
            };
            writeln!(out, "  store {ty} {stored}, ptr {}", shadow(register)).unwrap();
            if !comment.is_empty() {
                write!(out, "  {comment}").unwrap();
            }
            continue;
        }
        return Err(Reason::EmitShape);
    }
    Ok(out)
}

/// Text range of every labelled block (the entry block is unnamed here).
fn blocks(body: &str) -> HashMap<String, (usize, usize)> {
    let mut map = HashMap::new();
    let mut current: Option<(String, usize)> = None;
    let mut offset = 0;
    for line in body.split_inclusive('\n') {
        if let Some(name) = label(split_comment(line).0) {
            if let Some((previous, start)) = current.take() {
                map.insert(previous, (start, offset));
            }
            current = Some((name.to_string(), offset));
        }
        offset += line.len();
    }
    if let Some((previous, start)) = current {
        map.insert(previous, (start, offset));
    }
    map
}

/// Whether a block outside the nest that the nest can reach (other than
/// through an exit edge, which writes the kept registers back) reads or
/// writes a kept register's binary64 local.
fn outside_uses_kept(
    body: &str,
    chunk: &str,
    exits: &BTreeMap<String, BTreeSet<usize>>,
    widths: &HashMap<usize, Width>,
) -> bool {
    let map = blocks(body);
    let inside = definitions(chunk);
    let mut queue: Vec<String> = references(chunk)
        .into_keys()
        .filter(|name| map.contains_key(name) && !inside.contains(name))
        .collect();
    let mut seen: HashSet<String> = queue.iter().cloned().collect();
    while let Some(name) = queue.pop() {
        if exits.contains_key(&name) {
            continue;
        }
        let (start, end) = map[&name];
        let text = &body[start..end];
        let mut touches = false;
        let _ = map_names(text, |used| {
            touches |= kept_register(used, widths).is_some();
            if map.contains_key(used) && !inside.contains(used) && seen.insert(used.to_string()) {
                queue.push(used.to_string());
            }
            None
        });
        if touches {
            return true;
        }
    }
    false
}

/// Drop definitions of pure values nothing uses any more (the binary64
/// conversions the rewrite bypassed).
fn drop_dead(text: String) -> String {
    let mut text = text;
    loop {
        let uses = references(&text);
        let mut changed = false;
        let mut out = String::with_capacity(text.len());
        for line in text.split_inclusive('\n') {
            let code = split_comment(line).0.trim();
            let dead = code
                .strip_prefix('%')
                .and_then(|rest| rest.split_once(" = "))
                .is_some_and(|(name, value)| {
                    let word = value.split(' ').next().unwrap_or("");
                    matches!(
                        word,
                        "sitofp"
                            | "uitofp"
                            | "fptosi"
                            | "fptoui"
                            | "bitcast"
                            | "zext"
                            | "sext"
                            | "trunc"
                            | "fadd"
                            | "fsub"
                            | "fmul"
                            | "fneg"
                            | "fcmp"
                            | "load"
                    ) && !value.contains("volatile")
                        && !value.contains("atomic")
                        && uses.get(name).copied().unwrap_or(0) == 0
                });
            if dead {
                changed = true;
            } else {
                out.push_str(line);
            }
        }
        text = out;
        if !changed {
            return text;
        }
    }
}

/// Binary64 adds, subtracts and compares, other binary64 arithmetic, and
/// conversions of integer shadows to binary64 (the rewrite's `.iv` reads),
/// in the IR text of a nest (constrained intrinsics included). Only the
/// instructions count that every iteration can run.
fn binary64_work(text: &str, version: &Version) -> (usize, usize, usize) {
    let (mut add_compare, mut other, mut conversions) = (0, 0, 0);
    let mut counted = true;
    for line in text.lines() {
        let label = line
            .strip_prefix("pc_")
            .and_then(|rest| rest.split(':').next());
        let place = label.or_else(|| line.strip_prefix("  ; silicts-pc "));
        if let Some(pc) = place.and_then(|pc| pc.trim().parse::<usize>().ok()) {
            let at = pc.checked_sub(version.header);
            counted = at.and_then(|at| version.repeated.get(at)) != Some(&false);
        }
        if !counted {
            continue;
        }
        let code = split_comment(line).0;
        let Some((_, value)) = code.split_once(" = ") else {
            continue;
        };
        let word = value.split(' ').next().unwrap_or("");
        let constrained = value
            .split_once("@llvm.experimental.constrained.")
            .map(|(_, rest)| rest.split('.').next().unwrap_or(""));
        match (word, constrained) {
            ("fadd" | "fsub" | "fcmp", _) | (_, Some("fadd" | "fsub" | "fcmp" | "fcmps")) => {
                add_compare += 1
            }
            ("fmul" | "fdiv" | "frem" | "fneg", _) | (_, Some("fmul" | "fdiv" | "frem")) => {
                other += 1
            }
            ("sitofp", _) if value.contains(".iv to double") => conversions += 1,
            _ => {}
        }
    }
    (add_compare, other, conversions)
}

/// Integer operand values of one replaced instruction.
struct Operands<'a> {
    header: usize,
    pc: usize,
    widths: &'a HashMap<usize, Width>,
    out: String,
    count: usize,
}

impl Operands<'_> {
    fn name(&mut self) -> String {
        self.count += 1;
        format!("ng1_v{}_{}_{}", self.header, self.pc, self.count)
    }

    /// The source as an `i{to}` value, and whether it is its exact value
    /// (not a truncation), so `nsw` holds for the analysis' intervals. A
    /// truncated operand of ADD, SUB, MUL or negation still gives the exact
    /// result modulo 2^32, which is the exact result because the analysis
    /// proves the destination's value within i32 at this write site.
    fn value(&mut self, source: Source, to: u32, unsigned: bool) -> Option<(String, bool)> {
        Some(match source {
            Source::Shadow(register) => {
                let from = bits(*self.widths.get(&register)?);
                let name = self.name();
                writeln!(
                    self.out,
                    "  %{name} = load i{from}, ptr %ng1_s{}_{register}",
                    self.header
                )
                .unwrap();
                let resized_name = self.name();
                let value = resize(
                    &mut self.out,
                    &resized_name,
                    &format!("%{name}"),
                    from,
                    to,
                    true,
                );
                (value, from <= to)
            }
            Source::Unsigned(register) => {
                let name = self.name();
                writeln!(self.out, "  %{name} = load i32, ptr %r{register}").unwrap();
                let resized_name = self.name();
                let value = resize(
                    &mut self.out,
                    &resized_name,
                    &format!("%{name}"),
                    32,
                    to,
                    false,
                );
                (value, to == 64 || unsigned)
            }
            Source::Const(value) if to == 32 => {
                let narrow = if unsigned {
                    u32::try_from(value).ok().map(|v| v as i32)
                } else {
                    i32::try_from(value).ok()
                };
                match narrow {
                    Some(v) => (v.to_string(), true),
                    None => ((value as i32).to_string(), false),
                }
            }
            Source::Const(value) => (value.to_string(), true),
            Source::Leaf(index) if to == 32 => (format!("%ng1_l{}_{index}_32", self.header), false),
            Source::Leaf(index) => (format!("%ng1_l{}_{index}", self.header), true),
        })
    }
}

/// Integer text for one pure instruction, given the binary64 text it
/// replaces. None keeps the binary64 text (still exact through the shadow
/// conversions): the original must only compute the value and store it
/// with its dirty flag, without calls, exits or labels used elsewhere.
fn replacement(
    original: &str,
    operation: Operation,
    pc: usize,
    op: IntOp,
    header: usize,
    widths: &HashMap<usize, Width>,
    chunk_uses: &HashMap<String, usize>,
) -> Option<String> {
    let Operation::Value { opcode, a, .. } = crate::intloop::number_operation(operation) else {
        return None;
    };
    let matches = match op {
        IntOp::Arith { opcode: o, to, .. } => o == opcode && to == a,
        IntOp::Compare { opcode: o, .. } => o == opcode,
        IntOp::Negate { to, .. } => opcode == 13 && to == a,
        IntOp::Move { to, .. } => matches!(opcode, 0 | 3 | 70) && to == a,
        IntOp::Read { .. } => false,
    };
    if !matches {
        return None;
    }
    let local = format!("%r{a}");
    let dirty = format!("%dirty_{a}");
    let mut labels = HashSet::new();
    let mut dirty_lines = Vec::new();
    let mut stores = 0;
    let mut branches = Vec::new();
    for line in original.lines() {
        let (code, _) = split_comment(line);
        let trimmed = code.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(name) = label(code) {
            labels.insert(name.to_string());
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("store ") {
            let (value, target) = rest.rsplit_once(", ptr ")?;
            let target = target.split(',').next()?.trim();
            if target == local {
                stores += 1;
            } else if target == dirty && matches!(value, "i1 true" | "i1 false") {
                dirty_lines.push(format!("  store {value}, ptr {dirty}"));
            } else {
                return None;
            }
            continue;
        }
        if trimmed.starts_with("br ") {
            branches.push(trimmed.to_string());
            continue;
        }
        let (_, instruction) = trimmed.strip_prefix('%')?.split_once(" = ")?;
        let word = instruction.split(' ').next()?;
        let allowed = matches!(
            word,
            "load"
                | "fadd"
                | "fsub"
                | "fmul"
                | "fneg"
                | "fcmp"
                | "icmp"
                | "add"
                | "sub"
                | "mul"
                | "and"
                | "or"
                | "xor"
                | "shl"
                | "lshr"
                | "ashr"
                | "select"
                | "phi"
                | "zext"
                | "sext"
                | "trunc"
                | "uitofp"
                | "sitofp"
                | "fptoui"
                | "fptosi"
                | "bitcast"
                | "freeze"
        ) || (word == "call" && instruction.contains("@llvm."));
        if !allowed {
            return None;
        }
    }
    if stores == 0 || dirty_lines.is_empty() {
        return None;
    }
    // Internal branches only, to labels nothing else in the nest uses.
    for branch in &branches {
        for target in branch.split("label %").skip(1) {
            let length = target.bytes().take_while(|&b| identifier(b)).count();
            if !labels.contains(&target[..length]) {
                return None;
            }
        }
    }
    // Nothing outside the instruction uses its labels or values.
    let own = references(original);
    for name in definitions(original) {
        if chunk_uses.get(&name).copied().unwrap_or(0) != own.get(&name).copied().unwrap_or(0) {
            return None;
        }
    }
    let mut operands = Operands {
        header,
        pc,
        widths,
        out: String::new(),
        count: 0,
    };
    let result = format!("%ng1_v{header}_{pc}");
    let target = match op {
        IntOp::Compare {
            opcode,
            left,
            right,
            mode,
        } => {
            let (width, unsigned) = match mode {
                CompareMode::U32 => (32, true),
                CompareMode::I32 => (32, false),
                CompareMode::I64 => (64, false),
            };
            let (x, _) = operands.value(left, width, unsigned)?;
            let (y, _) = operands.value(right, width, unsigned)?;
            let predicate = match (opcode, unsigned) {
                (9, _) => "eq",
                (10, true) => "ult",
                (11, true) => "ule",
                (10, false) => "slt",
                (11, false) => "sle",
                _ => return None,
            };
            writeln!(
                operands.out,
                "  {result} = icmp {predicate} i{width} {x}, {y}"
            )
            .unwrap();
            format!("  store i1 {result}, ptr {local}")
        }
        IntOp::Arith {
            opcode,
            to,
            left,
            right,
        } => {
            let width = bits(*widths.get(&to)?);
            let (x, exact_x) = operands.value(left, width, false)?;
            let (y, exact_y) = operands.value(right, width, false)?;
            let code = match opcode {
                4 => "add",
                5 => "sub",
                6 => "mul",
                _ => return None,
            };
            let flags = if exact_x && exact_y { " nsw" } else { "" };
            writeln!(operands.out, "  {result} = {code}{flags} i{width} {x}, {y}").unwrap();
            format!("  store i{width} {result}, ptr %ng1_s{header}_{to}")
        }
        IntOp::Negate { to, from } => {
            let width = bits(*widths.get(&to)?);
            let (x, exact) = operands.value(from, width, false)?;
            let flags = if exact { " nsw" } else { "" };
            writeln!(operands.out, "  {result} = sub{flags} i{width} 0, {x}").unwrap();
            format!("  store i{width} {result}, ptr %ng1_s{header}_{to}")
        }
        IntOp::Move { to, from } => {
            let width = bits(*widths.get(&to)?);
            // A literal outside the shadow's width can never be its value:
            // keep the binary64 text, whose literal store `rewrite_native`
            // rejects. A wider shadow or leaf narrows exactly because the
            // analysis proves this write site's value within the width
            // (`Nest::analyze`, every write site of a kept register).
            if matches!(from, Source::Const(value) if width == 32 && i32::try_from(value).is_err())
            {
                return None;
            }
            let (x, _) = operands.value(from, width, false)?;
            format!("  store i{width} {x}, ptr %ng1_s{header}_{to}")
        }
        IntOp::Read { .. } => return None,
    };
    let mut text = format!("  ; silicts-pc {pc}\n");
    text.push_str(&operands.out);
    text.push_str(&target);
    text.push('\n');
    for line in dirty_lines {
        text.push_str(&line);
        text.push('\n');
    }
    Some(text)
}

/// The preheader guard: leaf values from the entry state, then every node
/// and condition in checked i64 arithmetic. Returns the i1 that selects the
/// integer copy. Overflow, a failed leaf or a false condition select the
/// binary64 loop.
pub(crate) fn guard_text(
    out: &mut String,
    allocas: &mut String,
    header: usize,
    guard: &Guard,
    reps: &[Rep],
) -> Result<String, Reason> {
    let h = header;
    let mut oks: Vec<String> = Vec::new();
    for (index, leaf) in guard.leaves.iter().enumerate() {
        let p = format!("%ng1_g{h}_{index}");
        let value = format!("%ng1_l{h}_{index}");
        let ok = format!("%ng1_lk{h}_{index}");
        match *leaf {
            Leaf::Integer(r) | Leaf::Ceil(r) | Leaf::Floor(r) => {
                if reps.get(r) != Some(&Rep::Number) {
                    return Err(Reason::EmitShape);
                }
                // Exact binary64 decomposition (intloop::split): integer
                // operations only, no rounding mode, no soft-float call.
                writeln!(
                    out,
                    "  {p}_d = load double, ptr %r{r}
  {p}_f = freeze double {p}_d
  {p}_b = bitcast double {p}_f to i64
  {p}_e0 = lshr i64 {p}_b, 52
  {p}_e = and i64 {p}_e0, 2047
  {p}_neg = icmp slt i64 {p}_b, 0
  {p}_big = icmp ugt i64 {p}_e, 1075
  {p}_small = icmp ult i64 {p}_e, 1023
  {p}_sh0 = sub i64 1075, {p}_e
  {p}_out = or i1 {p}_big, {p}_small
  {p}_sh = select i1 {p}_out, i64 0, i64 {p}_sh0
  {p}_m = and i64 {p}_b, 4503599627370495
  {p}_sig = or i64 {p}_m, 4503599627370496
  {p}_q = lshr i64 {p}_sig, {p}_sh
  {p}_one = shl i64 1, {p}_sh
  {p}_mask = sub i64 {p}_one, 1
  {p}_rest = and i64 {p}_sig, {p}_mask
  {p}_fr = icmp ne i64 {p}_rest, 0
  {p}_abs = and i64 {p}_b, 9223372036854775807
  {p}_nz = icmp ne i64 {p}_abs, 0
  {p}_mag = select i1 {p}_small, i64 0, i64 {p}_q
  {p}_frac = select i1 {p}_small, i1 {p}_nz, i1 {p}_fr
  {p}_fi = zext i1 {p}_frac to i64
  {p}_fine = xor i1 {p}_big, true"
                )
                .unwrap();
                match *leaf {
                    Leaf::Integer(_) => writeln!(
                        out,
                        "  {p}_zero = icmp eq i64 {p}_mag, 0
  {p}_nzero = and i1 {p}_neg, {p}_zero
  {p}_bad0 = or i1 {p}_big, {p}_frac
  {p}_bad = or i1 {p}_bad0, {p}_nzero
  {ok} = xor i1 {p}_bad, true
  {p}_minus = sub i64 0, {p}_mag
  {value} = select i1 {p}_neg, i64 {p}_minus, i64 {p}_mag"
                    )
                    .unwrap(),
                    Leaf::Ceil(_) => writeln!(
                        out,
                        "  {ok} = and i1 {p}_fine, true
  {p}_minus = sub i64 0, {p}_mag
  {p}_up = add i64 {p}_mag, {p}_fi
  {value} = select i1 {p}_neg, i64 {p}_minus, i64 {p}_up"
                    )
                    .unwrap(),
                    _ => writeln!(
                        out,
                        "  {ok} = and i1 {p}_fine, true
  {p}_down = add i64 {p}_mag, {p}_fi
  {p}_minus = sub i64 0, {p}_down
  {value} = select i1 {p}_neg, i64 {p}_minus, i64 {p}_mag"
                    )
                    .unwrap(),
                }
            }
            Leaf::Unsigned(r) => {
                if reps.get(r) != Some(&Rep::UInt32) {
                    return Err(Reason::EmitShape);
                }
                writeln!(
                    out,
                    "  {p}_u = load i32, ptr %r{r}\n  {value} = zext i32 {p}_u to i64\n  {ok} = and i1 true, true"
                )
                .unwrap();
            }
            Leaf::Window { register, kinds } => {
                // Exactly the view kinds of uvm_aot_byte_window; the query
                // reads the receiver and changes no frame value, position or
                // charge. The returned window itself is not used here.
                if kinds != BYTE_VIEWS {
                    return Err(Reason::WindowKind);
                }
                writeln!(allocas, "  %ng1_len{h}_{index} = alloca i32").unwrap();
                writeln!(
                    out,
                    "  {p}_w = call ptr @uvm_aot_byte_window(ptr %ctx, i32 {register}, ptr %ng1_len{h}_{index})\n  {ok} = icmp ne ptr {p}_w, null\n  {value} = add i64 0, 0"
                )
                .unwrap();
            }
        }
        writeln!(out, "  {value}_32 = trunc i64 {value} to i32").unwrap();
        oks.push(ok);
    }
    // Nodes: operands precede users. (value, ok) operand strings. A node
    // that cannot leave i64 once the conditions hold (Guard::exact) needs
    // no overflow check: if the guard passes, its operands are exact.
    let exact = guard.exact();
    let mut values: Vec<(String, String)> = Vec::with_capacity(guard.nodes.len());
    for (index, node) in guard.nodes.iter().enumerate() {
        let n = format!("%ng1_n{h}_{index}");
        let get = |id: crate::intloop::NodeId| values[id.index()].clone();
        let both = |out: &mut String, a: &str, b: &str| {
            writeln!(out, "  {n}_k0 = and i1 {a}, {b}").unwrap();
            format!("{n}_k0")
        };
        let entry = match *node {
            Node::Const(value) => (value.to_string(), "true".to_string()),
            Node::Fail => ("0".to_string(), "false".to_string()),
            Node::Leaf(leaf) => (format!("%ng1_l{h}_{leaf}"), format!("%ng1_lk{h}_{leaf}")),
            Node::Add(a, b) | Node::Sub(a, b) if exact[index] => {
                let ((x, kx), (y, ky)) = (get(a), get(b));
                let ok = both(out, &kx, &ky);
                let operation = if matches!(node, Node::Add(..)) {
                    "add"
                } else {
                    "sub"
                };
                writeln!(out, "  {n} = {operation} i64 {x}, {y}").unwrap();
                (n.clone(), ok)
            }
            Node::Mul(a, b) if exact[index] => {
                let ((x, kx), (y, ky)) = (get(a), get(b));
                let ok = both(out, &kx, &ky);
                writeln!(out, "  {n} = mul i64 {x}, {y}").unwrap();
                (n.clone(), ok)
            }
            Node::Add(a, b) | Node::Sub(a, b) => {
                let ((x, kx), (y, ky)) = (get(a), get(b));
                let ok = both(out, &kx, &ky);
                // Signed overflow: the result's sign differs from both
                // operands (add) or from the minuend while the signs differ
                // (sub).
                if matches!(node, Node::Add(..)) {
                    writeln!(
                        out,
                        "  {n} = add i64 {x}, {y}\n  {n}_sx = xor i64 {x}, {n}\n  {n}_sy = xor i64 {y}, {n}\n  {n}_sb = and i64 {n}_sx, {n}_sy"
                    )
                    .unwrap();
                } else {
                    writeln!(
                        out,
                        "  {n} = sub i64 {x}, {y}\n  {n}_sx = xor i64 {x}, {y}\n  {n}_sy = xor i64 {x}, {n}\n  {n}_sb = and i64 {n}_sx, {n}_sy"
                    )
                    .unwrap();
                }
                writeln!(
                    out,
                    "  {n}_o = icmp slt i64 {n}_sb, 0\n  {n}_no = xor i1 {n}_o, true\n  {n}_k = and i1 {ok}, {n}_no"
                )
                .unwrap();
                (n.clone(), format!("{n}_k"))
            }
            Node::Mul(a, b) => {
                let ((x, kx), (y, ky)) = (get(a), get(b));
                let ok = both(out, &kx, &ky);
                let constant = |id: crate::intloop::NodeId| guard.value(id);
                match (constant(a), constant(b)) {
                    (Some(c), _) | (_, Some(c)) => {
                        let other = if constant(a).is_some() { &y } else { &x };
                        if c == 0 {
                            writeln!(out, "  {n} = add i64 0, 0\n  {n}_k = and i1 {ok}, true")
                                .unwrap();
                        } else {
                            // other * c fits i64 exactly when other lies
                            // between these quotients (division truncates
                            // toward zero: a floor for the positive one and
                            // a ceiling for the negative one).
                            let (low, high) = if c > 0 {
                                (i64::MIN / c, i64::MAX / c)
                            } else {
                                (i64::MAX / c, i64::MIN.checked_div(c).unwrap_or(i64::MAX))
                            };
                            writeln!(
                                out,
                                "  {n} = mul i64 {other}, {c}\n  {n}_hi = icmp sle i64 {other}, {high}\n  {n}_lo = icmp sge i64 {other}, {low}\n  {n}_in = and i1 {n}_hi, {n}_lo\n  {n}_k = and i1 {ok}, {n}_in"
                            )
                            .unwrap();
                        }
                    }
                    _ => {
                        // |x| * |y| <= i64::MAX, checked by an unsigned
                        // division (i64::MIN operands fail conservatively).
                        writeln!(
                            out,
                            "  {n} = mul i64 {x}, {y}
  {n}_xn = icmp slt i64 {x}, 0
  {n}_xm = sub i64 0, {x}
  {n}_xa = select i1 {n}_xn, i64 {n}_xm, i64 {x}
  {n}_yn = icmp slt i64 {y}, 0
  {n}_ym = sub i64 0, {y}
  {n}_ya = select i1 {n}_yn, i64 {n}_ym, i64 {y}
  {n}_xz = icmp eq i64 {n}_xa, 0
  {n}_xd = select i1 {n}_xz, i64 1, i64 {n}_xa
  {n}_q = udiv i64 9223372036854775807, {n}_xd
  {n}_over = icmp ugt i64 {n}_ya, {n}_q
  {n}_xs = xor i1 {n}_xz, true
  {n}_o = and i1 {n}_xs, {n}_over
  {n}_no = xor i1 {n}_o, true
  {n}_k = and i1 {ok}, {n}_no"
                        )
                        .unwrap();
                    }
                }
                (n.clone(), format!("{n}_k"))
            }
            Node::Min(a, b) | Node::Max(a, b) => {
                let ((x, kx), (y, ky)) = (get(a), get(b));
                let ok = both(out, &kx, &ky);
                let predicate = if matches!(node, Node::Min(..)) {
                    "slt"
                } else {
                    "sgt"
                };
                writeln!(
                    out,
                    "  {n}_c = icmp {predicate} i64 {x}, {y}\n  {n} = select i1 {n}_c, i64 {x}, i64 {y}"
                )
                .unwrap();
                (n.clone(), ok)
            }
            Node::Trip { begin, limit, step } => {
                // intloop::trip_value: integer::trip_count(begin, 0, limit,
                // false, step), failing unless step >= 1.
                let ((b, kb), (l, kl), (s, ks)) = (get(begin), get(limit), get(step));
                writeln!(
                    out,
                    "  {n}_k1 = and i1 {kb}, {kl}\n  {n}_k2 = and i1 {n}_k1, {ks}"
                )
                .unwrap();
                if exact[index] {
                    // The distance cannot overflow; the step check stays.
                    writeln!(
                        out,
                        "  {n}_d = sub i64 {l}, {b}\n  {n}_sp = icmp sge i64 {s}, 1\n  {n}_k = and i1 {n}_k2, {n}_sp\n  {n}_pos = icmp sgt i64 {n}_d, 0\n  {n}_dp = select i1 {n}_pos, i64 {n}_d, i64 0"
                    )
                    .unwrap();
                } else {
                    writeln!(
                        out,
                        "  {n}_d = sub i64 {l}, {b}\n  {n}_sx = xor i64 {l}, {b}\n  {n}_sy = xor i64 {l}, {n}_d\n  {n}_sb = and i64 {n}_sx, {n}_sy\n  {n}_o = icmp slt i64 {n}_sb, 0\n  {n}_no = xor i1 {n}_o, true\n  {n}_sp = icmp sge i64 {s}, 1\n  {n}_k3 = and i1 {n}_k2, {n}_no\n  {n}_k = and i1 {n}_k3, {n}_sp\n  {n}_pos = icmp sgt i64 {n}_d, 0\n  {n}_dp = select i1 {n}_pos, i64 {n}_d, i64 0"
                    )
                    .unwrap();
                }
                if guard.value(step) == Some(1) {
                    writeln!(out, "  {n} = add i64 {n}_dp, 0").unwrap();
                } else {
                    writeln!(
                        out,
                        "  {n}_s1 = select i1 {n}_sp, i64 {s}, i64 1\n  {n}_q = udiv i64 {n}_dp, {n}_s1\n  {n}_r = urem i64 {n}_dp, {n}_s1\n  {n}_rn = icmp ne i64 {n}_r, 0\n  {n}_ri = zext i1 {n}_rn to i64\n  {n} = add i64 {n}_q, {n}_ri"
                    )
                    .unwrap();
                }
                (n.clone(), format!("{n}_k"))
            }
        };
        values.push(entry);
    }
    for (index, cond) in guard.conditions.iter().enumerate() {
        let c = format!("%ng1_c{h}_{index}");
        let le =
            |out: &mut String, name: &str, a: crate::intloop::NodeId, b: crate::intloop::NodeId| {
                let ((x, kx), (y, ky)) = (&values[a.index()], &values[b.index()]);
                writeln!(
                    out,
                    "  {name}_le = icmp sle i64 {x}, {y}\n  {name}_k = and i1 {kx}, {ky}"
                )
                .unwrap();
                (format!("{name}_le"), format!("{name}_k"))
            };
        match cond {
            Cond::Le(a, b) => {
                let (holds, known) = le(out, &c, *a, *b);
                writeln!(out, "  {c} = and i1 {holds}, {known}").unwrap();
            }
            Cond::Any(terms) => {
                // Every term must be computable, as in Guard::evaluate.
                let mut any = "false".to_string();
                let mut all = "true".to_string();
                for (t, (a, b)) in terms.iter().enumerate() {
                    let (holds, known) = le(out, &format!("{c}_{t}"), *a, *b);
                    writeln!(
                        out,
                        "  {c}_{t}_any = or i1 {any}, {holds}\n  {c}_{t}_all = and i1 {all}, {known}"
                    )
                    .unwrap();
                    any = format!("{c}_{t}_any");
                    all = format!("{c}_{t}_all");
                }
                writeln!(out, "  {c} = and i1 {any}, {all}").unwrap();
            }
        }
        oks.push(c);
    }
    let mut result = "true".to_string();
    for (index, ok) in oks.iter().enumerate() {
        writeln!(out, "  %ng1_ok{h}_{index} = and i1 {result}, {ok}").unwrap();
        result = format!("%ng1_ok{h}_{index}");
    }
    Ok(result)
}

/// The rewritten nest and its new blocks.
struct Plan {
    header: usize,
    class: Class,
    range: (usize, usize),
    /// Preheader, integer blocks and exit blocks.
    text: String,
    /// Entry-block allocas of the shadows and window lengths.
    allocas: String,
    window: bool,
}

fn plan(body: &str, layout: &Layout, input: &Input, version: &Version) -> Result<Plan, Reason> {
    let h = version.header;
    // The nest's text runs from the header label to the first block of
    // the next group (the header's own failed-read block stays outside: its
    // only predecessor precedes the nest).
    let start = layout
        .groups
        .iter()
        .find(|(pc, _, _)| *pc == h)
        .map(|&(_, _, label)| label)
        .ok_or(Reason::EmitShape)?;
    let end = layout
        .groups
        .iter()
        .find(|(pc, _, _)| *pc > version.end)
        .map_or(layout.end, |&(_, begin, _)| begin);
    if end <= start
        || layout
            .groups
            .iter()
            .any(|&(pc, _, label)| (start..end).contains(&label) != (h..=version.end).contains(&pc))
    {
        return Err(Reason::EmitShape);
    }
    let original = &body[start..end];
    let widths: HashMap<usize, Width> = version.shadows.iter().copied().collect();
    if widths
        .keys()
        .any(|&r| input.reps.get(r) != Some(&Rep::Number))
    {
        return Err(Reason::EmitShape);
    }
    // Only the header may be entered from outside, and no value defined in
    // the nest may be used outside it.
    let entry_label = format!("pc_{h}");
    let defined = definitions(original);
    // The shared block that takes an error to a handler of the nest belongs
    // to the nest, because every error that reaches it comes from there.
    let handlers: BTreeSet<(usize, usize)> = input.function.blocks[h..=version.end]
        .iter()
        .filter_map(|block| block.catch.map(|catch| (catch.block, catch.register)))
        .collect();
    let map = blocks(body);
    let mut entries: Vec<(usize, usize)> = Vec::new();
    for &(block, register) in handlers.iter().filter(|(block, _)| (h..=version.end).contains(block)) {
        for name in [format!("catch_{block}_{register}"), format!("fail_catch_{block}_{register}")] {
            // The compiler may have proved every such error away.
            if let Some(&range) = map.get(&name) {
                if (start..end).contains(&range.0) {
                    return Err(Reason::EmitShape);
                }
                entries.push(range);
            }
        }
    }
    let mut outside = references(&body[..start]);
    for (name, count) in references(&body[end..]) {
        *outside.entry(name).or_insert(0) += count;
    }
    for &(from, to) in &entries {
        for (name, count) in references(&body[from..to]) {
            *outside.entry(name).or_insert(0) -= count;
        }
    }
    let shared = entries.iter().flat_map(|&(from, to)| definitions(&body[from..to]));
    if shared.into_iter().any(|name| outside.get(&name).is_some_and(|&count| count > 0)) {
        return Err(Reason::EmitShape);
    }
    if defined
        .iter()
        .any(|name| *name != entry_label && outside.get(name).is_some_and(|&count| count > 0))
    {
        return Err(Reason::EmitShape);
    }
    // 1. Integer text for the pure instructions of `ops`.
    let chunk_uses = references(original);
    let mut replaced: Vec<(usize, usize, String)> = Vec::new();
    for &(pc, op) in &version.ops {
        let Some(&(from, to)) = layout.instructions.get(&pc) else {
            continue;
        };
        if from < start || to > end || from == to {
            continue;
        }
        let operation = input.function.blocks[pc].operation;
        if let Some(text) = replacement(&body[from..to], operation, pc, op, h, &widths, &chunk_uses)
        {
            replaced.push((from, to, text));
        }
    }
    replaced.sort_by_key(|&(from, _, _)| from);
    let mut text = String::with_capacity(original.len() + original.len() / 4);
    let mut cursor = start;
    for (from, to, integer) in &replaced {
        text.push_str(&body[cursor..*from]);
        text.push_str(integer);
        cursor = *to;
    }
    text.push_str(&body[cursor..end]);
    // 2. Every other native use of a kept register.
    let text = drop_dead(rewrite_native(&text, h, &widths)?);
    // An iteration of an integer version adds, subtracts and compares only in
    // integers, converts only the counted unchanged reads, and leaves less
    // binary64 work than the loop it replaces.
    let (add_compare, other, conversions) = binary64_work(&text, version);
    let (before_add, before_other, _) = binary64_work(original, version);
    if add_compare > 0
        || conversions > version.conversions
        || (other > 0 && other >= before_add + before_other)
    {
        return Err(Reason::Binary64Remains);
    }
    // 3. Names: a guarded copy renames its definitions; exit edges go
    // through blocks that write the kept registers back.
    let mut names = definitions(&text);
    let guarded = version.class == Class::Guarded;
    // The integer copy enters its own handler blocks.
    let text = if guarded {
        entries.iter().fold(text, |mut text, &(from, to)| {
            names.extend(definitions(&body[from..to]));
            text.push_str(&body[from..to]);
            text
        })
    } else {
        text
    };
    let mut exits: BTreeMap<String, BTreeSet<usize>> = BTreeMap::new();
    for exit in &version.exits {
        exits
            .entry(match exit.caught {
                Some(register) => format!("catch_{}_{register}", exit.to),
                None => format!("pc_{}", exit.to),
            })
            .or_default()
            .extend(exit.materialize.iter().copied());
    }
    if outside_uses_kept(body, original, &exits, &widths) {
        return Err(Reason::EmitShape);
    }
    let mut unknown = false;
    let mut used: BTreeSet<String> = BTreeSet::new();
    let copy = map_names(&text, |name| {
        if names.contains(name) {
            return guarded.then(|| format!("{name}.i"));
        }
        if exits.contains_key(name) {
            used.insert(name.to_string());
            return Some(format!("ng1_x{h}_{}", name.strip_prefix("pc_").unwrap_or(name)));
        }
        let block = name.strip_prefix("pc_").or_else(|| name.strip_prefix("catch_"))?;
        // A static version keeps the names of its own handlers.
        unknown |= block.split('_').all(|part| part.parse::<usize>().is_ok())
            && !(name.starts_with("catch_") && handlers.iter().any(|&(block, register)|
                (h..=version.end).contains(&block) && *name == format!("catch_{block}_{register}")));
        None
    });
    if unknown {
        return Err(Reason::EmitShape);
    }
    // 4. Shadows and the preheader.
    let mut allocas = String::new();
    for &(register, width) in &version.shadows {
        writeln!(allocas, "  %ng1_s{h}_{register} = alloca i{}", bits(width)).unwrap();
    }
    let mut out = String::new();
    writeln!(out, "ng1_pre_{h}:\n  ; silicts-internal").unwrap();
    let body_label = if guarded {
        let selected = guard_text(&mut out, &mut allocas, h, &version.guard, input.reps)?;
        writeln!(
            out,
            "  br i1 {selected}, label %ng1_init_{h}, label %pc_{h}\nng1_init_{h}:\n  ; silicts-internal"
        )
        .unwrap();
        format!("pc_{h}.i")
    } else {
        if !version.guard.leaves.is_empty() || !version.guard.conditions.is_empty() {
            return Err(Reason::EmitShape);
        }
        format!("pc_{h}")
    };
    for &(register, source) in &version.entry {
        let width = bits(*widths.get(&register).ok_or(Reason::EmitShape)?);
        let value = match source {
            Source::Const(value) => {
                if width == 32 && i32::try_from(value).is_err() {
                    return Err(Reason::EmitShape);
                }
                value.to_string()
            }
            Source::Leaf(index) if guarded => {
                if width == 32 {
                    format!("%ng1_l{h}_{index}_32")
                } else {
                    format!("%ng1_l{h}_{index}")
                }
            }
            Source::Unsigned(r) if input.reps.get(r) == Some(&Rep::UInt32) => {
                writeln!(out, "  %ng1_e{h}_{register} = load i32, ptr %r{r}").unwrap();
                resize(
                    &mut out,
                    &format!("ng1_e{h}_{register}_w"),
                    &format!("%ng1_e{h}_{register}"),
                    32,
                    width,
                    false,
                )
            }
            _ => return Err(Reason::EmitShape),
        };
        writeln!(out, "  store i{width} {value}, ptr %ng1_s{h}_{register}").unwrap();
    }
    writeln!(out, "  br label %{body_label}").unwrap();
    out.push_str(&copy);
    // 5. Exit blocks: exact binary64 values of the kept registers live at
    // the target, then the original block.
    for label in used {
        let target = label.strip_prefix("pc_").unwrap_or(&label);
        writeln!(out, "ng1_x{h}_{target}:\n  ; silicts-internal").unwrap();
        for &register in &exits[&label] {
            let Some(&width) = widths.get(&register) else {
                continue;
            };
            let ty = format!("i{}", bits(width));
            writeln!(
                out,
                "  %ng1_x{h}_{target}_{register}.v = load {ty}, ptr %ng1_s{h}_{register}\n  %ng1_x{h}_{target}_{register} = sitofp {ty} %ng1_x{h}_{target}_{register}.v to double\n  store double %ng1_x{h}_{target}_{register}, ptr %r{register}"
            )
            .unwrap();
        }
        writeln!(out, "  br label %{label}").unwrap();
    }
    let window = version
        .guard
        .leaves
        .iter()
        .any(|leaf| matches!(leaf, Leaf::Window { .. }));
    Ok(Plan {
        header: h,
        class: version.class,
        range: (start, end),
        text: out,
        allocas,
        window,
    })
}

/// Outcomes of a body that keeps its binary64 lowering: only a verified
/// typed single body carries integer versions.
pub(crate) fn unversioned(input: &Input, options: &Options) -> Vec<Outcome> {
    analyze(input, options)
        .into_iter()
        .map(|outcome| match outcome {
            Outcome::Versioned(version) => Outcome::Rejected {
                header: version.header,
                end: version.end,
                pc: version.header,
                reason: Reason::UntypedBody,
            },
            rejected => rejected,
        })
        .collect()
}

/// Analyze one emitted fast body and lower its versioned nests in place.
/// Returns the outcomes as applied: a nest the text cannot carry exactly
/// is rejected here and keeps its binary64 lowering. Its inner loops can
/// still get a version of their own.
pub(crate) fn apply(
    module: &mut String,
    body: &mut String,
    input: &Input,
    layout: &Layout,
    options: &Options,
) -> Vec<Outcome> {
    let mut plans: Vec<Plan> = Vec::new();
    let mut copied = 0usize;
    let outcomes = analyze_with(input, options, |version| {
        let plan = plan(body, layout, input, version)?;
        if plan.class == Class::Guarded {
            if copied + plan.text.len() > input.function.share(MAX_FUNCTION_COPY_BYTES) {
                return Err(Reason::ByteCap);
            }
            copied += plan.text.len();
        }
        plans.push(plan);
        Ok(())
    });
    if plans.is_empty() {
        return outcomes;
    }
    plans.sort_by_key(|plan| plan.range.0);
    // Pieces of the new body, each owned by the plan that wrote it.
    let mut pieces: Vec<(Option<usize>, String)> = Vec::new();
    let mut cursor = 0;
    for (index, plan) in plans.iter().enumerate() {
        pieces.push((None, body[cursor..plan.range.0].to_string()));
        pieces.push((Some(index), plan.text.clone()));
        if plan.class == Class::Guarded {
            // The binary64 blocks, byte for byte.
            pieces.push((Some(index), body[plan.range.0..plan.range.1].to_string()));
        }
        cursor = plan.range.1;
    }
    pieces.push((None, body[cursor..].to_string()));
    // Every other edge to a nest header now enters its preheader.
    let entries: HashMap<String, (usize, String)> = plans
        .iter()
        .enumerate()
        .map(|(index, plan)| {
            (
                format!("pc_{}", plan.header),
                (index, format!("ng1_pre_{}", plan.header)),
            )
        })
        .collect();
    let mut rebuilt = String::with_capacity(body.len() + copied + 1024);
    for (owner, text) in &pieces {
        rebuilt.push_str(&map_names(text, |name| {
            entries
                .get(name)
                .filter(|(index, _)| Some(*index) != *owner)
                .map(|(_, target)| target.clone())
        }));
    }
    let allocas: String = plans.iter().map(|plan| plan.allocas.as_str()).collect();
    if let Some(at) = rebuilt.find("\nentry:\n") {
        rebuilt.insert_str(at + "\nentry:\n".len(), &allocas);
    }
    if plans.iter().any(|plan| plan.window)
        && !module.contains("declare ptr @uvm_aot_byte_window(")
        && !rebuilt.contains("declare ptr @uvm_aot_byte_window(")
    {
        module.push_str("declare ptr @uvm_aot_byte_window(ptr, i32, ptr)\n");
    }
    *body = rebuilt;
    outcomes
}

/// Test-only evaluator of straight-line guard text: the integer, Boolean
/// and bit-cast instructions `guard_text` emits. `registers` holds the raw
/// bits of each frame-native local (binary64 or UInt32) and `windows` which
/// receivers the byte window query accepts. Returns every defined value.
#[cfg(test)]
pub(crate) fn evaluate_guard(
    text: &str,
    registers: &[u64],
    windows: &[bool],
) -> HashMap<String, u64> {
    let mut values: HashMap<String, u64> = HashMap::new();
    let mask = |bits: u32, value: u64| {
        if bits >= 64 {
            value
        } else {
            value & ((1u64 << bits) - 1)
        }
    };
    let signed = |bits: u32, value: u64| -> i64 {
        if bits >= 64 {
            value as i64
        } else {
            ((value << (64 - bits)) as i64) >> (64 - bits)
        }
    };
    for line in text.lines() {
        let code = split_comment(line).0.trim();
        let Some((name, rest)) = code
            .strip_prefix('%')
            .and_then(|rest| rest.split_once(" = "))
        else {
            continue;
        };
        let operand = |token: &str| -> u64 {
            let token = token.trim().trim_end_matches(',');
            match token {
                "true" => 1,
                "false" | "null" => 0,
                _ => match token.strip_prefix('%') {
                    Some(name) => *values
                        .get(name)
                        .unwrap_or_else(|| panic!("undefined %{name}")),
                    None => token
                        .parse::<i64>()
                        .unwrap_or_else(|_| panic!("operand {token}"))
                        as u64,
                },
            }
        };
        let words: Vec<&str> = rest.split_whitespace().collect();
        let width = |ty: &str| -> u32 {
            match ty.trim_end_matches(',') {
                "double" | "ptr" => 64,
                other => other[1..].parse().unwrap(),
            }
        };
        let value = match words[0] {
            "load" => {
                let register: usize = words[3].trim_start_matches("%r").parse().unwrap();
                mask(width(words[1]), registers[register])
            }
            "freeze" => operand(words[2]),
            "bitcast" | "zext" => operand(words[2]),
            "trunc" => mask(width(words[4]), operand(words[2])),
            "select" => {
                let (condition, yes, no) =
                    (operand(words[2]), operand(words[4]), operand(words[6]));
                if condition & 1 == 1 {
                    yes
                } else {
                    no
                }
            }
            "call" => {
                let register: usize = words[5].trim_end_matches(',').parse().unwrap();
                u64::from(windows[register])
            }
            "icmp" => {
                let bits = width(words[2]);
                let (x, y) = (operand(words[3]), operand(words[4]));
                let (sx, sy) = (signed(bits, x), signed(bits, y));
                u64::from(match words[1] {
                    "eq" => x == y,
                    "ne" => x != y,
                    "slt" => sx < sy,
                    "sle" => sx <= sy,
                    "sgt" => sx > sy,
                    "sge" => sx >= sy,
                    "ult" => x < y,
                    "ule" => x <= y,
                    "ugt" => x > y,
                    "uge" => x >= y,
                    other => panic!("predicate {other}"),
                })
            }
            op => {
                let bits = width(words[1]);
                let (x, y) = (operand(words[2]), operand(words[3]));
                let shift = |amount: u64| {
                    assert!(amount < u64::from(bits), "poison shift {amount} in {code}");
                    amount as u32
                };
                mask(
                    bits,
                    match op {
                        "add" => x.wrapping_add(y),
                        "sub" => x.wrapping_sub(y),
                        "mul" => x.wrapping_mul(y),
                        "and" => x & y,
                        "or" => x | y,
                        "xor" => x ^ y,
                        "shl" => x << shift(y),
                        "lshr" => x >> shift(y),
                        "udiv" => x.checked_div(y).expect("division by zero"),
                        "urem" => x.checked_rem(y).expect("division by zero"),
                        other => panic!("instruction {other} in {code}"),
                    },
                )
            }
        };
        values.insert(name.to_string(), value);
    }
    values
}

#[cfg(test)]
mod tests {

    #[test]
    fn indexed_reads_take_only_their_own_integer_shadow() {
        use super::{drop_dead, rewrite_native, HashMap, Width};
        for width in [Width::I32, Width::I64] {
            for helper in ["view_read", "sequence_read", "dataview_get"] {
                let text = format!("  %index_arg_6 = load double, ptr %r2\n  %read_6 = call i32 @uvm_aot_{helper}_number(ptr %ctx, i32 3, double %index_arg_6, i32 4, ptr %produced_bits)\n  %index_arg_7 = load double, ptr %r3\n  %read_7 = call i32 @uvm_aot_{helper}_number(ptr %ctx, i32 3, double %index_arg_7, i32 4, ptr %produced_bits)\n");
                let ir = drop_dead(rewrite_native(&text, 1, &HashMap::from([(2, width)])).unwrap());
                assert!(ir.contains(&format!("@uvm_aot_{helper}(ptr %ctx, i32 3, i64 ")));
                assert!(ir.contains(&format!("@uvm_aot_{helper}_number(ptr %ctx, i32 3, double %index_arg_7,")));
                assert!(!ir.contains("sitofp"));
                assert_eq!(ir.contains("sext i32 %index_arg_6.iv to i64"), matches!(width, Width::I32));
            }
        }
    }
}
