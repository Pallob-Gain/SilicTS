// SilicTS owner-local captured widget callbacks. No native renderer invokes TS.
use super::{async_state::Callable, NativeState, Package, Result, Value};
use std::rc::Rc;

// A declaration and its optional live closure occupy two words on ESP32.
// The loader bounds both indices to 12 bits and captures to 32. A gap in
// a dense span cannot be mistaken for a declared event, even at widget 0.
struct Slot {
    descriptor: u32,
    callback: Option<Rc<Callable>>,
}

impl Slot {
    const GAP: u32 = u32::MAX;
    fn declared(widget: usize, function: usize, captures: usize) -> Self {
        debug_assert!(widget < 4096 && function < 4096 && captures <= super::MAX_CALL_ARGUMENTS);
        Self {
            descriptor: ((captures as u32) << 24) | ((function as u32) << 12) | widget as u32,
            callback: None,
        }
    }
    fn widget(&self) -> usize {
        (self.descriptor & 0xfff) as usize
    }
    fn function(&self) -> usize {
        ((self.descriptor >> 12) & 0xfff) as usize
    }
    fn captures(&self) -> usize {
        (self.descriptor >> 24) as usize
    }
}

#[derive(Default)]
pub(super) struct State {
    first: Option<u16>,
    slots: Box<[Slot]>,
}
impl State {
    pub fn configure(package: &Package) -> Self {
        if !package.native_imports.contains(&super::native::Import::UiBindEvent) {
            return Self::default();
        }
        let events = package.events.iter().enumerate()
            .filter_map(|(widget, event)| event.map(|function| (widget, function)));
        let Some((first, _)) = events.clone().next() else {
            return Self::default();
        };
        let last = events.clone().next_back().unwrap().0;
        let count = events.clone().count();
        let span = last - first + 1;
        // Dense spans use one indexed load. Even with gaps the slot table
        // cannot exceed the old three-word declaration charge per event.
        // Sparse layouts keep only declared IDs in their original sorted order.
        let dense = span <= count + count / 2;
        let mut slots = Vec::with_capacity(if dense { span } else { count });
        for (widget, function) in events {
            if dense {
                slots.resize_with(widget - first, || Slot { descriptor: Slot::GAP, callback: None });
            }
            slots.push(Slot::declared(widget, function, package.functions[function].captures));
        }
        Self {
            first: dense.then_some(first as u16),
            slots: slots.into_boxed_slice(),
        }
    }
    pub fn storage_bytes(&self) -> usize {
        std::mem::size_of_val(self.slots.as_ref())
    }
    pub fn clear(&mut self) {
        *self = Self::default();
    }
    fn index(&self, widget: usize) -> Option<usize> {
        if let Some(first) = self.first {
            widget.checked_sub(first as usize)
        } else {
            self.slots.binary_search_by_key(&widget, Slot::widget).ok()
        }
    }
    pub fn callback(&self, widget: usize) -> Option<Rc<Callable>> {
        self.slots.get(self.index(widget)?)?.callback.clone()
    }
    fn bind(&mut self, widget: usize, value: &Value) -> Result<()> {
        let declared = self.index(widget)
            .and_then(|i| self.slots.get_mut(i))
            .filter(|slot| slot.descriptor != Slot::GAP)
            .ok_or("widget has no declared event callback")?;
        let Value::Callable(callback) = value else {
            return Err("widget event requires a callable closure".into());
        };
        let Callable::Function { function, captures } = callback.as_ref() else {
            return Err("widget event cannot bind a Promise resolver".into());
        };
        if *function != declared.function() || captures.len() != declared.captures() {
            return Err("widget event closure does not match its verified descriptor".into());
        }
        if declared.callback.is_some() {
            return Err("widget event is already bound for this mount".into());
        }
        declared.callback = Some(callback.clone());
        Ok(())
    }
}
pub(super) fn bind(arguments: &[&Value], native: &mut NativeState) -> Result<Value> {
    let widget = arguments[0].number()?;
    if !widget.is_finite() || widget.fract() != 0.0 || !(0.0..=4095.0).contains(&widget) {
        return Err("widget event ID must be a bounded integer".into());
    }
    native.ui_events.bind(widget as usize, arguments[1])?;
    Ok(Value::Undefined)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        native,
        tests::{function, instruction},
        Runtime,
    };

    fn package() -> Package {
        let mut p = crate::tests_v18::slider_package();
        p.widgets.truncate(3);
        p.events = vec![None, None, Some(1)];
        p.functions.truncate(3);
        p.callables = Some(vec![None, Some(2), None]);
        let mut event = function(
            vec![
                instruction(18, 0, 0, 0),
                instruction(18, 1, 0, 0),
                instruction(16, 1, 0, 0),
            ],
            2,
        );
        event.arity = 2;
        event.captures = 1;
        p.functions[1] = event;
        p.bindings.retain(|binding| binding.widget == 2);
        p.native_imports = vec![native::Import::UiBindEvent];
        p
    }
    fn callback(runtime: &mut Runtime, value: f64) -> Value {
        runtime
            .native
            .asynchronous
            .callable(Callable::Function {
                function: 1,
                captures: vec![Value::Number(value)],
            })
            .unwrap()
    }
    fn bind_callback(runtime: &mut Runtime, value: &Value) -> Result<Value> {
        native::invoke(
            native::Import::UiBindEvent,
            &[&Value::Number(2.), value],
            &mut runtime.native,
            &runtime.package.assets,
        )
    }
    #[test]
    fn dispatch_slots_cover_dense_gaps_and_sparse_ids_without_growing_on_bind() {
        let mut p = package();
        let callback = Rc::new(Callable::Function {
            function: 1,
            captures: vec![Value::Number(42.)],
        });
        for (ids, dense) in [([7, 9, 10], true), ([0, 127, 4095], false)] {
            p.events = vec![None; ids[2] + 1];
            for id in ids {
                p.events[id] = Some(1);
            }
            let mut state = State::configure(&p);
            let bytes = state.storage_bytes();
            assert_eq!(state.first.is_some(), dense);
            assert_eq!(state.slots.len(), if dense { 4 } else { 3 });
            assert!(bytes <= 3 * ids.len() * std::mem::size_of::<usize>());
            for id in ids {
                state.bind(id, &Value::Callable(callback.clone())).unwrap();
                assert_eq!(state.storage_bytes(), bytes);
                assert!(Rc::ptr_eq(&state.callback(id).unwrap(), &callback));
            }
            for id in [8, 11, 4096, usize::MAX] {
                assert!(state.callback(id).is_none());
                assert!(state.bind(id, &Value::Callable(callback.clone())).is_err());
            }
            assert_eq!(Rc::strong_count(&callback), 4);
            state.clear();
            assert_eq!(Rc::strong_count(&callback), 1);
        }
        p.native_imports.clear();
        assert_eq!(State::configure(&p).storage_bytes(), 0);
    }

    #[test]
    fn highest_widget_and_function_ids_preserve_the_full_capture_count() {
        let slot = Slot::declared(4095, 4095, crate::MAX_CALL_ARGUMENTS);
        assert_ne!(slot.descriptor, Slot::GAP);
        assert_eq!(slot.widget(), 4095);
        assert_eq!(slot.function(), 4095);
        assert_eq!(slot.captures(), crate::MAX_CALL_ARGUMENTS);
    }

    #[test]
    fn captured_widget_events_keep_arguments_and_reset_lifetime() {
        let mut r = Runtime::new(package(), 0).unwrap();
        let cb = callback(&mut r, 42.);
        bind_callback(&mut r, &cb).unwrap();
        assert!(bind_callback(&mut r, &cb)
            .unwrap_err()
            .contains("already bound"));
        drop(cb);
        r.collect_cycles();
        r.command("change 2 75").unwrap();
        assert!(!r.is_faulted());
        assert_eq!(r.native.logs, vec!["42", "75"]);
        r.reset();
        assert!(r.native.ui_events.callback(2).is_none());
        let cb = callback(&mut r, 24.);
        bind_callback(&mut r, &cb).unwrap();
        drop(cb);
        r.command("change 2 50").unwrap();
        assert_eq!(r.native.logs, vec!["24", "50"]);
        r.release();
        assert_eq!(r.native.ui_events.storage_bytes(), 0);
    }
    #[test]
    fn widget_event_registration_rejects_wrong_function_capture_count_and_widget() {
        let mut r = Runtime::new(package(), 0).unwrap();
        assert!(bind_callback(&mut r, &Value::Number(1.)).is_err());
        for (function, captures) in [(0, vec![Value::Number(1.)]), (1, vec![])] {
            let cb = r
                .native
                .asynchronous
                .callable(Callable::Function { function, captures })
                .unwrap();
            assert!(bind_callback(&mut r, &cb)
                .unwrap_err()
                .contains("descriptor"));
        }
        let cb = callback(&mut r, 7.);
        assert!(native::invoke(
            native::Import::UiBindEvent,
            &[&Value::Number(1.), &cb],
            &mut r.native,
            &r.package.assets
        )
        .is_err());
        assert!(r.native.ui_events.callback(2).is_none());
        let promise = r.native.asynchronous.promise().unwrap();
        let resolver = r
            .native
            .asynchronous
            .callable(Callable::Resolver {
                promise,
                reject: false,
            })
            .unwrap();
        assert!(bind_callback(&mut r, &resolver)
            .unwrap_err()
            .contains("resolver"));
    }
    #[test]
    fn captured_widget_callbacks_share_aot_dispatch_and_reset() {
        use crate::aot::*;
        unsafe extern "C" fn binding(ctx: *mut Context) -> i32 {
            if uvm_aot_tick(ctx, 0, 0) != OK
                || uvm_aot_load_state(ctx, 0, 0, 0) != OK
                || uvm_aot_tick(ctx, 0, 1) != OK
            {
                return TRAP;
            }
            uvm_aot_return(ctx, 0)
        }
        unsafe extern "C" fn event(ctx: *mut Context) -> i32 {
            if uvm_aot_tick(ctx, 1, 0) != OK
                || uvm_aot_log(ctx, 0, 0, 0) != OK
                || uvm_aot_tick(ctx, 1, 1) != OK
                || uvm_aot_log(ctx, 1, 0, 0) != OK
                || uvm_aot_tick(ctx, 1, 2) != OK
            {
                return TRAP;
            }
            uvm_aot_return(ctx, 1)
        }
        unsafe extern "C" fn startup(ctx: *mut Context) -> i32 {
            if uvm_aot_tick(ctx, 2, 0) != OK
                || uvm_aot_const(ctx, 0, 3, 0) != OK
                || uvm_aot_tick(ctx, 2, 1) != OK
            {
                return TRAP;
            }
            uvm_aot_return(ctx, 0)
        }
        let p = package();
        let compiled =
            unsafe { CompiledProgram::new(p.aot_ir().fingerprint, vec![binding, event, startup]) };
        let mut aot = Runtime::new_aot(p, 0, compiled).unwrap();
        let mut vm = Runtime::new(package(), 0).unwrap();
        for _ in 0..2 {
            let a = callback(&mut aot, 42.);
            bind_callback(&mut aot, &a).unwrap();
            let v = callback(&mut vm, 42.);
            bind_callback(&mut vm, &v).unwrap();
            assert_eq!(aot.command("change 2 75"), vm.command("change 2 75"));
            assert!(!aot.is_faulted(), "{}", aot.snapshot_json().unwrap());
            aot.reset();
            vm.reset();
        }
    }
}
