// SilicTS constant numeric lists in flash. Project license not selected.
// A list literal of machine constants normally runs one CONST and one push per
// element. Firmware may borrow the elements from the image instead, but only
// if no instruction of the whole program can change that list. Every proof
// uses verified IR: exact constants, register tags and the flow of the list
// through registers, captured cells and direct calls.
use crate::{
    ir::{Function, Program},
    values, Operation,
};
use std::fmt::Write;
use uvm_runtime::aot::Constant;

// A shorter literal saves too little to repay its record and helper call.
const MIN_ELEMENTS: usize = 4;
// The runtime code that serves such lists costs a fixed amount of flash. Fewer
// elements than this in the whole program do not repay it.
const MIN_PROGRAM_ELEMENTS: usize = 64;

/// The literal whose constructor is at `start`. Instructions before `end`
/// only build it, and no register they write is read from `end` on.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Table {
    pub start: usize,
    pub end: usize,
    pub list: usize,
    pub kind: u8,
    pub words: Vec<u64>,
    pub polls: Vec<u64>,
    /// The value and result registers of the last push.
    pub scratch: [usize; 2],
    /// Registers whose value at `end` is still read. None is in `scratch`.
    pub live: Vec<usize>,
}

impl Table {
    pub fn symbol(&self, function: usize) -> String {
        format!("@uvm_table_{function}_{}", self.start)
    }

    /// Run the whole literal in one call. The original instructions follow
    /// without a predecessor, so LLVM drops them.
    /// `dirty_at` is the final writeback plan of the body and `resets` holds
    /// what the skipped instructions do to borrowed windows.
    pub fn emit(
        &self,
        out: &mut String,
        function: usize,
        kinds: &[crate::scalar::Kind],
        dirty_at: &[Vec<usize>],
        resets: &str,
    ) {
        let Self {
            start,
            end,
            list,
            scratch: [value, length],
            live,
            ..
        } = self;
        writeln!(
            out,
            "  store i32 {start}, ptr %position_pc, !alias.scope !2"
        )
        .unwrap();
        // Later code relies on every writeback planned inside the literal.
        // A value that ends there leaves its flag clear without a write.
        let mut planned = dirty_at[*start..*end].concat();
        planned.sort_unstable();
        planned.dedup();
        let (kept, ended): (Vec<_>, Vec<_>) = planned.into_iter().partition(|r| live.contains(r));
        crate::scalar::flush(out, kinds, &kept, format_args!("table_{start}"));
        for register in ended {
            writeln!(out, "  store i1 false, ptr %dirty_{register}").unwrap();
        }
        writeln!(out, "  ; silicts-pc {start}
  %table_{start} = call i32 @uvm_aot_list_table(ptr %ctx, ptr {}, i32 {list}, i32 {value}, i32 {length})",
            self.symbol(function)).unwrap();
        let (status, next) = (format!("table_{start}"), format!("table_done_{start}"));
        crate::scalar::fast_status(out, &status, &status, &next);
        writeln!(out, "{next}:").unwrap();
        out.push_str(resets);
        // The literal can span several checkpoint groups. Settle the earlier
        // charges, so any group may follow, then charge its instructions.
        crate::scalar::checkpoint(out, function, *end, &format!("table_{start}"));
        writeln!(
            out,
            "  call void @uvm_aot_account(ptr %ctx, i32 {})
  br label %pc_{end}
table_original_{start}:",
            end - start
        )
        .unwrap();
    }

    /// The `ListTable` record of runtime/src/aot.rs with its elements, which
    /// are native-order lanes as runtime/src/typed/list.rs stores them.
    pub fn data(&self, out: &mut String, function: usize) {
        let (bits, symbol) = (crate::primitive::width(self.kind), self.symbol(function));
        let mut array = |name: &str, bits: u32, words: &[u64]| {
            if words.is_empty() {
                return "null".to_owned();
            }
            let items: Vec<_> = words.iter().map(|word| format!("i{bits} {word}")).collect();
            writeln!(
                out,
                "{symbol}_{name} = internal unnamed_addr constant [{} x i{bits}] [{}], align {}",
                words.len(),
                items.join(", "),
                bits / 8
            )
            .unwrap();
            format!("{symbol}_{name}")
        };
        let (words, polls) = (
            array("words", bits, &self.words),
            array("polls", 32, &self.polls),
        );
        writeln!(out, "{symbol} = internal unnamed_addr constant {{ ptr, ptr, i32, i32, i32, i32 }} {{ ptr {words}, ptr {polls}, i32 {}, i32 {}, i32 {}, i32 {} }}",
            self.words.len(), self.polls.len(), self.start, self.kind).unwrap();
    }
}

