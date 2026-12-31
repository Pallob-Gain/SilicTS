// SilicTS exact-width C++ calls. Project license not yet selected.
import { add64, signed64, step32, bits32, echo8, echo16 } from '@silicts-libs/native-numbers';

console.log('exact native sum', add64(u64('9007199254740993'), u64(2)));
console.log('native wrap', add64(u64('18446744073709551615'), u64(1)));
console.log('native signed', signed64(i64('-9223372036854775808')));
console.log('native f32', step32(f32(16777216), f32(1)));
console.log('native negative zero bits', bits32(f32(-0.0)));
console.log('native narrow', echo8(u8(255)), echo16(i16(-32768)));
console.log('done');
