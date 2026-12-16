// SilicTS native library signature projection. Project license not selected.
// Native host library discovery and desktop usize/isize must agree.
export function hostWordBits(arch = process.arch) {
	return ['ia32','arm','mips','mipsel','ppc'].includes(arch) ? 32 : 64;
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
