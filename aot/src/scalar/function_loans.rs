// SilicTS functions that a list lends. Project license not selected.
//! A list such as `handlers[state](x)` owns its functions. A call that first
//! compares the function with the ones that the program shows needs no owner of
//! its own for that. The runtime names the function of the element, and the
//! register stays empty. Only the general call takes the element from the list.
//!
//! Until then nothing may change the list. `quiet` lists all that can stand
//! between the SEQ_GET and the last use. An element that is no function, a
//! missing one and another kind of list take the normal way at once.
use super::{fast_status, refs::Staged, strings, variable_records, Analysis, Function, Kind, Operation};
use crate::values::{reads, successors, writes};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write;

struct Loan {
    /// The registers of the list, of its i32 index and of the function.
    list: usize,
    index: usize,
    register: usize,
    /// Nothing else reads the index, so its slot can stay as it is.
    private: bool,
}

#[derive(Default)]
pub(super) struct Loans {
    /// SEQ_GET -> what it lends.
    loans: BTreeMap<usize, Loan>,
    /// Each instruction that reads such a register -> the SEQ_GET.
    uses: BTreeMap<usize, usize>,
}

/// A FUNCTION_TEST or CLOSURE_CAPTURE of the register, which needs no owner.
fn asks(operation: Operation, register: usize) -> bool {
    matches!(operation, Operation::Value { opcode: 85 | 86, a, b, .. } if b == register && a != register)
}

/// Whether the function gives up this register in front of the instruction.
fn gives_up(f: &Function, pc: usize, register: usize) -> bool {
    f.releases_at(pc).any(|row| (row.first as usize..row.first as usize + 32).contains(&register)
        && row.dead & 1 << (register - row.first as usize) != 0)
}

/// Whether the list keeps its elements through this instruction. No value that
/// an operation here drops can own the list, and no drop runs application code.
fn quiet(f: &Function, a: &Analysis, pc: usize, list: usize) -> bool {
    let operation = f.blocks[pc].operation;
    !a.resumes.contains(&pc) && !writes(operation).contains(&Some(list)) && (a.pure[pc] || match operation {
        Operation::Branch { .. } | Operation::Jump { .. } => true,
        Operation::Value { opcode: 0 | 38 | 85 | 86, .. } | Operation::Value { opcode: 3, c: 0, .. } => true,
        Operation::Value { opcode: 73, c, .. } => variable_records::is_scalar(c),
        _ => false,
    })
}

/// All uses of the function that the SEQ_GET at `site` reads. None if the list
/// can change before one of them, or if a use comes after a general one.
fn follow(f: &Function, a: &Analysis, site: usize, register: usize, list: usize) -> Option<BTreeSet<usize>> {
    let mut uses = BTreeSet::new();
    let mut seen = BTreeSet::new();
    let mut work = vec![(site + 1, true)];
    while let Some((pc, mut lent)) = work.pop() {
        if pc == site || pc >= f.blocks.len() || !seen.insert((pc, lent)) { continue; }
        let operation = f.blocks[pc].operation;
        let mut is_used = false;
        reads(operation, |r| is_used |= r == register);
        lent &= !gives_up(f, pc, list);
        if is_used {
            if !lent { return None; }
            uses.insert(pc);
            lent = asks(operation, register);
        }
        lent &= quiet(f, a, pc, list);
        if let Some(catch) = f.blocks[pc].catch { work.push((catch.block, false)); }
        if writes(operation).contains(&Some(register)) { continue; }
        successors(f, pc, |next| work.push((next, lent)));
    }
    Some(uses)
}

/// Whether one of the uses can read what the register holds at `from`.
fn reaches(f: &Function, from: usize, register: usize, uses: &BTreeSet<usize>) -> bool {
    let mut seen = vec![false; f.blocks.len()];
    let mut work = vec![from];
    while let Some(pc) = work.pop() {
        if pc >= f.blocks.len() || std::mem::replace(&mut seen[pc], true) { continue; }
        if uses.contains(&pc) { return true; }
        if let Some(catch) = f.blocks[pc].catch { work.push(catch.block); }
        if !writes(f.blocks[pc].operation).contains(&Some(register)) { successors(f, pc, |next| work.push(next)); }
    }
    false
}