fn literal(
    function: &Function,
    constants: &[Constant],
    entered: &[bool],
    start: usize,
) -> Option<Table> {
    let operation = |pc: usize| function.blocks.get(pc).map(|block| block.operation);
    let constant = |pc: usize, register: usize| match operation(pc)? {
        Operation::Value {
            opcode: 0, a, b, ..
        } if a == register => match constants.get(b)? {
            Constant::Primitive { kind, bits } => Some((*kind, *bits)),
            _ => None,
        },
        _ => None,
    };
    let Operation::Value {
        opcode: 55,
        a: list,
        b: 219,
        c,
    } = operation(start)?
    else {
        return None;
    };
    let (kind, 0) = constant(start.checked_sub(1)?, c & 0xffff)? else {
        return None;
    };
    if c >> 16 != 1 || entered[start] || !(1..=9).contains(&kind) {
        return None;
    }
    let (mut words, mut polls, mut end, mut written) =
        (Vec::new(), Vec::new(), start + 1, Vec::new());
    loop {
        let skip = |mut pc: usize| {
            while matches!(operation(pc), Some(Operation::Poll)) && !entered[pc] {
                pc += 1;
            }
            pc
        };
        let load = skip(end);
        let Some(Operation::Value {
            opcode: 0,
            a: value,
            ..
        }) = operation(load)
        else {
            break;
        };
        let push = skip(load + 1);
        let Some(Operation::Value {
            opcode: 84,
            a: length,
            b,
            c,
        }) = operation(push)
        else {
            break;
        };
        let Some((k, bits)) = constant(load, value) else {
            break;
        };
        if k != kind
            || b != list
            || c != (1 << 16 | (value + 1))
            || (end..=push).any(|pc| entered[pc])
        {
            break;
        }
        words.push(bits);
        polls.extend((end..load).chain(load + 1..push).map(|pc| pc as u64));
        written.extend([value, length]);
        end = push + 1;
    }
    if words.len() < MIN_ELEMENTS || end >= function.blocks.len() {
        return None;
    }
    // A skipped write must not leave an older managed value alive. These
    // registers never hold storage and nothing reads them after the literal.
    let live = values::NativeUses::all(function)?;
    let scalar = |register: usize| {
        matches!(
            function.verified_tags.get(register),
            Some(Some(1 | 2 | 4..=15))
        )
    };
    (written.iter().all(|&r| scalar(r) && !live.needs(end, r))
        && !function
            .releases
            .iter()
            .any(|row| (start + 1..end).contains(&(row.pc as usize))))
    .then(|| Table {
        start,
        end,
        list,
        kind,
        words,
        polls,
        scratch: [written[written.len() - 2], written[written.len() - 1]],
        live: (0..function.registers)
            .filter(|&register| live.needs(end, register))
            .collect(),
    })
}

/// Classes of registers, cell contents and results that may share a value.
/// Class 0 is everything this pass does not follow. A list there may change.
struct Flow {
    parent: Vec<usize>,
    content: Vec<Option<usize>>,
}

impl Flow {
    fn new(nodes: usize) -> Self {
        let mut content = vec![None; nodes];
        content[0] = Some(0);
        Self {
            parent: (0..nodes).collect(),
            content,
        }
    }

    fn find(&mut self, mut node: usize) -> usize {
        while self.parent[node] != node {
            self.parent[node] = self.parent[self.parent[node]];
            node = self.parent[node];
        }
        node
    }

    fn join(&mut self, a: usize, b: usize) {
        let mut pending = vec![(a, b)];
        while let Some((a, b)) = pending.pop() {
            let (a, b) = (self.find(a), self.find(b));
            if a == b {
                continue;
            }
            let (root, child) = (a.min(b), a.max(b));
            self.parent[child] = root;
            match (self.content[root], self.content[child]) {
                (Some(x), Some(y)) => pending.push((x, y)),
                (None, found) => self.content[root] = found,
                _ => {}
            }
        }
    }

    fn content(&mut self, cell: usize) -> usize {
        let cell = self.find(cell);
        *self.content[cell].get_or_insert_with(|| {
            self.parent.push(self.parent.len());
            self.parent.len() - 1
        })
    }

    fn cell(&mut self, cell: usize, value: usize) {
        let content = self.content(cell);
        self.content.resize(self.parent.len(), None);
        self.join(content, value);
    }
}

