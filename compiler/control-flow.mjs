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
		fn.scopes.push(new Map());
		const source=fn.expression(node.expression),record=isIn?{iterator:collection.iterator(fn,source,4,node),builtin:true,awaiting:false}:protocol.prepare(fn,source,node,awaiting,type);
		const start=fn.instructions.length,step=isIn?collection.next(fn,record.iterator,node):protocol.next(fn,record,node);
		const enter=fn.emit(OP.JUMP_FALSE,step.done),exit=fn.emit(OP.JUMP);fn.patch(enter);
		const value=isIn?collection.value(fn,step.result,node):protocol.value(fn,step,node);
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
			fn.finallyRegion(node,body,frame=>protocol.close(fn,record,frame,node));
		}else body();
		fn.loops.pop();
		for(const jump of loop.continues)fn.patch(jump);fn.emit(OP.JUMP,0,0,start);fn.patch(exit);for(const jump of loop.breaks)fn.patch(jump);fn.scopes.pop();
	}
}
