// SilicTS application timers and animation frame callbacks. Project license not selected.
use super::async_state::MAX_ASYNC;
use super::weak_list::{full, give_back};
use super::{Result, Value};
use std::time::{Duration, Instant};

#[derive(Debug)]
struct Timer {
    deadline: Instant,
    id: u64,
    callback: Value,
    /// Milliseconds, or zero for a timeout.
    interval: u32,
}

#[derive(Debug, Default)]
pub(super) struct Timers {
    /// A heap: no timer runs before the one at half of its place. Timers with
    /// the same deadline run in the order of their numbers.
    timers: Vec<Timer>,
    /// Frame callbacks in the order of their requests. They wait for the next
    /// display frame of the host.
    frames: Vec<Timer>,
    /// The callbacks of the current frame that have run, and the end of the
    /// ones that belong to it.
    ran: usize,
    due: usize,
    last: u64,
}

impl Timers {
    #[inline(never)]
    fn insert(&mut self, callback: Value, frame: bool, interval: u32, ms: u32) -> Result<Value> {
        if self.timers.len() + self.frames.len() - self.ran >= MAX_ASYNC {
            return Err(full("active timer limit exceeded (65535)"));
        }
        let id = self.last + 1;
        if id > 9007199254740991 { return Err(full("timer identifier limit exceeded")); }
        let list = if frame { &mut self.frames } else { &mut self.timers };
        if list.try_reserve(1).is_err() { return Err(full("out of memory for another timer")); }
        self.last = id;
        list.push(Timer { deadline: Instant::now() + Duration::from_millis(ms.into()), id, callback, interval });
        if !frame { self.order(self.timers.len() - 1); }
        Ok(Value::Number(id as f64))
    }

    pub fn add(&mut self, callback: Value, delay: f64, repeat: bool) -> Result<Value> {
        if !matches!(callback, Value::Callable(_)) {
            return Err(full("timer callback must be a function"));
        }
        let ms = if !delay.is_finite() || delay < 1. || delay > 2147483647. { 1 } else { delay as u32 };
        self.insert(callback, false, if repeat { ms } else { 0 }, ms)
    }

    /// Run `callback` at the next display frame, after the frames already begun.
    pub fn add_frame(&mut self, callback: Value) -> Result<Value> {
        if !matches!(callback, Value::Callable(_)) {
            return Err(full("animation frame callback must be a function"));
        }
        self.insert(callback, true, 0, 0)
    }

    /// Moves the timer at this place to where it belongs.
    #[inline(never)]
    fn order(&mut self, mut at: usize) {
        loop {
            let parent = at.wrapping_sub(1) / 2;
            let mut next = 2 * at + 1;
            if self.earlier(at, parent) {
                next = parent;
            } else {
                if self.earlier(next + 1, next) { next += 1; }
                if !self.earlier(next, at) { return; }
            }
            self.timers.swap(at, next);
            at = next;
        }
    }

    /// False without a timer at both places.
    #[inline(never)]
    fn earlier(&self, a: usize, b: usize) -> bool {
        let (Some(a), Some(b)) = (self.timers.get(a), self.timers.get(b)) else { return false };
        (a.deadline, a.id) < (b.deadline, b.id)
    }

    #[inline(never)]
    fn remove(&mut self, at: usize) -> Value {
        let timer = self.timers.swap_remove(at);
        give_back(&mut self.timers);
        self.order(at);
        timer.callback
    }

    pub fn cancel(&mut self, id: f64) {
        let place = |list: &[Timer]| list.iter().rposition(|timer| timer.id as f64 == id);
        // The end of the list has the newest timers.
        if let Some(at) = place(&self.timers) {
            drop(self.remove(at));
        } else if let Some(at) = place(&self.frames[self.ran..]) {
            let at = at + self.ran;
            self.due -= usize::from(at < self.due);
            drop(self.frames.remove(at));
        }
    }

    /// The next frame callback of the current frame.
    pub fn take_frame(&mut self) -> Option<Value> {
        if !self.frame_pending() { return None; }
        let callback = std::mem::replace(&mut self.frames[self.ran].callback, Value::Undefined);
        self.ran += 1;
        if !self.frames_requested() { self.begin_frame(); }
        Some(callback)
    }

    /// The callback of the earliest timer if its time has come.
    pub fn take(&mut self) -> Option<Value> {
        // Most polls find no timer and need no clock.
        if self.timers.is_empty() { None } else { self.take_at(Instant::now()) }
    }

    fn take_at(&mut self, now: Instant) -> Option<Value> {
        let timer = self.timers.first_mut().filter(|timer| timer.deadline <= now)?;
        if timer.interval == 0 { return Some(self.remove(0)); }
        timer.deadline = now + Duration::from_millis(timer.interval.into());
        let callback = timer.callback.clone();
        self.order(0);
        Some(callback)
    }

    /// The deadline of the earliest timeout or interval.
    pub fn next_deadline(&self) -> Option<Instant> { self.timers.first().map(|timer| timer.deadline) }

    /// True while animation frame callbacks wait for a display frame.
    pub fn frames_requested(&self) -> bool { self.ran < self.frames.len() }

    /// True while callbacks of the current frame have not run yet.
    pub fn frame_pending(&self) -> bool { self.ran < self.due }