/// The literals of each function whose list no instruction can change, or
/// none if they hold too few elements together.
pub(crate) fn find(program: &Program) -> Vec<Vec<Table>> {
    let functions = &program.functions;
    let mut found: Vec<Vec<Table>> = functions
        .iter()
        .map(|function| {
            let sites = function.blocks.iter().filter(|block| {
                matches!(
                    block.operation,
                    Operation::Value {
                        opcode: 55,
                        b: 219,
                        ..
                    }
                )
            });
            let mut sites = sites.map(|block| block.pc).peekable();
            if sites.peek().is_none() {
                return Vec::new();
            }
            let entered = crate::bindings::jump_targets(function);
            sites
                .filter_map(|pc| literal(function, &program.constants, &entered, pc))
                .collect()
        })
        .collect();
    if found.iter().all(Vec::is_empty) {
        return found;
    }
    // The values of each function, then its result. Registers are shared by
    // unrelated values, so only definition webs give useful classes.
    let webs: Vec<_> = functions.iter().map(values::Values::new).collect();
    let mut next = 1;
    let base: Vec<usize> = webs
        .iter()
        .map(|values| {
            let first = next;
            next += values.len() + 1;
            first
        })
        .collect();
    let mut flow = Flow::new(next);
    let result = |target: usize| base[target] + webs[target].len();
    // The captures that a caller of the closure can read as well.
    let read_outside: std::collections::BTreeSet<usize> = functions.iter().flat_map(|function| &function.blocks)
        .filter_map(|block| match block.operation {
            Operation::Value { opcode: 86, c, .. } => Some(c),
            _ => None,
        }).collect();
    let parameter = |target: usize, register: usize| {
        webs[target]
            .entry(register)
            .map(|value| base[target] + value)
    };
    for (id, function) in functions.iter().enumerate() {
        let values = &webs[id];
        if !function.bindings.direct_only {
            // The host and closure calls supply the parameters. Captures
            // come only from the closure instructions handled below.
            for value in (function.captures..function.arity).filter_map(|r| parameter(id, r)) {
                flow.join(0, value);
            }
            flow.join(0, result(id));
        }
        for (definition, value) in values.definitions(function) {
            if matches!(definition, values::Definition::Catch(_)) {
                flow.join(0, base[id] + value);
            }
        }
        for block in &function.blocks {
            let pc = block.pc;
            if found[id]
                .iter()
                .any(|table| (table.start..table.end).contains(&pc))
            {
                continue;
            }
            let read = |register: usize| values.read(pc, register).map(|value| base[id] + value);
            let written = base[id] + values.written(pc, 0);
            // An instruction without a read value cannot run.
            let mut follow = || -> Option<()> {
                match block.operation {
                    Operation::Value { opcode: 0, .. } => {}
                    Operation::Value { opcode: 3, b, .. } => flow.join(written, read(b)?),
                    Operation::Value {
                        opcode: 37,
                        b: 65535,
                        ..
                    } => {}
                    Operation::Value { opcode: 37, b, .. } => flow.cell(written, read(b)?),
                    Operation::Value { opcode: 38, b, .. } => flow.cell(read(b)?, written),
                    Operation::Value {
                        opcode: 39, a, b, ..
                    } => flow.cell(read(a)?, read(b)?),
                    Operation::Value {
                        opcode: 36,
                        b: target,
                        c,
                        ..
                    } => {
                        for i in 0..c >> 16 {
                            if let Some(value) = parameter(target, i) {
                                flow.join(read((c & 0xffff) + i)?, value);
                            } else if read_outside.contains(&(i << 16 | target)) {
                                flow.join(0, read((c & 0xffff) + i)?);
                            }
                        }
                    }
                    Operation::Value { opcode: 86, b, c, .. } => {
                        flow.join(0, read(b)?);
                        flow.join(written, parameter(c & 0xffff, c >> 16).unwrap_or(0));
                    }
                    Operation::Call {
                        target, arguments, ..
                    } => {
                        for i in 0..arguments >> 16 {
                            if let Some(value) = parameter(target, i) {
                                flow.join(read((arguments & 0xffff) + i)?, value);
                            }
                        }
                        flow.join(written, result(target));
                    }
                    Operation::Return { register } => flow.join(read(register)?, result(id)),
                    // An element read or the length leaves the list alone.
                    Operation::Value {
                        opcode: 81 | 83, ..
                    }
                    | Operation::Value {
                        opcode: 84, c: 0, ..
                    } => flow.join(0, written),
                    other => {
                        values::reads(other, |register| {
                            if let Some(value) = read(register) {
                                flow.join(0, value);
                            }
                        });
                        for (slot, register) in values::writes(other).into_iter().enumerate() {
                            if register.is_some() {
                                flow.join(0, base[id] + values.written(pc, slot));
                            }
                        }
                    }
                }
                Some(())
            };
            follow();
        }
    }
    for (id, tables) in found.iter_mut().enumerate() {
        tables.retain(|table| {
            let list = base[id] + webs[id].written(table.start, 0);
            flow.find(list) != flow.find(0)
        });
    }
    let elements: usize = found.iter().flatten().map(|table| table.words.len()).sum();
    if elements < MIN_PROGRAM_ELEMENTS {
        found.iter_mut().for_each(Vec::clear);
    }
    found
}
