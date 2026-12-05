// SilicTS owner-local captured widget callbacks. No native renderer invokes TS.
use super::{async_state::Callable, NativeState, Package, Result, Value};
use std::collections::BTreeMap;
use std::rc::Rc;

#[derive(Clone, Copy)]
struct Declaration {
    function: usize,
    captures: usize,
}
#[derive(Default)]
pub(super) struct State {
    declarations: BTreeMap<usize, Declaration>,
    callbacks: BTreeMap<usize, Rc<Callable>>,
}
impl State {
    pub fn configure(package: &Package) -> Self {
        if !package
            .native_imports
            .iter()
            .any(|import| matches!(import, super::native::Import::UiBindEvent))
        {
            return Self::default();
        }
        Self {
            declarations: package
                .events
                .iter()
                .enumerate()
                .filter_map(|(widget, event)| {
                    let function = (*event)?;
                    Some((
                        widget,
                        Declaration {
                            function,
                            captures: package.functions[function].captures,
                        },
                    ))
                })
                .collect(),
            callbacks: BTreeMap::new(),
        }
    }
    pub fn storage_bytes(&self) -> usize {
        self.declarations.len() * std::mem::size_of::<(usize, Declaration)>()
            + self.callbacks.len() * std::mem::size_of::<(usize, Rc<Callable>)>()
    }
    pub fn clear(&mut self) {
        self.callbacks.clear();
        self.declarations.clear();
    }
    pub fn callback(&self, widget: usize) -> Option<Rc<Callable>> {
        self.callbacks.get(&widget).cloned()
    }
    fn bind(&mut self, widget: usize, value: &Value) -> Result<()> {
        let declared = self
            .declarations
            .get(&widget)
            .ok_or("widget has no declared event callback")?;
        let Value::Callable(callback) = value else {
            return Err("widget event requires a callable closure".into());
        };
        let Callable::Function { function, captures } = callback.as_ref() else {
            return Err("widget event cannot bind a Promise resolver".into());
        };
        if *function != declared.function || captures.len() != declared.captures {
            return Err("widget event closure does not match its verified descriptor".into());
        }
        if self.callbacks.contains_key(&widget) {
            return Err("widget event is already bound for this mount".into());
        }
        self.callbacks.insert(widget, callback.clone());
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
        assert!(r.native.ui_events.callbacks.is_empty());
        let cb = callback(&mut r, 24.);
        bind_callback(&mut r, &cb).unwrap();
        drop(cb);
        r.command("change 2 50").unwrap();
        assert_eq!(r.native.logs, vec!["24", "50"]);
        r.release();
        assert!(r.native.ui_events.callbacks.is_empty());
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
        assert!(r.native.ui_events.callbacks.is_empty());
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
