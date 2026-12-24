// SilicTS owner-local Symbol property descriptors and builtin iterator methods.
use super::*;
use crate::{async_state::Callable, ErrorValue};
impl Object {
    pub(crate) fn symbol_storage_bytes(&self) -> usize {
        self.symbols.as_ref().map_or(0, |properties| std::mem::size_of::<Vec<(u8,Property)>>() + properties.iter().map(|(_,p)| 1+p.bytes()).sum::<usize>())
    }
}
fn object_like(value:&Value)->bool {
    !matches!(value,Value::Undefined|Value::Null|Value::Bool(_)|Value::Number(_)|Value::Primitive(..)|Value::String(_)|Value::Symbol(_)) && {
        #[cfg(any(not(target_os="espidf"),feature="bigint"))]
        if matches!(value,Value::BigInt(_)){return false;}
        true
    }
}
fn metadata(value:&Value)->Option<Rc<RefCell<Object>>> {
    match value {Value::Object(value)=>Some(value.clone()),Value::Array(value)=>value.borrow().named_properties.clone(),_=>None}
}
fn descriptor(value:&Value,symbol:u8,own:bool)->Result<Option<Property>> {
    let mut current=metadata(value);
    for depth in 0..=MAX_PROTOTYPES {
        let Some(object)=current else {return Ok(None)};
        if depth==MAX_PROTOTYPES{return Err("prototype chain exceeds 64 levels".into());}
        let object=object.borrow();
        if let Some(property)=object.symbols.as_ref().and_then(|properties|properties.iter().find(|(key,_)|*key==symbol)){return Ok(Some(property.1.clone()));}
        if own{return Ok(None)}
        current=object.prototype.clone();
    }
    Ok(None)
}
fn method(value:&Value,key:&Value)->Option<Callable> {
    let callable=match (value,key) {
        (Value::Iterator(_),Value::Symbol(1))=>Callable::IteratorMethod(0),
        (Value::Iterator(_),Value::String(key)) if key=="next"=>Callable::IteratorMethod(2),
        #[cfg(any(not(target_os="espidf"),feature="generators"))]
        (Value::Generator(_),Value::Symbol(1))=>Callable::IteratorMethod(0),
        #[cfg(any(not(target_os="espidf"),feature="generators"))]
        (Value::Generator(_),Value::String(key)) if key=="next"=>Callable::GeneratorMethod(0),
        #[cfg(any(not(target_os="espidf"),feature="generators"))]
        (Value::Generator(_),Value::String(key)) if key=="return"=>Callable::GeneratorMethod(1),
        #[cfg(any(not(target_os="espidf"),feature="generators"))]
        (Value::Generator(_),Value::String(key)) if key=="throw"=>Callable::GeneratorMethod(2),
        (Value::Array(_)|Value::String(_)|Value::Map(_)|Value::Set(_)|Value::ByteView(_)|Value::Buffer(_),Value::Symbol(1))=>Callable::IteratorMethod(1),
        #[cfg(any(not(target_os="espidf"),feature="number-lists"))]
        (Value::List(_)|Value::PrimitiveList(_),Value::Symbol(1))=>Callable::IteratorMethod(1),
        #[cfg(feature="threading")]
        (Value::Frozen(frozen),Value::Symbol(1)) if frozen.is_array()=>Callable::IteratorMethod(1),
        _=>return None
    };
    Some(callable)
}
impl Registry {
    pub(super) fn iterator_method_storage(&self)->usize {
        self.iterator_methods.len()*std::mem::size_of::<Option<Rc<Callable>>>()+
            self.iterator_methods.iter().filter(|method|method.is_some()).count()*(std::mem::size_of::<Callable>()+2*std::mem::size_of::<usize>())
    }
    pub(crate) fn protocol_read_needs_budget(&self,args:&[&Value])->bool {
        let [receiver,key]=args else{return false};
        let Some(method)=method(receiver,key) else{return false};
        let index=match method {
            Callable::IteratorMethod(kind)=>kind as usize,
            #[cfg(any(not(target_os="espidf"),feature="generators"))]
            Callable::GeneratorMethod(kind)=>3+kind as usize,
            _=>return false,
        };
        self.iterator_methods.get(index).is_none_or(Option::is_none)
    }
    fn builtin_iterator_method(&mut self,method:Callable,other:usize)->Result<Value> {
        let index=match &method {
            Callable::IteratorMethod(kind)=>*kind as usize,
            #[cfg(any(not(target_os="espidf"),feature="generators"))]
            Callable::GeneratorMethod(kind)=>3+*kind as usize,
            _=>unreachable!(),
        };
        if let Some(Some(method))=self.iterator_methods.get(index){return Ok(Value::Callable(method.clone()))}
        let capacity=if self.iterator_methods.is_empty(){6*std::mem::size_of::<Option<Rc<Callable>>>()}else{0};
        self.check_growth(capacity+std::mem::size_of::<Callable>()+2*std::mem::size_of::<usize>(),other)?;
        if self.iterator_methods.is_empty(){self.iterator_methods.resize_with(6,||None);}
        let method=Rc::new(method);self.iterator_methods[index]=Some(method.clone());Ok(Value::Callable(method))
    }

