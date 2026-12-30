// uVM Clang signature discovery and native wrapper generation. No license selected.
import { spawnSync } from 'node:child_process';
import { resolve, basename } from 'node:path';
import { validCallbackBinding } from '../compiler/native-signatures.mjs';
import { bufferLengthType, bytePointerType, callbackSignature, exactNativeType, exactWrappers, mutableBytePointer, ownedResultType } from './native-numerics.mjs';

const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/;
// Parameter names that cannot name a TypeScript parameter in generated declarations.
const reserved = new Set(['arguments','await','break','case','catch','class','const','continue','debugger','default','delete','do','else','enum','eval','export','extends','false','finally','for','function','if','implements','import','in','instanceof','interface','let','new','null','package','private','protected','public','return','static','super','switch','this','throw','true','try','typeof','var','void','while','with','yield']);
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
	if (!type || (type.type==='void' && !result)) {
		const owned = result ? ownedResultType(cType,desugared) : null;
		if (owned && numeric.abiVersion === 2) return owned;
		throw new Error(unsupportedReason(cType,desugared,result,numeric,owned));
	}
	return {...type,cType:canonical};
}

function unsupportedReason(cType, desugared, result, numeric, owned) {
	const prefix=`unsupported C/C++ type ${cType}`;
	if (owned) return `${prefix}; owned ${owned.type} results require ABI 2`;
	if (bytePointerType(cType,desugared)) {
		if (result) return 'returned pointers require an explicit ownership recipe';
		return numeric.abiVersion === 2 ? `${prefix}; a const byte pointer must be immediately followed by its unsigned length parameter` : `${prefix}; pointer/length byte buffers require ABI 2`;
	}
	if (mutableBytePointer(cType,desugared)) return `${prefix}; mutable pointers have no ownership contract; pass a const byte pointer and length, or return std::vector<uint8_t> from an adapter (ABI 2)`;
	return prefix;
}

// ABI2 folds a read-only byte pointer and the unsigned length immediately after it into one buffer argument.
// `qualify` names a length typedef as the generated wrapper, at global scope, must spell it.
function bindingParameters(declared, numeric, qualify=name=>name, callback=false) {
	const parameters=[];
	const nameOf=(parameter,index)=>identifier.test(parameter.name??'')&&!reserved.has(parameter.name)?parameter.name:`argument${index}`;
	if(callback) {
		const last=declared.at(-1);
		const context=[last?.type.qualType,last?.type.desugaredQualType].includes('void *');
		const index=declared.length-(context?2:1), cb=declared[index];
		const signature=callbackSignature(cb?.type.qualType,cb?.type.desugaredQualType);
		if(!signature||signature.context!==context)
			throw new Error('expected a trailing i32 callback, optionally with a matching void * context pair');
		const leading=bindingParameters(declared.slice(0,index),numeric,qualify);
		const parameter={name:nameOf(cb,index),type:signature.type,cType:signature.cType};
		if(context)parameter.contextName=nameOf(last,index+1);
		return [...leading,parameter];
	}
	for (let index=0;index<declared.length;index++) {
		const parameter=declared[index], name=nameOf(parameter,index);
		const pointer=numeric.abiVersion===2?bytePointerType(parameter.type.qualType,parameter.type.desugaredQualType):null;
		if (!pointer) {
			parameters.push({name,...nativeType(parameter.type.qualType,parameter.type.desugaredQualType,false,numeric)});
			continue;
		}
		const next=declared[index+1], lengthCType=next?bufferLengthType(next.type.qualType,next.type.desugaredQualType):null;
		if (!lengthCType) throw new Error(`byte pointer parameter ${name} must be immediately followed by an unsigned length parameter (size_t, uint8_t..uint64_t or unsigned int/long/long long)`);
		parameters.push({name,type:'buffer',cType:pointer,lengthName:nameOf(next,index+1),lengthCType:qualify(lengthCType)});
		index++;
	}
	return parameters;
}

