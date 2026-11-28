// uVM managed async jobs and timers. Project license not selected.
use super::{Result, Value};
use std::cell::RefCell;
use std::collections::VecDeque;
use std::rc::{Rc, Weak};
use std::time::{Duration, Instant};
pub(super) const MAX_ASYNC: usize = 256;
#[derive(Debug)]
pub(super) enum Callable {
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
    pub tasks: VecDeque<Task>,
    pub timers: Vec<Timer>,
    pub reactions: VecDeque<Reaction>,
    pub promises: Vec<Rc<RefCell<Promise>>>,
    pub cells: Vec<Weak<RefCell<Value>>>,
    pub closures: Vec<Weak<Callable>>,
    next_timer: u64,
    clock: Rc<std::cell::Cell<u64>>,
    pub depth: usize,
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
        if self.tasks.is_empty()
            && self.promises.is_empty()
            && self.cells.is_empty()
            && self.closures.is_empty()
            && self.reactions.is_empty()
        {
            return 0;
        }
        use std::collections::HashSet;
        enum Node {
            Cell(Rc<RefCell<Value>>),
            Callable(Rc<Callable>),
            Promise(Rc<RefCell<Promise>>),
        }
        fn add(value: &Value, stack: &mut Vec<Node>, bytes: &mut usize) {
            match value {
                Value::Cell(c) => stack.push(Node::Cell(c.clone())),
                Value::Callable(c) => stack.push(Node::Callable(c.clone())),
                Value::Promise(p) => stack.push(Node::Promise(p.clone())),
                other => *bytes += other.string_bytes(),
            }
        }
        let mut stack = Vec::new();
        let mut seen = HashSet::new();
        let mut bytes = 0;
        for c in self.cells.iter().filter_map(Weak::upgrade) {
            stack.push(Node::Cell(c))
        }
        for c in self.closures.iter().filter_map(Weak::upgrade) {
            stack.push(Node::Callable(c))
        }
        for p in &self.promises {
            stack.push(Node::Promise(p.clone()))
        }
        for task in &self.tasks {
            for v in task.registers.iter().flatten() {
                add(v, &mut stack, &mut bytes)
            }
        }
        for reaction in &self.reactions {
            stack.push(Node::Promise(reaction.waiting.clone()));
            match &reaction.action {
                ReactionAction::Then {
                    fulfilled,
                    rejected,
                    completion,
                } => {
                    add(fulfilled, &mut stack, &mut bytes);
                    add(rejected, &mut stack, &mut bytes);
                    stack.push(Node::Promise(completion.clone()));
                }
                ReactionAction::Finally {
                    callback,
                    completion,
                } => {
                    add(callback, &mut stack, &mut bytes);
                    stack.push(Node::Promise(completion.clone()));
                }
                ReactionAction::Preserve {
                    value, completion, ..
                } => {
                    add(value, &mut stack, &mut bytes);
                    stack.push(Node::Promise(completion.clone()));
                }
                ReactionAction::Collect { group, .. } => {
                    let group = group.borrow();
                    add(&group.values, &mut stack, &mut bytes);
                    stack.push(Node::Promise(group.completion.clone()));
                }
            }
        }
        while let Some(node) = stack.pop() {
            match node {
                Node::Cell(c) => {
                    if seen.insert((0, Rc::as_ptr(&c) as usize)) {
                        add(&c.borrow(), &mut stack, &mut bytes)
                    }
                }
                Node::Callable(c) => {
                    if seen.insert((1, Rc::as_ptr(&c) as usize)) {
                        match &*c {
                            Callable::Function { captures, .. } => {
                                for v in captures {
                                    add(v, &mut stack, &mut bytes)
                                }
                            }
                            Callable::Resolver { promise, .. } => {
                                stack.push(Node::Promise(promise.clone()))
                            }
                        }
                    }
                }
                Node::Promise(p) => {
                    if seen.insert((2, Rc::as_ptr(&p) as usize)) {
                        match &p.borrow().state {
                            Settlement::Fulfilled(v) | Settlement::Rejected(v) => {
                                add(v, &mut stack, &mut bytes)
                            }
                            Settlement::Adopt(p) => stack.push(Node::Promise(p.clone())),
                            Settlement::Pending => {}
                        }
                    }
                }
            }
        }
        bytes
    }
    pub fn check_storage(&self) -> Result<()> {
        if self.storage_bytes() > super::MAX_STRING_STORAGE_BYTES {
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
        Ok(p)
    }
    pub fn callable(&mut self, c: Callable) -> Result<Value> {
        self.closures.retain(|v| v.strong_count() > 0);
        if self.closures.len() >= MAX_ASYNC {
            return Err("live callback limit exceeded (256)".into());
        }
        let c = Rc::new(c);
        self.closures.push(Rc::downgrade(&c));
        Ok(Value::Callable(c))
    }
    pub fn cell(&mut self, value: Value) -> Result<Value> {
        self.cells.retain(|v| v.strong_count() > 0);
        if self.cells.len() >= MAX_ASYNC {
            return Err("live captured variable limit exceeded (256)".into());
        }
        let c = Rc::new(RefCell::new(value));
        self.cells.push(Rc::downgrade(&c));
        Ok(Value::Cell(c))
    }
    pub fn timer(&mut self, callback: Value, delay: f64, repeat: bool) -> Result<Value> {
        if !matches!(callback, Value::Callable(_)) {
            return Err("timer callback must be a function".into());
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
        });
        Ok(Value::Number(id as f64))
    }
    pub fn ready(&self) -> bool {
        if self.adoption_job().is_some() || self.reaction_job().is_some() {
            return true;
        }
        self.tasks
            .iter()
            .any(|t| !matches!(settlement(&t.waiting), Settlement::Pending))
            || self.timers.iter().any(|t| t.deadline <= Instant::now())
    }
    pub fn pending(&self) -> bool {
        if self.adoption_job().is_some() || self.reaction_job().is_some() {
            return true;
        }
        !self.timers.is_empty()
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
}
