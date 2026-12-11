// uVM managed async jobs and timers. Project license not selected.
use super::{Result, Value};
use std::cell::RefCell;
use std::collections::VecDeque;
use std::rc::{Rc, Weak};
use std::time::{Duration, Instant};
pub(super) const MAX_ASYNC: usize = 256;
#[derive(Debug)]
pub(super) enum Callable {
    #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
    GeneratorMethod(u8),
    #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
    IteratorMethod(u8),
    Function {
        function: usize,
        captures: Vec<Value>,
    },
    Resolver {
        promise: Rc<RefCell<Promise>>,
        reject: bool,
    },
}
#[derive(Clone, Debug)]
pub(super) enum Settlement {
    Pending,
    Fulfilled(Value),
    Rejected(Value),
    Adopt(Rc<RefCell<Promise>>),
}
#[derive(Debug)]
pub(super) struct Promise {
    pub state: Settlement,
    pub handled: bool,
    pub order: u64,
    pub adoption_stage: u8,
    clock: Rc<std::cell::Cell<u64>>,
}
#[derive(Debug)]
pub(super) struct Task {
    pub function: usize,
    pub registers: Vec<Option<Value>>,
    pub pc: usize,
    pub await_pc: usize,
    pub destination: usize,
    pub ready_order: u64,
    pub registered_order: u64,
    pub waiting: Rc<RefCell<Promise>>,
    pub completion: Rc<RefCell<Promise>>,
}
#[derive(Debug)]
pub(super) struct Timer {
    pub id: u64,
    pub callback: Value,
    pub deadline: Instant,
    pub interval: Option<Duration>,
    /// An animation frame callback waits for the host's next display frame,
    /// not for its deadline; `frame_due` marks it as part of the current frame.
    pub frame: bool,
    pub frame_due: bool,
}
#[derive(Debug)]
pub(super) struct Aggregate {
    pub kind: usize,
    pub remaining: usize,
    pub values: Value,
    pub completion: Rc<RefCell<Promise>>,
}
#[derive(Debug)]
pub(super) enum ReactionAction {
    Then {
        fulfilled: Value,
        rejected: Value,
        completion: Rc<RefCell<Promise>>,
    },
    Finally {
        callback: Value,
        completion: Rc<RefCell<Promise>>,
    },
    Preserve {
        value: Value,
        rejected: bool,
        completion: Rc<RefCell<Promise>>,
    },
    Collect {
        group: Rc<RefCell<Aggregate>>,
        index: usize,
    },
}
#[derive(Debug)]
pub(super) struct Reaction {
    pub waiting: Rc<RefCell<Promise>>,
    pub registered_order: u64,
    pub ready_order: u64,
    pub action: ReactionAction,
}
#[derive(Default)]
pub(super) struct Scheduler {
    pub(super) allocations: u64,
    pub(super) gc_requested: std::cell::Cell<bool>,
    gc_checked_bytes: std::cell::Cell<usize>,
    gc_checked_allocations: std::cell::Cell<u64>,
    /// The last exact storage_bytes() with the clock and allocation count it
    /// saw. Settling a promise and queueing a task or reaction advance the
    /// clock; creating a cell, closure or promise counts an allocation; a cell
    /// store that grows calls forget_storage_bound. Every other change only
    /// shrinks the payload, so a matching figure remains an upper bound.
    storage_bound: std::cell::Cell<Option<(usize, u64, u64)>>,
    pub tasks: VecDeque<Task>,
    pub timers: Vec<Timer>,
    pub reactions: VecDeque<Reaction>,
    pub promises: Vec<Rc<RefCell<Promise>>>,
    pub cells: Vec<Weak<RefCell<Value>>>,
    pub closures: Vec<Weak<Callable>>,
    next_timer: u64,
    clock: Rc<std::cell::Cell<u64>>,
    pub depth: usize,
    /// Monotonic milliseconds passed to the current frame's callbacks.
    pub frame_time: f64,
}
impl Scheduler {
    pub fn next_order(&self) -> u64 {
        let order = self.clock.get().saturating_add(1);
        self.clock.set(order);
        order
    }

