// SilicTS synchronous generator execution shared by interpreter and LLVM. No project license selected.
enum GeneratorStep {
	Done(Value),
	Yield(Value),
	// yield* can expose the original result including getters and identity.
	Delegated(Value),
}
impl Machine<'_> {
	fn generator_result(&mut self,value:Value,done:bool)->std::result::Result<Value,ExecutionError>{
		self.retained_storage=None;
		let other=*self.live_strings+self.register_strings+self.suspended_strings+self.native.retained_storage_bytes().saturating_sub(self.native.values.storage_bytes())+value.string_bytes();
		let result=self.native.values.new_object(None,other)?;
		self.native.values.operation(2,&[&result,&Value::String("value".into()),&value],other)?;
		self.native.values.operation(2,&[&result,&Value::String("done".into()),&Value::Bool(done)],other)?;
		Ok(result)
	}
	fn generator_run(&mut self,owner:Rc<std::cell::RefCell<generator_state::Generator>>,registers:Vec<Option<Value>>,resume:usize)->std::result::Result<(i32,Value),ExecutionError>{
		if self.base_depth+self.suspended.len()+1>=MAX_CALL_DEPTH{owner.borrow_mut().clear();return Err("call stack depth exceeds 32 frames".into());}
		let function=owner.borrow().function;
		let strings=registers.iter().flatten().map(Value::string_bytes).sum();
		self.retained_storage=None;
		let mut child=Machine{
			assets:self.assets,functions:self.functions,imports:self.imports,constants:self.constants,states:self.states,changed:self.changed,
			budget:self.budget,metrics:self.metrics,live_strings:self.live_strings,native:self.native,function_id:function,registers:registers.into(),
			register_strings:strings,retained_storage:None,suspended:Vec::new(),suspended_strings:self.suspended_strings+self.register_strings,
			dependencies:vec![0;self.dependencies.len()],returned:None,error:None,failure:aot::Position::at(function,resume),resume,
			base_depth:self.base_depth+self.suspended.len()+1,compiled:self.compiled,completion:None,generator:Some(owner.clone()),
		};
		let status=child.run_current();let result=child.returned.take().unwrap_or(Value::Undefined);let error=child.error.take();
		for(ours,theirs)in self.dependencies.iter_mut().zip(&child.dependencies){*ours|=*theirs;}
		let failed_function=child.failure_function();let failed_pc=child.failure_pc();drop(child);
		if status==TRAP||status==THROWN{owner.borrow_mut().clear();self.set_failure(failed_function,failed_pc);return Err(error.unwrap_or_else(||"invalid generator completion".into()));}
		if status!=OK&&status!=aot::YIELDED{owner.borrow_mut().clear();return Err("generator attempted an unsupported suspension".into());}
		Ok((status,result))
	}
	fn generator_create(&mut self,function:usize,mut values:Vec<Value>)->std::result::Result<Value,ExecutionError>{
		let target=self.functions.get(function).ok_or("invalid generator function")?;
		if !target.is_generator||target.is_async{return Err("generator call requires a synchronous generator function".into());}
		let other=*self.live_strings+self.register_strings+self.suspended_strings+self.native.retained_storage_bytes().saturating_sub(self.native.generators.storage_bytes());
		let owner=self.native.generators.allocate(function,target.registers,other)?;
		let mut registers=vec![None;target.registers];
		for(index,register)in registers.iter_mut().take(target.arity).enumerate(){*register=Some(values.get_mut(index).map(|v|std::mem::replace(v,Value::Undefined)).unwrap_or(Value::Undefined));}
		let(status,_)=self.generator_run(owner.clone(),registers,0)?;
		if status!=aot::YIELDED||owner.borrow().phase!=generator_state::Phase::Start{owner.borrow_mut().clear();return Err("generator initialization did not reach its start boundary".into());}
		Ok(Value::Generator(owner))
	}
	fn generator_step(&mut self,receiver:Value,kind:u8,value:Value)->std::result::Result<GeneratorStep,ExecutionError>{
		let Value::Generator(owner)=receiver else{return Err(Self::iterator_type_error("Generator method requires a generator receiver"));};
		let mut generator=owner.try_borrow_mut().map_err(|_|Self::iterator_type_error("Generator is already executing"))?;
		use generator_state::Phase;
		if generator.phase==Phase::Executing{return Err(Self::iterator_type_error("Generator is already executing"));}
		if generator.phase==Phase::Completed||generator.phase==Phase::Start&&kind!=0{
			generator.clear();drop(generator);return if kind==2{Err(ExecutionError::Thrown(value))}else{Ok(GeneratorStep::Done(if kind==1{value}else{Value::Undefined}))};
		}
		if kind>2{return Err("invalid generator resume kind".into());}
		let mut registers = match std::mem::take(&mut generator.registers).restore() {
			Ok(slots) => slots,
			Err(error) => { generator.clear(); return Err(error.into()); }
		};
		if generator.phase==Phase::Yield{
			let destination=generator.destination;let kind_destination=generator.kind_destination;
			registers[destination]=Some(value);registers[kind_destination]=Some(Value::Number(kind as f64));
		}
		let resume=generator.pc;generator.phase=Phase::Executing;drop(generator);
		let(status,result)=self.generator_run(owner.clone(),registers,resume)?;
		if status==aot::YIELDED{let raw=owner.borrow().yielded_raw;let value=owner.borrow_mut().yielded.take().ok_or("generator yielded without a value")?;if raw{Ok(GeneratorStep::Delegated(value))}else{Ok(GeneratorStep::Yield(value))}}
		else{owner.borrow_mut().clear();Ok(GeneratorStep::Done(result))}
	}
	fn generator_resume(&mut self,receiver:Value,kind:u8,value:Value)->std::result::Result<Value,ExecutionError>{
		match self.generator_step(receiver,kind,value)? {
			GeneratorStep::Done(result) => self.generator_result(result,true),
			GeneratorStep::Yield(value) => self.generator_result(value,false),
			GeneratorStep::Delegated(result) => Ok(result),
		}
	}
	pub(super) fn generator_operation<const OPCODE:u8>(&mut self,a:usize,b:usize,c:usize)->i32{
		self.retained_storage=None;
		let result=(||->std::result::Result<Option<Value>,ExecutionError>{
			match OPCODE{
				// A fresh synchronous for-of source with no delegation has no
				// observable IteratorResult. Skip the object, argument Vec and
				// method closure. The phase distinguishes yield undefined from end.
				64 if matches!(b, 3 | 4) => {
					let receiver = register(&self.registers, c & 65535)?;
					if b == 4 {
						let Value::Generator(owner) = receiver else {
							return Err(Self::iterator_type_error("Invalid generator cursor"));
						};
						let done = owner.try_borrow().map_err(|_| Self::iterator_type_error("Generator is already executing"))?.phase == generator_state::Phase::Completed;
						return Ok(Some(Value::Bool(done)));
					}
					Ok(Some(match self.generator_step(receiver.clone(),0,Value::Undefined)? {
						GeneratorStep::Yield(value) => value,
						GeneratorStep::Done(_) => Value::Undefined,
						GeneratorStep::Delegated(_) => return Err("delegated yield in plain generator loop".into()),
					}))
				}
				61|64=>{
					let range=arguments(c,self.registers.len()).ok_or("invalid generator arguments")?;
					let values=range.map(|id|register(&self.registers,id).cloned()).collect::<Result<Vec<_>>>()?;
					Ok(Some(if OPCODE==61{self.generator_create(b,values)?}else{
						if values.len()!=2||b>2{return Err("invalid generator resume arguments".into());}
						self.generator_resume(values[0].clone(),b as u8,values[1].clone())?
					}))
				}
				62|63=>{
					let owner=self.generator.clone().ok_or("generator suspension requires a generator frame")?;
					if !self.suspended.is_empty(){return Err("synchronous call cannot yield".into());}
					let yielded=if OPCODE==63{Some(register(&self.registers,b)?.clone())}else{None};
					if OPCODE==63&&(a>=self.registers.len()||(c&65535)>=self.registers.len()||(c>>16)>1){return Err("invalid generator resume registers".into());}
					let mut generator=owner.borrow_mut();generator.pc=self.failure_pc()+1;
					generator.phase=if OPCODE==62{generator_state::Phase::Start}else{generator_state::Phase::Yield};
					generator.destination=a;generator.kind_destination=c&65535;generator.yielded=yielded;generator.yielded_raw=OPCODE==63&&(c>>16)==1;
					// Only pack the initial suspension. Yield loops reuse the allocation.
					let mut registers = self.registers.suspend();
					self.functions[self.function_id].release_at_suspension(self.failure_pc(), &mut registers);
					generator.registers = async_state::SavedRegisters::save(registers, OPCODE == 62);
					self.register_strings=0;
					Ok(None)
				}
				_=>Err("invalid generator opcode".into()),
			}
		})();
		match result{
			Ok(Some(value))=>match self.assign(a,value){Ok(())=>OK,Err(error)=>self.trap(error)},
			Ok(None)=>{if *self.live_strings+self.register_strings+self.suspended_strings+self.native.retained_storage_bytes()>MAX_STRING_STORAGE_BYTES{return self.trap("generator storage exceeds 4 MiB");}aot::YIELDED},
			Err(error@ExecutionError::Thrown(_))=>{self.error=Some(error);THROWN},
			Err(ExecutionError::Trap(message))=>self.trap(message),
		}
	}
}