export function discoverBindings(header,{clang,className,language='c++',includeDirectories=[],defines=[],numeric={},syncCallbacks=[]}={}) {
	if (className && !cppName.test(className)) throw new Error('Invalid binding class name');
	if(!Array.isArray(syncCallbacks)||syncCallbacks.some(name=>typeof name!=='string'||!identifier.test(name))||new Set(syncCallbacks).size!==syncCallbacks.length)
		throw new Error('--sync-callback requires distinct export names');
	if(syncCallbacks.length&&(className||numeric.abiVersion!==2))
		throw new Error('--sync-callback requires ABI 2 free functions without --class');
	const requested=new Set(syncCallbacks);
	const args=['-x',language,'-Xclang','-ast-dump=json','-fsyntax-only',...(language==='c++'?['-std=c++17']:[]),
		...includeDirectories.flatMap(path=>['-I',resolve(path)]),...defines.map(value=>`-D${value}`),resolve(header)];
	// Headers that include <string> or <vector> produce JSON ASTs of 60..150 MiB.
	const process=spawnSync(clang,args,{encoding:'utf8',windowsHide:true,timeout:120000,maxBuffer:384*1024*1024});
	if(process.error||process.status!==0) throw new Error(`Clang could not inspect ${header}: ${process.error?.message??process.stderr}`);
	const ast=JSON.parse(process.stdout), exports=[],rejected=[],typedefs=new Map(),qualified=new Set();
	function aliases(node,scope=''){
		if(node.kind==='TypedefDecl'||node.kind==='TypeAliasDecl'){typedefs.set(node.name,node.type?.desugaredQualType??node.type?.qualType);qualified.add(scope+node.name);}
		const inner=(node.kind==='NamespaceDecl'||node.kind==='CXXRecordDecl')&&node.name?`${scope}${node.name}::`:scope;
		for(const child of node.inner??[])aliases(child,inner);
	}
	aliases(ast);
	// C++ lookup from `scope` outwards: a typedef declared in a namespace or class is
	// qualified so the wrapper, which is not inside that scope, still finds it.
	const qualifier=scope=>name=>{
		const parts=scope.split('::').filter(Boolean);
		for(let count=parts.length;count>0;count--){const candidate=[...parts.slice(0,count),name].join('::');if(qualified.has(candidate))return candidate;}
		return name;
	};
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
				const callback=requested.has(node.name);
				if(callback&&(classScope||node.kind!=='FunctionDecl'))throw new Error('callbacks require a free function');
				const parameters=bindingParameters((node.inner??[]).filter(item=>item.kind==='ParmVarDecl'),numeric,qualifier(node.kind==='CXXMethodDecl'?`${classScope}::`:namespace),callback);
				if(parameters.length>32) throw new Error('more than 32 arguments');
				const resultType=/^(.*?)\s*\(/.exec(node.type.qualType)?.[1];
				if(!resultType)throw new Error('Could not determine function return type');
				// A function returning a pointer to a function or array can start
				// with "int (*(". Its leading scalar is not the return type.
				if(callback&&/^[^(]*\(\s*(?:[\w:]+\s*)?[*&]/.test(node.type.qualType))
					throw new Error('callback exports cannot return a pointer or reference');
				const result=nativeType(resultType,typedefs.get(resultType)??resultType,true,numeric);
				const binding={name:node.name,cName:namespace+node.name,parameters,result,method:node.kind==='CXXMethodDecl'};
				if(callback&&!validCallbackBinding(numeric,binding))throw new Error('callback exports require exact scalar arguments and a scalar or void result');
				exports.push(binding);
			}catch(error){rejected.push({name:node.name,reason:error.message});}
		}
		let childAccess=access;
		for(const child of node.inner??[]) {
			if(child.kind==='AccessSpecDecl') childAccess=child.access;
			else visit(child,namespace,classScope,childAccess);
		}
	}
	visit(ast);
	// Buffer parameters and owned results are newer forms. A header bound before them
	// keeps its exports when rebound: overloads are decided among the older forms, and
	// newer forms never push the older ones past the 64-export limit.
	const newer=binding=>binding.parameters.some(p=>p.type==='buffer')||binding.result.cType==='std::vector<uint8_t>'||binding.result.cType==='std::string';
	const counts=new Map(),older=new Map();
	for(const binding of exports){counts.set(binding.name,(counts.get(binding.name)??0)+1);if(!newer(binding))older.set(binding.name,(older.get(binding.name)??0)+1);}
	let kept=exports.filter(binding=>{
		if(counts.get(binding.name)===1)return true;
		if(older.get(binding.name)===1&&!newer(binding))return true;
		rejected.push({name:binding.name,reason:older.get(binding.name)===1?'overload of an existing binding requires an explicit selected-signature recipe':'overloads require an explicit selected-signature recipe'});
		return false;
	});
	const olderCount=kept.filter(binding=>!newer(binding)).length;
	if(kept.length>64&&olderCount<=64){
		let room=64-olderCount;
		kept=kept.filter(binding=>{if(!newer(binding)||room-->0)return true;rejected.push({name:binding.name,reason:'more than 64 exports; split the header or bind with a recipe'});return false;});
	}
	// Opt-in is a synchronous lifetime contract, never infer it from a matching
	// signature and never silently discard a misspelled or ambiguous request.
	for(const name of requested) {
		const issue=rejected.find(binding=>binding.name===name);
		if(issue||!kept.some(binding=>binding.name===name))
			throw new Error(`--sync-callback ${name}: ${issue?.reason??'free function not found'}`);
	}
	return {exports:kept,rejected};
}

export { declarations } from '../compiler/native-signatures.mjs';

function includeName(value) {
	if(typeof value!=='string'||/["\r\n<>]/.test(value))throw new Error('Invalid native include path');
	return value.replaceAll('\\','/');
}

export function disposeSymbol(manifest) {
	let name='dispose';while(manifest.exports.some(binding=>binding.name===name))name+='_';
	return `uvm_library_${manifest.id.replaceAll('-','_')}_${name}`;
}

export function wrappers(manifest,directCallbacks) {
	const prefix=`uvm_library_${manifest.id.replaceAll('-','_')}`;
	if(manifest.className&&!cppName.test(manifest.className))throw new Error('Invalid native class name');
	if(manifest.abiVersion===2)return exactWrappers(manifest,{prefix,directCallbacks,header:includeName(manifest.header),dispose:disposeSymbol(manifest)});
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
