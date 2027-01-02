// SilicTS host architecture settings. MIT licensed.
// Native host library discovery and desktop usize/isize must agree.
export function hostWordBits(arch = process.arch) {
	return ['ia32','arm','mips','mipsel','ppc'].includes(arch) ? 32 : 64;
}
