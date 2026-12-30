// SilicTS native library signature projection. Project license not selected.
// Native host library discovery and desktop usize/isize must agree.
export function hostWordBits(arch = process.arch) {
	return ['ia32','arm','mips','mipsel','ppc'].includes(arch) ? 32 : 64;
}

const primitiveTypes = ['u8', 'i8', 'u16', 'i16', 'u32', 'i32', 'u64', 'i64', 'f32', 'f64'];

export function callbackResult(type) {
	if (type === 'callback_i32_i32') return 'i32';
	if (type === 'callback_i32_void') return 'void';
}

// A callback borrows the owner only until its direct, synchronous ABI2 call
// returns. Other arguments and the return value must have an exact scalar ABI.
export function validCallbackBinding(manifest, binding) {
	const { parameters, result } = binding;
	const callback = type => typeof type === 'string' && type.startsWith('callback_');
	if (!Array.isArray(parameters) || callback(result?.type)) return false;
	if (!parameters.some(p => callback(p?.type))) return true;
	const scalar = type => type === 'boolean' || primitiveTypes.includes(type);
	return manifest.abiVersion === 2 && !manifest.className && !binding.method &&
		!!callbackResult(parameters.at(-1)?.type) && parameters.slice(0, -1).every(p => scalar(p?.type)) &&
		(result?.type === 'void' || scalar(result?.type));
}

const spaced = value => String(value ?? '').replace(/\s+/g, ' ').trim();

// Never use Clang's host typedef expansion to size an MCU pointer.
export function nativeWordType(cType) {
	const base = spaced(cType).replace(/^const /,'').replace(/^(?:::)?(?:std::)?/,'');
	if (base === 'size_t' || base === 'uintptr_t') return 'u';
	if (['ptrdiff_t','intptr_t','ssize_t'].includes(base)) return 'i';
}

// ABI tags are concrete widths. Source aliases express the C declaration
// and resolve against the application target before the ABI comparison.
export function declarations(manifest, { numerics } = {}) {
	function type(value, parameter = false) {
		const result = parameter && callbackResult(value.type);
		if (result) return `(value: i32) => ${result}`;
		if (value.type === 'buffer') return parameter ? 'SerialBuffer | ArrayBuffer | ArrayBufferView' : 'SerialBuffer';
		if (numerics === 'machine') {
			if (value.type === 'number') return 'f64';
			const word = nativeWordType(value.cType);
			if (word) return word + 'size';
			if (value.type === 'i32' && /^(?:signed )?int$/.test(value.cType)) return 'int';
		}
		return value.type;
	}
	const buffer = manifest.exports.some(binding => binding.result.type === 'buffer' ||
		binding.parameters.some(p => p.type === 'buffer'));
	const header = '// SilicTS generated native library declarations for uVM. Project license not yet selected.\n';
	return header + (buffer ? 'import type { SerialBuffer } from "@silicts/hardware";\n' : '') +
		manifest.exports.map(binding => {
			const args = binding.parameters.map(p => `${p.name}: ${type(p,true)}`).join(', ');
			return `export declare function ${binding.name}(${args}): ${type(binding.result)};`;
		}).join('\n') + '\n';
}
