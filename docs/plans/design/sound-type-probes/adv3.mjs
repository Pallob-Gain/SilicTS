import { run } from './harness.mjs';
run({
	kindArithInfer: `const a: u8 = u8(200); const s = a + a; const xs = [s]; const t: number = Number(xs[0]); console.log('kindArithInfer', t, xs[0] === 400);`,
	kindArithGeneric: `function id<T>(x: T): T { return x; } const a: u8 = u8(200); const s = a + a; const r = id(s); console.log('kindArithGeneric', r === 400, r === 144);`,
	kindArithObject: `const a: u8 = u8(200); const o = { s: a + a }; console.log('kindArithObject', o.s === 400, o.s === 144);`,
	kindIndexF32: `const p = new PackedArray<f32>(1); p[0] = f32(0.1); const v = p[0]; const o = { v }; console.log('kindIndexF32', o.v === 0.1);`,
	jsxWiden: `console.log('jsxWiden skipped');`,
}, 'pkg3');
