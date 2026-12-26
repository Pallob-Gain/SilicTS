// SilicTS enum declarations and constant enum references. No license selected.
import ts from 'typescript';
import { numericRepresentation } from './numeric-representation.mjs';
import { OP } from './bytecode.mjs';
import { VALUE, unwrapValue } from './library.mjs';

const constant=node=>node.modifiers?.some(item=>item.kind===ts.SyntaxKind.ConstKeyword)??false;
export class EnumLanguage {
	constructor(compiler){this.compiler=compiler;}
	member(node){
		node=unwrapValue(node);
		if(!ts.isIdentifier(node)&&!ts.isPropertyAccessExpression(node)&&!ts.isElementAccessExpression(node))return;
		let symbol=this.compiler.resolveSymbol(node);
		if(ts.isElementAccessExpression(node)&&ts.isStringLiteralLike(node.argumentExpression))symbol=this.compiler.checker.getTypeAtLocation(node.expression).getProperty(node.argumentExpression.text);
		return symbol?.declarations?.find(ts.isEnumMember);
	}
	constantValue(node,onlyConst=false){
		const member=this.member(node);if(!member||(onlyConst&&!constant(member.parent)))return;
		const value=this.compiler.checker.getConstantValue(member);
		if(typeof value==='string'||typeof value==='number'&&Number.isFinite(value))return {value};
	}
	prepareScope(fn,statements){
		for(const node of statements)if(ts.isEnumDeclaration(node)&&!constant(node)){
			if(node.modifiers?.some(item=>item.kind===ts.SyntaxKind.DeclareKeyword))fn.fail(node,'Ambient enum values require an executable enum implementation');
			const symbol=this.compiler.checker.getSymbolAtLocation(node.name);
			if(fn.scopes.at(-1).has(symbol))continue;
			const register=fn.register(node);fn.emit(OP.CELL,register,this.compiler.libraryLanguage.undefined(fn,node));fn.bind(node.name,{register,cell:true,mutable:false});
		}
	}
	object(fn,declaration,node){
		const symbol=this.compiler.checker.getSymbolAtLocation(declaration.name),local=fn.localSymbol(symbol);
		if(!local?.cell)fn.fail(node,'Enum value is outside its lexical environment');
		const value=fn.register(node);fn.emit(OP.CELL_GET,value,local.register);return value;
	}
	read(fn,node){
		const declaration=this.compiler.resolveSymbol(node)?.declarations?.find(ts.isEnumDeclaration);
		if(declaration&&!constant(declaration))return this.object(fn,declaration,node);
		const member=this.member(node);if(!member)return;
		if(constant(member.parent)){
			const value=this.constantValue(node,true);if(!value)fn.fail(node,'Const enum members require a finite compile-time value');
			return fn.loadConstant(value.value,node);
		}
		// Bare member names in initializers refer to the current enum object.
		if(ts.isIdentifier(node))return this.compiler.libraryLanguage.get(fn,this.object(fn,member.parent,node),fn.loadConstant(member.name.text,node),node);
	}
	declaration(fn,node){
		if(constant(node))return;
		const lib=this.compiler.libraryLanguage,local=fn.local(node.name);let object=this.object(fn,node,node);
		const missing=fn.emit(OP.JUMP_FALSE,lib.truthy(fn,object,node)),present=fn.emit(OP.JUMP);fn.patch(missing);
		const created=lib.op(fn,VALUE.OBJECT,[fn.loadConstant(null,node)],node);fn.emit(OP.CELL_SET,local.register,created);fn.emit(OP.MOVE,object,created);fn.patch(present);
		for(const member of node.members){
			const key=lib.key(fn,member.name,member);let value;
			const number=this.compiler.checker.getConstantValue(member);
			if(typeof number==='number'&&this.compiler.machine)value=this.compiler.machine.configuration(fn,member,number);
			else if(member.initializer)value=fn.expression(member.initializer);
			else if(typeof number!=='number')fn.fail(member,'Enum member needs a numeric or string initializer');
			else value=fn.loadConstant(number,member);
			lib.set(fn,object,key,value,member);
			const type=member.initializer?this.compiler.checker.getTypeAtLocation(member.initializer):undefined;
			if(!type||numericRepresentation(type).like){lib.set(fn,object,value,key,member);continue;}
			if(type.flags&ts.TypeFlags.StringLike)continue;
			const numeric=fn.register(member);fn.emit(OP.EQ,numeric,lib.op(fn,VALUE.TYPEOF,[value],member,false),fn.loadConstant('number',member));
			const skip=fn.emit(OP.JUMP_FALSE,numeric);lib.set(fn,object,value,key,member);fn.patch(skip);
		}
	}
}
