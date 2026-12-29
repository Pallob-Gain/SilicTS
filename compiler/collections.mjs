// SilicTS bounded Map, Set, and built-in iteration. Project license not selected.
import ts from 'typescript';
import { closedCalls } from './closed-calls.mjs';
import { numericRepresentation } from './numeric-representation.mjs';
import { OP } from './bytecode.mjs';
import { REP } from './types.mjs';
import { VALUE, unwrapValue } from './library.mjs';
import { IteratorLanguage } from './iterators.mjs';

export const COLLECTION = Object.freeze({
	MAP_NEW:160, MAP_GET:161, MAP_SET:162, MAP_HAS:163, MAP_DELETE:164, MAP_CLEAR:165, MAP_SIZE:166,
	SET_NEW:167, SET_ADD:168, SET_HAS:169, SET_DELETE:170, SET_CLEAR:171, SET_SIZE:172,
	ITERATOR:173, NEXT:174, IS_MAP:175, IS_SET:176, IS_ITERATOR:177, REQUIRE_ENTRY:178, REQUIRE_CALLABLE:179,
	CURSOR_NEXT:214, CURSOR_DONE:215, CURSOR_KEY:216, CURSOR_VALUE:217,
});

const iteratorSteps='Built-in iterators support next(value?) only; custom iterator protocols are unsupported';