impl Loans {
    pub(super) fn plan(f: &Function, a: &Analysis, staged: &Staged) -> Self {
        let mut result = Self::default();
        if cfg!(feature = "ownership-elision") || f.verified_tags.is_empty() || !a.native_strings { return result; }
        if !f.blocks.iter().any(|block| matches!(block.operation, Operation::Value { opcode: 85, .. })) { return result; }
        let mut count = vec![0usize; f.registers];
        let mut defs = vec![Vec::new(); f.registers];
        let mut caught = vec![false; f.registers];
        for block in &f.blocks {
            reads(block.operation, |r| count[r] += 1);
            for r in writes(block.operation).into_iter().flatten() { defs[r].push(block.pc); }
            if let Some(catch) = &block.catch { caught[catch.register] = true; }
        }
        for block in &f.blocks {
            let Operation::Value { opcode: 81, a: register, b: list, c: index } = block.operation else { continue };
            // A handler or a default can leave the index in the frame alone.
            if register < f.arity || caught[register] || register == list || a.kinds[register].native()
                || a.kinds[index] != Kind::Primitive(6) || caught[index] || a.defaults.iter().any(|default| default.register == index)
                || a.pure[block.pc] || staged.load(block.pc).is_some()
            {
                continue;
            }
            let Some(uses) = follow(f, a, block.pc, register, list) else { continue };
            // A generic FUNCTION_TEST reads the frame. The loan leaves that
            // slot empty, so each test must use the native function reader.
            let mut tests = uses.iter().filter_map(|&pc| match f.blocks[pc].operation {
                op @ Operation::Value { opcode: 85, .. } => Some(op),
                _ => None,
            }).peekable();
            if tests.peek().is_none() || !tests.all(|op| matches!(strings::read(f, op), Some(strings::Read::Function { .. }))) {
                continue;
            }
            // The register can hold other values elsewhere.
            if defs[register].iter().filter(|&&pc| pc != block.pc).any(|&pc| {
                let mut shared = false;
                successors(f, pc, |next| shared |= reaches(f, next, register, &uses));
                shared
            }) { continue; }
            result.uses.extend(uses.into_iter().map(|pc| (pc, block.pc)));
            let private = index >= f.arity && defs[index].len() == 1 && count[index] == 1;
            result.loans.insert(block.pc, Loan { list, index, register, private });
        }
        result
    }

    /// Each read that takes its index from the native local.
    pub(super) fn consumers(&self) -> impl Iterator<Item = usize> + '_ { self.loans.keys().copied() }

