// SilicTS switch and built-in enumeration lowering. Project license not selected.
import ts from 'typescript';
import { OP } from './bytecode.mjs';

export class ControlFlowLanguage {
	constructor(compiler){this.compiler=compiler;}
	statement(fn,node){
		if(ts.isLabeledStatement(node)){this.labelled(fn,node);return true;}
		if(ts.isBreakStatement(node)||ts.isContinueStatement(node)){this.abrupt(fn,node);return true;}
		// Legacy direct App.tsx handlers share scalar loops and labelled exits.
		// Enumeration and switch scope preparation require bootstrap libraries.
		if(!this.compiler.libraryLanguage)return false;
		if(ts.isSwitchStatement(node)){this.switch(fn,node);return true;}
		if(ts.isForOfStatement(node)||ts.isForInStatement(node)){this.enumerate(fn,node);return true;}
		return false;
	}
	loopScope(fn,node){
		return fn.labels.findLast(label=>label.statement===node)?.target??{finalizerDepth:fn.finalizers.length,breaks:[],continues:[]};
	}
	labelled(fn,node){
		const declarations=[];let statement=node;
		while(ts.isLabeledStatement(statement)){
			const name=statement.label.text;
			if(fn.labels.some(label=>label.name===name)||declarations.some(label=>label.name===name))fn.fail(statement.label,`Duplicate label: ${name}`);
			declarations.push({name});statement=statement.statement;
		}
		const iteration=ts.isForStatement(statement)||ts.isForOfStatement(statement)||ts.isForInStatement(statement)||ts.isWhileStatement(statement)||ts.isDoStatement(statement);
		const target={finalizerDepth:fn.finalizers.length,breaks:[],continues:[]};
		for(const label of declarations)fn.labels.push({...label,statement,target,iteration});
		fn.statement(statement);fn.labels.splice(fn.labels.length-declarations.length);
		// Labels may enclose any statement, not only a loop or switch. Iteration
		// scopes patch the same breaks at their end and own the continue target.
		for(const jump of target.breaks)fn.patch(jump);
	}
	abrupt(fn,node){
		const breaking=ts.isBreakStatement(node);let target;
		if(node.label){
			const label=fn.labels.findLast(label=>label.name===node.label.text);
			if(!label)fn.fail(node.label,`Unknown enclosing label: ${node.label.text}`);
			if(!breaking&&!label.iteration)fn.fail(node.label,'continue requires a label attached to an iteration statement');
			target=label.target;
		}else target=breaking?fn.loops.at(-1):fn.loops.findLast(scope=>scope.kind!=='switch');
		if(!target)fn.fail(node,breaking?'break requires an enclosing loop or switch':'continue requires an enclosing loop');
		fn.loopJump(target,breaking?'breaks':'continues');
	}
	switch(fn,node){
		const discriminant=fn.expression(node.expression),clauses=node.caseBlock.clauses,targets=[];
		fn.scopes.push(new Map());
		this.compiler.asyncLanguage.prepareScope(fn,clauses.flatMap(clause=>[...clause.statements]));
		let defaultClause;
		for(const clause of clauses){
			if(ts.isDefaultClause(clause)){defaultClause=clause;continue;}
			const value=fn.expression(clause.expression),matches=fn.register(clause);fn.emit(OP.EQ,matches,discriminant,value);
			const next=fn.emit(OP.JUMP_FALSE,matches);targets.push({clause,jump:fn.emit(OP.JUMP)});fn.patch(next);
		}
		const otherwise=fn.emit(OP.JUMP),scope={kind:'switch',finalizerDepth:fn.finalizers.length,breaks:[]};fn.loops.push(scope);
		for(const clause of clauses){
			for(const target of targets)if(target.clause===clause)fn.patch(target.jump);
			if(clause===defaultClause)fn.patch(otherwise);
			for(const statement of clause.statements)fn.statement(statement);
		}
		fn.loops.pop();if(!defaultClause)fn.patch(otherwise);for(const exit of scope.breaks)fn.patch(exit);fn.scopes.pop();
	}
	enumerate(fn,node){
		const awaiting=ts.isForOfStatement(node)&&!!node.awaitModifier,collection=this.compiler.collectionLanguage;
		if(awaiting){
			this.compiler.asyncLanguage.use(fn,node);
			if(!fn.async)fn.fail(node,'for await...of requires an async function or the application entry');
		}
		const protocol=collection.protocol,isIn=ts.isForInStatement(node),type=this.compiler.checker.getTypeAtLocation(node.expression);
		// A synchronous for-of over a value typed as an array indexes it when it
		// is one at run time (arrayLoop); every other source keeps the iterator.
		const indexed=!isIn&&!awaiting&&this.compiler.libraryLanguage.array(type);
		fn.scopes.push(new Map());
		const source=fn.expression(node.expression);
		let record,start,value,exits,tail,indexing;
		if(indexed)({record,start,value,exits,tail,indexing}=this.arrayLoop(fn,source,node,type));
		else{
			record=isIn?{iterator:collection.iterator(fn,source,4,node),builtin:true,awaiting:false}:protocol.prepare(fn,source,node,awaiting,type);
			start=fn.instructions.length;const step=isIn?collection.next(fn,record.iterator,node):protocol.next(fn,record,node);
			const enter=fn.emit(OP.JUMP_FALSE,step.done);exits=[fn.emit(OP.JUMP)];fn.patch(enter);
			value=isIn?collection.value(fn,step.result,node):protocol.value(fn,step,node);
		}
		const loop=this.loopScope(fn,node);fn.loops.push(loop);
		const body=()=>{
			const initializer=node.initializer;
			if(ts.isVariableDeclarationList(initializer)){
				if(!(initializer.flags&(ts.NodeFlags.Let|ts.NodeFlags.Const))||initializer.declarations.length!==1)fn.fail(initializer,'Iteration requires one let or const declaration');
				const declaration=initializer.declarations[0];
				if(declaration.initializer)fn.fail(declaration,'Iteration declarations cannot have an initializer');
				// CELL is emitted inside the loop, creating a new lexical environment
				// on each iteration; earlier callbacks keep their previous cell.
				this.compiler.libraryLanguage.bindPattern(fn,declaration.name,value,!!(initializer.flags&ts.NodeFlags.Const),declaration);
			}else if(this.compiler.libraryLanguage.assignmentPattern(initializer))this.compiler.libraryLanguage.assignPattern(fn,initializer,value);
			else fn.writeTarget(initializer,value);
			fn.statement(node.statement);
		};
		if(awaiting||!record.builtin){
			this.compiler.requireExceptions(node);loop.continueFinalizerDepth=fn.finalizers.length+1;
			fn.finallyRegion(node,body,frame=>{
				// An indexed array has no iterator to close.
				let skip;
				if(indexing!==undefined){const close=fn.emit(OP.JUMP_FALSE,indexing);skip=fn.emit(OP.JUMP);fn.patch(close);}
				protocol.close(fn,record,frame,node);
				if(skip!==undefined)fn.patch(skip);
			});
		}else body();
		fn.loops.pop();
		for(const jump of loop.continues)fn.patch(jump);fn.emit(OP.JUMP,0,0,start);if(tail)exits.push(...tail());
		for(const jump of exits)fn.patch(jump);for(const jump of loop.breaks)fn.patch(jump);fn.scopes.pop();
	}
	/**
	 * Synchronous for-of over a value typed as an array. When the value is an
	 * array at run time (operation 47, which includes frozen arrays) each step
	 * reads length and then the element by index, exactly as the built-in array
	 * iterator does: length is re-read every step, holes read as undefined and
	 * the source is the value evaluated once. With custom iterator protocols in
	 * the program an array may carry its own Symbol.iterator, which takes
	 * precedence, so the index path also requires that it has none. Any other
	 * value runs the iterator steps emitted after the body (tail) and is closed
	 * as before. The [array, 'length'] and [array, index] argument windows are
	 * loaded once, so an indexed step moves no operands.
	 */
	arrayLoop(fn,source,node,type){
		const collection=this.compiler.collectionLanguage,protocol=collection.protocol,constant=value=>this.compiler.constant(value,node);
		this.compiler.libraryLanguage.use(fn,node);
		const lengthWindow=fn.register(node),lengthKey=fn.register(node),itemWindow=fn.register(node),index=fn.register(node);
		fn.emit(OP.MOVE,lengthWindow,source);fn.emit(OP.CONST,lengthKey,constant('length'));
		fn.emit(OP.MOVE,itemWindow,lengthWindow);fn.emit(OP.CONST,index,constant(0));
		const one=fn.loadConstant(1,node),value=fn.register(node),indexing=fn.register(node);
		fn.emit(OP.VALUE_OP,indexing,47,(1<<16)|lengthWindow);
		if(protocol.protocols){
			const other=fn.emit(OP.JUMP_FALSE,indexing);
			const own=this.compiler.libraryLanguage.op(fn,48,[lengthWindow,protocol.symbol(fn,1,node)],node);
			fn.emit(OP.EQ,indexing,own,fn.loadConstant(false,node));fn.patch(other);
		}
		// The verifier requires the iterator registers on every path, including an array's.
		let record;
		const setup=fn.emit(OP.JUMP_FALSE,indexing);
		if(protocol.protocols){
			const skip=fn.emit(OP.JUMP);fn.patch(setup);record=protocol.prepare(fn,lengthWindow,node,false,type);
			const ready=fn.emit(OP.JUMP);fn.patch(skip);
			for(const register of [record.iterator,record.next,record.mode])fn.emit(OP.CONST,register,constant(undefined));
			fn.patch(ready);
		}else{
			record={iterator:fn.register(node),builtin:true,awaiting:false};
			fn.emit(OP.CONST,record.iterator,constant(undefined));const ready=fn.emit(OP.JUMP);
			fn.patch(setup);fn.emit(OP.MOVE,record.iterator,collection.iterator(fn,lengthWindow,0,node));fn.patch(ready);
		}
		const start=fn.instructions.length,iterate=fn.emit(OP.JUMP_FALSE,indexing);
		const length=fn.register(node),more=fn.register(node);
		fn.emit(OP.VALUE_OP,length,1,(2<<16)|lengthWindow);fn.emit(OP.LT,more,index,length);const finished=fn.emit(OP.JUMP_FALSE,more);
		fn.emit(OP.VALUE_OP,value,1,(2<<16)|itemWindow);fn.emit(OP.ADD,index,index,one);
		const body=fn.instructions.length;
		const tail=()=>{
			fn.patch(iterate);
			const step=protocol.next(fn,record,node),present=fn.emit(OP.JUMP_FALSE,step.done),exhausted=fn.emit(OP.JUMP);fn.patch(present);
			// Native NEXT constructs its own plain result. Read value just
			// like done. A custom iterator can still supply a getter.
			const item = this.compiler.packageVersion === 38 && record.builtin
				? collection.value(fn, step.result, node) : protocol.value(fn, step, node);
			fn.emit(OP.MOVE,value,item);fn.emit(OP.JUMP,0,0,body);
			return [exhausted];
		};
		return {record,start,value,exits:[finished],tail,indexing:protocol.protocols?indexing:undefined};
	}
}
