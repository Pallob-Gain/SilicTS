// SilicTS switch and built-in enumeration lowering. Project license not selected.
import ts from 'typescript';
import { OP } from './bytecode.mjs';

export class ControlFlowLanguage {
	constructor(compiler){this.compiler=compiler;}
	statement(fn,node){
		if(ts.isSwitchStatement(node)){this.switch(fn,node);return true;}
		if(ts.isForOfStatement(node)||ts.isForInStatement(node)){this.enumerate(fn,node);return true;}
		return false;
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
		if(ts.isForOfStatement(node)&&node.awaitModifier)fn.fail(node,'for await...of is not implemented; await inside a supported for...of body instead');
		const collection=this.compiler.collectionLanguage;
		if(ts.isForOfStatement(node)&&!collection.iterable(this.compiler.checker.getTypeAtLocation(node.expression)))fn.fail(node.expression,'for...of requires an array, string, typed array, Map, Set, or supported built-in iterator');
		fn.scopes.push(new Map());
		const source=fn.expression(node.expression),iterator=collection.iterator(fn,source,ts.isForInStatement(node)?4:0,node);
		const start=fn.instructions.length,step=collection.next(fn,iterator,node),enter=fn.emit(OP.JUMP_FALSE,step.done),exit=fn.emit(OP.JUMP);fn.patch(enter);
		const value=collection.value(fn,step.result,node),initializer=node.initializer;
		if(ts.isVariableDeclarationList(initializer)){
			if(!(initializer.flags&(ts.NodeFlags.Let|ts.NodeFlags.Const))||initializer.declarations.length!==1)fn.fail(initializer,'Iteration requires one let or const declaration');
			const declaration=initializer.declarations[0];
			if(declaration.initializer)fn.fail(declaration,'Iteration declarations cannot have an initializer');
			// CELL is emitted inside the loop, creating a new lexical environment
			// on each iteration; earlier callbacks keep their previous cell.
			this.compiler.libraryLanguage.bindPattern(fn,declaration.name,value,!!(initializer.flags&ts.NodeFlags.Const),declaration);
		}else if(this.compiler.libraryLanguage.assignmentPattern(initializer))this.compiler.libraryLanguage.assignPattern(fn,initializer,value);
		else fn.writeTarget(initializer,value);
		const loop={finalizerDepth:fn.finalizers.length,breaks:[],continues:[]};fn.loops.push(loop);fn.statement(node.statement);fn.loops.pop();
		for(const jump of loop.continues)fn.patch(jump);fn.emit(OP.JUMP,0,0,start);fn.patch(exit);for(const jump of loop.breaks)fn.patch(jump);fn.scopes.pop();
	}
}
