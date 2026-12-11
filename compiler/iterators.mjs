// SilicTS receiver-aware iterator protocols and abrupt completion cleanup. No project license selected.
import ts from 'typescript';
import { OP } from './bytecode.mjs';

export const ITERATION = Object.freeze({ IS_OBJECT:220, IS_CALLABLE:221, TYPE_ERROR:222 });
export class IteratorLanguage {
	constructor(compiler) {
		this.compiler=compiler;this.protocols=false;
		const visit=node=>{
			// Declarations have no evaluation effects until reached. Reuse capture analysis,
			// including aliases/defaults/callbacks; keep expressions and methods conservative.
			if(ts.isFunctionDeclaration(node)&&!compiler.asyncLanguage.reachableFunctions.has(node))return;
			if(compiler.unusedClassMembers?.has(node)||compiler.unusedClasses?.has(node))return;
			if(node.asteriskToken&&(ts.isFunctionDeclaration(node)||ts.isFunctionExpression(node)||ts.isMethodDeclaration(node)))this.protocols=true;
			if(ts.isPropertyAccessExpression(node)&&['iterator','asyncIterator'].includes(node.name.text)&&compiler.libraryLanguage.global(node.expression,'Symbol'))this.protocols=true;
			ts.forEachChild(node,visit);
		};
		for(const source of compiler.graph.files)visit(source);
	}
	get lib(){return this.compiler.libraryLanguage;}
	use(fn,node){this.lib.use(fn,node);this.compiler.minimumVersion=Math.max(this.compiler.minimumVersion,34);}
	symbol(fn,id,node){this.use(fn,node);return fn.loadConstant({symbol:id},node);}
	operation(fn,op,args,node){this.use(fn,node);return this.lib.op(fn,op,args,node,false);}
	throwType(fn,message,node){fn.emit(OP.THROW,this.operation(fn,ITERATION.TYPE_ERROR,[fn.loadConstant(message,node)],node));this.compiler.requireExceptions(node);}
	require(fn,value,op,message,node){const valid=this.operation(fn,op,[value],node),bad=fn.emit(OP.JUMP_FALSE,valid),done=fn.emit(OP.JUMP);fn.patch(bad);this.throwType(fn,message,node);fn.patch(done);}
	invoke(fn,method,receiver,args,node){return fn.callValues(OP.INVOKE_METHOD,method,[receiver,...args],node);}
	method(fn,receiver,key,node){return this.lib.get(fn,receiver,key,node);}
	nullish(fn,value,node){return this.lib.op(fn,33,[value],node,false);}
	isMode(fn,record,mode,node){const result=fn.register(node);fn.emit(OP.EQ,result,record.mode,fn.loadConstant(mode,node));return result;}
	builtinType(type){
		const collection=this.compiler.collectionLanguage,kind=collection.kind(type),buffer=this.compiler.bufferLanguage.kind(type);
		return ['map','set','iterator'].includes(kind)||this.lib.array(type)||this.lib.string(type)||(buffer>0&&buffer<9)||[10,12].includes(buffer);
	}
	prepare(fn,source,node,awaiting=false,type) {
		const collection=this.compiler.collectionLanguage;
		if(!this.protocols&&type&&this.builtinType(type))return {iterator:collection.iterator(fn,source,0,node),builtin:true,awaiting};
		this.use(fn,node);
		const record={iterator:fn.register(node),next:fn.register(node),mode:fn.register(node),awaiting,builtin:false};
		const missing=this.lib.undefined(fn,node),method=fn.register(node);fn.emit(OP.MOVE,method,missing);
		const setup=(symbol,mode)=>{
			fn.emit(OP.MOVE,method,this.method(fn,source,this.symbol(fn,symbol,node),node));
			this.require(fn,method,ITERATION.IS_CALLABLE,'Iterator method is not callable',node);
			fn.emit(OP.MOVE,record.iterator,this.invoke(fn,method,source,[],node));
			this.require(fn,record.iterator,ITERATION.IS_OBJECT,'Iterator method must return an object',node);
			fn.emit(OP.CONST,record.mode,this.compiler.constant(mode));
		};
		let afterAsync;
		if(awaiting){
			const asyncMethod=this.method(fn,source,this.symbol(fn,2,node),node),present=fn.emit(OP.JUMP_FALSE,this.nullish(fn,asyncMethod,node)),fallback=fn.emit(OP.JUMP);
			fn.patch(present);this.require(fn,asyncMethod,ITERATION.IS_CALLABLE,'Async iterator method is not callable',node);
			fn.emit(OP.MOVE,record.iterator,this.invoke(fn,asyncMethod,source,[],node));
			this.require(fn,record.iterator,ITERATION.IS_OBJECT,'Async iterator method must return an object',node);
			fn.emit(OP.CONST,record.mode,this.compiler.constant(2));afterAsync=fn.emit(OP.JUMP);fn.patch(fallback);
		}
		setup(1,1);
		if(afterAsync!==undefined)fn.patch(afterAsync);
		// Capture next exactly once, including getters. Builtin iterators use the
		// existing native cursor operation after this one-time protocol lookup.
		fn.emit(OP.MOVE,record.next,this.method(fn,record.iterator,fn.loadConstant('next',node),node));
		this.require(fn,record.next,ITERATION.IS_CALLABLE,'Iterator next is not callable',node);
		const synchronous=fn.emit(OP.JUMP_FALSE,this.isMode(fn,record,2,node)),done=fn.emit(OP.JUMP);fn.patch(synchronous);
		const builtin=collection.op(fn,177,[record.iterator],node),custom=fn.emit(OP.JUMP_FALSE,builtin);
		fn.emit(OP.CONST,record.mode,this.compiler.constant(0));fn.patch(custom);fn.patch(done);
		return record;
	}
	unwrapSync(fn,result,node,record){
		const done=this.lib.truthy(fn,this.lib.get(fn,result,fn.loadConstant('done',node),node),node);
		const value=this.lib.get(fn,result,fn.loadConstant('value',node),node),promise=fn.register(node);fn.emit(OP.PROMISE_RESOLVE,promise,value);
		const missing=this.lib.undefined(fn,node),pending=this.compiler.asyncLanguage.promiseOperation(fn,0,[promise,missing,missing],node),unwrapped=fn.register(node);
		if(record&&!record.builtin){
            const error=fn.register(node),handler=fn.beginHandler(node,error);fn.emit(OP.AWAIT,unwrapped,pending);handler.end=fn.instructions.length;fn.tryDepth--;const success=fn.emit(OP.JUMP);handler.catchPC=fn.instructions.length;
            const close=fn.emit(OP.JUMP_FALSE,done),finished=fn.emit(OP.JUMP);fn.patch(close);this.close(fn,{...record,awaiting:false},{kind:fn.loadConstant(1,node)},node);fn.patch(finished);fn.emit(OP.THROW,error);fn.patch(success);
        }else fn.emit(OP.AWAIT,unwrapped,pending);return {done,value:unwrapped};
	}
	next(fn,record,node,sent,readDone=true) {
		const collection=this.compiler.collectionLanguage;
		if(record.builtin){const step=collection.next(fn,record.iterator,node);return record.awaiting?{result:step.result,...this.unwrapSync(fn,step.result,node)}:step;}
		const result=fn.register(node),builtin=fn.emit(OP.JUMP_FALSE,this.isMode(fn,record,0,node));
		fn.emit(OP.MOVE,result,collection.op(fn,174,[record.iterator],node));const customDone=fn.emit(OP.JUMP);fn.patch(builtin);
		fn.emit(OP.MOVE,result,this.invoke(fn,record.next,record.iterator,sent===undefined?[]:[sent],node));fn.patch(customDone);
		let step;
		if(record.awaiting){
			const sync=fn.emit(OP.JUMP_FALSE,this.isMode(fn,record,2,node)),awaited=fn.register(node);fn.emit(OP.AWAIT,awaited,result);fn.emit(OP.MOVE,result,awaited);
			this.require(fn,result,ITERATION.IS_OBJECT,'Iterator next must return an object',node);
			const done=fn.register(node),value=fn.register(node);fn.emit(OP.MOVE,value,this.lib.undefined(fn,node));fn.emit(OP.MOVE,done,this.lib.truthy(fn,this.lib.get(fn,result,fn.loadConstant('done',node),node),node));
			// The value of a true async iterator is not Promise-unwrapped by the loop.
			const exhausted=fn.emit(OP.JUMP_FALSE,done),skipValue=fn.emit(OP.JUMP);fn.patch(exhausted);fn.emit(OP.MOVE,value,this.lib.get(fn,result,fn.loadConstant('value',node),node));fn.patch(skipValue);
			const finish=fn.emit(OP.JUMP);fn.patch(sync);this.require(fn,result,ITERATION.IS_OBJECT,'Iterator next must return an object',node);
			step=this.unwrapSync(fn,result,node,record);fn.emit(OP.MOVE,done,step.done);fn.emit(OP.MOVE,value,step.value);fn.patch(finish);return {result,done,value};
		}
		this.require(fn,result,ITERATION.IS_OBJECT,'Iterator next must return an object',node);
		return {result,done:readDone?this.lib.truthy(fn,this.lib.get(fn,result,fn.loadConstant('done',node),node),node):undefined};
	}
	value(fn,step,node){return step.value??this.lib.get(fn,step.result,fn.loadConstant('value',node),node);}
	iterate(fn,record,node,body){
		const start=fn.instructions.length,step=this.next(fn,record,node),enter=fn.emit(OP.JUMP_FALSE,step.done),exit=fn.emit(OP.JUMP);fn.patch(enter);
		if(record.builtin)body(this.value(fn,step,node));
		else {this.compiler.requireExceptions(node);fn.finallyRegion(node,()=>body(this.value(fn,step,node)),frame=>this.close(fn,record,frame,node));}
		fn.emit(OP.JUMP,0,0,start);fn.patch(exit);
	}
	destructure(fn,source,node,body){
		const record=this.prepare(fn,source,node),exhausted=fn.loadConstant(false,node);
		const next=(location,read=true)=>{
			const value=this.lib.undefined(fn,location),active=fn.emit(OP.JUMP_FALSE,exhausted),skip=fn.emit(OP.JUMP);fn.patch(active);
			// IteratorStep/IteratorValue failures mark the iterator done before
			// destructuring's enclosing cleanup; binding/default failures do not.
			fn.emit(OP.CONST,exhausted,this.compiler.constant(true));const step=this.next(fn,record,location),present=fn.emit(OP.JUMP_FALSE,step.done),done=fn.emit(OP.JUMP);fn.patch(present);
			if(read)fn.emit(OP.MOVE,value,this.value(fn,step,location));fn.emit(OP.CONST,exhausted,this.compiler.constant(false));fn.patch(done);fn.patch(skip);return value;
		};
		const rest=location=>{const values=this.lib.op(fn,5,[],location),start=fn.instructions.length,value=next(location),append=fn.emit(OP.JUMP_FALSE,exhausted),end=fn.emit(OP.JUMP);fn.patch(append);this.lib.op(fn,6,[values,value],location);fn.emit(OP.JUMP,0,0,start);fn.patch(end);return values;};
		this.compiler.requireExceptions(node);fn.finallyRegion(node,()=>body(next,rest),frame=>{
			const close=fn.emit(OP.JUMP_FALSE,exhausted),skip=fn.emit(OP.JUMP);fn.patch(close);
			const kind=fn.register(node);fn.emit(OP.MOVE,kind,frame.kind);const normal=this.isMode(fn,{mode:kind},0,node),abrupt=fn.emit(OP.JUMP_FALSE,normal);fn.emit(OP.CONST,kind,this.compiler.constant(3));fn.patch(abrupt);this.close(fn,record,{...frame,kind},node);fn.patch(skip);
		});
	}
	close(fn,record,frame,node){
		const normal=fn.register(node);fn.emit(OP.EQ,normal,frame.kind,fn.loadConstant(0,node));
		const closing=fn.emit(OP.JUMP_FALSE,normal),done=fn.emit(OP.JUMP);fn.patch(closing);
		if(record.builtin){if(record.awaiting)fn.emit(OP.AWAIT,fn.register(node),this.lib.undefined(fn,node));fn.patch(done);return;}
		// An original throw takes precedence over every close failure, while
		// getter/call effects still occur. A generic finally alone cannot do this.
		const error=fn.register(node),handler=fn.beginHandler(node,error);
		const method=this.method(fn,record.iterator,fn.loadConstant('return',node),node),present=fn.emit(OP.JUMP_FALSE,this.nullish(fn,method,node));
		if(record.awaiting){const asyncMissing=fn.emit(OP.JUMP_FALSE,this.isMode(fn,record,2,node)),skip=fn.emit(OP.JUMP);fn.patch(asyncMissing);fn.emit(OP.AWAIT,fn.register(node),this.lib.undefined(fn,node));fn.patch(skip);}
		const absentDone=fn.emit(OP.JUMP);fn.patch(present);
		this.require(fn,method,ITERATION.IS_CALLABLE,'Iterator return is not callable',node);
		const result=this.invoke(fn,method,record.iterator,[],node);
		if(record.awaiting){
			const sync=fn.emit(OP.JUMP_FALSE,this.isMode(fn,record,2,node)),awaited=fn.register(node);fn.emit(OP.AWAIT,awaited,result);
			this.require(fn,awaited,ITERATION.IS_OBJECT,'Iterator return must return an object',node);const complete=fn.emit(OP.JUMP);fn.patch(sync);
			this.require(fn,result,ITERATION.IS_OBJECT,'Iterator return must return an object',node);this.unwrapSync(fn,result,node);fn.patch(complete);
		}else this.require(fn,result,ITERATION.IS_OBJECT,'Iterator return must return an object',node);
		fn.patch(absentDone);handler.end=fn.instructions.length;fn.tryDepth--;const success=fn.emit(OP.JUMP);handler.catchPC=fn.instructions.length;
		const originalThrow=fn.register(node);fn.emit(OP.EQ,originalThrow,frame.kind,fn.loadConstant(1,node));const replace=fn.emit(OP.JUMP_FALSE,originalThrow),preserve=fn.emit(OP.JUMP);fn.patch(replace);fn.emit(OP.THROW,error);
		fn.patch(preserve);fn.patch(success);fn.patch(done);
	}
}
