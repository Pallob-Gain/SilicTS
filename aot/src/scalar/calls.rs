// SilicTS native calls between fixed functions. Project license not selected.
// A function that a direct call enters gets a private body. Its verified
// scalar parameters arrive as native arguments, and they reach the frame only
// where a managed operation reads them. A scalar result leaves in storage of
// the caller, and any other result in its register, from which it moves to the
// caller at once. Every check stays that of the general call:
// uvm_aot_open_call is uvm_aot_prepare_call followed by the check at the entry
// of the callee. The caller keeps the owners of the arguments that it lends,
// and the callee holds plain copies of them. uvm_aot_close_call releases only
// the registers that can own something. The exported entry remains for hosts
// and other forms of a call. `calls/closures.rs` enters the same bodies
// through a function value.
pub(crate) mod closures;

use super::{bare::Bare, spills, strings, Analysis, Function, Kernel, Kind, Operation};
use crate::{ir::Program, primitive, values::successors};
use std::fmt::Write;
use uvm_runtime::{aot::{self, Constant}, kernel::layout::Layout10};

/// What a body that ended well hands to its caller.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Returned {
    /// Every end delivers undefined.
    Nothing,
    /// The canonical bits of one kind, in the storage of the caller.
    Scalar(Kind),
    /// A register of the body, or the runtime after a merged call.
    Managed,
}

#[derive(Debug)]
pub(crate) struct Body {
    parameters: Vec<(usize, Kind)>,
    pub(crate) returned: Returned,
    /// The register of a managed result if every RETURN names the same one.
    source: Option<usize>,
    /// A closure names this function.
    closure: bool,
    /// Only closures do. The frame then holds the scalar parameters as well.
    framed: bool,
    /// The form of this function that a direct call enters without a frame.
    bare: Option<Bare>,
}

/// The status of a body fits the low byte. A body that ended well and holds
/// no result in the runtime adds its deferred charges above it.
const STATUS_BITS: u32 = 8;

fn passes(kind: Kind) -> bool {
    matches!(kind, Kind::Number | Kind::Bool | Kind::Primitive(_))
}

/// Whether this RETURN delivers undefined on every path.
pub(super) fn returns_nothing(program: &Program, f: &Function, pc: usize) -> bool {
    let Some(block) = f.blocks.get(pc) else { return false };
    let Operation::Return { register } = block.operation else { return false };
    pc.checked_sub(1).is_some_and(|load| matches!(f.blocks[load].operation,
        Operation::Value { opcode: 0, a, b, .. } if a == register
            && matches!(program.constants[b], Constant::Undefined)))
        && !f.blocks.iter().any(|from| from.catch.is_some_and(|catch| catch.block == pc)
            || match from.operation {
                Operation::Jump { target } => target == pc,
                Operation::Branch { when_false, .. } => when_false == pc,
                _ => false,
            })
}

pub(super) fn returned(program: &Program, f: &Function) -> (Returned, Option<usize>) {
    let mut reached = vec![false; f.blocks.len()];
    let mut work = vec![0];
    let mut result = None;
    let mut sources = Vec::new();
    while let Some(pc) = work.pop() {
        if pc >= reached.len() || std::mem::replace(&mut reached[pc], true) { continue; }
        if let Some(catch) = f.blocks[pc].catch { work.push(catch.block); }
        successors(f, pc, |next| work.push(next));
        let Operation::Return { register } = f.blocks[pc].operation else { continue };
        if !sources.contains(&register) { sources.push(register); }
        let this = match super::verified_kind(f, register) {
            _ if f.verified_tags[register] == Some(5) || returns_nothing(program, f, pc) => Returned::Nothing,
            Some(kind) if passes(kind) => Returned::Scalar(kind),
            _ => Returned::Managed,
        };
        if result.replace(this).is_some_and(|prior| prior != this) { result = Some(Returned::Managed); }
    }
    let source = if let [source] = sources[..] { Some(source) } else { None };
    (result.unwrap_or(Returned::Managed), source)
}

/// Whether a register can hold text or another owner. The verifier derives
/// one fact for every value that the register ever has.
fn owns(f: &Function, r: usize) -> bool { !f.storage_free(r) }