    fn prune_promises(&mut self) {
        self.promises.retain(|p| {
            Rc::strong_count(p) > 1
                || matches!(p.borrow().state, Settlement::Adopt(_))
                || (!p.borrow().handled && matches!(settlement(p), Settlement::Rejected(_)))
        });
    }

    pub fn storage_bytes(&self) -> usize {
        let bytes = self.scan_storage_bytes();
        self.storage_bound
            .set(Some((bytes, self.clock.get(), self.allocations)));
        bytes
    }
    /// An upper bound on storage_bytes() without a scan while nothing that can
    /// grow the payload happened since the last exact figure.
    pub fn storage_bound(&self) -> usize {
        match self.storage_bound.get() {
            Some((bytes, clock, allocations))
                if clock == self.clock.get() && allocations == self.allocations =>
            {
                debug_assert!(bytes >= self.scan_storage_bytes(), "async storage grew without a clock, allocation or forget");
                bytes
            }
            _ => self.storage_bytes(),
        }
    }
    pub fn forget_storage_bound(&self) {
        self.storage_bound.set(None);
    }
    fn scan_storage_bytes(&self) -> usize {
        if self.tasks.is_empty()
            && self.promises.is_empty()
            && self.cells.is_empty()
            && self.closures.is_empty()
            && self.reactions.is_empty()
        {
            return 0;
        }
        // Every live Cell/Callable/Promise is registered exactly once by the
        // constructors below. Weak entries cover cells/closures even in cycles;
        // prune_promises removes only promises with no surviving owner (or
        // preserves unhandled rejections/adoptions). Resolver-, task-, reaction-
        // and adoption-held promises therefore remain registered too.
        //
        // Charge each node's direct payload once, plus direct task/reaction
        // values. Links to other registered nodes have zero string_bytes():
        // their payload belongs to their own entry. This is the same accounting
        // as traversing all registry roots with a visited set, without allocating
        // and hashing a temporary graph on every instruction's quota check.
        let mut bytes = 0;
        for c in self.cells.iter().filter_map(Weak::upgrade) {
            bytes += c.borrow().string_bytes();
        }
        for c in self.closures.iter().filter_map(Weak::upgrade) {
            if let Callable::Function { captures, .. } = &*c {
                bytes += captures.iter().map(Value::string_bytes).sum::<usize>();
            }
        }
        for p in &self.promises {
            if let Settlement::Fulfilled(value) | Settlement::Rejected(value) = &p.borrow().state {
                bytes += value.string_bytes();
            }
        }
        for task in &self.tasks {
            bytes += task
                .registers
                .iter()
                .flatten()
                .map(Value::string_bytes)
                .sum::<usize>();
        }
        for reaction in &self.reactions {
            match &reaction.action {
                ReactionAction::Then {
                    fulfilled,
                    rejected,
                    ..
                } => {
                    bytes += fulfilled.string_bytes() + rejected.string_bytes();
                }
                ReactionAction::Finally { callback, .. } => bytes += callback.string_bytes(),
                ReactionAction::Preserve { value, .. } => bytes += value.string_bytes(),
                ReactionAction::Collect { group, .. } => {
                    bytes += group.borrow().values.string_bytes();
                }
            }
        }
        bytes
    }
    pub fn check_storage(&self) -> Result<()> {
        let bytes = self.storage_bytes();
        let previous_bytes = self.gc_checked_bytes.replace(bytes);
        let previous_allocations = self.gc_checked_allocations.replace(self.allocations);
        if bytes >= super::MAX_STRING_STORAGE_BYTES * 3 / 4
            && (bytes > previous_bytes || self.allocations != previous_allocations)
        {
            self.gc_requested.set(true);
        }
        // Pressure retry gating never bypasses the live-payload quota.
        if bytes > super::MAX_STRING_STORAGE_BYTES {
            Err("retained async value storage exceeds 4 MiB".into())
        } else {
            Ok(())
        }
    }
    pub fn promise(&mut self) -> Result<Rc<RefCell<Promise>>> {
        self.prune_promises();
        if self.promises.len() >= MAX_ASYNC {
            return Err("live promise limit exceeded (256)".into());
        }
        let p = Rc::new(RefCell::new(Promise {
            state: Settlement::Pending,
            handled: false,
            order: 0,
            adoption_stage: 0,
            clock: self.clock.clone(),
        }));
        self.promises.push(p.clone());
        self.allocations = self.allocations.saturating_add(1);
        Ok(p)
    }
    pub fn callable(&mut self, c: Callable) -> Result<Value> {
        self.closures.retain(|v| v.strong_count() > 0);
        if self.closures.len() >= MAX_ASYNC {
            return Err("live callback limit exceeded (256)".into());
        }
        let c = Rc::new(c);
        self.closures.push(Rc::downgrade(&c));
        self.allocations = self.allocations.saturating_add(1);
        Ok(Value::Callable(c))
    }
    pub fn cell(&mut self, value: Value) -> Result<Value> {
        self.cells.retain(|v| v.strong_count() > 0);
        if self.cells.len() >= MAX_ASYNC {
            return Err("live captured variable limit exceeded (256)".into());
        }
        let c = Rc::new(RefCell::new(value));
        self.cells.push(Rc::downgrade(&c));
        self.allocations = self.allocations.saturating_add(1);
        Ok(Value::Cell(c))
    }
    pub fn timer(&mut self, callback: Value, delay: f64, repeat: bool) -> Result<Value> {
        self.add_timer(callback, delay, repeat, false)
    }
    /// Run `callback` at the next display frame, after the frames already begun.
    pub fn animation_frame(&mut self, callback: Value) -> Result<Value> {
        self.add_timer(callback, 0., false, true)
    }
    fn add_timer(&mut self, callback: Value, delay: f64, repeat: bool, frame: bool) -> Result<Value> {
        if !matches!(callback, Value::Callable(_)) {
            return Err(if frame { "animation frame callback must be a function" } else { "timer callback must be a function" }.into());
        }
        if self.timers.len() >= MAX_ASYNC {
            return Err("active timer limit exceeded (256)".into());
        }
        let ms = if !delay.is_finite() || delay < 1. || delay > 2147483647. {
            1
        } else {
            delay.trunc() as u64
        };
        let duration = Duration::from_millis(ms);
        self.next_timer = self
            .next_timer
            .checked_add(1)
            .filter(|id| *id <= 9007199254740991)
            .ok_or("timer identifier limit exceeded")?;
        let id = self.next_timer;
        self.timers.push(Timer {
            id,
            callback,
            deadline: Instant::now() + duration,
            interval: repeat.then_some(duration),
            frame,
            frame_due: false,
        });
        Ok(Value::Number(id as f64))
    }
    /// True while animation frame callbacks wait for a display frame.
    pub fn frames_requested(&self) -> bool {
        self.timers.iter().any(|t| t.frame)
    }
    /// Deadline of the earliest timeout or interval. Frame callbacks wait for
    /// the host's next display frame instead.
    pub fn next_deadline(&self) -> Option<Instant> {
        self.timers.iter().filter(|t| !t.frame).map(|t| t.deadline).min()
    }
    /// True while callbacks of the current frame have not run yet.
    pub fn frame_pending(&self) -> bool {
        self.timers.iter().any(|t| t.frame_due)
    }
    /// Make every frame callback requested so far due, with the frame's time.
    /// Callbacks they request in turn wait for the following frame.
    pub fn begin_frame(&mut self, time_ms: f64) -> bool {
        self.frame_time = time_ms;
        let mut any = false;
        for timer in self.timers.iter_mut().filter(|t| t.frame) {
            timer.frame_due = true;
            any = true;
        }
        any
    }
    pub fn ready(&self) -> bool {
        if self.adoption_job().is_some() || self.reaction_job().is_some() {
            return true;
        }
        self.tasks
            .iter()
            .any(|t| !matches!(settlement(&t.waiting), Settlement::Pending))
            || self
                .timers
                .iter()
                .any(|t| if t.frame { t.frame_due } else { t.deadline <= Instant::now() })
    }
    pub fn pending(&self) -> bool {
        if self.adoption_job().is_some() || self.reaction_job().is_some() {
            return true;
        }
        // Frames come only from a display host; waiting for one does not
        // keep a headless host alive.
        self.timers.iter().any(|t| !t.frame || t.frame_due)
            || self
                .tasks
                .iter()
                .any(|t| !matches!(settlement(&t.waiting), Settlement::Pending))
    }
    pub fn adoption_job(&self) -> Option<(usize, (u64, u64))> {
        self.promises
            .iter()
            .enumerate()
            .filter_map(|(i, p)| {
                let promise = p.borrow();
                let Settlement::Adopt(next) = &promise.state else {
                    return None;
                };
                if promise.adoption_stage == 0 {
                    return Some((i, (promise.order, promise.order)));
                }
                let next = next.borrow();
                match next.state {
                    Settlement::Fulfilled(_) | Settlement::Rejected(_) => {
                        Some((i, (promise.order.max(next.order), promise.order)))
                    }
                    _ => None,
                }
            })
            .min_by_key(|(_, key)| *key)
    }
    pub fn reaction(
        &mut self,
        waiting: Rc<RefCell<Promise>>,
        action: ReactionAction,
    ) -> Result<()> {
        if self.reactions.len() >= MAX_ASYNC {
            return Err("pending Promise reaction limit exceeded (256)".into());
        }
        waiting.borrow_mut().handled = true;
        let registered_order = self.next_order();
        let ready_order = if matches!(settlement(&waiting), Settlement::Pending) {
            0
        } else {
            registered_order
        };
        self.reactions.push_back(Reaction {
            waiting,
            registered_order,
            ready_order,
            action,
        });
        Ok(())
    }
    pub fn reaction_job(&self) -> Option<(usize, (u64, u64))> {
        self.reactions
            .iter()
            .enumerate()
            .filter_map(|(i, reaction)| {
                if reaction.ready_order != 0 {
                    Some((i, (reaction.ready_order, reaction.registered_order)))
                } else {
                    let promise = reaction.waiting.borrow();
                    match promise.state {
                        Settlement::Fulfilled(_) | Settlement::Rejected(_) => {
                            Some((i, (promise.order, reaction.registered_order)))
                        }
                        _ => None,
                    }
                }
            })
            .min_by_key(|(_, key)| *key)
    }
    pub fn run_adoption(&mut self, index: usize) {
        let promise = self.promises[index].clone();
        let next = match &promise.borrow().state {
            Settlement::Adopt(next) => next.clone(),
            _ => return,
        };
        let stage = promise.borrow().adoption_stage;
        let order = self.next_order();
        if stage == 0 {
            next.borrow_mut().handled = true;
            let mut p = promise.borrow_mut();
            p.adoption_stage = 1;
            p.order = order;
        } else {
            let state = next.borrow().state.clone();
            let mut p = promise.borrow_mut();
            p.state = state;
            p.order = order;
        }
    }
    pub fn rejected(&mut self) -> Option<Value> {
        self.prune_promises();
        for p in &self.promises {
            if !p.borrow().handled {
                if let Settlement::Rejected(value) = settlement(&p) {
                    p.borrow_mut().handled = true;
                    return Some(value);
                }
            }
        }
        None
    }
}
pub(super) fn settlement(p: &Rc<RefCell<Promise>>) -> Settlement {
    match &p.borrow().state {
        Settlement::Adopt(_) => Settlement::Pending,
        state => state.clone(),
    }
}
pub(super) fn settle(p: &Rc<RefCell<Promise>>, value: Value, reject: bool) {
    if !matches!(p.borrow().state, Settlement::Pending) {
        return;
    }
    let state = if reject {
        Settlement::Rejected(value)
    } else if let Value::Promise(next) = value {
        if Rc::ptr_eq(p, &next) {
            Settlement::Rejected(Value::Error(Rc::new(super::ErrorValue {
                name: "TypeError",
                message: "Promise cannot resolve to itself".into(),
                errors: None,
            })))
        } else {
            Settlement::Adopt(next)
        }
    } else {
        Settlement::Fulfilled(value)
    };
    let clock = p.borrow().clock.clone();
    let order = clock.get().saturating_add(1);
    clock.set(order);
    let mut promise = p.borrow_mut();
    promise.order = order;
    promise.state = state;
}
impl Drop for Scheduler {
    fn drop(&mut self) {
        // Root every live cell before severing captures, so cleanup of a deep
        // captured-cell chain does not recursively cascade through its owners.
        let cells: Vec<_> = self.cells.iter().filter_map(Weak::upgrade).collect();
        for cell in &cells {
            *cell.borrow_mut() = Value::Null;
        }
        for p in &self.promises {
            p.borrow_mut().state = Settlement::Pending;
        }
        self.tasks.clear();
        self.timers.clear();
        self.reactions.clear();
    }
}

