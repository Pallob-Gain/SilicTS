// SilicTS exact native scalar bindings. Project license not yet selected.
export const primitiveNames = ['u8','i8','u16','i16','u32','i32','u64','i64','f32','f64'];
export function primitiveKind(name) { return primitiveNames.indexOf(name) + 1; }

export function exactNativeType(cType, desugared, {wordBits=64,longBits=process.platform==='win32'?32:64}={}) {
	const clean=value=>value.replace(/^const\s+/,'').replace(/\s+/g,' ').trim();
	const name=clean(cType), canonical=clean(desugared);
	const fixed={uint8_t:'u8',int8_t:'i8',uint16_t:'u16',int16_t:'i16',uint32_t:'u32',int32_t:'i32',uint64_t:'u64',int64_t:'i64',
		float:'f32',double:'f64','signed char':'i8','unsigned char':'u8',short:'i16','short int':'i16','signed short':'i16','signed short int':'i16',
		'unsigned short':'u16','unsigned short int':'u16',int:'i32','signed int':'i32',unsigned:'u32','unsigned int':'u32',
		'long long':'i64','long long int':'i64','signed long long':'i64','signed long long int':'i64','unsigned long long':'u64','unsigned long long int':'u64'};
	let type=fixed[name];
	if (['size_t','uintptr_t'].includes(name)) type=`u${wordBits}`;
	else if (['ptrdiff_t','intptr_t','ssize_t'].includes(name)) type=`i${wordBits}`;
	else if (!type) {
		const signedLong=/^(?:signed )?long(?: int)?$/;
		const unsignedLong=/^unsigned long(?: int)?$/;
		type=signedLong.test(name)||signedLong.test(canonical)?`i${longBits}`:unsignedLong.test(name)||unsignedLong.test(canonical)?`u${longBits}`:fixed[canonical];
	}
	return type?{type,cType:name,primitive:primitiveKind(type)}:null;
}

export function exactWrappers(manifest, {prefix,header,dispose}) {
	const scalarType=/^[A-Za-z_][A-Za-z0-9_ :]*$/;
	let source=`// SilicTS generated exact-width wrappers. No project license selected.\n#include "uvm_native.h"\n#include <cstring>\n#include <new>\n#include <string>\n#include <type_traits>\n`;
	if(manifest.language==='c')source+='extern "C" {\n';
	source+=`#include "${header}"\n`;
	if(manifest.language==='c')source+='}\n';
	source+=`namespace ${prefix}_detail {\nstatic int fail(uvm_native_call_v2* call,const char* text){call->error=reinterpret_cast<const uint8_t*>(text);call->error_len=std::strlen(text);return 2;}\n`;
	if(manifest.className)source+=`struct State { ::${manifest.className} object; };\nextern "C" void ${dispose}(void* state){\n#if defined(__cpp_exceptions) || defined(_CPPUNWIND)\ntry { delete static_cast<State*>(state); } catch (...) {}\n#else\ndelete static_cast<State*>(state);\n#endif\n}\n`;
	for(const binding of manifest.exports) {
		if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(binding.name)||!/^(?:[A-Za-z_][A-Za-z0-9_]*::)*[A-Za-z_][A-Za-z0-9_]*$/.test(binding.cName))throw new Error('Invalid native symbol');
		source+=`extern "C" int32_t ${prefix}_${binding.name}(uvm_native_call_v2* call){\nif(!call||call->abi_version!=2||call->argument_count!=${binding.parameters.length}||(${binding.parameters.length}&&!call->arguments))return 2;\n#if defined(__cpp_exceptions) || defined(_CPPUNWIND)\ntry {\n#endif\n`;
		if(manifest.className)source+=`if(!call->state)return fail(call,"Missing native library state");\nif(!*call->state){*call->state=new(std::nothrow) State();if(!*call->state)return fail(call,"Native library allocation failed");}\nauto* state=static_cast<State*>(*call->state);\n`;
		const args=[];
		for(const [index,p] of binding.parameters.entries()) {
			const arg=`call->arguments[${index}]`, name=`argument_${index}`, primitive=primitiveKind(p.type);
			const tag=primitive?16+primitive:{number:1,boolean:2,string:3,buffer:4}[p.type];
			if(!tag)throw new Error('Invalid native ABI2 parameter');
			source+=`if(${arg}.kind!=${tag})return fail(call,"Native argument type mismatch");\n`;
			if(p.type==='string') {
				source+=`if(${arg}.len>65536||(${arg}.len&&!${arg}.data))return fail(call,"Invalid native string");\nstd::string ${name}(${arg}.len?reinterpret_cast<const char*>(${arg}.data):"",${arg}.len);\nif(${name}.find('\\0')!=std::string::npos)return fail(call,"Native C string cannot contain NUL");\n`;
				args.push(`${name}.c_str()`);
			} else if(primitive||p.type==='number') {
				if(!scalarType.test(p.cType))throw new Error('Invalid native scalar type');
				const width=primitive?Number(p.type.slice(1)):64;
				if(width<64)source+=`if((${arg}.bits>>${width})!=0)return fail(call,"Noncanonical native scalar bits");\n`;
				source+=`uint${width}_t ${name}_bits=static_cast<uint${width}_t>(${arg}.bits);\n${p.cType} ${name}{};\nstatic_assert(sizeof(${name})==sizeof(${name}_bits),"Native scalar width differs from bound target; rebind for this target");\nstd::memcpy(&${name},&${name}_bits,sizeof(${name}));\n`;
				args.push(name);
			} else if(p.type==='boolean') {
				source+=`if(${arg}.bits>1)return fail(call,"Invalid native boolean");\n`;
				args.push(`(${arg}.bits!=0)`);
			} else throw new Error('Buffer pointer/length parameters require a dedicated wrapper recipe');
		}
		const call=`${binding.method?'state->object.':'::'}${binding.method?binding.name:binding.cName}(${args.join(',')})`;
		const result=binding.result.type, primitive=primitiveKind(result);
		if(result==='void')source+=`${call};\ncall->result={0,0,nullptr,0};\n`;
		else if(result==='boolean')source+=`call->result={2,${call}?uint64_t(1):uint64_t(0),nullptr,0};\n`;
		else if(primitive||result==='number') {
			const width=primitive?Number(result.slice(1)):64;
			source+=`auto result=${call};\nuint${width}_t bits=0;\nstatic_assert(sizeof(result)==sizeof(bits),"Native result width differs from bound target; rebind for this target");\nstd::memcpy(&bits,&result,sizeof(bits));\ncall->result={${primitive?16+primitive:1},static_cast<uint64_t>(bits),nullptr,0};\n`;
		} else throw new Error('Native pointer results require an explicit ownership recipe');
		source+='return 0;\n#if defined(__cpp_exceptions) || defined(_CPPUNWIND)\n} catch (...) { return fail(call,"Native C++ exception"); }\n#endif\n}\n';
	}
	return {source:source+'}\n',prefix};
}
