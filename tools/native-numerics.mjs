// SilicTS exact native scalar bindings. Project license not yet selected.
import { callbackResult, nativeWordType, validCallbackBinding } from '../compiler/native-signatures.mjs';
export const primitiveNames = ['u8','i8','u16','i16','u32','i32','u64','i64','f32','f64'];
export function primitiveKind(name) { return primitiveNames.indexOf(name) + 1; }

const spaced=value=>String(value??'').replace(/\s+/g,' ').trim();
// Keep the declared C spelling. int32_t may be a different C++ type from int
// on the MCU even if both are 32 bits, and function pointers must match exactly.
export function callbackSignature(cType, desugared) {
	for (const candidate of [cType,desugared]) {
		const match = /^(void|(?:std::)?int32_t|int|signed int) \(\*\)\(((?:std::)?int32_t|int|signed int)(, void \*)?\)$/.exec(spaced(candidate));
		if (match) return { cType:match[0], result:match[1], input:match[2], context:!!match[3],
			type:match[1]==='void'?'callback_i32_void':'callback_i32_i32' };
	}
}

// Only emitted for opted-in libraries. The bridge and error latch are on the
// stack of this call, including when the callback reenters the same wrapper.
const callbackBridge = `struct CallbackState {
    uvm_native_callback_i32_v2 abi;
    bool failed;
};
template<class Result, class Input>
static Result invoke_callback(Input input, void* context) {
    static_assert(sizeof(Input) == sizeof(int32_t), "Expected a 32-bit callback input");
    auto& callback = *static_cast<CallbackState*>(context);
    int32_t output = 0;
    if (!callback.failed && callback.abi.invoke(callback.abi.context, static_cast<int32_t>(input), &output) != 0)
        callback.failed = true;
    if constexpr (!std::is_void<Result>::value) {
        static_assert(sizeof(Result) == sizeof(int32_t), "Expected a 32-bit callback result");
        return callback.failed ? 0 : static_cast<Result>(output);
    }
}
`;
// The native library only receives a function pointer. The thread borrows
// the current call's stack descriptor while inside this library, never while
// reentering the owner. Restore the previous pointer even on a C++ throw.
const plainCallbackBridge = `static thread_local CallbackState* active_callback = nullptr;
struct CallbackScope {
    CallbackState* previous;
    explicit CallbackScope(CallbackState* current) : previous(active_callback) { active_callback = current; }
    ~CallbackScope() { active_callback = previous; }
    CallbackScope(const CallbackScope&) = delete;
    CallbackScope& operator=(const CallbackScope&) = delete;
};
template<class Result, class Input>
static Result invoke_plain_callback(Input input) {
    if (!active_callback) return Result();
    CallbackScope suspend(nullptr);
    return invoke_callback<Result, Input>(input, suspend.previous);
}
`;
const lengthTypes=new Set(['size_t','uint8_t','uint16_t','uint32_t','uint64_t','unsigned','unsigned int','unsigned long','unsigned long int',
	'unsigned long long','unsigned long long int','unsigned char','unsigned short','unsigned short int']);
export const bufferPointerTypes=['const uint8_t *','const unsigned char *','const void *'];

/** A read-only byte pointer that ABI2 discovery folds with its following length into one buffer argument. */
export function bytePointerType(cType, desugared) {
	for (const value of [cType,desugared]) {
		const match=/^(?:const (uint8_t|unsigned char|void)|(uint8_t|unsigned char|void) const) ?\*(?: ?const)?$/.exec(spaced(value));
		if (match) return `const ${match[1]??match[2]} *`;
	}
	return null;
}

export function mutableBytePointer(cType, desugared) {
	return [cType,desugared].some(value=>/^(?:u?int8_t|(?:un)?signed char|char|void) ?\*(?: ?const)?$/.test(spaced(value)));
}

/** The C length type that may follow a byte pointer: an unsigned integer, spelled directly or through a typedef. */
export function bufferLengthType(cType, desugared) {
	const name=spaced(cType).replace(/^const /,''), canonical=spaced(desugared).replace(/^const /,'');
	if (lengthTypes.has(name)) return name;
	return /^(?:[A-Za-z_][A-Za-z0-9_]*::)*[A-Za-z_][A-Za-z0-9_]*$/.test(name)&&lengthTypes.has(canonical)?name:null;
}

/** Owned byte/text results that generated wrappers copy into per-export storage for the runtime to copy. */
export function ownedResultType(cType, desugared) {
	for (const value of [cType,desugared]) {
		const name=spaced(value).replace(/ ?([<>,]) ?/g,'$1').replace(/^const /,'').replace(/std::(?:__1|__cxx11)::/g,'std::');
		if (/^std::vector<(?:uint8_t|unsigned char)(?:,std::allocator<(?:uint8_t|unsigned char)>)?>$/.test(name)) return {type:'buffer',cType:'std::vector<uint8_t>'};
		if (/^std::(?:string|basic_string<char(?:,std::char_traits<char>,std::allocator<char>)?>)$/.test(name)) return {type:'string',cType:'std::string'};
	}
	return null;
}