pub(super) fn ready_order(task: &Task) -> Option<(u64, u64)> {
    if task.ready_order != 0 {
        return Some((task.ready_order, task.registered_order));
    }
    let promise = task.waiting.borrow();
    match promise.state {
        Settlement::Fulfilled(_) | Settlement::Rejected(_) => {
            Some((promise.order, task.registered_order))
        }
        _ => None,
    }
}
// uVM async scheduler regression tests.
#[cfg(test)]
mod tests {
    use super::*;

    // Independent graph-walk oracle for the original quota semantics. Keep it
    // deliberately different from the production registry scan: aliases and
    // cycles are deduplicated by identity, while copied scalar payloads count
    // at every owning location.
    fn graph_storage_bytes(s: &Scheduler) -> usize {
        use std::collections::HashSet;
        let mut roots = Vec::new();
        roots.extend(s.cells.iter().filter_map(Weak::upgrade).map(Value::Cell));
        roots.extend(
            s.closures
                .iter()
                .filter_map(Weak::upgrade)
                .map(Value::Callable),
        );
        roots.extend(s.promises.iter().cloned().map(Value::Promise));
        for task in &s.tasks {
            roots.extend(task.registers.iter().flatten().cloned());
        }
        for reaction in &s.reactions {
            roots.push(Value::Promise(reaction.waiting.clone()));
            match &reaction.action {
                ReactionAction::Then {
                    fulfilled,
                    rejected,
                    completion,
                } => {
                    roots.extend([
                        fulfilled.clone(),
                        rejected.clone(),
                        Value::Promise(completion.clone()),
                    ]);
                }
                ReactionAction::Finally {
                    callback,
                    completion,
                } => {
                    roots.extend([callback.clone(), Value::Promise(completion.clone())]);
                }
                ReactionAction::Preserve {
                    value, completion, ..
                } => {
                    roots.extend([value.clone(), Value::Promise(completion.clone())]);
                }
                ReactionAction::Collect { group, .. } => {
                    let group = group.borrow();
                    roots.extend([
                        group.values.clone(),
                        Value::Promise(group.completion.clone()),
                    ]);
                }
            }
        }
        let mut seen = HashSet::new();
        let mut bytes = 0;
        while let Some(value) = roots.pop() {
            match value {
                Value::Cell(cell) => {
                    if seen.insert((0, Rc::as_ptr(&cell) as usize)) {
                        roots.push(cell.borrow().clone());
                    }
                }
                Value::Callable(callable) => {
                    if seen.insert((1, Rc::as_ptr(&callable) as usize)) {
                        match &*callable {
                            Callable::GeneratorMethod(_) | Callable::IteratorMethod(_)=>{},
                            Callable::Function { captures, .. } => {
                                roots.extend(captures.iter().cloned())
                            }
                            Callable::Resolver { promise, .. } => {
                                roots.push(Value::Promise(promise.clone()))
                            }
                        }
                    }
                }
                Value::Promise(promise) => {
                    if seen.insert((2, Rc::as_ptr(&promise) as usize)) {
                        match &promise.borrow().state {
                            Settlement::Fulfilled(value) | Settlement::Rejected(value) => {
                                roots.push(value.clone())
                            }
                            Settlement::Adopt(next) => roots.push(Value::Promise(next.clone())),
                            Settlement::Pending => {}
                        }
                    }
                }
                other => bytes += other.string_bytes(),
            }
        }
        bytes
    }