/// The registers of each body that can own something, for the end of a call.
/// A call that lends all such arguments uses the list without parameters.
pub(crate) fn lists(out: &mut String, program: &Program, bodies: &[Option<Body>]) {
    for (id, _) in bodies.iter().enumerate().filter(|(_, body)| body.is_some()) {
        let f = &program.functions[id];
        for (name, first) in [("owned", 0), ("locals", f.arity)] {
            let list: Vec<_> = (first..f.registers).filter(|&r| owns(f, r)).collect();
            writeln!(out, "@uvm_{name}_{id} = private unnamed_addr constant [{} x i8] [i8 {}{}]", list.len() + 1, list.len(),
                list.iter().map(|r| format!(", i8 {r}")).collect::<String>()).unwrap();
        }
    }
}

/// The functions of a fixed program that direct calls enter with a frame, or
/// that a call can enter through a function value. A
/// kernel has its own native form, and its framed call is only a fallback.
pub(crate) fn plan(program: &Program, kernels: &[Option<Kernel>], bare: &[Option<Bare>]) -> Vec<Option<Body>> {
    let mut called = vec![false; program.functions.len()];
    for block in program.functions.iter().flat_map(|f| &f.blocks) {
        if let Operation::Call { target, .. } = block.operation { called[target] = true; }
    }
    let named = closures::named(program);
    program.functions.iter().enumerate().map(|(id, f)| {
        ((called[id] || named[id]) && kernels[id].is_none() && !f.is_async && !f.is_generator && f.rest_index.is_none()
            && f.suspensions.is_empty() && f.verified_tags.len() == f.registers && f.registers <= 255)
            .then(|| {
                let (returned, source) = returned(program, f);
                Body {
                    parameters: (0..f.arity).filter_map(|r| {
                        super::verified_kind(f, r).filter(|&kind| passes(kind)).map(|kind| (r, kind))
                    }).collect(),
                    returned, source, closure: named[id], framed: !called[id],
                    // Both forms deliver the same kind. Only the other form
                    // can know the kind of a result that comes from a call.
                    bare: bare[id].clone().filter(|bare| returned == bare.delivered() || returned == Returned::Managed && bare.result.is_some()),
                }
            })
    }).collect()
}

/// The calls whose scalar result can stay in a native local. The analysis of
/// the caller plans its writeback like that of a scalar instruction.
pub(crate) fn results(f: &Function, bodies: &[Option<Body>]) -> Vec<bool> {
    f.blocks.iter().map(|block| matches!(block.operation, Operation::Call { target, .. }
        if bodies.get(target).and_then(Option::as_ref)
            .is_some_and(|body| matches!(body.returned, Returned::Scalar(_))))).collect()
}

/// The body that the framed call at `pc` enters.
pub(super) fn at<'a>(
    f: &Function, analysis: &Analysis, bodies: &'a [Option<Body>], pc: usize,
) -> Option<&'a Body> {
    let Operation::Call { target, destination, .. } = f.blocks[pc].operation else { return None };
    if analysis.pure[pc] || analysis.property_reads[pc] || analysis.optional_reads.contains_key(&pc)
        || f.registers > 256
    {
        return None;
    }
    let body = bodies.get(target)?.as_ref()?;
    let kind = analysis.kinds[destination];
    let fits = match body.returned {
        Returned::Managed => true,
        Returned::Nothing => f.bindings.discards(pc)
            || spills::frame_scalar(f, &analysis.kinds, destination) == Some(5),
        Returned::Scalar(result) => !kind.native() || kind == result && analysis.native_results[pc],
    };
    fits.then_some(body)
}

/// The scalar arguments that the framed call at `pc` can take from the native
/// locals of the caller alone.
pub(super) fn native_arguments(
    program: &Program, f: &Function, analysis: &Analysis, bodies: &[Option<Body>], pc: usize,
) -> Vec<usize> {
    let Some(body) = at(f, analysis, bodies, pc) else { return Vec::new() };
    let Operation::Call { target, destination, arguments } = f.blocks[pc].operation else { return Vec::new() };
    if let Some(bare) = body.bare(f, analysis, pc) {
        return bare.scalars(arguments & 0xffff).filter(|&(register, kind)| analysis.kinds[register] == kind)
            .map(|(register, _)| register).collect();
    }
    let window = Window::new(body, f, program.prepared_window(f, target, arguments, pc, destination));
    if window.counted { return Vec::new(); }
    body.parameters.iter().filter(|&&(parameter, kind)| analysis.kinds[window.first + parameter] == kind)
        .map(|&(parameter, _)| window.first + parameter).collect()
}

