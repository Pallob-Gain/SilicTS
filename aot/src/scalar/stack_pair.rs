// SilicTS native forwarding for closed numeric lists. Project license not selected.
use super::{verified_kind, writes, Analysis, BTreeMap, Function, Kind, Operation};
use std::fmt::Write;

// A normal first pass checks the receiver, length and quota and actually
// reserves the backing. Until the one loop exit, no other operation can
// observe the transient element or change the length, capacity or roots.
// One byte of state per pair. A checked iteration reserves the backing;
// the next iteration must poll and measure headroom. Only a successful
// measurement permits forwarding. A checkpoint expires that measurement,
// but cannot itself change the owner graph, so refresh need not poll.
const UNRESERVED: u8 = 0;
const CHECKED: u8 = 1;
const REFRESH: u8 = 2;
const CACHED: u8 = 3;
#[derive(Default)]
pub(super) struct Pairs {
    starts: BTreeMap<usize, Pair>,
    reset: BTreeMap<usize, usize>,
    checkpoints: BTreeMap<usize, usize>,
}

struct Pair {
    end: usize,
    source: usize,
    result: usize,
    saved: Option<(usize, usize)>,
}

impl Pairs {
    pub(super) fn any(&self) -> bool { !self.starts.is_empty() }

    pub(super) fn plan(
        f: &Function, analysis: &Analysis, sites: &[Option<usize>], enabled: bool,
    ) -> Self {
        let mut plans = Self::default();
        if !enabled || f.is_async || f.is_generator || analysis.suspends
            || !f.handlers.is_empty() || f.blocks.iter().any(|b| b.catch.is_some())
        { return plans; }
        for b in f.blocks.iter().filter(|b|
            matches!(b.operation, Operation::Value { opcode: 84, c, .. } if c >> 16 == 1)
        ).take(16) {
            let Some((pair, header, exit)) = prove(f, analysis, sites, b.pc) else { continue };
            let first = b.pc - 2;
            let group = analysis.groups.partition_point(|&(pc, _)| pc < header);
            for (&(pc, _), site) in analysis.groups[group..].iter().zip(&sites[group..]) {
                if pc >= exit { break; }
                if site.is_some() {
                    plans.checkpoints.insert(pc, first);
                }
            }
            plans.reset.insert(exit, first);
            plans.starts.insert(first, pair);
        }
        plans
    }

    pub(super) fn entry(&self, out: &mut String) {
        for pc in self.starts.keys() {
            writeln!(out, "  %pair_state_{pc} = alloca i8\n  store i8 {UNRESERVED}, ptr %pair_state_{pc}").unwrap();
        }
    }

