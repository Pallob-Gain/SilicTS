// SilicTS generated exact-width wrappers. No project license selected.
#include "uvm_native.h"
#include <cstring>
#include <new>
#include <string>
#include <type_traits>
#include <vector>
#include "silicts_websocket.h"
namespace uvm_library_silicts_websocket_detail {
static int fail(uvm_native_call_v2* call,const char* text){call->error=reinterpret_cast<const uint8_t*>(text);call->error_len=std::strlen(text);return 2;}
extern "C" int32_t uvm_library_silicts_websocket_clientFrame(uvm_native_call_v2* call){
if(!call||call->abi_version!=2||call->argument_count!=2||(2&&!call->arguments))return 2;
#if defined(__cpp_exceptions) || defined(_CPPUNWIND)
try {
#endif
if(call->arguments[0].kind!=17)return fail(call,"Native argument type mismatch");
if((call->arguments[0].bits>>8)!=0)return fail(call,"Noncanonical native scalar bits");
uint8_t argument_0_bits=static_cast<uint8_t>(call->arguments[0].bits);
uint8_t argument_0{};
static_assert(sizeof(argument_0)==sizeof(argument_0_bits),"Native scalar width differs from bound target; rebind for this target");
std::memcpy(&argument_0,&argument_0_bits,sizeof(argument_0));
if(call->arguments[1].kind!=4)return fail(call,"Native argument type mismatch");
if(call->arguments[1].len&&!call->arguments[1].data)return fail(call,"Invalid native buffer");
static_assert(std::is_integral<size_t>::value&&std::is_unsigned<size_t>::value,"Native buffer length must be an unsigned integer");
if(static_cast<size_t>(static_cast<size_t>(call->arguments[1].len))!=call->arguments[1].len)return fail(call,"Native buffer length exceeds its C type");
static thread_local std::vector<uint8_t> result_storage;
result_storage=::clientFrame(argument_0,reinterpret_cast<const uint8_t *>(call->arguments[1].data),static_cast<size_t>(call->arguments[1].len));
if(result_storage.size()>65536){std::vector<uint8_t>().swap(result_storage);return fail(call,"Native buffer result exceeds 65536 bytes");}
call->result={4,0,reinterpret_cast<const uint8_t*>(result_storage.data()),result_storage.size()};
return 0;
#if defined(__cpp_exceptions) || defined(_CPPUNWIND)
} catch (...) { return fail(call,"Native C++ exception"); }
#endif
}
extern "C" int32_t uvm_library_silicts_websocket_frameHeader(uvm_native_call_v2* call){
if(!call||call->abi_version!=2||call->argument_count!=2||(2&&!call->arguments))return 2;
#if defined(__cpp_exceptions) || defined(_CPPUNWIND)
try {
#endif
if(call->arguments[0].kind!=4)return fail(call,"Native argument type mismatch");
if(call->arguments[0].len&&!call->arguments[0].data)return fail(call,"Invalid native buffer");
static_assert(std::is_integral<size_t>::value&&std::is_unsigned<size_t>::value,"Native buffer length must be an unsigned integer");
if(static_cast<size_t>(static_cast<size_t>(call->arguments[0].len))!=call->arguments[0].len)return fail(call,"Native buffer length exceeds its C type");
if(call->arguments[1].kind!=21)return fail(call,"Native argument type mismatch");
if((call->arguments[1].bits>>32)!=0)return fail(call,"Noncanonical native scalar bits");
uint32_t argument_1_bits=static_cast<uint32_t>(call->arguments[1].bits);
uint32_t argument_1{};
static_assert(sizeof(argument_1)==sizeof(argument_1_bits),"Native scalar width differs from bound target; rebind for this target");
std::memcpy(&argument_1,&argument_1_bits,sizeof(argument_1));
auto result=::frameHeader(reinterpret_cast<const uint8_t *>(call->arguments[0].data),static_cast<size_t>(call->arguments[0].len),argument_1);
uint64_t bits=0;
static_assert(sizeof(result)==sizeof(bits),"Native result width differs from bound target; rebind for this target");
std::memcpy(&bits,&result,sizeof(bits));
call->result={26,static_cast<uint64_t>(bits),nullptr,0};
return 0;
#if defined(__cpp_exceptions) || defined(_CPPUNWIND)
} catch (...) { return fail(call,"Native C++ exception"); }
#endif
}
extern "C" int32_t uvm_library_silicts_websocket_clientHandshake(uvm_native_call_v2* call){
if(!call||call->abi_version!=2||call->argument_count!=3||(3&&!call->arguments))return 2;
#if defined(__cpp_exceptions) || defined(_CPPUNWIND)
try {
#endif
if(call->arguments[0].kind!=4)return fail(call,"Native argument type mismatch");
if(call->arguments[0].len&&!call->arguments[0].data)return fail(call,"Invalid native buffer");
static_assert(std::is_integral<size_t>::value&&std::is_unsigned<size_t>::value,"Native buffer length must be an unsigned integer");
if(static_cast<size_t>(static_cast<size_t>(call->arguments[0].len))!=call->arguments[0].len)return fail(call,"Native buffer length exceeds its C type");
if(call->arguments[1].kind!=21)return fail(call,"Native argument type mismatch");
if((call->arguments[1].bits>>32)!=0)return fail(call,"Noncanonical native scalar bits");
uint32_t argument_1_bits=static_cast<uint32_t>(call->arguments[1].bits);
uint32_t argument_1{};
static_assert(sizeof(argument_1)==sizeof(argument_1_bits),"Native scalar width differs from bound target; rebind for this target");
std::memcpy(&argument_1,&argument_1_bits,sizeof(argument_1));
if(call->arguments[2].kind!=21)return fail(call,"Native argument type mismatch");
if((call->arguments[2].bits>>32)!=0)return fail(call,"Noncanonical native scalar bits");
uint32_t argument_2_bits=static_cast<uint32_t>(call->arguments[2].bits);
uint32_t argument_2{};
static_assert(sizeof(argument_2)==sizeof(argument_2_bits),"Native scalar width differs from bound target; rebind for this target");
std::memcpy(&argument_2,&argument_2_bits,sizeof(argument_2));
static thread_local std::string result_storage;
result_storage=::clientHandshake(reinterpret_cast<const uint8_t *>(call->arguments[0].data),static_cast<size_t>(call->arguments[0].len),argument_1,argument_2);
if(result_storage.size()>65536){std::string().swap(result_storage);return fail(call,"Native string result exceeds 65536 bytes");}
call->result={3,0,reinterpret_cast<const uint8_t*>(result_storage.data()),result_storage.size()};
return 0;
#if defined(__cpp_exceptions) || defined(_CPPUNWIND)
} catch (...) { return fail(call,"Native C++ exception"); }
#endif
}
extern "C" int32_t uvm_library_silicts_websocket_clientHandshakeReply(uvm_native_call_v2* call){
if(!call||call->abi_version!=2||call->argument_count!=3||(3&&!call->arguments))return 2;
#if defined(__cpp_exceptions) || defined(_CPPUNWIND)
try {
#endif
if(call->arguments[0].kind!=4)return fail(call,"Native argument type mismatch");
if(call->arguments[0].len&&!call->arguments[0].data)return fail(call,"Invalid native buffer");
static_assert(std::is_integral<size_t>::value&&std::is_unsigned<size_t>::value,"Native buffer length must be an unsigned integer");
if(static_cast<size_t>(static_cast<size_t>(call->arguments[0].len))!=call->arguments[0].len)return fail(call,"Native buffer length exceeds its C type");
if(call->arguments[1].kind!=3)return fail(call,"Native argument type mismatch");
if(call->arguments[1].len>65536||(call->arguments[1].len&&!call->arguments[1].data))return fail(call,"Invalid native string");
std::string argument_1(call->arguments[1].len?reinterpret_cast<const char*>(call->arguments[1].data):"",call->arguments[1].len);
if(argument_1.find('\0')!=std::string::npos)return fail(call,"Native C string cannot contain NUL");
if(call->arguments[2].kind!=3)return fail(call,"Native argument type mismatch");
if(call->arguments[2].len>65536||(call->arguments[2].len&&!call->arguments[2].data))return fail(call,"Invalid native string");
std::string argument_2(call->arguments[2].len?reinterpret_cast<const char*>(call->arguments[2].data):"",call->arguments[2].len);
if(argument_2.find('\0')!=std::string::npos)return fail(call,"Native C string cannot contain NUL");
static thread_local std::string result_storage;
result_storage=::clientHandshakeReply(reinterpret_cast<const uint8_t *>(call->arguments[0].data),static_cast<size_t>(call->arguments[0].len),argument_1.c_str(),argument_2.c_str());
if(result_storage.size()>65536){std::string().swap(result_storage);return fail(call,"Native string result exceeds 65536 bytes");}
call->result={3,0,reinterpret_cast<const uint8_t*>(result_storage.data()),result_storage.size()};
return 0;
#if defined(__cpp_exceptions) || defined(_CPPUNWIND)
} catch (...) { return fail(call,"Native C++ exception"); }
#endif
}
}