    fn assert_storage(s: &Scheduler, expected: usize) {
        assert_eq!(s.storage_bytes(), expected);
        assert_eq!(s.storage_bytes(), graph_storage_bytes(s));
    }

    #[test]
    fn registry_accounting_matches_graph_with_shared_cycles_and_all_reaction_kinds() {
        let mut s = Scheduler::default();
        let cell = s.cell(Value::String("cell".into())).unwrap();
        let cycle = s.cell(Value::Null).unwrap();
        let buffer = Value::Buffer(Rc::from(&b"bytes"[..]));
        let callback = s
            .callable(Callable::Function {
                function: 0,
                captures: vec![
                    cell.clone(),
                    cell.clone(),
                    cycle.clone(),
                    Value::String("capture".into()),
                    buffer.clone(),
                    buffer.clone(),
                ],
            })
            .unwrap();
        let Value::Cell(cycle_ref) = &cycle else {
            unreachable!()
        };
        *cycle_ref.borrow_mut() = callback.clone();
        let waiting = s.promise().unwrap();
        let completion = s.promise().unwrap();
        let adopted = s.promise().unwrap();
        settle(&adopted, Value::String("settled".into()), false);
        settle(&completion, Value::Promise(adopted.clone()), false);
        s.tasks.push_back(Task {
            function: 0,
            registers: vec![
                Some(callback.clone()),
                Some(cell.clone()),
                Some(Value::Promise(adopted.clone())),
                Some(Value::String("task".into())),
            ],
            pc: 0,
            await_pc: 0,
            destination: 0,
            ready_order: 0,
            registered_order: 0,
            waiting: waiting.clone(),
            completion: completion.clone(),
        });
        s.reaction(
            waiting.clone(),
            ReactionAction::Then {
                fulfilled: callback.clone(),
                rejected: Value::String("then".into()),
                completion: completion.clone(),
            },
        )
        .unwrap();
        s.reaction(
            waiting.clone(),
            ReactionAction::Finally {
                callback: callback.clone(),
                completion: completion.clone(),
            },
        )
        .unwrap();
        s.reaction(
            waiting.clone(),
            ReactionAction::Preserve {
                value: Value::String("preserve".into()),
                rejected: true,
                completion: completion.clone(),
            },
        )
        .unwrap();
        let group = Rc::new(RefCell::new(Aggregate {
            kind: 0,
            remaining: 2,
            values: buffer,
            completion: completion.clone(),
        }));
        for index in 0..2 {
            s.reaction(
                waiting.clone(),
                ReactionAction::Collect {
                    group: group.clone(),
                    index,
                },
            )
            .unwrap();
        }
        // Timers retain registered callbacks; they do not create a second
        // payload charge for aliases to an existing callback.
        s.timer(callback.clone(), 1000.0, false).unwrap();
        assert_storage(&s, 4 + 7 + 10 + 7 + 4 + 4 + 8 + 10);
        let Value::Cell(cell_ref) = &cell else {
            unreachable!()
        };
        *cell_ref.borrow_mut() = Value::String("changed payload".into());
        assert_storage(&s, 15 + 7 + 10 + 7 + 4 + 4 + 8 + 10);
        s.run_adoption(1);
        s.run_adoption(1);
        // Once adoption copies the settled string, both promises own payload.
        assert_storage(&s, 15 + 7 + 10 + 14 + 4 + 4 + 8 + 10);
        s.tasks.clear();
        s.reactions.clear();
        s.timers.clear();
        drop(callback);
        drop(cell);
        drop(cycle);
        drop(group);
        drop(waiting);
        drop(completion);
        drop(adopted);
        s.prune_promises();
        // The closure/cell cycle remains live and charged until reset.
        assert_storage(&s, 15 + 7 + 10);
    }

