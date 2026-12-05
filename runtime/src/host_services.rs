// SilicTS desktop service adapters. No project license selected.
//! Optional owner-local adapters for desktop native async services.
//! No OS backend, device dependency, package change or firmware code lives here.
use crate::native_async::{CompletionSender, OperationId, Request, StartError};
use std::cell::RefCell;
use std::rc::Rc;
pub trait Provider {
    fn handles(&self, operation: &str) -> bool;
    fn start(&mut self, request: Request, completion: CompletionSender) -> Result<(), StartError>;
    fn poll(&mut self) -> Result<(), String>;
    fn cancel(&mut self, id: OperationId);
    /// Idempotent: retire workers and owned resources before reset or disposal.
    fn shutdown(&mut self);
    fn storage_bytes(&self) -> usize;
    /// False means the adapter supplies actual device-paced operations.
    fn is_simulated(&self) -> bool {
        true
    }
}
pub type Shared = Rc<RefCell<dyn Provider>>;
thread_local! { static CURRENT: RefCell<Option<Shared>> = const { RefCell::new(None) }; }
/// Construct a host Runtime with an explicitly owned provider. The Runtime
/// retains it for reset; unmatched operations use the ordinary host services.
/// Providers never receive managed values and only run on the execution owner.
pub fn with_provider<T>(provider: Shared, create: impl FnOnce() -> T) -> T {
    struct Restore(Option<Shared>);
    impl Drop for Restore {
        fn drop(&mut self) {
            CURRENT.with(|slot| *slot.borrow_mut() = self.0.take());
        }
    }
    let _restore = Restore(CURRENT.with(|slot| slot.replace(Some(provider))));
    create()
}
pub(crate) fn current() -> Option<Shared> {
    CURRENT.with(|slot| slot.borrow().clone())
}

#[cfg(test)]
#[path = "host_services_tests.rs"]
mod tests;