export class CollectionLanguage {
	constructor(compiler) {
		this.compiler=compiler;this.helpers=new Map();this.types=new Map();this.results=new Set();
		const kinds={Map:'map',ReadonlyMap:'map',Set:'set',ReadonlySet:'set',MapIterator:'iterator',SetIterator:'iterator',ArrayIterator:'iterator',StringIterator:'iterator',IterableIterator:'protocol',IteratorObject:'protocol',Iterator:'protocol',Iterable:'protocol',AsyncIterator:'protocol',AsyncIterable:'protocol',AsyncIterableIterator:'protocol',Generator:'protocol',AsyncGenerator:'protocol'};
		for(const source of compiler.program.getSourceFiles())if(compiler.builtins.isStandardSource(source))for(const statement of source.statements){
			if(!ts.isInterfaceDeclaration(statement))continue;
			const symbol=compiler.checker.getSymbolAtLocation(statement.name);
			if(kinds[statement.name.text])this.types.set(symbol,kinds[statement.name.text]);
			if(['IteratorYieldResult','IteratorReturnResult'].includes(statement.name.text))this.results.add(symbol);
		}
		this.protocol=new IteratorLanguage(compiler);
	}
	get lib(){return this.compiler.libraryLanguage;}
	get compact(){return this.compiler.packageVersion===38||!!this.compiler.machine;}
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
		return this.lib.op(fn,operation,values,node,![COLLECTION.IS_MAP,COLLECTION.IS_SET,COLLECTION.IS_ITERATOR].includes(operation));
	}
	iterator(fn,value,mode,node){return this.op(fn,COLLECTION.ITERATOR,[value,fn.loadConstant(mode,node)],node);}
	next(fn,iterator,node){
		const result=this.op(fn,COLLECTION.NEXT,[iterator],node);
		return {result,done:this.lib.op(fn,VALUE.GET,[result,fn.loadConstant('done',node)],node)};
	}
	value(fn,result,node){return this.lib.op(fn,VALUE.GET,[result,fn.loadConstant('value',node)],node);}
	advanceValue(fn,iterator,node){
		if(this.compact)return this.op(fn,COLLECTION.CURSOR_NEXT,[iterator],node);
		return this.value(fn,this.next(fn,iterator,node).result,node);
	}
	// Only private, synchronous consumers can skip the IteratorResult.
	// Reading done separately preserves undefined as a genuine yielded value.
	cursor(fn,iterator,node,pair=false){
		const value=this.op(fn,pair?COLLECTION.CURSOR_KEY:COLLECTION.CURSOR_NEXT,[iterator],node);
		const done=this.op(fn,COLLECTION.CURSOR_DONE,[iterator],node);
		return {value,done};
	}
	iterate(fn,iterator,node,body,pair=false){
		const direct=this.compact;
		const start=fn.instructions.length,step=direct?this.cursor(fn,iterator,node,pair):this.next(fn,iterator,node);
		const enter=fn.emit(OP.JUMP_FALSE,step.done),exit=fn.emit(OP.JUMP);
		fn.patch(enter);
		if(direct&&pair)body(step.value,this.op(fn,COLLECTION.CURSOR_VALUE,[iterator],node));
		else body(direct?step.value:this.value(fn,step.result,node));
		fn.emit(OP.JUMP,0,0,start);fn.patch(exit);
	}
	// A structural Map/Set annotation is insufficient. Trace an unmodified
	// parameter to real constructors at every private call site, preserving
	// ordinary protocol lookup for open, mixed or cyclic argument flows.
	tableOrigin(target, origin, depth = 0) {
		if (!target || depth > 8) return;
		if (ts.isNewExpression(target)) {
			if (this.lib.global(target.expression, 'Map')) return 'map';
			if (this.lib.global(target.expression, 'Set')) return 'set';
			return;
		}
		if (!ts.isIdentifier(target)) return;
		const { compiler } = this;
		const parameter = compiler.resolveSymbol(target)?.valueDeclaration;
		if (!parameter || !ts.isParameter(parameter) || !ts.isFunctionDeclaration(parameter.parent)) return;
		if (!this.tableInputs) {
			const written = new Set();
			const calls = closedCalls(compiler.graph, id => compiler.resolveSymbol(id), (id, decl) => {
				if (!ts.isParameter(decl)) return;
				while (ts.isParenthesizedExpression(id.parent) || ts.isAsExpression(id.parent) ||
					ts.isTypeAssertionExpression(id.parent) || ts.isNonNullExpression(id.parent) ||
					ts.isSatisfiesExpression(id.parent)) id = id.parent;
				if (ts.isAssignmentTarget(id)) written.add(decl);
			});
			this.tableInputs = { written, calls, known: new Map() };
		}
		const { written, calls, known } = this.tableInputs;
		const fn = parameter.parent, sites = calls.get(fn);
		if (written.has(parameter) || !sites?.length) return;
		if (known.has(parameter)) return known.get(parameter);
		known.set(parameter, undefined);
		const index = fn.parameters.indexOf(parameter);
		let kind;
		for (const site of sites) {
			if (compiler.graph.functionDeclaration(site.expression) !== fn) return;
			const input = this.tableOrigin(origin(site.arguments[index]), origin, depth + 1);
			if (!input || kind && kind !== input) return;
			kind = input;
		}
		known.set(parameter, kind);
		return kind;
	}
	// Native Map, Set and their built-in cursors have no mutable Symbol
	// properties. An unrelated generator must not force protocol lookup here.
	tableLoop(node,origin){
		let target=origin(node.expression),method;
		if(!target)return;
		const inline=target===unwrapValue(node.expression);
		let receiver;
		if(ts.isCallExpression(target)&&!ts.isOptionalChain(target)&&!target.arguments.length&&
			ts.isPropertyAccessExpression(target.expression)){
			method=target.expression.name.text;
			if(!['keys','values','entries'].includes(method))return;
			receiver=target.expression.expression;
			target=origin(receiver);
		}
		const kind=this.tableOrigin(target,origin);
		if(!kind)return;
		return {entries:method==='entries'||(!method&&kind==='map'),
			...(method&&inline?{receiver,mode:{keys:1,values:2,entries:3}[method]}:{mode:0})};
	}
	// Generic methods can receive values with a different runtime tag
	// (e.g. a native u8 assigned through an ambient number signature).
	// Check every writer of a fresh local table, following const aliases.
	// Escape, bulk initialization and forEach's receiver argument decline.
	closedScalarMap(receiver,type){
		const {controlFlowLanguage,checker,primitiveLanguage}=this.compiler;
		const source=receiver.getSourceFile(),target=controlFlowLanguage.immutableOrigin(receiver);
		if(!target||target.getSourceFile()!==source||!ts.isNewExpression(target)||target.arguments?.length||
			!this.lib.global(target.expression,'Map'))return false;
		const local=decl=>ts.isVariableDeclaration(decl)&&ts.isIdentifier(decl.name)&&
			ts.isVariableDeclarationList(decl.parent)&&!!(decl.parent.flags&ts.NodeFlags.Const)&&
			!ts.getCombinedModifierFlags(decl);
		if(!local(target.parent)||target.parent.initializer!==target)return false;
		this.closedMaps??=new WeakMap();
		if(this.closedMaps.has(target))return this.closedMaps.get(target)===type;
		// An erased number return, index or parameter can still carry a
		// fixed-width tag. Accept constants and native loop counters only.
		const ordinary=(node,depth=0)=>{
			if(depth>16)return false;
			const n=unwrapValue(node),k=ts.SyntaxKind;
			if(primitiveLanguage.kind(n))return false;
			if(ts.isNumericLiteral(n)||[k.TrueKeyword,k.FalseKeyword,k.NullKeyword].includes(n.kind))return true;
			if(ts.isBinaryExpression(n)&&[k.PlusToken,k.MinusToken,k.AsteriskToken,k.SlashToken,k.PercentToken].includes(n.operatorToken.kind))
				return ordinary(n.left,depth+1)&&ordinary(n.right,depth+1);
			if(!ts.isIdentifier(n))return false;
			if(this.lib.global(n,'undefined'))return true;
			const symbol=this.compiler.resolveSymbol(n),decl=symbol?.valueDeclaration;
			if(!decl||!ts.isVariableDeclaration(decl)||!ts.isIdentifier(decl.name)||!decl.initializer||
				!ordinary(decl.initializer,depth+1))return false;
			if(local(decl))return true;
			const loop=decl.parent.parent;
			if(!ts.isForStatement(loop)||loop.initializer!==decl.parent||!(decl.parent.flags&ts.NodeFlags.Let))return false;
			const otherWrite=child=>{
				if(ts.isIdentifier(child)&&child!==decl.name&&this.compiler.resolveSymbol(child)===symbol&&ts.isAssignmentTarget(child)){
					const p=child.parent;
					return p!==loop.incrementor||!(ts.isPostfixUnaryExpression(p)||ts.isPrefixUnaryExpression(p));
				}
				return ts.forEachChild(child,otherWrite);
			};
			return !otherWrite(loop);
		};
		const escapes=n=>{
			if(!ts.isIdentifier(n))return ts.forEachChild(n,escapes);
			const parent=n.parent;
			if(ts.isVariableDeclaration(parent)&&parent.name===n)return false;
			if(controlFlowLanguage.immutableOrigin(n)!==target)return false;
			if(local(parent)&&parent.initializer===n)return false;
			if(ts.isForOfStatement(parent)&&parent.expression===n)return false;
			if(!ts.isPropertyAccessExpression(parent)||parent.expression!==n)return true;
			const name=parent.name.text;
			if(name==='size')return false;
			const call=parent.parent;
			if(!ts.isCallExpression(call)||call.expression!==parent)return true;
			if(['get','has','delete','clear','keys','values','entries'].includes(name))return false;
			if(name!=='set'||!ts.isExpressionStatement(call.parent)||call.arguments.length!==2)return true;
			const value=call.arguments[1],actual=checker.getTypeAtLocation(value);
			// Machine writes use the reported destination kind, including an
			// assignment conversion. A raw TS type can still name the source.
			const machine=this.compiler.machine;
			if(machine&&type!==checker.getBooleanType()){
				if(actual.flags&(ts.TypeFlags.Null|ts.TypeFlags.Undefined))return false;
				const written=machine.report.conversions.get(value)?.to??machine.report.kinds.get(value);
				return !written||machine.kind(written)!==primitiveLanguage.typeKind(type);
			}
			const numeric = numericRepresentation(type).exact;
			const allowed=(numeric ? 0 : ts.TypeFlags.BooleanLike)
				|ts.TypeFlags.Null|ts.TypeFlags.Undefined;
			return !ordinary(value)||!(actual.isUnion()?actual.types:[actual]).every(part => (part.flags & allowed) || (numeric && numericRepresentation(part).like));
		};
		const closed=!escapes(source);
		this.closedMaps.set(target,closed?type:null);
		return closed;
	}
	// The declared value contract applies only to the present branch of
	// Map.get(k) ?? literal. Missing and explicit nullish entries use the RHS.
	getValueType(node,operation=COLLECTION.MAP_GET){
		if(operation!==COLLECTION.MAP_GET||!ts.isCallExpression(node)||ts.isOptionalChain(node)||
			!ts.isPropertyAccessExpression(node.expression)||node.expression.name.text!=='get'||
			!ts.isIdentifier(node.expression.expression))return;
		const {checker}=this.compiler;
		const owner=checker.getTypeAtLocation(node.expression.expression);
		if(owner.isUnion()||this.kind(owner)!=='map')return;
		const args=checker.getTypeArguments(owner);
		if(args.length!==2)return;
		const type=checker.getNonNullableType(args[1]);
		if(!numericRepresentation(type).exact&&type!==checker.getBooleanType()&&
			!(this.compiler.machine&&this.compiler.primitiveLanguage.typeKind(type)))return;
		if(this.closedScalarMap(node.expression.expression,type))return type;
	}
	// Only one read per loop, with two private scalar slots. A const receiver
	// is not enough on its own: prove no code in any iteration (including the
	// condition and increment) can mutate the table via an alias or callback.
	loopRead(fn,loop){
		if(!this.compact||fn.pure||fn.generator||fn.fixedRegisters||
			!ts.isForStatement(loop))return;
		const {checker,controlFlowLanguage}=this.compiler,k=ts.SyntaxKind;
		const literal=n=>ts.isNumericLiteral(n)||ts.isStringLiteralLike(n)||n.kind===k.TrueKeyword||n.kind===k.FalseKeyword;
		const fixed=n=>{
			if(!ts.isIdentifier(n))return false;
			const decl=this.compiler.resolveSymbol(n)?.valueDeclaration;
			return decl&&ts.isVariableDeclaration(decl)&&ts.isIdentifier(decl.name)&&
				ts.isVariableDeclarationList(decl.parent)&&!!(decl.parent.flags&ts.NodeFlags.Const)&&
				(decl.getSourceFile()!==loop.getSourceFile()||decl.end<=loop.pos);
		};
		let read;
		const query=(node,call,method,initial)=>{
			if(read||!ts.isCallExpression(call)||ts.isOptionalChain(call)||call.arguments.length!==1||
				!ts.isPropertyAccessExpression(call.expression)||call.expression.name.text!==method)return false;
			const receiver=call.expression.expression,arg=call.arguments[0];
			if(!fixed(receiver)||(!fixed(arg)&&!literal(arg)))return false;
			const target=controlFlowLanguage.immutableOrigin(receiver),kind=this.kind(checker.getTypeAtLocation(receiver));
			if(!target||!ts.isNewExpression(target)||!['set','map'].includes(kind)||
				!this.lib.global(target.expression,kind==='map'?'Map':'Set'))return false;
			read={node,initial};
			return true;
		};
		const scalar = n => {
			if (!ts.isIdentifier(n)) return false;
			const type = checker.getTypeAtLocation(n);
			return numericRepresentation(type).like || !!(type.flags & ts.TypeFlags.BooleanLike) ||
				!!(this.compiler.machine&&this.compiler.primitiveLanguage.typeKind(type));
		};
		const safe=n=>{
			if(!n||literal(n)||scalar(n))return true;
			if(ts.isParenthesizedExpression(n)||ts.isExpressionStatement(n))return safe(n.expression);
			if(ts.isBlock(n))return n.statements.every(safe);
			if(ts.isIfStatement(n))return safe(n.expression)&&safe(n.thenStatement)&&safe(n.elseStatement);
			if(ts.isPostfixUnaryExpression(n)||ts.isPrefixUnaryExpression(n))return scalar(n.operand);
			if(ts.isCallExpression(n))return query(n,n,'has',false);
			if(!ts.isBinaryExpression(n))return false;
			const op=n.operatorToken.kind;
			if(op===k.QuestionQuestionToken){
				const type=this.getValueType(n.left);
				if(!type)return false;
				if(ts.isNumericLiteral(n.right)&&type!==checker.getBooleanType()){
					const machine=this.compiler.machine;
					const result=machine?.report.conversions.get(n)?.to??machine?.report.kinds.get(n);
					if(machine&&!result)return false;
					const kind=machine?.kind(result);
					return query(n,n.left,'get',kind?{primitive:kind,bits:'0'}:0);
				}
				if(type===checker.getBooleanType()&&(n.right.kind===k.TrueKeyword||n.right.kind===k.FalseKeyword))
					return query(n,n.left,'get',false);
				return false;
			}
			return [k.PlusToken,k.MinusToken,k.AsteriskToken,k.SlashToken,k.PercentToken,k.LessThanToken,
				k.LessThanEqualsToken,k.GreaterThanToken,k.GreaterThanEqualsToken,k.EqualsEqualsEqualsToken,
				k.ExclamationEqualsEqualsToken,k.PlusEqualsToken,k.MinusEqualsToken,k.EqualsToken].includes(op)&&
				safe(n.left)&&safe(n.right);
		};
		if(!safe(loop.condition)||read||!safe(loop.incrementor)||read||!safe(loop.statement)||!read)return;
		read.pending=fn.loadConstant(true,loop);
		read.slot=fn.loadConstant(read.initial,loop);
		return read;
	}
	// Run the original read once exactly where it was reached. A skipped
	// branch or empty loop must not perform a lookup, unbox, or raise an error.
	cachedRead(fn,read){
		const node=read.node;
		read.node=undefined;
		const reuse=fn.emit(OP.JUMP_FALSE,read.pending);
		const value=fn.compileExpression(node);
		fn.emit(OP.MOVE,read.slot,value);
		fn.emit(OP.CONST,read.pending,this.compiler.constant(false,node));
		fn.patch(reuse);
		return read.slot;
	}
	// Skip the pair array only when an exact builtin creates it and its
	// components are read before any user code runs. Public entries stay fresh.
	entryPattern(node){
		const init=node.initializer;
		if(!ts.isVariableDeclarationList(init)||init.declarations.length!==1)return;
		const pattern=init.declarations[0].name;
		if(!ts.isArrayBindingPattern(pattern)||![1,2].includes(pattern.elements.length)||
			!pattern.elements.every(item=>ts.isOmittedExpression(item)||
				(ts.isIdentifier(item.name)&&!item.initializer&&!item.dotDotDotToken)))return;
		return pattern;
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
		if(!args.length&&this.compact)
			return this.op(fn,kind==='map'?COLLECTION.MAP_NEW:COLLECTION.SET_NEW,[],node);
		// Fresh numeric literals cannot invoke user code or expose source
		// arrays. Keep ordinary assignment conversions and insertion order,
		// including keys that collide only after wrapping. Cap duplication
		// at the first table block, and keep all other inputs on the iterator.
		const literal=args[0];
		if(this.compiler.machine&&ts.isArrayLiteralExpression(literal)&&literal.elements.length<=8&&
			literal.elements.every(item=>kind==='map'?
				ts.isArrayLiteralExpression(item)&&item.elements.length===2&&item.elements.every(ts.isNumericLiteral):
				ts.isNumericLiteral(item))){
			const result=this.op(fn,kind==='map'?COLLECTION.MAP_NEW:COLLECTION.SET_NEW,[],node);
			for(const item of literal.elements){
				if(kind==='map')this.op(fn,COLLECTION.MAP_SET,[result,...item.elements.map(n=>fn.expression(n))],item);
				else this.op(fn,COLLECTION.SET_ADD,[result,fn.expression(item)],item);
			}
			return result;
		}
		const input=args[0]?fn.expression(args[0]):this.lib.undefined(fn,node);
		// A JavaScript copy of machine numbers stores binary64 values.
		const custom=this.protocol.protocols&&!(args[0]&&this.protocol.isBuiltin(args[0],this.compiler.checker.getTypeAtLocation(args[0])));
		const machine=this.compiler.machine,copies=machine?.report.scriptCopies.get(node)??[],form=['construct',...(custom?['custom']:[]),kind,...copies.map(from=>from?.join('+')??'')].join('_');
		const copied=(fn,value,from=[])=>from.reduce((value,kind)=>machine.convertMember(fn,node,value,kind,'f64','optional'),value);
		let helper=this.helpers.get(form);
		if(!helper){
			helper=this.compiler.makeFunction(`__${form}`);this.helpers.set(form,helper);
			const source=helper.register(node);this.compiler.callables.push({fn:helper.id,arity:1});
			const result=this.op(helper,kind==='map'?COLLECTION.MAP_NEW:COLLECTION.SET_NEW,[],node);
			const nil=this.lib.op(helper,VALUE.NULLISH,[source],node,false),present=helper.emit(OP.JUMP_FALSE,nil);helper.emit(OP.RETURN,result);helper.patch(present);
			const record=custom?this.protocol.prepare(helper,source,node):{iterator:this.iterator(helper,source,0,node),builtin:true};
			this.protocol.iterate(helper,record,node,value=>{
				if(kind==='map'){
					this.op(helper,COLLECTION.REQUIRE_ENTRY,[value],node);
					const key=this.lib.get(helper,value,helper.loadConstant(0,node),node),entry=this.lib.get(helper,value,helper.loadConstant(1,node),node);
					this.op(helper,COLLECTION.MAP_SET,[result,copied(helper,key,copies[0]),copied(helper,entry,copies[1])],node);
				}else this.op(helper,COLLECTION.SET_ADD,[result,copied(helper,value,copies[0])],node);
			});
			helper.emit(OP.RETURN,result);
		}
		fn.calls.add(helper.id);this.lib.use(fn,node);
		return fn.callValues(OP.CALL,helper.id,[input],node);
	}
	// A private result can remain a pair of registers through an await or
	// local const aliases. Every alias must end in ordinary field reads.
	// Compare spelling as well as symbol to reject shorthand escapes,
	// shadowing and capture across a function boundary.
	privateReads(fn, node) {
		if (!this.compact || fn.fixedRegisters || fn.generator || fn.expressionValues || node.questionDotToken) return;
		const uses = [], pending = [node];
		for (let index = 0; index < pending.length; index++) {
			const initializer = pending[index], declaration = initializer.parent;
			if (!ts.isVariableDeclaration(declaration) || declaration.initializer !== initializer ||
				!ts.isIdentifier(declaration.name) || declaration.type) return;
			const list = declaration.parent;
			if (!ts.isVariableDeclarationList(list) || !(list.flags & ts.NodeFlags.Const) ||
				(list.flags & ts.NodeFlags.Using) || !ts.isVariableStatement(list.parent) ||
				!ts.isBlock(list.parent.parent)) return;
			const symbol = this.compiler.resolveSymbol(declaration.name);
			if (!symbol || symbol.declarations?.length !== 1 || symbol.valueDeclaration !== declaration ||
				this.compiler.asyncLanguage?.captured.has(symbol)) return;
			const unsafe = (n, nested = false) => {
				if (ts.isIdentifier(n) && n !== declaration.name && n.text === declaration.name.text) {
					const access = n.parent;
					if (nested || n.pos < declaration.end || this.compiler.resolveSymbol(n) !== symbol) return true;
					if (ts.isVariableDeclaration(access) && access.initializer === n) {
						// Bound the number of lexical scans and check each declaration
						// independently, including branches with several sibling aliases.
						if (pending.length >= 16) return true;
						pending.push(n);
						return false;
					}
					if (!ts.isPropertyAccessExpression(access) || access.expression !== n || access.questionDotToken ||
						!['value', 'done'].includes(access.name.text) || ts.isAssignmentTarget(access)) return true;
					const consumer = access.parent;
					// A method call could expose the entire result through this.
					if (!(ts.isBinaryExpression(consumer) || ts.isIfStatement(consumer) || ts.isReturnStatement(consumer) ||
						ts.isVariableDeclaration(consumer) || ts.isConditionalExpression(consumer) ||
						ts.isPrefixUnaryExpression(consumer) && [ts.SyntaxKind.ExclamationToken, ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken].includes(consumer.operator) ||
						ts.isCallExpression(consumer) && consumer.arguments.includes(access))) return true;
					uses.push(access);
				}
				const boundary = nested || ts.isFunctionLike(n) || ts.isClassLike(n);
				return ts.forEachChild(n, child => unsafe(child, boundary));
			};
			if (unsafe(list.parent.parent)) return;
		}
		if (uses.length) return uses;
	}
	// Snapshot both fields before another alias can advance the cursor
	// or mutate the collection, even when value is undefined.
	bindStep(fn, uses, step) {
		const reads = fn.cursorReads ??= new WeakMap();
		for (const use of uses) reads.set(use, step[use.name.text]);
		return step.done;
	}
	generatorStep(fn, node, receiver) {
		const uses = this.privateReads(fn, node);
		if (!uses) return;
		const info = this.compiler.controlFlowLanguage.plainGeneratorInfo(fn, receiver);
		// The scalar cursor discards return values. A previous return(v)
		// can yield inside finally and deliver v on a later next().
		if (!info || (info.returnsValue || info.cleanup) && uses.some(use => use.name.text === 'value')) return;
		this.protocol.use(fn, node);
		const source = this.cursorReceiver(fn, receiver);
		return this.bindStep(fn, uses, this.compiler.generatorLanguage.cursor(fn, source, node));
	}
	// A no-argument built-in next() only reads the receiver binding. Its
	// single-slot window can use an immutable local for both projections,
	// preserving one live cursor even across aliases and later mutations.
	cursorReceiver(fn,receiver){
		const local=this.compact&&!fn.fixedRegisters&&!fn.expressionValues&&ts.isIdentifier(receiver)&&fn.local(receiver);
		return local&&local.mutable===false&&!local.cell&&local.register!==undefined?
			local.register:fn.expression(receiver);
	}
	property(fn,node){
		const projected=fn.cursorReads?.get(node);
		if(projected!==undefined)return projected;
		if(!ts.isPropertyAccessExpression(node))return;
		// A direct projection cannot expose the IteratorResult. Restrict this
		// to the same native receiver as call(), with no optional-chain reuse.
		const step=node.expression;
		if(this.compact && !node.questionDotToken && !fn.expressionValues
			&& (node.name.text==='value'||node.name.text==='done') && ts.isCallExpression(step)
			&& !step.questionDotToken && !step.arguments.length && ts.isPropertyAccessExpression(step.expression)
			&& !step.expression.questionDotToken && step.expression.name.text==='next'
			&& this.kind(this.compiler.checker.getTypeAtLocation(step.expression.expression))==='iterator'){
			const iterator=this.cursorReceiver(fn,step.expression.expression);
			const value=this.advanceValue(fn,iterator,step);
			return node.name.text==='value'?value:this.op(fn,COLLECTION.CURSOR_DONE,[iterator],node);
		}
		return this.member(fn,this.compiler.checker.getTypeAtLocation(node.expression),node.name.text,node,()=>fn.expression(node.expression));
	}
	// A pattern has evaluated the collection already, so read() supplies it.
	member(fn,type,name,node,read){
		const kind=this.kind(type);if(!kind||kind==='protocol')return;
		if(name==='size'&&kind!=='iterator')return this.op(fn,kind==='map'?COLLECTION.MAP_SIZE:COLLECTION.SET_SIZE,[read()],node);
		if(kind==='iterator'&&name!=='next')fn.fail(node,iteratorSteps);
		fn.fail(node,'Collection methods require a direct call; only Map/Set size is a readable property');
	}
	call(fn,node){
		const expression=unwrapValue(node.expression);
		if(!ts.isPropertyAccessExpression(expression))return;
		const receiver=expression.expression,name=expression.name.text,type=this.compiler.checker.getTypeAtLocation(receiver),kind=this.kind(type);
		const iteration=['keys','values','entries'].includes(name)&&(kind==='map'||kind==='set'||this.lib.array(type)||this.compiler.bufferLanguage.isType(type));
		if (kind === 'protocol' && name === 'next' && !node.arguments.length &&
			!expression.questionDotToken && node.expression === expression && ts.isIdentifier(receiver))
			return this.generatorStep(fn, node, receiver);
		if((!kind&&!iteration)||kind==='protocol')return;
		const args=[...node.arguments];if(args.some(ts.isSpreadElement))fn.fail(node,'Spread collection method arguments are unsupported');
		const object=kind==='iterator'&&name==='next'&&!args.length?
			this.cursorReceiver(fn,receiver):fn.expression(receiver);
		if(iteration){if(args.length)fn.fail(node,`${name} takes no arguments`);return this.iterator(fn,object,{keys:1,values:2,entries:3}[name],node);}
		if(kind==='iterator'){
			if(name!=='next'||args.length>1)fn.fail(node,iteratorSteps);
			for(const arg of args)fn.expression(arg);
			const uses = this.privateReads(fn, node);
			return uses ? this.bindStep(fn, uses, this.cursor(fn, object, node)) : this.op(fn,COLLECTION.NEXT,[object],node);
		}
		if(name==='forEach')return this.forEach(fn,kind,object,args,node);
		const operations=kind==='map'?{get:[COLLECTION.MAP_GET,1],set:[COLLECTION.MAP_SET,2],has:[COLLECTION.MAP_HAS,1],delete:[COLLECTION.MAP_DELETE,1],clear:[COLLECTION.MAP_CLEAR,0]}:
			{add:[COLLECTION.SET_ADD,1],has:[COLLECTION.SET_HAS,1],delete:[COLLECTION.SET_DELETE,1],clear:[COLLECTION.SET_CLEAR,0]};
		const operation=operations[name];if(!operation)fn.fail(node,`Unsupported ${kind==='map'?'Map':'Set'}.${name} operation`);
		if(args.length!==operation[1])fn.fail(node,`${name} expects ${operation[1]} arguments`);
		const result=this.op(fn,operation[0],[object,...args.map(arg=>fn.expression(arg))],node);
		// A successful intrinsic has() always returns a boolean. Keep its
		// assertion next to the read for typed AOT producer/branch fusion.
		if(name==='has'&&fn.loops.length&&this.compact&&!fn.fixedRegisters&&!fn.generator)
			fn.emit(OP.UNBOX,result,result,REP.BOOL,node);
		return result;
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
			this.iterate(helper,iterator,node,(entry,projected)=>{
				const key=projected===undefined?this.lib.get(helper,entry,helper.loadConstant(0,node),node):entry;
				const value=projected??this.lib.get(helper,entry,helper.loadConstant(1,node),node);
				helper.callValues(OP.INVOKE_METHOD,handler,[context,value,key,collection],node);
			},true);
			helper.emit(OP.RETURN,this.lib.undefined(helper,node));
		}
		fn.calls.add(helper.id);this.lib.use(fn,node);
		return fn.callValues(OP.CALL,helper.id,[object,callback,receiver],node);
	}
	binary(fn,node){
		if(node.operatorToken.kind!==ts.SyntaxKind.InstanceOfKeyword)return;
		const operation=this.lib.global(node.right,'Map')?COLLECTION.IS_MAP:this.lib.global(node.right,'Set')?COLLECTION.IS_SET:undefined;
		if(operation!==undefined)return this.op(fn,operation,[fn.expression(node.left)],node);
	}
}