    #[test]
    fn registry_accounting_tracks_resolver_ownership_pruning_and_dead_weak_entries() {
        let mut s = Scheduler::default();
        let promise = s.promise().unwrap();
        settle(&promise, Value::String("resolver retained".into()), false);
        let resolver = s
            .callable(Callable::Resolver {
                promise: promise.clone(),
                reject: false,
            })
            .unwrap();
        drop(promise);
        s.prune_promises();
        assert_storage(&s, 17);
        drop(resolver);
        s.prune_promises();
        assert_storage(&s, 0);
        let value = s.cell(Value::String("temporary".into())).unwrap();
        assert_storage(&s, 9);
        drop(value);
        assert_storage(&s, 0);
        let rejected = s.promise().unwrap();
        settle(&rejected, Value::String("unhandled".into()), true);
        drop(rejected);
        s.prune_promises();
        assert_storage(&s, 9);
        assert_eq!(s.rejected(), Some(Value::String("unhandled".into())));
        s.prune_promises();
        assert_storage(&s, 0);
    }

    #[test]
    fn registry_accounting_preserves_combined_quota_for_repeated_buffer_payloads() {
        let mut s = Scheduler::default();
        let bytes = Value::Buffer(Rc::from(vec![0; 65536]));
        let mut keep = Vec::new();
        for count in 1..=65 {
            keep.push(s.cell(bytes.clone()).unwrap());
            assert_storage(&s, count * 65536);
            assert_eq!(s.check_storage().is_ok(), count <= 64);
        }
        keep.clear();
        assert_storage(&s, 0);
    }