    fn symbol_metadata(&mut self,value:&Value,other:usize)->Result<Rc<RefCell<Object>>> {
        if let Some(object)=metadata(value){return Ok(object)}
        let Value::Array(array)=value else{return Err("symbol properties require an object or array".into())};
        let Value::Object(object)=self.new_object(None,other)? else{unreachable!()};
        array.borrow_mut().named_properties=Some(object.clone());Ok(object)
    }
    fn put_symbol(&mut self,value:&Value,symbol:u8,property:Property,other:usize)->Result<()> {
        let object=self.symbol_metadata(value,other)?;
        if object.borrow().properties.class_id()!=0 {return Err(crate::typed::panic::typed_violation());}
        let old=object.borrow().symbols.as_ref().and_then(|properties|properties.iter().find(|(key,_)|*key==symbol)).map(|(_,p)|p.bytes());
        let extra=if old.is_none(){1+if object.borrow().symbols.is_none(){std::mem::size_of::<Vec<(u8,Property)>>() }else{0}}else{0};
        self.check_growth(property.bytes().saturating_sub(old.unwrap_or(0))+extra,other)?;
        if object.borrow().properties.is_packed(){self.promote_record(&object);}
        let mut object=object.borrow_mut();let properties=object.symbols.get_or_insert_with(||Box::new(Vec::new()));
        if let Some((_,existing))=properties.iter_mut().find(|(key,_)|*key==symbol){*existing=property;}else{properties.push((symbol,property));}
        Ok(())
    }
    pub(super) fn symbol_operation(&mut self,op:usize,args:&[&Value],other:usize)->Option<Result<Value>> {
        if (220..=224).contains(&op){return Some(match op{
            220=>Ok(Value::Bool(object_like(args[0]))),
            221=>Ok(Value::Bool(matches!(args[0],Value::Callable(_)))),
            222=>Ok(Value::Error(Rc::new(ErrorValue{name:"TypeError",message:args[0].display(),errors:None}))),
            224=>if matches!(args[0],Value::Symbol(_)|Value::String(_)){Ok(args[0].clone())}else{key(args[0]).map(|k|Value::String(k.into()))},
            223=>{let keys=metadata(args[0]).map(|object|object.borrow().symbols.as_ref().map(|properties|properties.iter().filter(|(_,p)|p.enumerable).map(|(key,_)|Some(Value::Symbol(*key))).collect()).unwrap_or_default()).unwrap_or_default();self.new_array(keys,other)},
            _=>unreachable!()
        });}
        if !matches!(op,1|2|3|18|19|20|24|25|48){return None}
        let value=args[0];let key=args[1];
        let Value::Symbol(symbol)=key else{
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-property-get")))]
            if op==1 {
                if let Some(method)=method(value,key){return Some(self.builtin_iterator_method(method,other))}
                if matches!(value,Value::Iterator(_)){return Some(Ok(Value::Undefined))}
                #[cfg(any(not(target_os="espidf"),feature="generators"))]
                if matches!(value,Value::Generator(_)){return Some(Ok(Value::Undefined))}
            }
            return None
        };
        Some((||{
            if matches!(value,Value::Null|Value::Undefined){return Err("cannot read a Symbol property on null or undefined".into())}
            let inherited=descriptor(value,*symbol,false)?;
            Ok(match op {
                #[cfg(not(all(target_os = "espidf", feature = "fixed-no-property-get")))]
                1=>if let Some(property)=inherited{if property.accessor{Value::Undefined}else{property.value}}else if let Some(method)=method(value,key){self.builtin_iterator_method(method,other)?}else{Value::Undefined},
                #[cfg(not(all(target_os = "espidf", feature = "fixed-no-property-has")))]
                3=>Value::Bool(inherited.is_some()||method(value,key).is_some()),
                #[cfg(not(all(target_os = "espidf", feature = "fixed-no-property-has-own")))]
                48=>Value::Bool(descriptor(value,*symbol,true)?.is_some()),
                #[cfg(not(all(target_os = "espidf", feature = "fixed-no-accessor-probes")))]
                18|19=>inherited.filter(|p|p.accessor).map(|p|if op==18{p.getter}else{p.setter}).unwrap_or(Value::Undefined),
                #[cfg(not(all(target_os = "espidf", feature = "fixed-no-property-set")))]
                2=>{if let Some(p)=inherited {if p.accessor{return Err("accessor assignment requires the compiler setter path".into())}if !p.writable{return Err("property is not writable".into())}}
                    let mut property=descriptor(value,*symbol,true)?.unwrap_or_else(||Property::data(String::new(),Value::Undefined));property.value=args[2].clone();self.put_symbol(value,*symbol,property,other)?;args[2].clone()},
                #[cfg(any(not(target_os = "espidf"), not(feature = "fixed-no-accessor-definition"), not(feature = "fixed-no-property-define")))]
                20|24=>{if descriptor(value,*symbol,true)?.is_some_and(|p|!p.configurable){return Err("property is not configurable".into())}
                    let mut property=Property::data(String::new(),if op==24{args[2].clone()}else{Value::Undefined});
                    if op==20 {for value in &args[2..4]{if !matches!(value,Value::Callable(_)|Value::Undefined){return Err("accessors require functions or undefined".into())}}property.accessor=true;property.getter=args[2].clone();property.setter=args[3].clone();}else{property.writable=args[3].boolean()?;}
                    if args.len()==6{property.enumerable=args[4].boolean()?;property.configurable=args[5].boolean()?;}self.put_symbol(value,*symbol,property,other)?;value.clone()},
                #[cfg(not(all(target_os = "espidf", feature = "fixed-no-property-delete")))]
                25=>{if let Some(object)=metadata(value){let mut object=object.borrow_mut();if let Some(properties)=&mut object.symbols{if properties.iter().any(|(key,p)|*key==*symbol&&!p.configurable){return Err("property is not configurable".into())}properties.retain(|(key,_)|*key!=*symbol);}}Value::Bool(true)},
                _=>unreachable!()
            })
        })())
    }
}

