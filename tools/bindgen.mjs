// uVM Clang signature discovery and native wrapper generation. No license selected.
import { spawnSync } from 'node:child_process';
import { resolve, basename } from 'node:path';
import { exactNativeType, exactWrappers } from './native-numerics.mjs';

const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/;
const cppName = /^(?:[A-Za-z_][A-Za-z0-9_]*::)*[A-Za-z_][A-Za-z0-9_]*$/;
const scalarTypes = new Map([
	['void',{type:'void'}], ['bool',{type:'boolean'}], ['double',{type:'number'}], ['float',{type:'number'}],
	['int',{type:'number',min:-2147483648,max:2147483647,integer:true}], ['signed int',{type:'number',min:-2147483648,max:2147483647,integer:true}],
	['unsigned int',{type:'number',min:0,max:4294967295,integer:true}], ['unsigned',{type:'number',min:0,max:4294967295,integer:true}],
	['short',{type:'number',min:-32768,max:32767,integer:true}], ['short int',{type:'number',min:-32768,max:32767,integer:true}],
	['unsigned short',{type:'number',min:0,max:65535,integer:true}], ['unsigned short int',{type:'number',min:0,max:65535,integer:true}],
	['signed char',{type:'number',min:-128,max:127,integer:true}], ['unsigned char',{type:'number',min:0,max:255,integer:true}],
	['int8_t',{type:'number',min:-128,max:127,integer:true}], ['uint8_t',{type:'number',min:0,max:255,integer:true}],
	['int16_t',{type:'number',min:-32768,max:32767,integer:true}], ['uint16_t',{type:'number',min:0,max:65535,integer:true}],
	['int32_t',{type:'number',min:-2147483648,max:2147483647,integer:true}], ['uint32_t',{type:'number',min:0,max:4294967295,integer:true}],
]);

export function nativeType(cType, desugared = cType, result = false, numeric = {}) {
	const canonical = cType.replace(/\s+/g,' ').trim();
	if(canonical==='_Bool')return {type:'boolean',cType:'bool'};
	if (/^(?:const char\s*\*|char const\s*\*)$/.test(canonical)) {
		if (result) throw new Error('returned pointers require an explicit ownership recipe');
		return {type:'string',cType:canonical};
	}
	const exact = numeric.abiVersion === 2 ? exactNativeType(canonical,desugared,numeric) : null;
	if(exact)return exact;
	const type = scalarTypes.get(canonical) ?? scalarTypes.get(desugared.replace(/^const\s+/, '').trim());
	if (!type || (type.type==='void' && !result)) throw new Error(`unsupported C/C++ type ${cType}`);
	return {...type,cType:canonical};
}