    #[test]
    fn reactions_observe_rejections_immediately_and_use_registration_order() {
        let mut s = Scheduler::default();
        let source = s.promise().unwrap();
        let one = s.promise().unwrap();
        let two = s.promise().unwrap();
        let action = |completion| ReactionAction::Then {
            fulfilled: Value::Undefined,
            rejected: Value::Undefined,
            completion,
        };
        s.reaction(source.clone(), action(one)).unwrap();
        s.reaction(source.clone(), action(two)).unwrap();
        assert!(source.borrow().handled);
        assert!(s.reaction_job().is_none());
        settle(&source, Value::Number(7.0), true);
        assert!(s.rejected().is_none());
        assert_eq!(s.reaction_job().unwrap().0, 0);
        let first = s.reactions.remove(0).unwrap();
        let second = s.reactions.remove(0).unwrap();
        assert!(first.registered_order < second.registered_order);
        assert_eq!(first.ready_order, 0);
        assert_eq!(second.ready_order, 0);
        let three = s.promise().unwrap();
        s.reaction(source, action(three)).unwrap();
        assert!(s.reactions[0].ready_order > second.registered_order);
    }
    #[test]
    fn reaction_limit_bounds_callbacks_even_for_a_never_settled_promise() {
        let mut s = Scheduler::default();
        let waiting = s.promise().unwrap();
        let completion = s.promise().unwrap();
        for _ in 0..MAX_ASYNC {
            s.reaction(
                waiting.clone(),
                ReactionAction::Finally {
                    callback: Value::Undefined,
                    completion: completion.clone(),
                },
            )
            .unwrap();
        }
        assert!(s
            .reaction(
                waiting,
                ReactionAction::Finally {
                    callback: Value::Undefined,
                    completion
                }
            )
            .unwrap_err()
            .contains("limit"));
    }
    #[test]
    fn settled_promises_are_reclaimed_but_unhandled_rejections_are_retained() {
        let mut s = Scheduler::default();
        for i in 0..2000 {
            let p = s.promise().unwrap();
            settle(&p, Value::Number(i as f64), false);
        }
        assert!(s.promises.len() < 3);
        let p = s.promise().unwrap();
        settle(&p, Value::String("unhandled".into()), true);
        drop(p);
        assert_eq!(s.rejected(), Some(Value::String("unhandled".into())));
        assert!(s.rejected().is_none());
    }
    #[test]
    fn reset_breaks_closure_cell_and_promise_cycles() {
        let mut s = Scheduler::default();
        let Value::Cell(c) = s.cell(Value::Null).unwrap() else {
            unreachable!()
        };
        let weak = Rc::downgrade(&c);
        let callback = s
            .callable(Callable::Function {
                function: 0,
                captures: vec![Value::Cell(c.clone())],
            })
            .unwrap();
        *c.borrow_mut() = callback;
        drop(c);
        let a = s.promise().unwrap();
        let b = s.promise().unwrap();
        settle(&a, Value::Promise(b.clone()), false);
        settle(&b, Value::Promise(a.clone()), false);
        let wa = Rc::downgrade(&a);
        drop(a);
        drop(b);
        drop(s);
        assert!(weak.upgrade().is_none());
        assert!(wa.upgrade().is_none());
    }
    #[test]
    fn captured_values_share_a_bounded_heap() {
        let mut s = Scheduler::default();
        let mut keep = Vec::new();
        for _ in 0..65 {
            keep.push(s.cell(Value::String("x".repeat(65536))).unwrap());
        }
        assert_eq!(s.storage_bytes(), 65 * 65536);
        assert!(s.check_storage().unwrap_err().contains("4 MiB"));
    }
    #[test]
    fn pending_awaiters_follow_resolution_order() {
        let mut s = Scheduler::default();
        let a = s.promise().unwrap();
        let b = s.promise().unwrap();
        let completion = s.promise().unwrap();
        let task = |waiting| Task {
            function: 0,
            registers: vec![],
            pc: 0,
            await_pc: 0,
            destination: 0,
            ready_order: 0,
            registered_order: 0,
            waiting,
            completion: completion.clone(),
        };
        let ta = task(a.clone());
        let tb = task(b.clone());
        settle(&b, Value::Null, false);
        settle(&a, Value::Null, false);
        assert!(ready_order(&tb) < ready_order(&ta));
    }
    #[test]
    fn awaiting_settled_promise_queues_at_await_time() {
        let mut s = Scheduler::default();
        let early = s.promise().unwrap();
        settle(&early, Value::Null, false);
        let later = s.promise().unwrap();
        let completion = s.promise().unwrap();
        let a = Task {
            function: 0,
            registers: vec![],
            pc: 0,
            await_pc: 0,
            destination: 0,
            ready_order: 0,
            registered_order: 0,
            waiting: later.clone(),
            completion: completion.clone(),
        };
        settle(&later, Value::Null, false);
        let b = Task {
            function: 0,
            registers: vec![],
            pc: 0,
            await_pc: 0,
            destination: 0,
            ready_order: s.next_order(),
            registered_order: 0,
            waiting: early,
            completion,
        };
        assert!(ready_order(&a) < ready_order(&b));
    }

    #[test]
    fn storage_bound_is_rescanned_after_growth() {
        let mut scheduler = Scheduler::default();
        let cell = scheduler.cell(Value::String("abc".into())).unwrap();
        assert_eq!(scheduler.storage_bytes(), 3);
        assert_eq!(scheduler.storage_bound(), 3);
        // A growing cell store forgets the figure, as the cell-store opcode does.
        let Value::Cell(slot) = &cell else { unreachable!() };
        *slot.borrow_mut() = Value::String("abcdef".into());
        scheduler.forget_storage_bound();
        assert_eq!(scheduler.storage_bound(), 6);
        // Creating a promise counts an allocation; settling it advances the clock.
        let promise = scheduler.promise().unwrap();
        assert_eq!(scheduler.storage_bound(), 6);
        settle(&promise, Value::String("xy".into()), false);
        assert_eq!(scheduler.storage_bound(), 8);
        // A shrinking store keeps the cached figure, which stays an upper bound.
        *slot.borrow_mut() = Value::Undefined;
        assert_eq!(scheduler.storage_bound(), 8);
        assert_eq!(scheduler.storage_bytes(), 2);
    }
}
