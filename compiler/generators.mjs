// SilicTS pull-driven synchronous generator lowering. No project license selected.
import ts from 'typescript';
import { OP } from './bytecode.mjs';
import { ITERATION } from './iterators.mjs';
export class GeneratorLanguage {
    constructor(compiler){this.compiler=compiler;}
    get protocol(){return this.compiler.collectionLanguage.protocol;}
    get lib(){return this.compiler.libraryLanguage;}
    equal(fn,value,constant,node){const result=fn.register(node);fn.emit(OP.EQ,result,value,fn.loadConstant(constant,node));return result;}
    suspend(fn,value,node,raw=false){const sent=fn.register(node),kind=fn.register(node);fn.emit(OP.GENERATOR_YIELD,sent,value,kind|(raw?65536:0));return {sent,kind};}
    expression(fn,node){
        if(ts.isPropertyAccessExpression(node)&&['iterator','asyncIterator'].includes(node.name.text)&&this.lib.global(node.expression,'Symbol'))return this.protocol.symbol(fn,node.name.text==='iterator'?1:2,node);
        if(ts.isElementAccessExpression(node)&&(this.compiler.checker.getTypeAtLocation(node.argumentExpression).flags&ts.TypeFlags.ESSymbolLike))return this.lib.get(fn,fn.expression(node.expression),fn.expression(node.argumentExpression),node);
        if(!ts.isYieldExpression(node))return undefined;
        if(!fn.generator)fn.fail(node,'yield requires a synchronous generator function');
        this.protocol.use(fn,node);
        if(node.asteriskToken)return this.delegate(fn,node);
        const value=node.expression?fn.expression(node.expression):this.lib.undefined(fn,node),{sent,kind}=this.suspend(fn,value,node);
        const abrupt=fn.emit(OP.JUMP_FALSE,this.equal(fn,kind,0,node)),normal=fn.emit(OP.JUMP);fn.patch(abrupt);
        const returning=fn.emit(OP.JUMP_FALSE,this.equal(fn,kind,2,node));fn.emit(OP.THROW,sent);this.compiler.requireExceptions(node);fn.patch(returning);fn.returnValue(sent);fn.patch(normal);return sent;
    }
    delegate(fn,node){
        const protocol=this.protocol,source=fn.expression(node.expression),record=protocol.prepare(fn,source,node,false,this.compiler.checker.getTypeAtLocation(node.expression));
        const sent=fn.register(node),kind=fn.register(node),result=fn.register(node),output=fn.register(node);
        fn.emit(OP.MOVE,sent,this.lib.undefined(fn,node));fn.emit(OP.CONST,kind,this.compiler.constant(0));
        const start=fn.instructions.length,notNext=fn.emit(OP.JUMP_FALSE,this.equal(fn,kind,0,node));
        const step=protocol.next(fn,record,node,sent,false);fn.emit(OP.MOVE,result,step.result);const nextDone=fn.emit(OP.JUMP);fn.patch(notNext);
        const notThrow=fn.emit(OP.JUMP_FALSE,this.equal(fn,kind,2,node));
        const throwing=protocol.method(fn,record.iterator,fn.loadConstant('throw',node),node),hasThrow=fn.emit(OP.JUMP_FALSE,protocol.nullish(fn,throwing,node));
        const cleanup=protocol.method(fn,record.iterator,fn.loadConstant('return',node),node),hasCleanup=fn.emit(OP.JUMP_FALSE,protocol.nullish(fn,cleanup,node)),skipCleanup=fn.emit(OP.JUMP);fn.patch(hasCleanup);
        protocol.require(fn,cleanup,ITERATION.IS_CALLABLE,'Iterator return is not callable',node);
        const cleaned=protocol.invoke(fn,cleanup,record.iterator,[],node);protocol.require(fn,cleaned,ITERATION.IS_OBJECT,'Iterator return must return an object',node);fn.patch(skipCleanup);
        protocol.throwType(fn,'Delegated iterator has no throw method',node);fn.patch(hasThrow);
        protocol.require(fn,throwing,ITERATION.IS_CALLABLE,'Iterator throw is not callable',node);fn.emit(OP.MOVE,result,protocol.invoke(fn,throwing,record.iterator,[sent],node));const thrownDone=fn.emit(OP.JUMP);fn.patch(notThrow);
        const returning=protocol.method(fn,record.iterator,fn.loadConstant('return',node),node),hasReturn=fn.emit(OP.JUMP_FALSE,protocol.nullish(fn,returning,node));fn.returnValue(sent);fn.patch(hasReturn);
        protocol.require(fn,returning,ITERATION.IS_CALLABLE,'Iterator return is not callable',node);fn.emit(OP.MOVE,result,protocol.invoke(fn,returning,record.iterator,[sent],node));
        fn.patch(thrownDone);fn.patch(nextDone);protocol.require(fn,result,ITERATION.IS_OBJECT,'Delegated iterator method must return an object',node);
        const done=this.lib.truthy(fn,this.lib.get(fn,result,fn.loadConstant('done',node),node),node),unfinished=fn.emit(OP.JUMP_FALSE,done);
        fn.emit(OP.MOVE,output,this.lib.get(fn,result,fn.loadConstant('value',node),node));
        const normalCompletion=fn.emit(OP.JUMP_FALSE,this.equal(fn,kind,1,node));fn.returnValue(output);fn.patch(normalCompletion);const exit=fn.emit(OP.JUMP);fn.patch(unfinished);
        const resume=this.suspend(fn,result,node,true);fn.emit(OP.MOVE,sent,resume.sent);fn.emit(OP.MOVE,kind,resume.kind);fn.emit(OP.JUMP,0,0,start);fn.patch(exit);return output;
    }
}
