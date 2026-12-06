// SilicTS bounded Map, Set, and built-in iteration. Project license not selected.
import ts from 'typescript';
import { OP } from './bytecode.mjs';
import { VALUE, unwrapValue } from './library.mjs';
import { IteratorLanguage } from './iterators.mjs';

export const COLLECTION = Object.freeze({
	MAP_NEW:160, MAP_GET:161, MAP_SET:162, MAP_HAS:163, MAP_DELETE:164, MAP_CLEAR:165, MAP_SIZE:166,
	SET_NEW:167, SET_ADD:168, SET_HAS:169, SET_DELETE:170, SET_CLEAR:171, SET_SIZE:172,
	ITERATOR:173, NEXT:174, IS_MAP:175, IS_SET:176, IS_ITERATOR:177, REQUIRE_ENTRY:178, REQUIRE_CALLABLE:179,
});

export class CollectionLanguage {
	constructor(compiler) {
		this.compiler=compiler;this.helpers=new Map();this.types=new Map();this.results=new Set();
		const kinds={Map:'map',ReadonlyMap:'map',Set:'set',ReadonlySet:'set',MapIterator:'iterator',SetIterator:'iterator',ArrayIterator:'iterator',StringIterator:'iterator',IterableIterator:'protocol',IteratorObject:'protocol',Iterator:'protocol',Iterable:'protocol',AsyncIterator:'protocol',AsyncIterable:'protocol',AsyncIterableIterator:'protocol',Generator:'protocol',AsyncGenerator:'protocol'};
		for(const source of compiler.program.getSourceFiles())if(compiler.program.isSourceFileDefaultLibrary(source))for(const statement of source.statements){
			if(!ts.isInterfaceDeclaration(statement))continue;
			const symbol=compiler.checker.getSymbolAtLocation(statement.name);
			if(kinds[statement.name.text])this.types.set(symbol,kinds[statement.name.text]);
			if(['IteratorYieldResult','IteratorReturnResult'].includes(statement.name.text))this.results.add(symbol);
		}
		this.protocol=new IteratorLanguage(compiler);
	}
	get lib(){return this.compiler.libraryLanguage;}
	kind(type){
		type=this.compiler.checker.getNonNullableType(type);
		if(type.isUnion()){
			const kinds=type.types.map(item=>this.kind(item));return kinds[0]&&kinds.every(kind=>kind===kinds[0])?kinds[0]:undefined;
		}
		return this.types.get(type.getSymbol());
	}
	isResult(type){return this.results.has(type.getSymbol());}
	iterable(type){return !!this.kind(type)||this.lib.array(type)||this.lib.string(type)||(this.compiler.bufferLanguage.isType(type)&&this.compiler.bufferLanguage.kind(type)<9)||[10,12].includes(this.compiler.bufferLanguage.kind(type));}
	op(fn,operation,values,node){
		this.compiler.minimumVersion=Math.max(this.compiler.minimumVersion,14);
		return this.lib.op(fn,operation,values,node,![COLLECTION.IS_MAP,COLLECTION.IS_SET,COLLECTION.IS_ITERATOR].includes(operation));
	}
	iterator(fn,value,mode,node){return this.op(fn,COLLECTION.ITERATOR,[value,fn.loadConstant(mode,node)],node);}
	next(fn,iterator,node){
		const result=this.op(fn,COLLECTION.NEXT,[iterator],node);
		return {result,done:this.lib.op(fn,VALUE.GET,[result,fn.loadConstant('done',node)],node)};
	}
	value(fn,result,node){return this.lib.op(fn,VALUE.GET,[result,fn.loadConstant('value',node)],node);}
	iterate(fn,iterator,node,body){
		const start=fn.instructions.length,step=this.next(fn,iterator,node),enter=fn.emit(OP.JUMP_FALSE,step.done),exit=fn.emit(OP.JUMP);
		fn.patch(enter);body(this.value(fn,step.result,node));fn.emit(OP.JUMP,0,0,start);fn.patch(exit);
	}
	construct(fn,node){
		if(!ts.isNewExpression(node))return;
		const kind=this.lib.global(node.expression,'Map')?'map':this.lib.global(node.expression,'Set')?'set':undefined;
		if(!kind)return;
		const args=[...(node.arguments??[])];
		if(args.length>1||args.some(ts.isSpreadElement))fn.fail(node,'Map and Set constructors accept one optional supported iterable');
		if(args[0]){
			const type=this.compiler.checker.getTypeAtLocation(args[0]);
			if(!(type.flags&(ts.TypeFlags.Any|ts.TypeFlags.Null|ts.TypeFlags.Undefined))&&!this.iterable(type)&&!this.protocol.protocols)fn.fail(args[0],'Map and Set constructor inputs require an iterable');
		}
		const input=args[0]?fn.expression(args[0]):this.lib.undefined(fn,node);
		let helper=this.helpers.get(`construct_${kind}`);
		if(!helper){
			helper=this.compiler.makeFunction(`__construct_${kind}`);this.helpers.set(`construct_${kind}`,helper);
			const source=helper.register(node);this.compiler.callables.push({fn:helper.id,arity:1});
			const result=this.op(helper,kind==='map'?COLLECTION.MAP_NEW:COLLECTION.SET_NEW,[],node);
			const nil=this.lib.op(helper,VALUE.NULLISH,[source],node,false),present=helper.emit(OP.JUMP_FALSE,nil);helper.emit(OP.RETURN,result);helper.patch(present);
			const record=this.protocol.protocols?this.protocol.prepare(helper,source,node):{iterator:this.iterator(helper,source,0,node),builtin:true};
			this.protocol.iterate(helper,record,node,value=>{
				if(kind==='map'){
					this.op(helper,COLLECTION.REQUIRE_ENTRY,[value],node);
					const key=this.lib.get(helper,value,helper.loadConstant(0,node),node),entry=this.lib.get(helper,value,helper.loadConstant(1,node),node);
					this.op(helper,COLLECTION.MAP_SET,[result,key,entry],node);
				}else this.op(helper,COLLECTION.SET_ADD,[result,value],node);
			});
			helper.emit(OP.RETURN,result);
		}
		fn.calls.add(helper.id);this.compiler.minimumVersion=Math.max(this.compiler.minimumVersion,14);this.lib.use(fn,node);
		return fn.callValues(OP.CALL,helper.id,[input],node);
	}
	property(fn,node){
		if(!ts.isPropertyAccessExpression(node))return;
		const kind=this.kind(this.compiler.checker.getTypeAtLocation(node.expression));if(!kind||kind==='protocol')return;
		if(node.name.text==='size'&&kind!=='iterator')return this.op(fn,kind==='map'?COLLECTION.MAP_SIZE:COLLECTION.SET_SIZE,[fn.expression(node.expression)],node);
		fn.fail(node,'Collection methods require a direct call; only Map/Set size is a readable property');
	}
	call(fn,node){
		const expression=unwrapValue(node.expression);
		if(!ts.isPropertyAccessExpression(expression))return;
		const receiver=expression.expression,name=expression.name.text,type=this.compiler.checker.getTypeAtLocation(receiver),kind=this.kind(type);
		const iteration=['keys','values','entries'].includes(name)&&(kind==='map'||kind==='set'||this.lib.array(type)||this.compiler.bufferLanguage.isType(type));
		if((!kind&&!iteration)||kind==='protocol')return;
		if((node.questionDotToken||expression.questionDotToken)&&!fn.expressionValues?.has(unwrapValue(receiver)))fn.fail(node,'Optional collection method calls must use the supported optional-chain path');
		const args=[...node.arguments];if(args.some(ts.isSpreadElement))fn.fail(node,'Spread collection method arguments are unsupported');
		const object=fn.expression(receiver);
		if(iteration){if(args.length)fn.fail(node,`${name} takes no arguments`);return this.iterator(fn,object,{keys:1,values:2,entries:3}[name],node);}
		if(kind==='iterator'){
			if(name!=='next'||args.length>1)fn.fail(node,'Built-in iterators support next(value?) only; custom iterator protocols are unsupported');
			for(const arg of args)fn.expression(arg);
			return this.op(fn,COLLECTION.NEXT,[object],node);
		}
		if(name==='forEach')return this.forEach(fn,kind,object,args,node);
		const operations=kind==='map'?{get:[COLLECTION.MAP_GET,1],set:[COLLECTION.MAP_SET,2],has:[COLLECTION.MAP_HAS,1],delete:[COLLECTION.MAP_DELETE,1],clear:[COLLECTION.MAP_CLEAR,0]}:
			{add:[COLLECTION.SET_ADD,1],has:[COLLECTION.SET_HAS,1],delete:[COLLECTION.SET_DELETE,1],clear:[COLLECTION.SET_CLEAR,0]};
		const operation=operations[name];if(!operation)fn.fail(node,`Unsupported ${kind==='map'?'Map':'Set'}.${name} operation`);
		if(args.length!==operation[1])fn.fail(node,`${name} expects ${operation[1]} arguments`);
		return this.op(fn,operation[0],[object,...args.map(arg=>fn.expression(arg))],node);
	}
	forEach(fn,kind,object,args,node){
		if(args.length<1||args.length>2)fn.fail(node,'Collection forEach expects a callback and optional receiver');
		const callback=fn.expression(args[0]),receiver=args[1]?fn.expression(args[1]):this.lib.undefined(fn,node);
		this.op(fn,COLLECTION.REQUIRE_CALLABLE,[callback],node);
		let helper=this.helpers.get(`each_${kind}`);
		if(!helper){
			helper=this.compiler.makeFunction(`__${kind}_for_each`);this.helpers.set(`each_${kind}`,helper);
			const collection=helper.register(node),handler=helper.register(node),context=helper.register(node);this.compiler.callables.push({fn:helper.id,arity:3});
			const iterator=this.iterator(helper,collection,3,node);
			this.iterate(helper,iterator,node,entry=>{
				const key=this.lib.get(helper,entry,helper.loadConstant(0,node),node),value=this.lib.get(helper,entry,helper.loadConstant(1,node),node);
				helper.callValues(OP.INVOKE_METHOD,handler,[context,value,key,collection],node);
			});
			helper.emit(OP.RETURN,this.lib.undefined(helper,node));
		}
		fn.calls.add(helper.id);this.compiler.minimumVersion=Math.max(this.compiler.minimumVersion,14);this.lib.use(fn,node);
		return fn.callValues(OP.CALL,helper.id,[object,callback,receiver],node);
	}
	binary(fn,node){
		if(node.operatorToken.kind!==ts.SyntaxKind.InstanceOfKeyword)return;
		const operation=this.lib.global(node.right,'Map')?COLLECTION.IS_MAP:this.lib.global(node.right,'Set')?COLLECTION.IS_SET:undefined;
		if(operation!==undefined)return this.op(fn,operation,[fn.expression(node.left)],node);
	}
}