/// How the arguments of one call reach the frame of the callee.
struct Window {
    first: usize,
    /// The arguments that the caller lends, and those of them whose slot in
    /// the caller dies with the call (`aot::open_frame`).
    lent: u8,
    owner: u8,
    /// A plain count of lent arguments, which includes the scalar ones.
    counted: bool,
    /// The arguments that can hold text.
    texts: u32,
    /// The arguments that get an owner of their own.
    owned: u32,
    /// Other arguments that own nothing, with their exact tag.
    copied: Vec<(usize, u8)>,
}

impl Window {
    /// `window` has the proofs of `Program::prepared_window`.
    fn new(body: &Body, caller: &Function, window: usize) -> Self {
        let (first, count) = (window & 0xffff, window >> 16 & 0x3f);
        let all = window & aot::BORROW_SUFFIX != 0;
        let owners = (window & aot::CALL_OWNER_MASK) >> aot::CALL_OWNER_SHIFT;
        let mut result = Self {
            first, lent: 0, counted: all && count > aot::CALL_OWNER_BITS, texts: 0, owned: 0, copied: Vec::new(),
            owner: if all || window & aot::CALL_TAKE_MIXED != 0 { owners as u8 } else { 0 },
        };
        if result.counted { result.lent = count as u8; }
        for index in (0..count).filter(|&index| body.passed(index).is_none()) {
            if owns(caller, first + index) { result.texts |= 1 << index; }
            if result.counted { continue; }
            if all || index < aot::CALL_OWNER_BITS && owners & (1 << index) != 0 {
                result.lent |= aot::CALL_LENT_MASK | 1 << index;
            } else if let Some(tag) = caller.verified_tags[first + index].filter(|_| !owns(caller, first + index)) {
                result.copied.push((index, tag));
            } else {
                result.owned |= 1 << index;
            }
        }
        result
    }

    /// Whether the caller keeps the owner of every argument that can have one.
    fn lends_owners(&self, callee: &Function) -> bool {
        self.counted || (0..callee.arity).all(|r| !owns(callee, r)
            || r < aot::CALL_OWNER_BITS && self.lent & (1 << r) != 0)
    }
}

impl Returned {
    /// Store a scalar result, whose bits are in `%produced_bits`, or undefined.
    #[allow(clippy::too_many_arguments)]
    fn deliver(
        self, out: &mut String, f: &Function, analysis: &Analysis, pc: usize, destination: usize, next: &str, layout: Layout10,
    ) {
        match self {
            _ if f.bindings.discards(pc) => {}
            Self::Nothing => {
                let slot = strings::slot(out, &format!("nothing_{pc}"), destination, layout.pointer_bytes == 4);
                writeln!(out, "  store i8 {}, ptr {slot}, align 4", layout.tag_undefined).unwrap();
            }
            Self::Scalar(kind) if analysis.kinds[destination].native() => {
                // A read that needed no frame leaves its bits in the same place.
                writeln!(out, "  br label %return_reload_{pc}\nreturn_reload_{pc}:").unwrap();
                super::produced_bits(out, pc, destination, kind);
                writeln!(out, "  store i1 true, ptr %dirty_{destination}").unwrap();
            }
            Self::Scalar(kind) => {
                writeln!(out, "  %produced_raw_{pc} = load i64, ptr %produced_bits").unwrap();
                let bits = format!("%produced_raw_{pc}");
                if spills::frame_scalar(f, &analysis.kinds, destination).is_some() {
                    spills::store_frame_bits(out, kind, destination, &bits, &format!("returned_{pc}"), layout);
                } else {
                    // The old value of a shared slot can own something.
                    let value = native(out, kind, &bits, &format!("returned_{pc}"));
                    match kind {
                        Kind::Number => writeln!(out, "  %returned_status_{pc} = call i32 @uvm_aot_set_number(ptr %ctx, i32 {destination}, double {value})").unwrap(),
                        Kind::Bool => writeln!(out, "  %returned_flag_{pc} = zext i1 {value} to i32\n  %returned_status_{pc} = call i32 @uvm_aot_set_bool(ptr %ctx, i32 {destination}, i32 %returned_flag_{pc})").unwrap(),
                        Kind::Primitive(k) => writeln!(out, "  %returned_status_{pc} = call i32 @uvm_aot_set_primitive(ptr %ctx, i32 {destination}, i32 {k}, i64 {bits})").unwrap(),
                        _ => unreachable!(),
                    }
                    super::fast_status(out, &format!("returned_status_{pc}"), &format!("returned_{pc}"), next);
                    return;
                }
            }
            Self::Managed => unreachable!(),
        }
        writeln!(out, "  br label %{next}").unwrap();
    }
}

