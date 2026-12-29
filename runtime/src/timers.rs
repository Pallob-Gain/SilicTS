// SilicTS application timers and animation frame callbacks. Project license not selected.
use super::async_state::MAX_ASYNC;
use super::weak_list::give_back;
use super::{Result, Value};
use std::cmp::Reverse;
use std::collections::{BinaryHeap, VecDeque};
use std::time::{Duration, Instant};

#[derive(Debug)]
struct Timer {
    id: u64,
    /// `Undefined` after the end of the timer.
    callback: Value,
    /// Milliseconds, or zero for a timeout.
    interval: u32,
}

#[derive(Debug, Default)]
pub(super) struct Timers {
    /// In the order of the numbers, so a cancellation finds its timer fast.
    timers: Vec<Timer>,
    ended: usize,
    /// Timers with the same deadline run in the order of their numbers. An
    /// entry can outlive its timer, but the first one never does.
    deadlines: BinaryHeap<Reverse<(Instant, u64)>>,
    /// Frame callbacks in the order of their requests. They wait for the next
    /// display frame of the host.
    frames: VecDeque<(u64, Value)>,
    /// So many of them belong to the current frame.
    due: usize,
    last: u64,
}

impl Timers {
    fn next_id(&mut self) -> Result<u64> {
        if self.timers.len() - self.ended + self.frames.len() >= MAX_ASYNC {
            return Err("active timer limit exceeded (65535)".into());
        }
        self.last = self.last.checked_add(1).filter(|id| *id <= 9007199254740991)
            .ok_or("timer identifier limit exceeded")?;
        Ok(self.last)
    }

    pub fn add(&mut self, callback: Value, delay: f64, repeat: bool) -> Result<Value> {
        if !matches!(callback, Value::Callable(_)) {
            return Err("timer callback must be a function".into());
        }
        let ms = if !delay.is_finite() || delay < 1. || delay > 2147483647. { 1 } else { delay as u32 };
        let id = self.next_id()?;
        if self.timers.try_reserve(1).is_err() || self.deadlines.try_reserve(1).is_err() {
            return Err("out of memory for another timer".into());
        }
        self.timers.push(Timer { id, callback, interval: if repeat { ms } else { 0 } });
        self.deadlines.push(Reverse((Instant::now() + Duration::from_millis(ms.into()), id)));
        Ok(Value::Number(id as f64))
    }

    /// Run `callback` at the next display frame, after the frames already begun.
    pub fn add_frame(&mut self, callback: Value) -> Result<Value> {
        if !matches!(callback, Value::Callable(_)) {
            return Err("animation frame callback must be a function".into());
        }
        let id = self.next_id()?;
        if self.frames.try_reserve(1).is_err() {
            return Err("out of memory for another animation frame callback".into());
        }
        self.frames.push_back((id, callback));
        Ok(Value::Number(id as f64))
    }

    fn find(timers: &[Timer], id: u64) -> Option<usize> {
        let index = timers.binary_search_by_key(&id, |timer| timer.id).ok()?;
        matches!(timers[index].callback, Value::Callable(_)).then_some(index)
    }

    pub fn cancel(&mut self, id: f64) {
        let number = id as u64;
        if number as f64 != id { return; }
        if let Some(index) = Self::find(&self.timers, number) {
            drop(self.end(index));
        } else if let Some(index) = self.frames.iter().position(|(frame, _)| *frame == number) {
            self.due -= usize::from(index < self.due);
            drop(self.frames.remove(index));
        }
    }

    fn end(&mut self, index: usize) -> Value {
        let callback = std::mem::replace(&mut self.timers[index].callback, Value::Undefined);
        self.ended += 1;
        // The ends since the last pass pay for this one.
        if self.ended * 2 > self.timers.len() {
            self.ended = 0;
            self.timers.retain(|timer| matches!(timer.callback, Value::Callable(_)));
            give_back(&mut self.timers);
            let timers = &self.timers;
            self.deadlines.retain(|Reverse((_, id))| Self::find(timers, *id).is_some());
            if self.deadlines.is_empty() && self.deadlines.capacity() > 64 { self.deadlines = BinaryHeap::new(); }
        }
        self.drop_ended();
        callback
    }

    fn drop_ended(&mut self) {
        while self.deadlines.peek().is_some_and(|Reverse((_, id))| Self::find(&self.timers, *id).is_none()) {
            self.deadlines.pop();
        }
    }

    /// The next frame callback of the current frame.
    pub fn take_frame(&mut self) -> Option<Value> {
        self.due = self.due.checked_sub(1)?;
        self.frames.pop_front().map(|(_, callback)| callback)
    }

    /// The callback of the earliest timer if its time has come.
    pub fn take(&mut self) -> Option<Value> {
        // Most polls find no timer and need no clock.
        if self.deadlines.is_empty() { None } else { self.take_at(Instant::now()) }
    }

    fn take_at(&mut self, now: Instant) -> Option<Value> {
        let Reverse((deadline, id)) = *self.deadlines.peek()?;
        if deadline > now { return None; }
        let index = Self::find(&self.timers, id)?;
        let Timer { interval, callback, .. } = &self.timers[index];
        if *interval == 0 { return Some(self.end(index)); }
        let callback = callback.clone();
        *self.deadlines.peek_mut()? = Reverse((now + Duration::from_millis((*interval).into()), id));
        self.drop_ended();
        Some(callback)
    }

    /// The deadline of the earliest timeout or interval.
    pub fn next_deadline(&self) -> Option<Instant> { self.deadlines.peek().map(|Reverse((deadline, _))| *deadline) }

    /// True while animation frame callbacks wait for a display frame.
    pub fn frames_requested(&self) -> bool { !self.frames.is_empty() }

    /// True while callbacks of the current frame have not run yet.
    pub fn frame_pending(&self) -> bool { self.due != 0 }

    /// Make every frame callback requested so far due. Callbacks that these
    /// request in turn wait for the following frame.
    pub fn begin_frame(&mut self) -> bool {
        self.due = self.frames.len();
        self.due != 0
    }

    pub fn clear(&mut self) { *self = Self { last: self.last, ..Self::default() }; }

    /// Moves every deadline into the past.
    #[cfg(test)]
    pub fn expire(&mut self) {
        let now = Instant::now();
        self.deadlines = self.deadlines.drain().map(|Reverse((_, id))| Reverse((now, id))).collect();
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
                    timers.deadlines = timers.deadlines.drain().map(|Reverse((time, other))|
                        Reverse((if other as f64 == id { deadline } else { time }, other))).collect();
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
                assert_eq!(timers.timers.len() - timers.ended, model.len());
                assert!(timers.timers.len() <= 2 * model.len() + 1 && timers.deadlines.len() <= 2 * model.len() + 1);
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
    fn cancelled_timers_free_their_callbacks_at_once_and_the_lists_in_shares() {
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
        assert!(timers.timers.capacity() <= 64 && timers.deadlines.capacity() <= 64);
        for _ in 0..1000 {
            let Value::Number(id) = timers.add(Value::Callable(probe.clone()), 60000., false).unwrap() else { unreachable!() };
            timers.cancel(id);
        }
        assert!(timers.timers.capacity() <= 64 && timers.deadlines.capacity() <= 64);
    }
}