    // Emit on the taken check edge only. Each proven loop contains one
    // pair and no other effects, suspension or nested checkpoint sites.
    pub(super) fn after_checkpoint(&self, out: &mut String, pc: usize) {
        let Some(first) = self.checkpoints.get(&pc) else { return };
        writeln!(out, "  %prior_pair_{pc} = load i8, ptr %pair_state_{first}
  %had_room_{pc} = icmp eq i8 %prior_pair_{pc}, {CACHED}
  %expire_pair_{pc} = select i1 %had_room_{pc}, i8 {REFRESH}, i8 %prior_pair_{pc}
  store i8 %expire_pair_{pc}, ptr %pair_state_{first}").unwrap();
    }

    pub(super) fn emit(&self, out: &mut String, pc: usize, kinds: &[Kind]) {
        if let Some(first) = self.reset.get(&pc) {
            writeln!(out, "  store i8 {UNRESERVED}, ptr %pair_state_{first}").unwrap();
        }
        let Some(pair) = self.starts.get(&pc) else { return };
        let Pair { source, result, saved, end } = *pair;
        writeln!(out, "  %pair_status_{pc} = load i8, ptr %pair_state_{pc}
  %room_known_{pc} = icmp eq i8 %pair_status_{pc}, {CACHED}
  br i1 %room_known_{pc}, label %pair_native_{pc}, label %pair_quota_{pc}
pair_quota_{pc}:
  %reserved_{pc} = icmp ne i8 %pair_status_{pc}, {UNRESERVED}
  br i1 %reserved_{pc}, label %pair_probe_{pc}, label %pair_checked_{pc}
pair_probe_{pc}:
  %needs_poll_{pc} = icmp eq i8 %pair_status_{pc}, {CHECKED}
  %pair_poll_{pc} = zext i1 %needs_poll_{pc} to i32
  %room_{pc} = call i32 @uvm_aot_list_pair_room2(ptr %ctx, i32 %pair_poll_{pc})
  %allow_pair_{pc} = icmp ne i32 %room_{pc}, 0
  store i8 {CACHED}, ptr %pair_state_{pc}
  br i1 %allow_pair_{pc}, label %pair_native_{pc}, label %pair_checked_{pc}
pair_native_{pc}:
  ; silicts-pc {}", pc + 1).unwrap();
        if kinds[source] == Kind::UInt32 {
            writeln!(out, "  %stack_index_{pc} = load i32, ptr %r{source}
  %stack_value_{pc} = uitofp i32 %stack_index_{pc} to double").unwrap();
        } else {
            let ty = kinds[source].llvm();
            writeln!(out, "  %stack_value_{pc} = load {ty}, ptr %r{source}").unwrap();
        }
        if let Some((dest, input)) = saved {
            let ty = kinds[input].llvm();
            writeln!(out, "  ; silicts-pc {}
  %stack_saved_{pc} = load {ty}, ptr %r{input}
  store {ty} %stack_saved_{pc}, ptr %r{dest}
  store i1 true, ptr %dirty_{dest}", pc + 3).unwrap();
        }
        writeln!(out, "  ; silicts-pc {}
  store {} %stack_value_{pc}, ptr %r{result}
  store i1 false, ptr %dirty_{result}
  %stack_pending_{pc} = load i32, ptr %pending
  %stack_charge_{pc} = add i32 %stack_pending_{pc}, {}
  store i32 %stack_charge_{pc}, ptr %pending
  br label %pc_{end}
pair_checked_{pc}:
  store i8 {CHECKED}, ptr %pair_state_{pc}", end - 1, kinds[result].llvm(), end - pc).unwrap();
    }
}

fn prove(f: &Function, a: &Analysis, sites: &[Option<usize>], push: usize) -> Option<(Pair, usize, usize)> {
    use Operation::{Branch, Jump, Poll, Value as V};
    let op = |i: usize| f.blocks.get(i).map(|b| b.operation);
    let first = push.checked_sub(2)?;
    let V { opcode: 3, a: receiver, b: owner, c: 0 } = op(first)? else { return None };
    let V { opcode: 3, a: key, b: source, c: 0 } = op(push - 1)? else { return None };
    let V { a: length, b, c, .. } = op(push)? else { return None };
    let numeric = |kind: Kind| kind.numeric() || matches!(kind, Kind::Primitive(1..=9));
    if b != receiver || c != (1 << 16) + key + 1 || !a.pure[push - 1]
        || !numeric(a.kinds[source]) || a.kinds[source] != a.kinds[key]
    { return None; }
    // A compound assignment snapshots its left operand before pop().
    let saved = match op(push + 1)? {
        V { opcode: 3, a: dest, b: input, c: 0 } if a.pure[push + 1]
            && numeric(a.kinds[input]) && a.kinds[dest] == a.kinds[input] => Some((dest, input)),
        _ => None,
    };
    let pop = push + 3 + usize::from(saved.is_some());
    let V { opcode: 3, a: base, b, c: 0 } = op(pop - 2)? else { return None };
    if b != owner { return None; }
    let V { opcode: 0, a: fallback, .. } = op(pop - 1)? else { return None };
    let V { opcode: 55, a: result, b: 213, c } = op(pop)? else { return None };
    // A native UInt32 is an exact subset of binary64. Every primitive
    // list requires the same actual width on push, fallback and pop.
    let lane = |k| if k == Kind::UInt32 { Kind::Number } else { k };
    if c != (2 << 16) + base || fallback != base + 1 || !a.pure[pop - 1]
        || lane(a.kinds[fallback]) != a.kinds[result] || lane(a.kinds[source]) != a.kinds[result]
        || verified_kind(f, result) != Some(a.kinds[result]) { return None; }
    let temps = [receiver, key, length, base, fallback, result];
    for (i, r) in temps.iter().enumerate() {
        if *r < f.arity || *r == owner || *r == source || temps[..i].contains(r)
            || saved.is_some_and(|(dest, input)| *r == dest || *r == input) { return None; }
    }
    if saved.is_some_and(|(dest, _)| dest == owner || dest == source) { return None; }
    let group = |pc| a.groups.binary_search_by_key(&pc, |g| g.0).ok();
    let end = pop + 1;
    // The native edge skips the checked groups wholesale. Even when a
    // separate scalar stays dirty across effects, no unrelated frame store
    // may be skipped. Only the private key/default temporaries may flush.
    if sites[group(first)? + 1..group(end)?].iter().any(Option::is_some)
        || !a.dirty_at[first].is_empty() || !a.dirty_at[pop - 2].is_empty()
        || a.dirty_at[push].iter().any(|&r| r != key)
        || a.dirty_at[pop].iter().any(|&r| r != fallback)
    { return None; }
    let back = f.blocks.iter().skip(end).take(64).find(|b|
        matches!(b.operation, Jump { target } if target < first))?.pc;
    let Jump { target: start } = op(back)? else { return None };
    let exit = back + 1;
    if back - start > 96 || op(start)? != Poll || group(exit).is_none()
        || f.releases.iter().any(|r| (start..=back).contains(&(r.pc as usize))) { return None; }
    for block in &f.blocks {
        let at = block.pc;
        let inside = (start..=back).contains(&at);
        if let Jump { target } | Branch { when_false: target, .. } = block.operation {
            if inside {
                if at != back && (at >= first || target != exit) { return None; }
            } else if (start + 1..=back).contains(&target) { return None; }
        }
        // A captured list can share a function with an externally
        // supplied count. Its checked comparison still runs on every
        // iteration, outside the forwarded region. Neither the simple
        // bound copy nor integer less-than can observe or mutate a list.
        let checked_bound = at < first && match block.operation {
            V { opcode: 3, c: 0, .. } => true,
            V { opcode: 60, c, .. } => matches!(crate::primitive::decode(c), (5 | 6, 13, _)),
            _ => false,
        };
        if inside && !checked_bound && ![first, push, pop - 2, pop].contains(&at)
            && (!a.pure[at] || !matches!(block.operation, Poll | Jump { .. } | Branch { .. }
                | V { opcode: 0 | 4..=13 | 60, .. } | V { opcode: 3, c: 0, .. }))
        { return None; }
        for r in writes(block.operation).into_iter().flatten() {
            if inside && (r == owner || r == receiver && at != first || r == base && at != pop - 2)
                || r == key && at != push - 1 || r == length && at != push
                || r == fallback && at != pop - 1 || r == result && at != pop
            { return None; }
        }
        // Only the SSA result can differ from the first iteration's frame.
        // No catch, release, managed reader or later use can inspect it.
        let mut escapes = false;
        crate::values::reads(block.operation, |r| {
            escapes |= r == length || r == key && at != push || r == fallback && at != pop
                || r == result && (!a.pure[at] || !(end..back).contains(&at));
        });
        if escapes { return None; }
    }
    Some((Pair { source, result, saved, end }, start, exit))
}