export function exactNativeType(cType, desugared, {wordBits=64,longBits=process.platform==='win32'?32:64}={}) {
	const clean=value=>value.replace(/^const\s+/,'').replace(/\s+/g,' ').trim();
	const name=clean(cType), canonical=clean(desugared);
	const fixed={uint8_t:'u8',int8_t:'i8',uint16_t:'u16',int16_t:'i16',uint32_t:'u32',int32_t:'i32',uint64_t:'u64',int64_t:'i64',
		float:'f32',double:'f64','signed char':'i8','unsigned char':'u8',short:'i16','short int':'i16','signed short':'i16','signed short int':'i16',
		'unsigned short':'u16','unsigned short int':'u16',int:'i32','signed int':'i32',unsigned:'u32','unsigned int':'u32',
		'long long':'i64','long long int':'i64','signed long long':'i64','signed long long int':'i64','unsigned long long':'u64','unsigned long long int':'u64'};
	const word=nativeWordType(name);
	let type=fixed[name.replace(/^std::/,'')];
	if (word) {
		if (wordBits !== 32 && wordBits !== 64) throw new Error('Native pointer width must be 32 or 64 bits');
		type=word+wordBits;
	}
	else if (!type) {
		const signedLong=/^(?:signed )?long(?: int)?$/;
		const unsignedLong=/^unsigned long(?: int)?$/;
		type=signedLong.test(name)||signedLong.test(canonical)?`i${longBits}`:unsignedLong.test(name)||unsignedLong.test(canonical)?`u${longBits}`:fixed[canonical];
	}
	return type?{type,cType:name,primitive:primitiveKind(type)}:null;
}

