// SilicTS bounded owner-local pull-driven generator frames. No project license selected.
use super::{async_state::SavedRegisters, release, weak_list::{full, WeakList}, Result, Value, MAX_STRING_STORAGE_BYTES};
use std::cell::{Cell, RefCell};
use std::rc::{Rc, Weak};

/// The storage limit ends a program with fewer live generators.
pub(super) const MAX_GENERATORS: usize = u16::MAX as usize;
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Phase { Executing, Start, Yield, Completed }
#[derive(Debug)]
pub(super) struct Generator {
	pub function: usize,
	pub phase: Phase,
	pub registers: SavedRegisters,
	pub register_capacity: usize,
	pub pc: usize,
	pub destination: usize,
	pub kind_destination: usize,
	pub yielded: Option<Value>,
    pub yielded_raw: bool,
}
impl Drop for Generator {
	fn drop(&mut self){release::contents(|release|self.hand_over(release));}
}
impl Generator {
	pub fn hand_over(&mut self,release:&mut release::Release){
		self.registers.hand_over(release);
		if let Some(value)=&mut self.yielded{release.slot(value);}
	}
	pub fn storage_bytes(&self)->usize {
		std::mem::size_of::<Self>()+self.register_capacity*std::mem::size_of::<Option<Value>>()
			+self.registers.direct_bytes()
			+self.yielded.as_ref().map_or(0,Value::string_bytes)
	}
	pub fn clear(&mut self){self.phase=Phase::Completed;self.registers=SavedRegisters::default();self.register_capacity=0;self.yielded=None;}
	pub fn visit_values<E>(&self,visitor:&mut impl FnMut(&Value)->std::result::Result<(),E>)->std::result::Result<(),E>{
		self.registers.visit_values(visitor)?;
		if let Some(value)=&self.yielded{visitor(value)?;}Ok(())
	}
}
#[derive(Default)]
pub(super) struct Registry {
	pub frames:WeakList<RefCell<Generator>>,
	pub allocations:u64,
	/// At least the storage of all frames. Only a scan notices the end of one.
	bound:Cell<usize>,
}
impl Registry {
	fn scan_storage_bytes(&self)->usize{self.frames.iter().filter_map(Weak::upgrade).map(|frame|frame.borrow().storage_bytes()).sum()}
	pub fn storage_bytes(&self)->usize{let bytes=self.scan_storage_bytes();self.bound.set(bytes);bytes}
	pub fn storage_bound(&self)->usize{
		debug_assert!(self.frames.len()>1000||self.bound.get()>=self.scan_storage_bytes(),"a generator grew without a charge");
		self.bound.get()
	}
	/// A suspended frame keeps the texts and buffers of its registers.
	pub fn grow(&self,bytes:usize){self.bound.set(self.bound.get().saturating_add(bytes));}
	pub fn allocate(&mut self,function:usize,registers:usize,other:usize)->Result<Rc<RefCell<Generator>>>{
		if !self.frames.reserve(){return Err(full("out of memory for another generator"));}
		if self.frames.len()>=MAX_GENERATORS{
			self.frames.clean();
			if self.frames.len()>=MAX_GENERATORS{return Err(full("live generator limit exceeded (65535)"));}
		}
		let frame=Generator{function,phase:Phase::Executing,registers:SavedRegisters::default(),register_capacity:registers,pc:0,destination:0,kind_destination:0,yielded:None,yielded_raw:false};
		let used=other.saturating_add(frame.storage_bytes());
		if used.saturating_add(self.bound.get())>MAX_STRING_STORAGE_BYTES&&used.saturating_add(self.storage_bytes())>MAX_STRING_STORAGE_BYTES{
			return Err("generator storage exceeds 4 MiB".into());
		}
		self.grow(frame.storage_bytes());
		let frame=Rc::new(RefCell::new(frame));self.frames.push(Rc::downgrade(&frame));self.allocations=self.allocations.saturating_add(1);Ok(frame)
	}
	pub fn clear(&mut self){for frame in self.frames.take().into_iter().filter_map(|frame|frame.upgrade()){frame.borrow_mut().clear();}}
}
impl Drop for Registry{fn drop(&mut self){self.clear();}}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::NativeState;
    #[test]
    fn suspended_generator_cycles_are_collected_and_disposal_clears_storage(){
        let mut native=NativeState::default();
        let generator=native.generators.allocate(0,128,0).unwrap();
        let object=native.values.new_object(None,native.generators.storage_bytes()).unwrap();
        native.values.operation(2,&[&object,&Value::String("generator".into()),&Value::Generator(generator.clone())],native.generators.storage_bytes()).unwrap();
        let mut slots = vec![None; 128];
        slots[1..64].fill(Some(Value::Number(-0.0)));
        // Duplicate edges must both be counted when tracing the packed lane.
        slots[125] = Some(object.clone());
        slots[126] = Some(object.clone());
        generator.borrow_mut().registers = SavedRegisters::save(slots, true);
        generator.borrow_mut().phase = Phase::Start;
        drop(object);drop(generator);
        assert_eq!(native.collect_cycles().reclaimed_nodes,2);
        assert_eq!(native.generators.storage_bytes(),0);
        let generator=native.generators.allocate(0,16,0).unwrap();
        generator.borrow_mut().registers=SavedRegisters::save(vec![Some(Value::String("retained".into()))], true);
        assert!(native.generators.storage_bytes()>0);native.release_managed_values();
        assert_eq!(native.generators.storage_bytes(),0);assert_eq!(generator.borrow().phase,Phase::Completed);assert!(generator.borrow().registers.ordinary_values().next().is_none());
    }
    #[test]
    fn packed_generator_retains_logical_quota_until_release() {
        let mut registry = Registry::default();
        let generator = registry.allocate(0, 96, 0).unwrap();
        let before = registry.storage_bytes();
        let mut registers = vec![None; 96];
        registers[..56].fill(Some(Value::Number(0.5)));
        registers[79] = Some(Value::String("saved".into()));
        generator.borrow_mut().registers = SavedRegisters::save(registers, true);
        assert!(matches!(&generator.borrow().registers, SavedRegisters::Sparse { .. }));
        assert_eq!(registry.storage_bytes(), before + 5);
        assert!(registry.allocate(0, 96, MAX_STRING_STORAGE_BYTES - 2 * before - 4).is_err());
        assert!(registry.allocate(0, 96, MAX_STRING_STORAGE_BYTES - 2 * before - 5).is_ok());
    }

    #[test]
    fn generator_register_capacity_is_charged_while_executing(){
        let mut registry=Registry::default();let generator=registry.allocate(0,256,0).unwrap();
        assert!(registry.storage_bytes()>=256*std::mem::size_of::<Option<Value>>());
        let bytes=registry.storage_bytes();assert!(registry.allocate(0,256,MAX_STRING_STORAGE_BYTES-bytes).is_err());
        assert_eq!(registry.frames.len(),1);drop(generator);assert_eq!(registry.storage_bytes(),0);
    }
}