    /// Make every frame callback requested so far due. Callbacks that these
    /// request in turn wait for the following frame.
    pub fn begin_frame(&mut self) -> bool {
        for at in self.ran..self.frames.len() { self.frames.swap(at - self.ran, at); }
        self.frames.truncate(self.frames.len() - self.ran);
        give_back(&mut self.frames);
        self.ran = 0;
        self.due = self.frames.len();
        self.due != 0
    }

    pub fn clear(&mut self) { *self = Self { last: self.last, ..Self::default() }; }

    /// Moves every deadline into the past.
    #[cfg(test)]
    pub fn expire(&mut self) {
        let now = Instant::now();
        for timer in &mut self.timers { timer.deadline = now; }
        self.timers.sort_by_key(|timer| timer.id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::async_state::Callable;
    use std::rc::Rc;

    fn callback(number: f64) -> Value {
        Value::Callable(Rc::new(Callable::Function { function: 0, captures: vec![Value::Number(number)].into() }))
    }

    fn number(callback: Value) -> f64 {
        let Value::Callable(callback) = callback else { unreachable!() };
        let Callable::Function { captures, .. } = &*callback else { unreachable!() };
        let Value::Number(number) = captures[0] else { unreachable!() };
        number
    }

    // The model passes its complete list for each operation.
    #[test]
    fn timers_run_in_the_order_of_their_deadlines_and_numbers() {
        let mut seed = 5u32;
        let mut random = move |n: usize| {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            (seed >> 8) as usize % n
        };
        for limit in [1, 3, 20, 700] {
            let mut timers = Timers::default();
            let mut model: Vec<(Instant, f64, Option<Duration>)> = Vec::new();
            let mut now = Instant::now();
            for step in 0..6000 {
                if model.len() < limit && random(2) == 0 {
                    let ms = [1u32, 5, 5, 5, 1000, 40][random(6)];
                    let repeat = random(8) == 0;
                    let id = timers.add(callback(f64::from(timers.last as u32 + 1)), f64::from(ms), repeat).unwrap();
                    let Value::Number(id) = id else { unreachable!() };
                    // Many timers share a deadline.
                    let deadline = now + Duration::from_millis(u64::from(ms));
                    timers.timers.iter_mut().find(|timer| timer.id as f64 == id).unwrap().deadline = deadline;
                    timers.timers.sort_by_key(|timer| (timer.deadline, timer.id));
                    model.push((deadline, id, repeat.then_some(Duration::from_millis(u64::from(ms)))));
                } else if random(3) == 0 {
                    let id = if model.is_empty() || random(9) == 0 { random(step + 9) as f64 + 0.5 * random(2) as f64 }
                        else { model[random(model.len())].1 };
                    timers.cancel(id);
                    model.retain(|timer| timer.1 != id);
                } else {
                    now += Duration::from_millis(random(4) as u64);
                    let next = (0..model.len()).filter(|i| model[*i].0 <= now)
                        .min_by(|a, b| model[*a].partial_cmp(&model[*b]).unwrap());
                    assert_eq!(timers.take_at(now).map(number), next.map(|i| model[i].1));
                    if let Some(i) = next {
                        match model[i].2 {
                            Some(interval) => model[i].0 = now + interval,
                            None => { model.remove(i); }
                        }
                    }
                }
                assert_eq!(timers.next_deadline(), model.iter().map(|timer| timer.0).min());
                assert_eq!(timers.timers.len(), model.len());
            }
        }
    }

    #[test]
    fn frames_run_in_the_order_of_their_requests_and_new_ones_wait() {
        let mut timers = Timers::default();
        let id = |value: Result<Value>| { let Ok(Value::Number(id)) = value else { unreachable!() }; id };
        let ids: Vec<_> = (0..5).map(|i| id(timers.add_frame(callback(f64::from(i))))).collect();
        assert!(timers.frames_requested() && !timers.frame_pending() && timers.take_frame().is_none());
        timers.cancel(ids[1]);
        assert!(timers.begin_frame());
        let late = id(timers.add_frame(callback(9.)));
        assert_eq!(timers.take_frame().map(number), Some(0.));
        timers.cancel(ids[3]);
        assert_eq!(timers.take_frame().map(number), Some(2.));
        assert_eq!(timers.take_frame().map(number), Some(4.));
        assert!(!timers.frame_pending() && timers.frames_requested());
        timers.cancel(late);
        assert!(!timers.begin_frame() && timers.next_deadline().is_none());
    }

    #[test]
    fn cancelled_timers_free_their_callbacks_at_once_and_the_list_in_shares() {
        let mut timers = Timers::default();
        let probe = Rc::new(Callable::Function { function: 0, captures: Vec::new().into() });
        let mut ids = Vec::new();
        for _ in 0..5000 {
            let Value::Number(id) = timers.add(Value::Callable(probe.clone()), 60000., false).unwrap() else { unreachable!() };
            ids.push(id);
        }
        for (i, id) in ids.iter().enumerate() {
            timers.cancel(*id);
            assert_eq!(Rc::strong_count(&probe), 5000 - i);
        }
        assert!(timers.timers.capacity() <= 64);
        for _ in 0..1000 {
            let Value::Number(id) = timers.add(Value::Callable(probe.clone()), 60000., false).unwrap() else { unreachable!() };
            timers.cancel(id);
        }
        assert!(timers.timers.capacity() <= 64);
    }
}