impl Body {
    /// Whether the body writes its scalar result to storage of the caller.
    pub(super) fn delivers(&self) -> bool { matches!(self.returned, Returned::Scalar(_)) }

    pub(crate) fn has_bare(&self) -> bool { self.bare.is_some() }

    /// The form without a frame, if the call at `pc` can enter it.
    pub(super) fn bare(&self, f: &Function, analysis: &Analysis, pc: usize) -> Option<&Bare> {
        let Operation::Call { arguments, destination, .. } = f.blocks[pc].operation else { return None };
        self.bare.as_ref().filter(|bare| bare.accepts(&analysis.kinds, arguments & 0xffff)
            && (self.returned == bare.delivered() || f.bindings.discards(pc) || !analysis.kinds[destination].native()))
    }

    /// Whether the body writes there, a result or the register that holds it.
    pub(super) fn stores(&self) -> bool {
        self.delivers() || self.returned == Returned::Managed && self.source.is_none()
    }

    /// Whether a caller needs that storage.
    pub(super) fn needs_storage(&self) -> bool { self.stores() || self.bare.as_ref().is_some_and(|bare| bare.result.is_some()) }

    /// Whether the body has a parameter for that storage.
    fn has_storage(&self) -> bool { self.framed || self.stores() }

    /// Whether a parameter can stay in its native local.
    pub(super) fn arrives(&self, analysis: &Analysis, register: usize) -> bool {
        !self.framed && self.passed(register) == Some(analysis.kinds[register])
            && !analysis.defaults.iter().any(|default| default.register == register)
            && !analysis.checked_defaults.values().any(|default| default.source == register)
            && !analysis.entry_checks.iter().any(|&(checked, _)| checked == register)
    }

    /// Bring the native arguments to where the body reads them.
    pub(super) fn receive(&self, out: &mut String, analysis: &Analysis, layout: Layout10) {
        for &(r, kind) in self.parameters.iter().filter(|_| self.framed) {
            if analysis.kinds[r] != kind { continue; }
            let name = format!("input_{r}");
            let bits = spills::frame_bits(out, kind, r, &name, layout);
            let value = native(out, kind, &bits, &name);
            writeln!(out, "  store {} {value}, ptr %r{r}\n  store i1 false, ptr %dirty_{r}", kind.llvm()).unwrap();
        }
        for &(r, kind) in self.parameters.iter().filter(|_| !self.framed) {
            let arrived = analysis.arrivals.contains(&r);
            if analysis.kinds[r] == kind {
                writeln!(out, "  store {} %input_{r}, ptr %r{r}\n  store i1 {arrived}, ptr %dirty_{r}", kind.llvm()).unwrap();
            }
            if !arrived {
                let bits = super::scalar_bits(out, kind, &format!("%input_{r}"), &format!("input_{r}"));
                spills::store_frame_bits(out, kind, r, &bits, &format!("received_{r}"), layout);
            }
        }
    }

    /// The kind of a parameter that arrives as a native argument.
    pub(super) fn passed(&self, register: usize) -> Option<Kind> {
        self.parameters.iter().find(|&&(r, _)| r == register).map(|&(_, kind)| kind)
    }

    pub(super) fn definition(&self, id: usize) -> String {
        let mut text = format!("internal i32 @uvm_aot_fn_{id}_body(ptr %ctx, ptr %position");
        for (r, kind) in self.parameters.iter().filter(|_| !self.framed) {
            write!(text, ", {} %input_{r}", kind.llvm()).unwrap();
        }
        text.push_str(if self.has_storage() { ", ptr %returned)" } else { ")" });
        text
    }