export function exactWrappers(manifest, {prefix,header,dispose,directCallbacks=new Map()}) {
	const scalarType=/^[A-Za-z_][A-Za-z0-9_ :]*$/;
	let source=`// SilicTS generated exact-width wrappers. No project license selected.\n#include "uvm_native.h"\n#include <cstring>\n#include <new>\n#include <string>\n#include <type_traits>\n`;
	if(manifest.exports.some(binding=>binding.result.type==='buffer'))source+='#include <vector>\n';
	if(manifest.language==='c')source+='extern "C" {\n';
	source+=`#include "${header}"\n`;
	if(manifest.language==='c')source+='}\n';
	source+=`namespace ${prefix}_detail {\nstatic int fail(uvm_native_call_v2* call,const char* text){call->error=reinterpret_cast<const uint8_t*>(text);call->error_len=std::strlen(text);return 2;}\n`;
	if(manifest.className)source+=`struct State { ::${manifest.className} object; };\nextern "C" void ${dispose}(void* state){\n#if defined(__cpp_exceptions) || defined(_CPPUNWIND)\ntry { delete static_cast<State*>(state); } catch (...) {}\n#else\ndelete static_cast<State*>(state);\n#endif\n}\n`;
	const bridged=manifest.exports.filter(binding=>!directCallbacks.has(binding.id)&&callbackResult(binding.parameters.at(-1)?.type));
	if(bridged.length)source+=callbackBridge;
	if(bridged.some(binding=>callbackSignature(binding.parameters.at(-1).cType)?.context===false))
		source+=plainCallbackBridge;
	for(const binding of manifest.exports) {
		if(!validCallbackBinding(manifest,binding))throw new Error('Invalid synchronous callback signature');
		const direct=directCallbacks.get(binding.id);
		const hasCallback=direct===undefined&&callbackResult(binding.parameters.at(-1)?.type);
		if(direct!==undefined) {
			const signature=callbackSignature(binding.parameters.at(-1)?.cType);
			if(!Number.isSafeInteger(direct)||direct<0||signature?.context!==false||signature.type!=='callback_i32_i32')
				throw new Error('Invalid direct callback selection');
			source+=`extern "C" ${signature.result} silicts_ffi_leaf_${direct}(${signature.input});\n`;
		}
		if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(binding.name)||!/^(?:[A-Za-z_][A-Za-z0-9_]*::)*[A-Za-z_][A-Za-z0-9_]*$/.test(binding.cName))throw new Error('Invalid native symbol');
		source+=`extern "C" int32_t ${prefix}_${binding.name}(uvm_native_call_v2* call){\nif(!call||call->abi_version!=2||call->argument_count!=${binding.parameters.length}||(${binding.parameters.length}&&!call->arguments))return 2;\n#if defined(__cpp_exceptions) || defined(_CPPUNWIND)\ntry {\n#endif\n`;
		if(manifest.className)source+=`if(!call->state)return fail(call,"Missing native library state");\nif(!*call->state){*call->state=new(std::nothrow) State();if(!*call->state)return fail(call,"Native library allocation failed");}\nauto* state=static_cast<State*>(*call->state);\n`;
		const args=[];
		for(const [index,p] of binding.parameters.entries()) {
			const arg=`call->arguments[${index}]`, name=`argument_${index}`, primitive=primitiveKind(p.type);
			const tag=primitive?16+primitive:{number:1,boolean:2,string:3,buffer:4,callback_i32_i32:32,callback_i32_void:33}[p.type];
			if(!tag)throw new Error('Invalid native ABI2 parameter');
			source+=`if(${arg}.kind!=${tag})return fail(call,"Native argument type mismatch");\n`;
			if(callbackResult(p.type)) {
				const signature=callbackSignature(p.cType);
				if(signature?.type!==p.type)throw new Error('Invalid synchronous callback C signature');
				const abi=direct===undefined?'callback.abi':'descriptor';
				source+=`if(${arg}.bits||!${arg}.data||${arg}.len!=sizeof(uvm_native_callback_i32_v2))return fail(call,"Invalid native callback");\n`;
				source+=direct===undefined?'CallbackState callback{};\n':'uvm_native_callback_i32_v2 descriptor{};\n';
				source+=`std::memcpy(&${abi},${arg}.data,sizeof(${abi}));\nif(!${abi}.context||!${abi}.invoke)return fail(call,"Invalid native callback");\n`;
				if(direct!==undefined) {
					// Only the outer ABI boundary needs validation. The user passes
					// the verified C function address without a runtime lookup.
					source+=`static_assert(sizeof(${signature.input})==4&&sizeof(${signature.result})==4,"Expected i32 callback");\n`;
					args.push(`&silicts_ffi_leaf_${direct}`);
					continue;
				}
				if(signature.context)args.push(`&invoke_callback<${signature.result},${signature.input}>`, '&callback');
				else {
					source+='CallbackScope scope(&callback);\n';
					args.push(`&invoke_plain_callback<${signature.result},${signature.input}>`);
				}
			} else if(p.type==='string') {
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
			} else if(p.type==='buffer'&&p.lengthCType!==undefined) {
				// Borrowed read-only bytes: valid only during this synchronous call.
				if(!bufferPointerTypes.includes(p.cType)||!scalarType.test(p.lengthCType))throw new Error('Invalid native buffer parameter');
				source+=`if(${arg}.len&&!${arg}.data)return fail(call,"Invalid native buffer");\nstatic_assert(std::is_integral<${p.lengthCType}>::value&&std::is_unsigned<${p.lengthCType}>::value,"Native buffer length must be an unsigned integer");\nif(static_cast<size_t>(static_cast<${p.lengthCType}>(${arg}.len))!=${arg}.len)return fail(call,"Native buffer length exceeds its C type");\n`;
				args.push(`reinterpret_cast<${p.cType}>(${arg}.data)`,`static_cast<${p.lengthCType}>(${arg}.len)`);
			} else throw new Error('Buffer pointer/length parameters require a dedicated wrapper recipe');
		}
		let call=`${binding.method?'state->object.':'::'}${binding.method?binding.name:binding.cName}(${args.join(',')})`;
		const result=binding.result.type, primitive=primitiveKind(result);
		if(hasCallback) {
			source+=`${result==='void'?'':'const auto callback_result='}${call};\nif(callback.failed)return fail(call,"Native callback failed");\n`;
			call='callback_result';
		}
		if(result==='void')source+=(hasCallback?'':`${call};\n`)+'call->result={0,0,nullptr,0};\n';
		else if(result==='boolean')source+=`call->result={2,${call}?uint64_t(1):uint64_t(0),nullptr,0};\n`;
		else if(primitive||result==='number') {
			const width=primitive?Number(result.slice(1)):64;
			source+=`auto result=${call};\nuint${width}_t bits=0;\nstatic_assert(sizeof(result)==sizeof(bits),"Native result width differs from bound target; rebind for this target");\nstd::memcpy(&bits,&result,sizeof(bits));\ncall->result={${primitive?16+primitive:1},static_cast<uint64_t>(bits),nullptr,0};\n`;
		} else if((result==='buffer'||result==='string')&&binding.result.cType===(result==='buffer'?'std::vector<uint8_t>':'std::string')) {
			// The owned object lives until this export's next call on this thread; the runtime copies it before returning.
			const storage=binding.result.cType;
			source+=`static thread_local ${storage} result_storage;\nresult_storage=${call};\nif(result_storage.size()>65536){${storage}().swap(result_storage);return fail(call,"Native ${result} result exceeds 65536 bytes");}\ncall->result={${result==='buffer'?4:3},0,reinterpret_cast<const uint8_t*>(result_storage.data()),result_storage.size()};\n`;
		} else throw new Error('Native pointer results require an explicit ownership recipe');
		source+='return 0;\n#if defined(__cpp_exceptions) || defined(_CPPUNWIND)\n} catch (...) { return fail(call,"Native C++ exception"); }\n#endif\n}\n';
	}
	return {source:source+'}\n',prefix};
}