    pub(super) fn entry(&self, out: &mut String) {
        if !self.loans.is_empty() { out.push_str("  %fn_loan_element = alloca { ptr, i32 }\n"); }
        for site in self.loans.keys() {
            writeln!(out, "  %fn_loan_{site} = alloca i32\n  store i32 -1, ptr %fn_loan_{site}
  %fn_loan_at_{site} = alloca i32\n  store i32 0, ptr %fn_loan_at_{site}").unwrap();
        }
    }

    /// Ask the list for the function. The builder ends in the normal read.
    /// `publish` writes back the native locals that other code still reads
    /// from the frame, except those that its argument names.
    pub(super) fn emit(&self, out: &mut String, pc: usize, publish: impl FnOnce(&mut String, &dyn Fn(usize) -> bool)) {
        let Some(loan) = self.loans.get(&pc) else { return };
        writeln!(out, "  %fn_index_{pc} = load i32, ptr %r{}
  store i32 %fn_index_{pc}, ptr %fn_loan_at_{pc}
  %fn_lookup_{pc} = call i32 @uvm_aot_list_function(ptr %ctx, i32 {}, i32 {}, i32 %fn_index_{pc})
  store i32 %fn_lookup_{pc}, ptr %fn_loan_{pc}
  %fn_loan_some_{pc} = icmp ne i32 %fn_lookup_{pc}, -1
  br i1 %fn_loan_some_{pc}, label %lend_{pc}, label %own_function_{pc}, !prof !3
lend_{pc}:", loan.index, loan.register, loan.list).unwrap();
        publish(out, &|r| r == loan.index && loan.private);
        writeln!(out, "  %fn_loan_count_{pc} = load i32, ptr %pending
  %fn_loan_counted_{pc} = add i32 %fn_loan_count_{pc}, 1
  store i32 %fn_loan_counted_{pc}, ptr %pending
  br label %pc_{}
own_function_{pc}:", pc + 1).unwrap();
    }

    /// `%closure_{pc}`, the function that a FUNCTION_TEST compares. False if
    /// the register always holds it.
    pub(super) fn ask(&self, out: &mut String, pc: usize) -> bool {
        let Some(site) = self.uses.get(&pc) else { return false };
        writeln!(out, "  %asked_{pc} = load i32, ptr %fn_loan_{site}
  %asked_lent_{pc} = icmp ne i32 %asked_{pc}, -1
  br label %ask_from_{pc}
ask_from_{pc}:
  br i1 %asked_lent_{pc}, label %ask_done_{pc}, label %ask_register_{pc}, !prof !3
ask_register_{pc}:
  %asked_closure_{pc} = call i32 @uvm_aot_closure_function(ptr %ctx, i32 {})
  br label %ask_done_{pc}
ask_done_{pc}:
  %closure_{pc} = phi i32 [ %asked_{pc}, %ask_from_{pc} ], [ %asked_closure_{pc}, %ask_register_{pc} ]", self.loans[site].register).unwrap();
        true
    }

    /// `%checked_{pc}`, the status of a CLOSURE_CAPTURE of a lent function. Its
    /// test has succeeded, and only a function that the list lends can do
    /// that. The helper checks the function again.
    pub(super) fn capture(&self, out: &mut String, pc: usize, operation: Operation) -> bool {
        let (Some(site), Operation::Value { opcode: 86, a, c, .. }) = (self.uses.get(&pc), operation) else { return false };
        writeln!(out, "  %lent_at_{pc} = load i32, ptr %fn_loan_at_{site}
  %checked_{pc} = call i32 @uvm_aot_list_capture(ptr %ctx, i32 {a}, i32 {}, i32 %lent_at_{pc}, i32 {c})", self.loans[site].list).unwrap();
        true
    }

    /// Any other use needs the function in its register.
    pub(super) fn take(&self, out: &mut String, f: &Function, pc: usize) {
        let Some(site) = self.uses.get(&pc) else { return };
        let loan = &self.loans[site];
        if asks(f.blocks[pc].operation, loan.register) { return; }
        writeln!(out, "  %taken_{pc} = load i32, ptr %fn_loan_{site}
  %taken_lent_{pc} = icmp ne i32 %taken_{pc}, -1
  br i1 %taken_lent_{pc}, label %take_{pc}, label %took_{pc}
take_{pc}:
  store i32 -1, ptr %fn_loan_{site}
  %taken_at_{pc} = load i32, ptr %fn_loan_at_{site}
  %take_status_{pc} = call i32 @uvm_aot_seq_get_open(ptr %ctx, i32 {}, i32 {}, i32 %taken_at_{pc}, i32 0, ptr %fn_loan_element)", loan.register, loan.list).unwrap();
        let status = format!("take_status_{pc}");
        fast_status(out, &status, &status, &format!("took_{pc}"));
        writeln!(out, "took_{pc}:").unwrap();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ir::{Block, CatchTarget, Operation::*, Program};
    use uvm_runtime::aot::{self, SuspendMask, MOVE_OWNED};

    fn value(opcode: u8, a: usize, b: usize, c: usize) -> Operation { Value { opcode, a, b, c } }

    /// `const f = list[i & i]; return f === known ? its variable : f(i)`, with
    /// the list in register 0, i in 1 and room for more at 2, 5 and 8.
    fn fixture() -> Program {
        let blocks = [
            value(60, 8, 1, 6 | 7 << 8 | 1 << 16),
            value(81, 2, 0, 8), value(3, 6, 1, 0), value(85, 3, 2, 1), Branch { register: 3, when_false: 8 },
            value(3, 6, 1, 0), value(86, 4, 2, 1), Return { register: 4 },
            value(3, 6, 1, 0), value(40, 5, 2, 1 << 16 | 6), Return { register: 5 },
        ].into_iter().enumerate().map(|(pc, operation)| Block { pc, operation, catch: None }).collect();
        let mut program = Program {
            constants: vec![aot::Constant::Undefined], fingerprint: 1, abi_version: aot::TYPED_ABI_VERSION,
            functions: vec![Function {
                name: "pick".into(), registers: 9, arity: 2,
                verified_tags: vec![None, Some(11), None, Some(2), Some(11), None, Some(11), None, Some(11)],
                suspensions: vec![], releases: vec![], bindings: Default::default(), captures: 0, is_async: false, is_generator: false,
                receives_this: false, rest_index: None, handlers: vec![], blocks,
            }],
        };
        program.functions[0].bindings.cell_tags = vec![None; 9];
        // The function that the test names, with one captured i32.
        program.functions.push(Function {
            name: "known".into(), registers: 2, arity: 2, verified_tags: vec![Some(11); 2],
            suspensions: vec![], releases: vec![], bindings: Default::default(), captures: 1, is_async: false, is_generator: false,
            receives_this: false, rest_index: None, handlers: vec![],
            blocks: vec![Block { pc: 0, operation: Return { register: 0 }, catch: None }],
        });
        for f in &mut program.functions { f.bindings.machine_numbers = true; }
        program
    }

    fn text(edit: impl FnOnce(&mut Function)) -> String {
        let mut program = fixture();
        edit(&mut program.functions[0]);
        let triple = "x86_64-pc-windows-msvc";
        let layout = crate::layout::for_target(triple, false).unwrap();
        crate::emit_linked_llvm(&program, triple, false, true, false, layout).unwrap().0
    }

    fn lends(edit: impl FnOnce(&mut Function)) -> bool { text(edit).contains("call i32 @uvm_aot_list_function(") }

    #[test]
    fn a_test_and_a_capture_leave_the_function_in_its_list() {
        let ir = text(|_| {});
        let at = |part: &str| ir.find(part).unwrap_or_else(|| panic!("{part} in {ir}"));
        assert!(ir.contains("%fn_loan_1 = alloca i32"));
        assert!(at("call i32 @uvm_aot_list_function(ptr %ctx, i32 2, i32 0, i32 %fn_index_1)") < at("call i32 @uvm_aot_seq_get"));
        assert!(ir.contains("call i32 @uvm_aot_list_capture(ptr %ctx, i32 4, i32 0, i32 %lent_at_6, i32 1)"));
        assert!(!ir.contains("call i32 @uvm_aot_closure_capture("));
        assert!(at("take_9:") < at("call i32 @uvm_aot_seq_get_open(ptr %ctx, i32 2, i32 0, i32 %taken_at_9, i32 0, ptr %fn_loan_element)"));
        assert!(at("took_9:") < at("call i32 @uvm_aot_invoke("));
    }

    #[test]
    fn whatever_can_change_the_list_ends_the_loan() {
        for pc in [2u16, 5, 8] {
            let at = usize::from(pc);
            let refuse: [(&str, Operation); 8] = [
                ("a store in a list", value(82, 1, 0, 1)),
                ("a method of a list", value(84, 7, 0, 1 << 16 | 1)),
                ("a call", Call { target: 0, destination: 7, arguments: 2 << 16 }),
                ("a call of a value", value(40, 7, 6, 0)),
                ("a value operation", value(55, 7, 2, 3 << 16 | 3)),
                ("a store in a variable", value(39, 0, 1, 0)),
                ("another list", value(3, 0, 7, 0)),
                ("the only owner of the list", value(3, 7, 0, MOVE_OWNED)),
            ];
            for (name, operation) in refuse { assert!(!lends(|f| f.blocks[at].operation = operation), "{name} at {pc}"); }
            assert!(!lends(|f| f.releases.push(SuspendMask { pc, first: 0, dead: 1 })), "a release at {pc}");
            // A checkpoint frees only what nothing holds, and the frame holds the list.
            for operation in [value(0, 7, 0, 0), Poll] {
                assert!(lends(|f| f.blocks[at].operation = operation), "{operation:?} at {pc}");
            }
        }
    }

    #[test]
    fn another_value_in_the_same_register_is_no_part_of_the_loan() {
        let other = value(3, 2, 7, 0);
        assert!(!lends(|f| f.blocks[2].operation = other), "nothing reads the element");
        let ir = text(|f| f.blocks[8].operation = other);
        assert!(ir.contains("call i32 @uvm_aot_list_capture(") && !ir.contains("take_9:"), "the call reads the other function");
        let ir = text(|f| f.blocks[5].operation = other);
        assert!(ir.contains("call i32 @uvm_aot_closure_capture(") && ir.contains("take_9:"), "the capture reads the other function");
        // Both functions can arrive at the call.
        assert!(!lends(|f| (f.blocks[5].operation, f.blocks[6].operation) = (other, Jump { target: 9 })));
    }

    #[test]
    fn other_uses_and_other_reads_keep_the_function_in_its_register() {
        assert!(!lends(|f| f.verified_tags[3] = None), "a checked function test needs the owned slot");
        assert!(!lends(|f| f.blocks[10].operation = Return { register: 2 }), "a use after the call");
        assert!(!lends(|f| f.blocks[9].catch = Some(CatchTarget { block: 7, register: 2 })), "a handler that writes the register");
        assert!(!lends(|f| {
            f.blocks[9].catch = Some(CatchTarget { block: 10, register: 7 });
            f.blocks[10].operation = Return { register: 2 };
        }), "a handler that reads it");
        assert!(!lends(|f| { f.blocks[1].operation = value(81, 2, 0, 0); }), "an index that is no i32");
        assert!(!lends(|f| f.blocks[3].operation = value(68, 3, 2, 1)), "no test of a function");
        assert!(!lends(|f| f.is_generator = true), "a generator can stop in between");
        assert!(lends(|f| f.blocks[9].operation = Return { register: 2 }), "a copy takes the function first");
    }
}