    /// RETURN of the body. False leaves it to the general path, which hands
    /// a value without a register to the runtime.
    pub(super) fn leave(
        &self, out: &mut String, analysis: &Analysis, pc: usize, register: usize, local: bool, layout: Layout10,
    ) -> bool {
        match self.returned {
            Returned::Managed => {
                if local { return false; }
                if self.source.is_none() { writeln!(out, "  store i64 {register}, ptr %returned, align 8").unwrap(); }
                writeln!(out, "  %charged_{pc} = load i32, ptr %pending
  %settled_{pc} = shl i32 %charged_{pc}, {STATUS_BITS}
  %slot_settled_{pc} = or i32 %settled_{pc}, {}
  ret i32 %slot_settled_{pc}", aot::RETURN_SLOT).unwrap();
                return true;
            }
            Returned::Nothing => {}
            Returned::Scalar(kind) => {
                let bits = if local {
                    let native = analysis.kinds[register];
                    writeln!(out, "  %result_{pc} = load {}, ptr %r{register}", native.llvm()).unwrap();
                    super::scalar_bits(out, native, &format!("%result_{pc}"), &format!("result_{pc}"))
                } else {
                    spills::frame_bits(out, kind, register, &format!("result_{pc}"), layout)
                };
                writeln!(out, "  store i64 {bits}, ptr %returned, align 8").unwrap();
            }
        }
        writeln!(out, "  %charged_{pc} = load i32, ptr %pending").unwrap();
        settle(out, &format!("{pc}"), &format!("%charged_{pc}"));
        true
    }

    fn call(&self, target: usize, arguments: &[String], returned: &str) -> String {
        let mut text = format!("call i32 @uvm_aot_fn_{target}_body(ptr %ctx, ptr %position");
        for ((_, kind), value) in self.parameters.iter().zip(arguments) {
            write!(text, ", {} {value}", kind.llvm()).unwrap();
        }
        if self.has_storage() { write!(text, ", ptr {returned}").unwrap(); }
        text.push(')');
        text
    }

    /// Open the frame of the callee and run its body. The status stays in
    /// `%callee_result_{pc}`. A scalar argument comes from its native local,
    /// or from the frame of the caller if it has none.
    #[allow(clippy::too_many_arguments)]
    fn enter(
        &self, out: &mut String, caller: &Function, analysis: &Analysis, callee: &Function, pc: usize, target: usize,
        destination: usize, window: &Window, layout: Layout10,
    ) {
        let values: Vec<_> = self.parameters.iter().map(|&(parameter, kind)| {
            let (register, name) = (window.first + parameter, format!("argument_{pc}_{parameter}"));
            if analysis.kinds[register] == kind {
                writeln!(out, "  %{name} = load {}, ptr %r{register}", kind.llvm()).unwrap();
                format!("%{name}")
            } else {
                let bits = spills::frame_bits(out, kind, register, &name, layout);
                native(out, kind, &bits, &name)
            }
        }).collect();
        let frame = aot::open_frame(window.first as u8, window.lent, destination as u8, window.owner);
        writeln!(out, "  %prepare_{pc} = call i32 @uvm_aot_open_call(ptr %ctx, i32 {target}, i32 {}, i32 {frame}, i32 {})",
            callee.registers, window.texts).unwrap();
        super::fast_status(out, &format!("prepare_{pc}"), &format!("prepare_{pc}"), &format!("call_{pc}"));
        writeln!(out, "call_{pc}:").unwrap();
        // The new frame starts right after that of the caller.
        for &(index, tag) in &window.copied {
            spills::copy_between(out, &format!("argument_{pc}_{index}"),
                (index as isize, (window.first + index) as isize - caller.registers as isize), tag, layout);
        }
        if window.owned != 0 {
            writeln!(out, "  call void @uvm_aot_own_arguments(ptr %ctx, i32 {})", window.owned).unwrap();
        }
        writeln!(out, "  %callee_result_{pc} = {}", self.call(target, &values, "%produced_bits")).unwrap();
    }

    /// The whole call of a form without a frame.
    #[allow(clippy::too_many_arguments)]
    fn emit_bare(
        &self, out: &mut String, bare: &Bare, f: &Function, id: usize, analysis: &Analysis, pc: usize, target: usize,
        destination: usize, arguments: usize, next: &str, layout: Layout10,
    ) {
        writeln!(out, "  %fits_{pc} = icmp ult i32 %call_depth, {}
  br i1 %fits_{pc}, label %call_{pc}, label %deep_{pc}, !prof !3
deep_{pc}:
  %deep_status_{pc} = call i32 @uvm_aot_attend(ptr %ctx, i32 {id}, i32 {pc}, i32 1) cold
  store i32 %deep_status_{pc}, ptr %exit_status
  br label %exit
call_{pc}:", uvm_runtime::MAX_CALL_DEPTH).unwrap();
        bare.enter(out, pc, target, arguments & 0xffff, |out, register, kind, name| {
            if analysis.kinds[register] == kind {
                writeln!(out, "  %{name} = load {}, ptr %r{register}", kind.llvm()).unwrap();
                return format!("%{name}");
            }
            let bits = spills::frame_bits(out, kind, register, name, layout);
            native(out, kind, &bits, name)
        }, layout);
        // Only a trap ends it early, and no frame has to go.
        writeln!(out, "  br i1 %callee_ok_{pc}, label %close_{pc}, label %unwind_{pc}, !prof !3
unwind_{pc}:\n  store i32 %callee_result_{pc}, ptr %exit_status\n  br label %exit\nclose_{pc}:").unwrap();
        match bare.delivered() {
            Returned::Scalar(kind) if !f.bindings.discards(pc) => {
                if analysis.kinds[destination].native() {
                    writeln!(out, "  store {} %bare_value_{pc}, ptr %r{destination}\n  store i1 true, ptr %dirty_{destination}\n  br label %{next}", kind.llvm()).unwrap();
                    return;
                }
                let bits = super::scalar_bits(out, kind, &format!("%bare_value_{pc}"), &format!("bare_{pc}"));
                writeln!(out, "  store i64 {bits}, ptr %produced_bits, align 8").unwrap();
            }
            _ => {}
        }
        bare.delivered().deliver(out, f, analysis, pc, destination, next, layout);
    }

    /// The whole call, up to `next`. The code that follows continues at
    /// `unwind_{pc}` with every end that this one does not handle. Their
    /// status, without any charge, is in `%callee_result_{pc}`. False if this
    /// form handles every end.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn emit(
        &self, out: &mut String, program: &Program, f: &Function, id: usize, analysis: &Analysis, pc: usize, target: usize,
        destination: usize, window: usize, next: &str, layout: Layout10,
    ) -> bool {
        if let (Some(bare), Operation::Call { arguments, .. }) = (self.bare(f, analysis, pc), f.blocks[pc].operation) {
            self.emit_bare(out, bare, f, id, analysis, pc, target, destination, arguments, next, layout);
            return false;
        }
        let callee = &program.functions[target];
        let window = Window::new(self, f, window);
        self.enter(out, f, analysis, callee, pc, target, destination, &window, layout);
        let done = if self.returned == Returned::Managed { aot::RETURN_SLOT } else { 0 };
        writeln!(out, "  %callee_status_{pc} = and i32 %callee_result_{pc}, {}
  %callee_ok_{pc} = icmp eq i32 %callee_status_{pc}, {done}
  br i1 %callee_ok_{pc}, label %close_{pc}, label %unwind_{pc}, !prof !3
close_{pc}:
  %callee_count_{pc} = lshr i32 %callee_result_{pc}, {STATUS_BITS}", (1 << STATUS_BITS) - 1).unwrap();
        let owned = format!("ptr @uvm_{}_{target}", if window.lends_owners(callee) { "locals" } else { "owned" });
        self.close(out, f, analysis, pc, destination, next, &owned, layout);
        writeln!(out, "unwind_{pc}:").unwrap();
        true
    }

    /// Close the frame and store the result.
    #[allow(clippy::too_many_arguments)]
    fn close(
        &self, out: &mut String, f: &Function, analysis: &Analysis, pc: usize, destination: usize,
        next: &str, owned: &str, layout: Layout10,
    ) {
        if self.returned == Returned::Managed && !f.bindings.discards(pc) {
            let source = self.source.map_or_else(|| {
                writeln!(out, "  %callee_slot_{pc} = load i64, ptr %produced_bits\n  %callee_source_{pc} = trunc i64 %callee_slot_{pc} to i32").unwrap();
                format!("%callee_source_{pc}")
            }, |source| source.to_string());
            writeln!(out, "  %closed_{pc} = call i32 @uvm_aot_close_value(ptr %ctx, i32 %callee_count_{pc}, {owned}, i32 {source}, i32 {destination})").unwrap();
            let kind = analysis.kinds[destination];
            if !kind.native() {
                super::fast_status(out, &format!("closed_{pc}"), &format!("closed_{pc}"), next);
                return;
            }
            super::fast_status(out, &format!("closed_{pc}"), &format!("closed_{pc}"), &format!("closed_reload_{pc}"));
            writeln!(out, "closed_reload_{pc}:").unwrap();
            super::load_scalar(out, destination, kind, &format!("closed_value_{pc}"), "primitive_reload_trap");
            writeln!(out, "  store i1 false, ptr %dirty_{destination}\n  br label %{next}").unwrap();
            return;
        }
        writeln!(out, "  call void @uvm_aot_close_call(ptr %ctx, i32 %callee_count_{pc}, {owned})").unwrap();
        self.returned.deliver(out, f, analysis, pc, destination, next, layout);
    }

    /// The exported entry for hosts, closures and the general call.
    pub(crate) fn entry(&self, out: &mut String, id: usize, layout: Layout10) {
        writeln!(out, "\n; The managed entry of a function with a native body.\ndefine i32 @uvm_aot_fn_{id}(ptr %ctx) {{\nentry:").unwrap();
        if self.has_storage() { out.push_str("  %returned = alloca i64, align 8\n"); }
        writeln!(out, "  %position = call ptr @uvm_aot_enter(ptr %ctx, i32 {id}, i32 0)
  %entered = icmp ne ptr %position, null
  br i1 %entered, label %enter_ok, label %enter_failed, !prof !3
enter_failed:
  ret i32 2
enter_ok:").unwrap();
        let values = if self.framed { Vec::new() } else { self.unframed(out, layout) };
        writeln!(out, "  %status = {}", self.call(id, &values, "%returned")).unwrap();
        let tag = match self.returned {
            Returned::Managed => {
                writeln!(out, "  %code = and i32 %status, {}\n  %good = icmp eq i32 %code, {}\n  br i1 %good, label %deliver, label %other, !prof !3\nother:\n  ret i32 %status\ndeliver:",
                    (1 << STATUS_BITS) - 1, aot::RETURN_SLOT).unwrap();
                let source = self.source.map_or_else(|| {
                    out.push_str("  %slot = load i64, ptr %returned, align 8\n  %source = trunc i64 %slot to i32\n");
                    "%source".to_owned()
                }, |source| source.to_string());
                writeln!(out, "  %charged = lshr i32 %status, {STATUS_BITS}\n  %result = call i32 @uvm_aot_return_counted(ptr %ctx, i32 {source}, i32 %charged)\n  ret i32 %result\n}}").unwrap();
                return;
            }
            Returned::Nothing => aot::RETURN_UNDEFINED,
            Returned::Scalar(kind) => kind.tag(),
        };
        writeln!(out, "  %code = and i32 %status, {}\n  %good = icmp eq i32 %code, 0\n  br i1 %good, label %deliver, label %failed, !prof !3\nfailed:\n  ret i32 %code\ndeliver:", (1 << STATUS_BITS) - 1).unwrap();
        let bits = if self.returned == Returned::Nothing { "0" } else {
            out.push_str("  %bits = load i64, ptr %returned, align 8\n");
            "%bits"
        };
        writeln!(out, "  %charged = lshr i32 %status, {STATUS_BITS}\n  %result = call i32 @uvm_aot_return_scalar_counted(ptr %ctx, i32 {tag}, i64 {bits}, i32 %charged)\n  ret i32 %result\n}}").unwrap();
    }
}

/// End a body well and hand its charges to its caller. A countdown has none,
/// so `countdown.rs` knows this name.
fn settle(out: &mut String, name: &str, charged: &str) {
    writeln!(out, "  %settled_{name} = shl i32 {charged}, {STATUS_BITS}\n  ret i32 %settled_{name}").unwrap();
}

/// End a body whose caller waits for these canonical bits.
pub(super) fn deliver(out: &mut String, name: &str, bits: &str, charged: &str) {
    writeln!(out, "  store i64 {bits}, ptr %returned, align 8").unwrap();
    settle(out, name, charged);
}

/// Canonical bits as a value of the native type.
fn native(out: &mut String, kind: Kind, bits: &str, name: &str) -> String {
    match kind {
        Kind::Primitive(kind) => return primitive::from_bits(out, kind, bits, name),
        Kind::Number => writeln!(out, "  %{name}_number = bitcast i64 {bits} to double").unwrap(),
        Kind::Bool => writeln!(out, "  %{name}_number = trunc i64 {bits} to i1").unwrap(),
        _ => unreachable!(),
    }
    format!("%{name}_number")
}