export function discoverBindings(header,{clang,className,language='c++',includeDirectories=[],defines=[],numeric={}}={}) {
	if (className && !cppName.test(className)) throw new Error('Invalid binding class name');
	const args=['-x',language,'-Xclang','-ast-dump=json','-fsyntax-only',...(language==='c++'?['-std=c++17']:[]),
		...includeDirectories.flatMap(path=>['-I',resolve(path)]),...defines.map(value=>`-D${value}`),resolve(header)];
	const process=spawnSync(clang,args,{encoding:'utf8',windowsHide:true,timeout:60000,maxBuffer:32*1024*1024});
	if(process.error||process.status!==0) throw new Error(`Clang could not inspect ${header}: ${process.error?.message??process.stderr}`);
	const ast=JSON.parse(process.stdout), exports=[],rejected=[],typedefs=new Map();
	function aliases(node){if(node.kind==='TypedefDecl'||node.kind==='TypeAliasDecl')typedefs.set(node.name,node.type?.desugaredQualType??node.type?.qualType);for(const child of node.inner??[])aliases(child);}
	aliases(ast);
	let currentFile='';
	function visit(node,namespace='',classScope=null,access='public') {
		if(node.loc?.file) currentFile=resolve(node.loc.file);
		const inHeader=currentFile===resolve(header) || (!currentFile && node.loc?.line);
		if(node.kind==='NamespaceDecl') namespace+=`${node.name}::`;
		if(node.kind==='CXXRecordDecl' && node.completeDefinition) {
			classScope=namespace+node.name; access=node.tagUsed==='struct'?'public':'private';
		}
		if(inHeader && ((node.kind==='FunctionDecl'&&!className)||(node.kind==='CXXMethodDecl'&&classScope===className&&access==='public'))) {
			try {
				if(!identifier.test(node.name)||node.variadic||node.isImplicit||node.explicitlyDeleted) throw new Error('unsupported function declaration');
				const parameters=(node.inner??[]).filter(item=>item.kind==='ParmVarDecl').map((parameter,index)=>({name:identifier.test(parameter.name??'')?parameter.name:`argument${index}`,...nativeType(parameter.type.qualType,parameter.type.desugaredQualType,false,numeric)}));
				if(parameters.length>32) throw new Error('more than 32 arguments');
				const resultType=/^(.*?)\s*\(/.exec(node.type.qualType)?.[1];
				if(!resultType)throw new Error('Could not determine function return type');
				const result=nativeType(resultType,typedefs.get(resultType)??resultType,true,numeric);
				exports.push({name:node.name,cName:namespace+node.name,parameters,result,method:node.kind==='CXXMethodDecl'});
			}catch(error){rejected.push({name:node.name,reason:error.message});}
		}
		let childAccess=access;
		for(const child of node.inner??[]) {
			if(child.kind==='AccessSpecDecl') childAccess=child.access;
			else visit(child,namespace,classScope,childAccess);
		}
	}
	visit(ast);
	const counts=new Map();for(const binding of exports)counts.set(binding.name,(counts.get(binding.name)??0)+1);
	return {exports:exports.filter(binding=>{if(counts.get(binding.name)>1){rejected.push({name:binding.name,reason:'overloads require an explicit selected-signature recipe'});return false;}return true;}),rejected};
}

export function declarations(manifest) {
	const type=(value,parameter=false)=>value==='buffer'?(parameter?'SerialBuffer | ArrayBuffer | ArrayBufferView':'SerialBuffer'):value;
	const buffer=manifest.exports.some(binding=>binding.result.type==='buffer'||binding.parameters.some(p=>p.type==='buffer'));
	return '// SilicTS generated native library declarations for uVM. Project license not yet selected.\n'+(buffer?'import type { SerialBuffer } from "@silicts/hardware";\n':'')+
		manifest.exports.map(binding=>`export declare function ${binding.name}(${binding.parameters.map(p=>`${p.name}: ${type(p.type,true)}`).join(', ')}): ${type(binding.result.type)};`).join('\n')+'\n';
}

function includeName(value) {
	if(typeof value!=='string'||/["\r\n<>]/.test(value))throw new Error('Invalid native include path');
	return value.replaceAll('\\','/');
}

export function disposeSymbol(manifest) {
	let name='dispose';while(manifest.exports.some(binding=>binding.name===name))name+='_';
	return `uvm_library_${manifest.id.replaceAll('-','_')}_${name}`;
}

export function wrappers(manifest) {
	const prefix=`uvm_library_${manifest.id.replaceAll('-','_')}`;
	if(manifest.className&&!cppName.test(manifest.className))throw new Error('Invalid native class name');
	if(manifest.abiVersion===2)return exactWrappers(manifest,{prefix,header:includeName(manifest.header),dispose:disposeSymbol(manifest)});
	let source=`// uVM generated native wrappers. Project license not yet selected.\n#include "uvm_native.h"\n#include <cmath>\n#include <cstring>\n#include <new>\n#include <string>\n`;
	if(manifest.language==='c')source+='extern "C" {\n';
	source+=`#include "${includeName(manifest.header)}"\n`;
	if(manifest.language==='c')source+='}\n';
	source+=`namespace ${prefix}_detail {\nstatic int fail(uvm_native_call* call,const char* text){call->error=reinterpret_cast<const uint8_t*>(text);call->error_len=std::strlen(text);return 2;}\n`;
	if(manifest.className)source+=`struct State { ::${manifest.className} object; };\nextern "C" void ${disposeSymbol(manifest)}(void* state){\n#if defined(__cpp_exceptions) || defined(_CPPUNWIND)\n try { delete static_cast<State*>(state); } catch (...) {}\n#else\n delete static_cast<State*>(state);\n#endif\n}\n`;
	for(const binding of manifest.exports) {
		if(!identifier.test(binding.name)||!cppName.test(binding.cName))throw new Error('Invalid native symbol');
		source+=`extern "C" int32_t ${prefix}_${binding.name}(uvm_native_call* call){\n if(!call || call->abi_version!=1 || call->argument_count!=${binding.parameters.length})return 2;\n`;
		source+='#if defined(__cpp_exceptions) || defined(_CPPUNWIND)\n try {\n#endif\n';
		if(manifest.className)source+=` if(!call->state)return fail(call,"Missing native library state");\n if(!*call->state){*call->state=new(std::nothrow) State();if(!*call->state)return fail(call,"Native library allocation failed");}\n auto* state=static_cast<State*>(*call->state);\n`;
		const arguments_=[];
		for(let index=0;index<binding.parameters.length;index++) {
			const parameter=binding.parameters[index],name=`argument_${index}`,arg=`call->arguments[${index}]`;
			const kind={number:1,boolean:2,string:3,buffer:4}[parameter.type];
			source+=` if(${arg}.kind!=${kind})return fail(call,"Native argument type mismatch");\n`;
			if(parameter.type==='string') {
				source+=` if(${arg}.len>65536 || (${arg}.len && !${arg}.data))return fail(call,"Invalid native string");\n std::string ${name}(reinterpret_cast<const char*>(${arg}.data),${arg}.len);\n if(${name}.find('\\0')!=std::string::npos)return fail(call,"Native C string cannot contain NUL");\n`;
				arguments_.push(`${name}.c_str()`);
			}else if(parameter.type==='number'||parameter.type==='boolean'){
				if(parameter.integer)source+=` if(!std::isfinite(${arg}.number)||std::floor(${arg}.number)!=${arg}.number||${arg}.number<${parameter.min}||${arg}.number>${parameter.max})return fail(call,"Native integer argument is out of range");\n`;
				if(!/^[A-Za-z_][A-Za-z0-9_ :]*$/.test(parameter.cType))throw new Error('Invalid native scalar type');
				arguments_.push(`static_cast<${parameter.cType}>(${arg}.number)`);
			}else throw new Error('Buffer pointer/length parameters require a dedicated wrapper recipe');
		}
		const call=`${binding.method?'state->object.':'::'}${binding.method?binding.name:binding.cName}(${arguments_.join(',')})`;
		if(binding.result.type==='void')source+=` ${call};\n call->result={0,0,nullptr,0};\n`;
		else if(['number','boolean'].includes(binding.result.type))source+=` auto result=${call};\n call->result={${binding.result.type==='number'?1:2},static_cast<double>(result),nullptr,0};\n`;
		else throw new Error('Native pointer results require an explicit wrapper recipe');
		source+=' return 0;\n#if defined(__cpp_exceptions) || defined(_CPPUNWIND)\n } catch (...) { return fail(call,"Native C++ exception"); }\n#endif\n}\n';
	}
	return {source:source+'}\n',prefix};
}
