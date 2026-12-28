// SilicTS plain JavaScript modules against Node. Project license not selected.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { compileSource } from '../compiler/index.mjs';
import { compareTyped } from './typed-executors.mjs';
import { nativeFunctions } from './native-ir.mjs';

// JavaScript has one numeric type. The same module must give the same text
// in Node, although every length, index and stored element is a machine
// number here. Each row is a module and what a TypeScript program does with
// it: one value to print, or statements.
const S = '/** @param {string} s */ export ', L = '/** @param {number[]} a */ export ', X = '/** @param {number} x */ export ';
const T = '/** @param {string[]} a */ export ', I = '/** @param {int[]} a */ export ', B = '/** @param {Uint8Array} b */ export ';
const modules = [
	['reads, arithmetic and text', [
		[S + 'function f(s) { return s.length + 1; }',
			"f('abc')"],
		[S + 'function f(s) { return s.charCodeAt(0) / 2; }',
			"f('abc')"],
		[S + 'function f(s) { return s.slice(0, 1) + s.slice(-1) + s.slice(1.7) + s.substring(NaN, 2); }',
			"f('abc')"],
		[S + 'function f(s) { return `${s.length} ${s.length / 2} ${s.indexOf("c")}`; }',
			"f('abc')"],
		[S + 'function f(s) { switch (s.length) { case 1: return "one"; case 3: return "three"; default: return "none"; } }',
			"f('abc') + f('a') + f('')"],
		[S + 'function f(s) { switch (s.length / 2) { case s.length - 1.5: return "x"; case 0.5: return "half"; default: return "none"; } }',
			"f('abc') + f('a') + f('')"],
		[S + 'function f(s) { const n = s.length > 2 ? s.length : 0.5; return n / 2; }',
			"f('abc') + f('a')"],
		[S + 'function f(s) { return Math.max(s.length, 2.5) / 2 + Math.floor(s.length / 2) + Math.min(s.length, 1) + Math.abs(-s.length) + Math.sqrt(s.length); }',
			"f('abc')"],
		[S + 'function f(s) { return `${s.length === 3} ${s.length == 3} ${s.length !== 3} ${s.length > 2.5} ${s.length <= 2} ${2 < s.length} ${s.length === s.length}`; }',
			"f('abc')"],
		[S + 'function f(s) { return String.fromCharCode(s.charCodeAt(0) + 1, 66) + "x".repeat(s.length) + "x".repeat(2.9); }',
			"f('abc')"],
		[S + 'function f(s) { return typeof s.length + typeof s; }',
			"f('abc')"],
		[S + 'function f(s) { return parseInt(s, 10) / 2 + Number("3") / 2 + parseFloat("1.5"); }',
			"f('15')"],
		[S + 'function f(s) { const d = new Date(86400000 + s.length); return d.getTime() / 2 + " " + d.getUTCDate() / 4; }',
			"f('15')"],
		[S + 'function f(s) { let r = ""; r += s.length; r = r + s.length + 1; return r + (s.length + 1); }',
			"f('15')"],
		[S + 'function f(s) { let i = s.length; let r = 0; while (i--) r += i / 2; do { r++; } while (r < s.length); return r; }',
			"f('abcd')"],
		[S + 'function f(s) { let n = 0; outer: for (let i = 0; i < s.length; i++) for (let j = 0; j < s.length; j++) { if (j > i) continue outer; n += j / 2; } return n; }',
			"f('abcd')"],
		[S + 'function f(s) { const v = s.length > 2 ? s.length : "none"; return typeof v === "number" ? v / 2 : v; }',
			"f('abc') + f('a')"],
		[S + 'function f(s) { let a, b; for (a = 0, b = s.length; a < b; a++, b--); return a / 2 + b; }',
			"f('abcde')"],
		[S + 'function f(s) { let n = s.length ** 2; n **= 0.5; return n / 2 + 2 ** -1 + (s.length % 2) + -s.length % 2; }',
			"f('abcde')"],
		[S + 'function f(s) { const z = -(s.length - s.length); return 1 / z + " " + Math.max(-0, 0) + " " + (0 === z); }',
			"f('abcde')"],
		[S + 'function f(s) { const n = parseInt(s, 10); return `${n === n} ${isNaN(n)} ${n | 0} ${NaN} ${-Infinity} ${Number.isFinite(1 / 0)} ${s.length / 0}`; }',
			"f('abcde')"],
		[X + 'function f(x) { return `${Math.round(x)} ${Math.trunc(-x)} ${Math.sign(-x)} ${Math.ceil(x)} ${Math.pow(x, 2)} ${Math.min(x, 1, -0.5)}`; }',
			'f(2.5)'],
		[S + 'function f(s) { const n = s.length; switch (true) { case n > 2.5: return "big"; case n > 1: return "mid"; default: return "small"; } }',
			"f('abc') + f('ab') + f('')"],
		[S + 'function f(s) { switch (s.length / 10) { case 0.1: return "a"; case 0.2: return "b"; case 0.3: return "c"; default: return "d"; } }',
			"f('abc') + f('ab') + f('a') + f('')"],
		[S + 'function f(s) { return BigInt(s.length) * 3n + "" + Number(5n) / 2; }',
			"f('abc')"],
		[S + 'function f(s) { let r = 0; const re = /a/g; let m; while ((m = re.exec(s)) !== null) r += m.index / 2 + re.lastIndex / 4; return r + s.search(/b/) / 2; }',
			"f('aabaa')"],
	]],
	['typed arrays and bit operations', [
		[S + 'function f(s) { const b = new Uint8Array(4); b[0] = 300.7; b[1] = -1; b[2] += 1.7; b[3]++; b[3] = b[3] / 2; return b[0] / 8 + " " + b[1] + " " + b[2] + " " + b[3]; }',
			"f('abc')"],
		[S + 'function f(s) { const b = new Uint8Array([200, 100]); let t = 0; for (const c of b) t += c / 2; for (let c of b) { c += 0.5; t += c; } return t; }',
			"f('abc')"],
		[S + 'function f(s) { const { length } = s; const [a, b] = new Uint8Array([5, 7]); return length / 2 + a / 2 + b; }',
			"f('abc')"],
		[S + 'function f(s) { let n = s.length; n <<= 30; n |= 1; n ^= 5; return n + " " + (~s.length) + " " + (s.length >>> 1) + " " + (-s.length >>> 0) + " " + (s.length & 1); }',
			"f('abc') + f('a') + f('')"],
		[X + 'function f(x) { const a = new Float32Array(2); a[0] = x; a[1] = a[0] + 1; const v = a[0]; return v + " " + a[1] / 2; }',
			'f(0.1)'],
		[X + 'function f(x) { const v = new DataView(new ArrayBuffer(16)); v.setInt16(0, x); v.setUint8(2, 300); v.setFloat32(4, 0.1); v.setUint32(8, -1, true); return v.getInt16(0) / 2 + " " + v.getUint8(2) + " " + v.getFloat32(4) + " " + v.getUint32(8) + " " + v.byteLength / 3; }',
			'f(-7)'],
		[X + 'function f(x) { const b = new Uint8Array(1); const y = b[0] = 300.5; return y + " " + b[0]; }',
			'f(-7)'],
		[X + 'function f(x) { const b = new Uint8Array(2); b[0] = 255; const y = b[0]++; const z = ++b[1]; b[0]--; return y / 2 + " " + z / 2 + " " + b[0] + " " + (b[0] -= 256); }',
			'f(-7)'],
		[S + 'function f(s) { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return h >>> 0; }',
			"f('hello world')"],
		[S + 'function f(s) { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); } return (h >>> 0) + " " + Math.clz32(h) + " " + Math.clz32(-0.5); }',
			"f('hello world')"],
		[B + 'function f(b) { let c = ~0; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; } return ~c >>> 0; }',
			'f(new Uint8Array([49, 50, 51]))'],
		['const T = new Uint32Array(256); for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; T[i] = c; }\n/** @param {Uint8Array} b */\nexport function f(b) { let c = -1; for (let i = 0; i < b.length; i++) c = T[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; }',
			'f(new Uint8Array([49, 50, 51]))'],
		[S + 'function f(s) { const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"; let r = ""; for (let i = 0; i < s.length; i += 3) { const a = s.charCodeAt(i), b = i + 1 < s.length ? s.charCodeAt(i + 1) : 0, c = i + 2 < s.length ? s.charCodeAt(i + 2) : 0; r += A[a >> 2] + A[(a & 3) << 4 | b >> 4] + (i + 1 < s.length ? A[(b & 15) << 2 | c >> 6] : "=") + (i + 2 < s.length ? A[c & 63] : "="); } return r; }',
			"f('hello')"],
		[X + 'function f(x) { const v = new Int32Array(2); v[0] = x; v[1] = -x; v[0] += 0.5; const w = new Uint16Array(1); w[0] = -1; w[0]++; const z = new Int8Array(1); z[0] = 200; return `${v[0]} ${v[1]} ${w[0]} ${z[0]} ${v[0] / 3}`; }',
			'f(4294967299.7)'],
		[X + 'function f(x) { const v = new Uint8ClampedArray(3); v[0] = x; v[1] = -x; v[2] = 1.5; v[2] += 1; const y = v[0] = 300; return `${v[0]} ${v[1]} ${v[2]} ${y}`; }',
			'f(255.7)'],
		[X + 'function f(x) { const v = new Float64Array(3); v[0] = x; v[1] = v[0] / 3; v[2]++; return `${v[0]} ${v[1]} ${v[2]}`; }',
			'f(0.1)'],
		['export function f() { const v = new Uint8Array([300.7, -1, 2]); const w = new Int16Array([40000]); const x = new Float32Array([0.1]); return `${v[0]} ${v[1]} ${v[2]} ${w[0]} ${x[0]}`; }',
			'f()'],
		[L + 'function f(a) { const v = new Uint8Array(a); const w = new Int16Array(a); v.set([999], 1); return `${v[0]} ${v[1]} ${w[0]} ${v.length / 2}`; }',
			'f([300.7, -1])'],
		['export function f() { const v = new Uint8Array(3).fill(300); v.fill(-1, 1, 2); return `${v[0]} ${v[1]} ${v[2]}`; }',
			'f()'],
	]],
	['lists, records, maps and sets', [
		['/** @type {(1 | 3)[]} */\nconst l = [1, 3]; l.push(3); export function f() { let s = 0; l.forEach(x => { s += x / 2; }); return `${l.map(x => x / 2).join()} ${l.map(x => x).join()} ${s} ${l.reduce((a, x) => a + x / 2, 0)} ${l.filter(x => x > 1)[0] / 2}`; }',
			'f()'],
		['/** @type {(0.5 | 5)[]} */\nconst l = [0.5, 5]; export function f() { return `${l.map(x => x / 3).join()} ${l.map(x => x + 1).join()}`; }',
			'f()'],
		[L + 'function f(a) { let n = 0; for (let i = 0; i < a.length; i++) n += i; return n; }',
			'f([1,2,3,4])'],
		[L + 'function f(a) { return a.map((v, i) => i / 2).join(" "); }',
			'f([1,2,3,4])'],
		[S + 'function f(s) {\n/** @type {Map<string, number>} */\nconst m = new Map(); for (const c of s) m.set(c, (m.get(c) ?? 0) + 1); let r = ""; for (const [k, v] of m) r += k + v / 2; return r + m.size / 2; }',
			"f('abca')"],
		[S + 'function f(s) { const m = new Map([["a", s.length]]); m.set("b", 0.5); return (m.get("a") ?? 0) / 2 + (m.get("b") ?? 0); }',
			"f('abc')"],
		[S + 'function f(s) { const m = new Set([s.length, 0.5]); m.add(7); let t = 0; for (const v of m) t += v / 2; return t + " " + m.has(3) + m.has(0.5) + m.size / 2; }',
			"f('abc')"],
		[S + 'function f(s) { return JSON.stringify({ n: s.length, h: s.length / 2, a: [s.length, 1.5] }); }',
			"f('abc')"],
		[S + 'function f(s) { const a = [s.length, 1]; a.push(0.5); a[0] /= 2; return a[0] + a[1] + a[2] + a.length / 2; }',
			"f('abc')"],
		[S + 'function f(s) { const o = { n: s.length }; o.n /= 2; o.n++; return o.n; }',
			"f('abc')"],
		[S + 'function f(s) { return { n: s.length, a: [s.length] }; }',
			"const o = f('abc'); console.log('' + o.n / 2 + ' ' + o.a[0] / 2);"],
		[S + 'function f(s) { return s.split(" ").map(w => w.length); }',
			"const o = f('ab cde'); console.log('' + o[1] / 2);"],
		[L + 'function f(a) { const v = a.at(-1); if (v === undefined) return -1; return v / 2 + (a.at(9) ?? 0.5); }',
			'f([1, 3]) + f([])'],
		[L + 'function f(a) { let i = 0, n = 0, v; while ((v = a.at(i++)) !== undefined) n += v / 2; return n + (a?.[i] ?? 0.25); }',
			'f([1, 3]) + f([])'],
		['/** @param {{ [key: string]: number }} o @param {string} k */ export function f(o, k) { return k in o ? o[k] / 2 : 0.25; }',
			"f({ a: 1 }, 'a') + f({ a: 1 }, 'b')"],
		[S + 'function f(s) { let r = 0; for (const [i, w] of s.split(" ").entries()) r += i / 2 + w.length; return r; }',
			"f('ab c d')"],
		[L + 'function f(a) { return a.push(0.5) / 2 + a.splice(0, 1).length / 4 + a.length / 8; }',
			'f([1, 2, 3])'],
		[T + 'function f(a) { return a.map((w, i) => { i += 0.5; i++; return i; }).join(); }',
			"f(['a', 'b'])"],
		[I + 'function f(a) { let t = 0; for (let i = 0; i < a.length; i++) t += a[i] / 2; const b = a.slice(); b[0] = 0.5; const c = [...a, 0.25]; c[0] += 0.5; return t + " " + b[0] + " " + a[0] + " " + c.join("|"); }',
			'const a: int[] = [1, 2, 3]; console.log(f(a));'],
		['/** @param {Map<string, int>} m */ export function f(m) { let t = 0; for (const [k, v] of m) t += v / 2; for (const v of m.values()) t += v / 4; m.forEach((v, k) => { t += v / 8; }); m.set("z", t * 0 + 7); return t + (m.get("z") ?? 0) / 2; }',
			"f(new Map<string, int>([['a', 3], ['b', 4]]))"],
		[T + 'function f(a) { return `${a.some((x, i) => i / 2 > 0.4)} ${a.every(x => x.length > 0.5)} ${a.findIndex(x => x.length === 2)} ${a.filter((x, i) => i % 2 === 0).length / 2}`; }',
			"f(['aaa', 'b', 'cc'])"],
		[S + 'function f(s) { let r = 0; for (const c of s) r += c.charCodeAt(0) / 2; for (const [i, c] of [...s].entries()) r += i / 2; return r; }',
			"f('ab')"],
		['/** @param {{ s: string, n?: number }} o */ export function f({ s, n = s.length }) { n /= 2; return n + s.length / 4; }',
			"f({ s: 'abc' })"],
		['/** @param {{ s: string, n: int }} o */ export function f({ s, n }) { n /= 2; return n + s.length / 4; }',
			"f({ s: 'abc', n: 5 })"],
		[L + 'function f(...a) { return a.length / 2 + a[0] / 2; }',
			'f(5, 6, 7)'],
		[L + 'function f(a) { const g = (/** @type {number[]} */ ...b) => b.length / 2 + b[1]; return g(...a) + g(1, ...a, a.length); }',
			'f([5, 6, 7.5])'],
		[S + 'function f(s) {\n/** @type {[string, number][]} */\nconst a = [["a", s.length], ["b", 0.5]]; let r = ""; for (const [k, v] of a) r += k + v / 2; return r; }',
			"f('abc')"],
		['/** @param {{ n: int }} o */ export function f(o) { o.n += 2; o.n++; o.n = o.n * 3; const y = o.n = 7; return y / 2 + o.n / 2; }',
			"const o: { n: int } = { n: 3 }; console.log('' + f(o) + o.n);"],
		[I + 'function f(a) { return `${a.includes(2.5)} ${a.includes(2)} ${a.indexOf(3) / 2}`; }',
			'const a: int[] = [1, 2, 3]; console.log(f(a));'],
		[I + 'function f(a) { const v = a.pop(); const w = a.shift() ?? 0; return (v ?? 0) / 2 + w / 2 + a.length / 4; }',
			"const a: int[] = [1, 2, 3]; console.log('' + f(a));"],
		['/** @param {{ kind: 1, a: int } | { kind: 2, b: int }} o */ export function f(o) { if (o.kind === 1) return o.a / 2; return o.b / 4; }',
			'f({ kind: 1, a: 3 }) + f({ kind: 2, b: 3 })'],
		['/** @param {{ n?: int, m: int | null }} o */ export function f(o) { if (o.n !== undefined && o.m !== null) return o.n / 2 + o.m / 2; return (o.n ?? 0.5) + (o.m || 0.25); }',
			"f({ n: 3, m: 4 }) + ' ' + f({ m: null }) + ' ' + f({ n: 1, m: 0 })"],
	]],
	['classes, closures, generators and promises', [
		['export class C { constructor() { this.n = 0; } inc() { this.n += 0.5; return this.n; } }',
			"const c = new C(); c.inc(); console.log('' + c.inc() + ' ' + c.n / 4);"],
		['export class C { n = 0;\n/** @param {string} s */\nadd(s) { this.n += s.length / 2; return this.n; } }',
			"const c = new C(); c.add('abc'); console.log('' + c.add('a') + ' ' + c.n / 4);"],
		['/** @param {string} s @param {number} n */ export function f(s, n = s.length) { return n / 2; }',
			"f('abc') + f('abc', 7)"],
		[S + 'function f(s) { let n = s.length; const g = () => { n /= 2; return n; }; g(); return g(); }',
			"f('abc')"],
		[S + 'async function f(s) { const n = s.length; await Promise.resolve(); return n / 2; }',
			"await f('abc')"],
		['/** @param {string} [s] */ export function f(s) { const n = s?.length; if (n === undefined) return "none"; return n / 2 + " " + (s?.length ?? 9) / 2; }',
			"f('abc') + f()"],
		['/** @param {number[]} a @param {(v: number) => number} g */ export function f(a, g) { let t = 0; for (const v of a) t += g(v); return t; }',
			'f([1, 2], v => v / 4)'],
		['export const n = "abc".length; export const h = n / 2; export let c = 0; export function f() { c += n / 2; return c; }',
			"console.log('' + f() + f() + n / 2 + h);"],
		['/** @param {int} n */ export function f(n) { n /= 2; n += 0.25; const g = () => ++n; return g() + n; }',
			'f(5)'],
		['export class C {\n/** @type {number[]} */\nitems = []; get size() { return this.items.length; } set first(/** @type {number} */ v) { this.items[0] = v; } static make() { return new C(); } }',
			"const c = C.make(); c.first = 3.5; console.log('' + c.size / 2 + ' ' + c.items[0]);"],
		['export function f() { let n = "abc".length; return { up() { n += 0.5; return n; }, get value() { return n / 2; } }; }',
			"const c = f(); c.up(); console.log('' + c.up() + ' ' + c.value);"],
		[T + 'async function f(a) { let t = 0; for (const s of a) { t += (await g(s)) / 2; } return t; }\n/** @param {string} s */\nasync function g(s) { return s.length; }',
			"await f(['abc', 'de'])"],
		[T + 'async function f(a) { const n = await Promise.all(a.map(async s => s.length)); return n[0] / 2 + n.length / 4; }',
			"await f(['abc', 'de'])"],
		['/** @param {string} a */ export function f(a) { return Promise.resolve(a.length).then(n => n / 2); }',
			"await f('abc')"],
		['/** @param {string} s @returns {Generator<number, void, undefined>} */ export function* f(s) { for (let i = 0; i < s.length; i++) yield i / 2; yield s.length; }',
			"let r = ''; for (const v of f('abc')) r += ' ' + v / 2; console.log(r);"],
		['/** @param {string} s @returns {Generator<[string, number], void, undefined>} */ export function* f(s) { for (let i = 0; i < s.length; i++) yield [s[i], i]; }',
			"let r = ''; for (const [k, v] of f('abc')) r += k + v / 2; console.log(r);"],
		[S + 'function f(s) { let n = 0; n ||= s.length; let m = 5; m &&= s.length / 2; return n / 2 + m; }',
			"f('abc')"],
		['/** @param {u64} a */ export function f(a) { return a / 2 + 0.5; }',
			'f(3)'],
		['/** @param {f32} a */ export function f(a) { a += 0.5; return a / 2; }',
			'f(0.25)'],
		[T + 'async function f(a) { const l = a.map(async s => s.length); const n = await l[0]; return n / 2 + l.length / 4; }',
			"await f(['abc', 'de'])"],
		[T + 'async function f(a) { const n = await Promise.all(a.map(async s => { return s.length; })); return n[0] / 2 + n.length / 4; }',
			"await f(['abc', 'de'])"],
		[T + 'async function f(a) { const [n, m] = await Promise.all([Promise.resolve(a.length), a[0].length]); return n / 4 + m / 2; }',
			"await f(['abc', 'de'])"],
		[T + 'async function f(a) { let t = 0; for await (const n of a.map(async s => s.length)) t += n / 2; for await (const n of [Promise.resolve(a.length)]) t += n / 4; return t; }',
			"await f(['abc', 'de'])"],
	]],
	['new literals beside declared containers', [
		[`/** @param {{ a: int, b?: { a: int } }} o */\nexport function f(o) { let { a, b = { a } } = o; const c = o.b ?? { a: 5 }, l = [o, { a: 7 }]; return a / 2 + b.a / 2 + c.a / 2 + l[1].a / 2; }`,
			`console.log('' + f({ a: 3 }) + ' ' + f({ a: 3, b: { a: 1 } }));`],
		[`/** @param {{ a?: int[], t?: [int, number], s?: { p: { x: u8 }[] } }} o @param {string} s */\nexport function f(o, s) { const l = o.a || [s.length], { t = [s.length, 0.5] } = o, p = o.s ?? { p: [{ x: 255 }] }; let b = 1; b += l[0]; return b / 2 + t[1] / 2 + p.p[0].x / 2; }`,
			`console.log('' + f({}, 'abc') + ' ' + f({ a: [2], t: [1, 1], s: { p: [{ x: 1 }] } }, ''));`],
		[`/** @param {int[]} v @param {boolean} b */\nexport function f(v, b) { const r = b ? v : [7]; r.push(5); return r.map(x => x / 2).join(); }`,
			`console.log('' + f([3], true) + ' ' + f([3], false));`],
		['export class C {\n/** @param {int[]} v @param {boolean} b */\nconstructor(v, b) { this.l = b ? v : [7]; } f() { this.l.push(5); return this.l.map(x => x / 2).join(); } }',
			"console.log(new C([3], true).f() + ' ' + new C([3], false).f());"],
	]],
	['fields that a constructor creates', [
		['export class C { constructor() { this.count = 0; } reset() { this.count = 0; return this.count; } inc() { this.count = this.count + 1; return this.count / 2; } }',
			"const c = new C(); console.log('' + c.inc() + c.reset() + c.inc());"],
		['export class C { constructor() { this.on = false; this.t = "a"; this.last = null; } flip() { this.on = !this.on; this.t = this.t + "b"; this.last = "x"; return this.on + this.t; } }',
			"const c = new C(); console.log('' + c.flip() + c.flip());"],
		['export class C { constructor() { this.n = 1.5; } set v(/** @type {number} */ x) { this.n = x; } get v() { return this.n; } }',
			"const c = new C(); c.v = 2.5; console.log('' + c.v / 2);"],
		['export class C { constructor() {\n/** @type {number[]} */ this.items = []; this.n = 0; }\n/** @param {number} x */ add(x) { this.items.push(x); this.n = this.items.length; return this.n / 2; } }',
			"const c = new C(); c.add(1.5); console.log('' + c.add(2));"],
		['export class C { \n/** @param {number} x @param {string} s */ constructor(x, s) { this.x = x; this.half = s.length / 2; this.sum = this.x + this.half; }\n/** @param {number} y */ move(y) { this.x = y; this.half = this.half / 2; this.sum = this.sum + 0.25; return this.x + this.half + this.sum; } }',
			"console.log('' + new C(1, 'abc').move(2.5));"],
		['export class C { inc = () => { this.n = this.n + 1; return this.n; }; constructor() { this.n = this.m = 1.5; this.l = [1.5]; } k = 1; go() { this.l = [...this.l, this.m]; this.m = 0.25; return Object.keys(this).join() + this.l.join() + this.inc(); } }',
			"console.log(new C().go());"],
		['class A { constructor() { this.n = 1; } bump() { this.n = this.n + 0.5; } }\nexport class C extends A { constructor() { super(); this.m = this.n; } go() { this.bump(); this.m = this.m + this.n; return this.m; } }',
			"console.log('' + new C().go());"],
	]],
	// A default runs before the copy that the function writes. It reads the
	// received value.
	['defaults that name a written value', [
		['/** @param {{ a: int, b?: int }} o */ export function f(o) { let { a, b = a } = o; a /= 2; return a + b; }',
			"f({ a: 3 }) + ' ' + f({ a: 3, b: 5 })"],
		['/** @param {{ a: int, b?: int }} o */ export function f({ a, b = a }) { a /= 2; b /= 4; return a + b; }',
			"f({ a: 3 }) + ' ' + f({ a: 3, b: 5 })"],
		['/** @param {{ a: int, b?: int }[]} l */ export function f(l) { let r = ""; for (let { a, b = a } of l) { a /= 2; r += a + b + " "; } return r + l.map(({ a, b = a }) => { a /= 2; return a + b; }).join(); }',
			'f([{ a: 3 }, { a: 3, b: 5 }])'],
		['/** @param {int[]} l */ export function f(l) { let [a, b = a] = l; a /= 2; return a + b; }',
			"f([3]) + ' ' + f([3, 5])"],
		['/** @param {{ a: int, b?: number, q: { c?: int, t?: string } }} o */ export function f({ a, b = a / 2, q: { c = a, t = `${a}` } }) { a /= 2; return a + b + c + t; }',
			"f({ a: 3, q: {} }) + ' ' + f({ a: 3, b: 0.25, q: { c: 1, t: 'x' } })"],
		// The parameter of an inner function has the same name.
		['/** @param {int} n */ export function f(n, m = n * 2, g = (/** @type {number} */ n) => n) { n += 0.5; return n + m + g(7); }',
			'f(1)'],
		['/** @param {int} a @param {int} [b] */ export function f(a, b = a) { a /= 2; b /= 4; return a + b; }',
			"f(3) + ' ' + f(3, 5)"],
		['const k = 10;\n/** @param {{ a?: int, b?: u8, c?: int }} o */ export function f(o) { let { a = 4, b = o.c ? 200 : 7, c = k } = o; a /= 8; return a + b / 16 + c / 4; }',
			"f({ a: 3 }) + ' ' + f({ b: 1, c: 2 })"],
	]],
	['lengths in patterns', [
		['/** @param {string} s @param {number[]} a @param {Uint8Array} b @param {Map<string, Set<string>>} m */ export function f(s, a, b, m) { let n = 0, k = "", r = ""; const o = { n: 0 }; ({ length: n } = s); r += n / 2; ({ length: n } = a); r += n / 2; ({ length: n } = b); r += n / 2; ({ size: n } = m); r += n / 2; ' +
			'for ({ length: n } of ["ab", "cde"]) r += n / 2; for ([k, { size: n }] of m) r += k + n / 2; ({ length: o.n } = s); r += o.n / 2; for (const [k, { size }] of m) r += k + size / 2; const { byteLength, length: l } = b, { size } = m; return r + byteLength / 2 + l / 2 + size / 2; }',
			"f('abc', [1], new Uint8Array(3), new Map<string, Set<string>>([['a', new Set<string>(['b'])]]))"],
	]],
	['literals in generic calls', [
		[S + 'function f(s) { return [JSON.stringify([s.length]), JSON.stringify({ a: [s.length], b: { c: s.length } }), JSON.stringify([[s.length, 0.5]])].join(); }',
			"f('ab')"],
		[S + 'async function f(s) { const l = await Promise.resolve([s.length]); l.push(0.5); const m = new Map([["a", [s.length]]]); const k = m.get("a") ?? []; k.push(0.25); return l.join() + k.join(); }',
			"await f('ab')"],
	]],
	// A pattern leaves the elements that a short list does not have undefined.
	['patterns over short lists', [
		...['u8', 'i8', 'u16', 'i16', 'u32', 'i32', 'u64', 'i64', 'f32', 'f64'].map(kind => [
			`/** @param {number} [x] */ function half(x) { return x === undefined ? "none" : "" + x / 2; }\n/** @param {${kind}[]} a */ function g([x, y]) { return half(x) + half(y); }\n` +
				`/** @param {${kind}[]} a @param {Map<string, ${kind}[]>} m */ export function f(a, m) { let r = g(a); const [x, y] = a; r += x / 2 + (y === undefined ? "none" : "" + y / 2); ` +
				'r += `${y}` + (y ? "yes" : "no") + (y == null); for (const [k, [p, q]] of m) r += k + p / 2 + half(q); return r; }',
			`const m = new Map<string, ${kind}[]>([['a', [3]], ['b', [5, 7]]]); console.log(f([1], m) + f([2, 9], m));`]),
		...['Uint8', 'Int8', 'Uint16', 'Int16', 'Uint32', 'Int32', 'Float32', 'Float64'].map(kind => [
			`/** @param {${kind}Array} b */ export function f(b) { const [x, y] = b; return "" + x / 2 + (y === undefined ? "none" : "" + y / 2); }`,
			`f(new ${kind}Array([1])) + f(new ${kind}Array([1, 3]))`]),
		['/** @param {int[][]} a */ export function f(a) { let r = ""; for (const [x, y] of a) r += x / 2 + (y === undefined ? "none" : "" + y / 2); for (let [x, y] of a) { x /= 2; if (y !== undefined) y /= 2; r += x + "," + y; } return r + a.map(([x, y]) => y === undefined ? "none" : "" + y / 2).join(); }',
			'f([[1], [1, 3]])'],
		['/** @param {int[]} p */ export function f([a, b]) { a /= 2; if (b === undefined) b = 0.25; b /= 2; return a + "," + b; }',
			'f([1]) + f([1, 3])'],
		['/** @param {{ p: int[], q: int[][] }} o */ export function f({ p: [a, b], q: [[c, d]] }) { return [a, b, c, d].map(x => x === undefined).join() + a / 2 + c / 2; }',
			'f({ p: [1, 2], q: [[3, 4]] })'],
		[I + 'function f(a) { let x = 0.5, y = 0.5; [x, y] = a; let r = x / 2 + `${y}`; [x, y] = [y, x]; r += `${x} ${y}`; const [z, ...w] = a; return r + z / 2 + w.length + w.map(v => v / 2).join(); }',
			'f([1]) + f([1, 3])'],
		['/** @param {Set<int>} s */ export function f(s) { const [x, y] = s; return "" + x / 2 + (y === undefined ? "none" : "" + y / 2); }',
			'f(new Set<int>([1])) + f(new Set<int>([1, 3]))'],
	]],
	// A fraction, a NaN and a number outside the key type equal no key.
	['keys of machine collections', [
		['/** @param {Map<int, int>} m */ export function f(m) { return [1.5, NaN, 2, -0, 1e300, 2 ** 31, Infinity].map(k => m.has(k) + " " + m.get(k) + " " + m.delete(k)).join() + m.has(1.5) + m.get(-1) + m.size; }',
			'f(new Map<int, int>([[1, 10], [2, 20], [-1, 5], [0, 3]]))'],
		['/** @param {Set<int>} s */ export function f(s) { s.add(-0); s.add(3); const k = 4; s.add(k); s.add(k + 1); return [s.has(2.5), s.has(-0), s.has(k), s.has(k / 2), s.delete(1.5), s.delete(-0), s.size].join(); }',
			'f(new Set<int>([1, 2]))'],
		['/** @param {Set<u8>} a @param {Set<i64>} b @param {Set<u32>} c @param {Set<i8>} d @param {Map<u64, string>} e */ export function f(a, b, c, d, e) { return [a.has(256), a.has(255), a.has(-1), b.has(9007199254740992), b.has(9007199254740994), b.has(2 ** 63), b.has(-(2 ** 63)), c.has(4294967296), c.has(4294967295), c.has(0.1), d.has(-129), d.has(-128), d.has(128), d.has(300), e.has(-1), e.get(5), e.get(5.5), e.has(2 ** 64)].join(); }',
			"f(new Set<u8>([0, 255]), new Set<i64>([9007199254740992]), new Set<u32>([4294967295, 0]), new Set<i8>([-128, 0, 44]), new Map<u64, string>([[5, 'a'], [0, 'b']]))"],
		['/** @param {Map<int | string, int>} m @param {number | string} k */ export function f(m, k) { return [m.has(k), m.get(k), m.has("a"), m.get(1.5), m.delete(k), m.size].join(); }',
			"const l: (f64 | string)[] = [1, 1.5, 'a']; for (const k of l) console.log(f(new Map<int | string, int>([[1, 2], ['a', 3]]), k));"],
		['/** @param {Map<int | undefined, int>} m @param {number} [k] */ export function f(m, k) { return [m.has(k), m.get(k), m.get(undefined), m.has(0.5)].join(); }',
			'f(new Map<int | undefined, int>([[1, 2], [undefined, 3]]), 1) + f(new Map<int | undefined, int>([[1, 2], [undefined, 3]]))'],
		['/** @param {Set<int>} s @param {Map<int, int>} m */ export function f(s, m) { let n = 0; for (let i = 0; i < 5; i += 0.5) if (s.has(i)) n++; for (let i = 0; i < 5; i++) if (s.has(i)) n += 10; for (let i = 0; i < 3; i += 0.5) n += m.get(i) ?? 0.25; return n; }',
			'f(new Set<int>([1, 2]), new Map<int, int>([[1, 3], [2, 5]]))'],
	]],
	// A Map or a Set that JavaScript creates can store any number.
	['copies of machine collections', [
		['/** @param {Map<string, int>} m @param {Set<int>} s */ export function f(m, s) { const c = new Map(m), d = new Set(s); c.set("a", 0.5); d.add(0.5); return [c.get("a"), m.get("a"), [...d].join(), s.size].join(); }',
			"f(new Map<string, int>([['a', 1]]), new Set<int>([1]))"],
		['/** @param {Map<int, int>} m @param {int[]} l @param {Uint8Array} b */ export function f(m, l, b) { const a = new Map(m), c = new Map([...m]), d = new Set(m.keys()), e = new Set(m.values()), g = new Map(m.entries()), h = new Set(b), i = new Set(l), j = new Map(l.entries()), k = new Set(l.slice()); ' +
			'a.set(0.5, 2); c.set(1.5, 0.25); d.add(0.5); e.add(2.5); g.set(0.25, 0.75); h.add(0.5); i.add(0.5); j.set(0.5, 0.25); k.add(0.5); return [[...a].join(), [...c].join(), [...d].join(), [...e].join(), [...g].join(), [...h].join(), [...i].join(), [...j].join(), [...k].join()].join(" "); }',
			'f(new Map<int, int>([[1, 10]]), [3, 4], new Uint8Array([1, 7]))'],
		['/** @param {Map<string, int | undefined>} m @param {Set<int | string>} s */ export function f(m, s) { const c = new Map(m), d = new Set(s); c.set("z", 0.5); c.set("y", undefined); d.add(0.5); d.add("q"); return [...c].join() + [...d].join(); }',
			"f(new Map<string, int | undefined>([['a', 1], ['b', undefined]]), new Set<int | string>([1, 'x']))"],
		['/** @typedef {{ n: int }} P */\n/** @param {Map<int, P>} m @param {Map<int, int[]>} l @param {Map<int, Map<int, int>>} d */ export function f(m, l, d) { const a = new Map(m), b = new Map(l), c = new Map(d);\n/** @type {P} */\nconst p = { n: 3 }; a.set(0.5, p); a.set(1, p); b.set(0.5, [7]); return [a.get(0.5)?.n, m.get(1)?.n, a.size, b.size, (c.get(1)?.get(2) ?? 0) / 2].join(); }',
			'f(new Map<int, { n: int }>([[1, { n: 1 }]]), new Map<int, int[]>([[1, [1]]]), new Map<int, Map<int, int>>([[1, new Map<int, int>([[2, 3]])]]))'],
		['export class C {\n/** @param {Set<int>} s */\nconstructor(s) { this.s = new Set(s); this.m = new Map([[1, s.size]]); } add() { this.s.add(0.5); this.m.set(0.5, 0.25); return [...this.s].join() + [...this.m].join(); } }',
			'const c = new C(new Set<int>([1])); console.log(c.add());'],
		[I + 'function f(a) {\n/** @type {Set<int>} */\nconst s = new Set(a);\n/** @type {Set<number>} */\nconst d = new Set(a); d.add(0.5); return s.size + d.size; }',
			'f([1, 2])'],
	]],
	// The callback of an integer view gives a number that the view reduces
	// modulo its width. A fold and a joined list hold any number.
	['element maps, folds and joined lists', [
		...['Int8', 'Uint8', 'Int16', 'Uint16', 'Int32', 'Uint32', 'Uint8Clamped', 'Float32', 'Float64'].map(kind => [
			`export function f() { const b = new ${kind}Array([100, 7]); const g = (/** @type {number} */ x) => x * 3e7; ` +
				`return [b.map(x => x * 200), b.map(x => x - 101), b.map(x => ~x), b.map(x => x << 9), b.map(x => x / 8), b.map((x, i, all) => { x += 0.5; return -x * all.length; }), b.map(g), b.map(() => NaN), ` +
				`${kind}Array.of(300, -300, 70000.7, -1, 3e9, 2.5, NaN), ${kind}Array.from([300, -1.5])].map(v => v.join()).join(" "); }`,
			'f()']),
		['/** @param {number} n */ export function f(n) { return Uint8Array.of(n, n * 2, -n).join() + Int16Array.of(n * 300).join(); }',
			'f(200)'],
		[B + 'function f(b) { return b.map(x => x * 2).map(x => x + 200).filter(x => x > 10).reduce((a, x) => a + x); }',
			'f(new Uint8Array([200, 7]))'],
		[B + 'function f(b) { return b.map(/** @param {number} x @returns {number} */ x => x * 2.5).join(); }',
			'f(new Uint8Array([200, 7]))'],
		[I + 'function f(a) { const g = (/** @type {number} */ s, /** @type {number} */ x) => s + x / 2; return [a.reduce(g), a.slice(2).reduce(g), a.reduce((s, x) => s), a.reduce((s, x) => { s += x / 4; return s; }), a.reduce((s, x, i, all) => s + all[i] * i / 4)].join(); }',
			'f([1, 2, 3])'],
		[B + 'function f(b) { const g = (/** @type {number} */ s, /** @type {number} */ x) => s + x / 2; return [b.reduce(g), b.reduce((s, x) => s + x), b.reduce((s, x, i, all) => s * all.length + x * i), b.subarray(1).reduce(g) / 2, b.reduce((s, x) => s + x, 0.5)].join(); }',
			'f(new Uint8Array([200, 101]))'],
		['export function f() { return new Int16Array([30000, 30000]).reduce((a, x) => a + x) + " " + new Float32Array([0.5, 0.25]).reduce((a, x) => a + x / 3) + " " + new Uint32Array([4294967295, 4294967295]).reduce((a, x) => a + x); }',
			'f()'],
		['/** @param {u8[]} a @param {f32[]} b @param {string[]} c */ export function f(a, b, c) { return a.reduce((s, x) => s + x) + " " + b.reduce((s, x) => s + x / 3) + c.reduce((s, x) => s + x); }',
			"f([200, 100], [0.5, 0.25], ['a', 'b'])"],
		['/** @param {int[]} a @param {number[]} b @param {readonly int[]} c */ export function f(a, b, c) { return [a.concat([0.5]), a.concat(0.5), a.concat(a), a.concat(a, [2.5], 7.5), a.concat(), a.concat(b), b.concat(a), b.concat(a, 0.5), c.concat(a.length / 4), a.slice(1).concat(b, a.slice(0, 1)), [0.5].concat(a)].map(v => v.join()).join(" ") + a.concat(b).length / 4; }',
			'f([1, 2], [0.5], [7])'],
		[I + 'function f(a) { const b = a.concat(3); b[0] = 0.5; const c = a.concat(a); c.push(0.75); return [b, c].map(v => v.join()).join(" ") + a.join(); }',
			'f([1, 2])'],
		['/** @param {(int | undefined)[]} a @param {(int | string)[]} b */ export function f(a, b) { return a.concat(0.5, undefined).join() + [...a, 0.5].join() + b.slice(1).concat(0.25).join(); }',
			"f([1, undefined], [2, 3, 'x'])"],
	]],
	// A record that a script makes from a machine number holds a binary64 copy.
	['values beside new records and lists', [
		['/** @param {string} s @param {boolean} on */ export function f(s, on) { const size = { w: s.length }; const box = on ? size : { w: 0 }; return box.w / 2; }',
			"f('abc', true) + ' ' + f('abc', false)"],
		['/** @param {string} s @param {boolean} on */ export function f(s, on) { const size = { w: s.length }; const l = [size, { w: 0 }]; return l[on ? 0 : 1].w / 2; }',
			"f('abc', true) + ' ' + f('abc', false)"],
		['/** @param {string} s @param {boolean} on */ export function f(s, on) { const size = on ? { w: s.length } : undefined; const box = size ?? { w: 0 }; return box.w / 2; }',
			"f('abc', true) + ' ' + f('abc', false)"],
		['/** @param {string} s @param {boolean} on */ export function f(s, on) { const o = { size: { w: s.length }, l: [s.length] }; const box = on ? o.size : { w: 0 }; const q = on ? o.l : [0]; return (box.w + q[0]) / 4; }',
			"f('abc', true) + ' ' + f('abc', false)"],
		['/** @param {string} s @param {boolean} on */ export function f(s, on) { let size = { w: s.length }; if (!on) size = { w: 0 }; const box = size ?? { w: 1 }; box.w += 0.25; return box.w / 2; }',
			"f('abc', true) + ' ' + f('abc', false)"],
		['/** @param {string} s @param {boolean} on */ export function f(s, on) { const { size } = { size: { w: s.length } }; const [box] = [on ? size : { w: 0 }]; return box.w / 2; }',
			"f('abc', true) + ' ' + f('abc', false)"],
		['/** @param {string} s @param {boolean} on */ export function f(s, on) { const o = on ? { size: { w: s.length } } : {}; const { size = { w: 0 } } = o; return size.w / 2; }',
			"f('abc', true) + ' ' + f('abc', false)"],
		['/** @param {string} s @param {boolean} on */ export function f(s, on) { let r = 0; for (const size of [{ w: s.length }]) { const box = on ? size : { w: 0 }; r = box.w / 2; } return r; }',
			"f('abc', true) + ' ' + f('abc', false)"],
		['/** @param {string} s @param {boolean} on */ export function f(s, on) { const l = [s].map(x => ({ w: x.length })); const box = on ? l[0] : { w: 0 }; return box.w / 2; }',
			"f('abc', true) + ' ' + f('abc', false)"],
		['/** @param {string} s @param {boolean} on */ export function f(s, on) { const m = new Map([["k", { w: s.length }]]); const box = on ? m.get("k") : { w: 0 }; return (box?.w ?? 0) / 2; }',
			"f('abc', true) + ' ' + f('abc', false)"],
		['/** @param {string} s @param {boolean} on */ export function f(s, on) { const a = { v: s.length }, b = { v: 0.5 }; const l = [a, b]; return l[on ? 0 : 1].v / 2; }',
			"f('abc', true) + ' ' + f('abc', false)"],
		['/** @param {string} s @param {boolean} on */ function g(s, on) { const size = { w: s.length }; if (on) return size; return { w: 0 }; }\n/** @param {string} s @param {boolean} on */ export function f(s, on) { return g(s, on).w / 2; }',
			"f('abc', true) + ' ' + f('abc', false)"],
		['/** @param {string} s */ function g(s) { return { w: s.length }; }\n/** @param {string} s @param {boolean} on */ export function f(s, on) { const box = on ? g(s) : { w: 0 }; return box.w / 2; }',
			"f('abc', true) + ' ' + f('abc', false)"],
		['class A {\n/** @param {string} s */\nconstructor(s) { this.size = { w: s.length }; } }\n/** @param {string} s @param {boolean} on */ export function f(s, on) { const a = new A(s); const box = on ? a.size : { w: 0 }; return box.w / 2; }',
			"f('abc', true) + ' ' + f('abc', false)"],
		['/** @param {int[]} a @param {number} x @param {boolean} on */ export function f(a, x, on) { const l = on ? a.slice() : [x]; return l[0]; }',
			'f([4, 7], 0.7, true) + " " + f([4, 7], 0.7, false)'],
		['/** @param {int[]} a @param {number} x @param {boolean} on */ export function f(a, x, on) { const l = (on ? a.filter(e => e > 1) : undefined) ?? [x]; return l[0]; }',
			'f([4, 7], 0.7, true) + " " + f([4, 7], 0.7, false)'],
		['/** @param {int[]} a @param {number} x @param {boolean} on */ export function f(a, x, on) { const r = [{ a: a.length }]; const k = on ? r : [{ a: x }]; return k[0].a / 4; }',
			'f([4, 7], 0.7, true) + " " + f([4, 7], 0.7, false)'],
		['/** @param {int[]} a @param {number[]} d @param {boolean} on */ export function f(a, d, on) { const k = on ? [...a] : d; k.push(0.5); return k.join() + a.length; }',
			'f([4, 7], [0.7], true) + " " + f([4, 7], [0.7], false)'],
	]],
	// Every entry of the new container is a binary64 copy, whatever stores it.
	['collections from several sources', [
		['/** @param {Map<int, int>} m */ export function f(m) { const c = new Map([...m, [3, 4]]), d = new Map([...m.entries(), [0.5, 0.75]]); d.set(1.5, 0.25); return [...c].join() + " " + [...d].join() + " " + (d.get(1) ?? 0) / 2; }',
			'f(new Map<int, int>([[1, 5]]))'],
		['/** @param {Map<int, u8>} m @param {Map<u8, f32>} n @param {[int, int]} p */ export function f(m, n, p) { const c = new Map([...m, ...n, [0.5, 0.75], p]); return [...c].join() + " " + (c.get(1) ?? 0) / 2; }',
			'f(new Map<int, u8>([[1, 5]]), new Map<u8, f32>([[2, 0.75], [1, 7]]), [9, 3])'],
		['/** @param {Map<string, int>} m @param {Set<int>} s */ export function f(m, s) { const c = new Map([...m, ["b", 0.5]]), d = new Set([...s, 0.5]); return [...c].join() + [...d].map(x => x / 2).join(); }',
			"f(new Map<string, int>([['a', 5]]), new Set<int>([5]))"],
		[B + 'function f(b) { const s = new Set([b.length]), t = new Set([[0.5, b.length].length, [b.length, 1][0]]), m = new Map([[1, [0.5, b.length, 3].length]]); let n = s.size; for (const x of t) n += x / 4; for (const [, x] of m) n += x / 8; return n; }',
			'f(new Uint8Array(3))'],
		// The lists and records in the entries keep the type of their source.
		['/** @param {Map<int, int[]>} m @param {int[]} p */ export function f(m, p) { const c = new Map([...m, [0.5, [3]], [7, p]]), d = new Map([...m.entries(), [8, [m.size]]]); let s = ""; for (const v of c.values()) s += v[0] / 2 + " "; d.forEach((v, k) => { s += k / 2 + v[0] / 4 + " "; }); return s + [...c].map(([k, v]) => k + v[0] / 2).join(); }',
			'f(new Map<int, int[]>([[5, [1, 2]]]), [9])'],
		['/** @param {Map<string, int[]>} m @param {int[]} p */ export function f(m, p) { const c = new Map([...m, ["b", [3]]]), d = new Map([["a", p], ["b", [5]]]); let s = ""; for (const l of [...c.values(), ...d.values()]) s += l[0] / 2 + " "; return s; }',
			"f(new Map<string, int[]>([['a', [1, 2]]]), [7])"],
		['/** @param {Map<int, { a: { n: int[] } }>} m @param {int[]} p */ export function f(m, p) { const c = new Map([...m, [7, { a: { n: [2] } }], [0.5, { a: { n: p } }]]); let s = ""; for (const v of c.values()) s += v.a.n[0] / 2 + " "; return s; }',
			'f(new Map<int, { a: { n: int[] } }>([[5, { a: { n: [5] } }]]), [6])'],
		['/** @param {Set<int[]>} r @param {Set<{ x: u8 }>} o */ export function f(r, o) { const c = new Set([...r, [3]]), d = new Set([...o, { x: 7 }]), e = new Set([/** @type {int[]} */ ([5])]); let s = ""; for (const l of [...c, ...e]) s += l[0] / 2 + " "; for (const l of d) s += l.x / 2 + " "; return s + d.size; }',
			'f(new Set<int[]>([[1, 2]]), new Set<{ x: u8 }>([{ x: 5 }]))'],
	]],
];

function program(rows) {
	const files = {}, imports = [], bodies = [];
	for (const [i, [library, use]] of rows.entries()) {
		const names = [...library.matchAll(/export (?:async )?(?:function\*?|class|const|let) (\w+)/g)].map(match => match[1]);
		const main = use.replace(/\b[a-zA-Z]\b(?!')/g, name => names.includes(name) ? name + i : name);
		files[`m${i}.js`] = library;
		imports.push(`import { ${names.map(name => `${name} as ${name}${i}`).join(', ')} } from './m${i}.js';`);
		bodies.push(`async function run${i}(): Promise<void> { ${main.endsWith(';') ? main : `console.log('${i} ' + ${main});`} }`);
	}
	const calls = rows.map((_, i) => `await run${i}();`).join(' ');
	return { source: `${imports.join('\n')}\n${bodies.join('\n')}\nasync function run(): Promise<void> { ${calls} }\nrun().catch((error: Error) => console.log(error.message));`, files };
}

async function inNode(t, { source, files }) {
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'numeric-scripts-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	await writeFile(join(dir, 'package.json'), '{ "type": "module" }');
	for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text);
	await writeFile(join(dir, 'main.js'), ts.transpile(source, { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext }));
	return execFileSync(process.execPath, [join(dir, 'main.js')], { encoding: 'utf8' }).trimEnd().split('\n');
}

for (const [name, rows] of modules) test(`JavaScript ${name} give the results of Node`, async t => {
	const app = program(rows);
	return compareTyped(t, app, await inNode(t, app), () => {});
});

// A counter that its test bounds by a length is an i32 in the program. Every other read
// of it is a JavaScript number, whatever the body of the loop does.
const loops = [
	'let t = 0; for (let i = 0, n = a.length; i < n; i++) { t += a[i] + n / 2; } add(t);',
	'const n = b.length; for (let i = 0; i < n; ++i) add(b[i] / n + i / 4);',
	'for (let i = 0; i < a.length && a[i] < 2; i++) add(i / 2);',
	'for (let i = 0; i < a.length || i < 6; i++) add(i / 2);',
	'for (let i = 0, j = a.length - 1; i < a.length; i++, j--) add(a[i] * 10 + a[j] + j / 2);',
	'for (let i = 0, j = a.length - 1; i < j; i++, j--) add(a[i] * 10 + a[j] + j / 2);',
	'for (let i = a.length - 1; i >= 0; i--) add(a[i] + i / 2);',
	'const e = new Uint8Array(0); for (let i = e.length - 5; i >= 0; i--) add(i); for (let i = 9; i >= 4; i--) add(i / 2);',
	'for (let i = 0; i < a.length; i++) { if (i === 1) i += 0.5; add(i); }',
	'for (let i = 0; i < a.length; i++) { if (i === 1) continue; add(i / 2); }',
	'\n/** @type {(() => number)[]} */ const fs = []; for (let i = 0; i < a.length; i++) fs.push(() => i / 2); for (const g of fs) add(g());',
	'for (let i = 0; i < a.length; i++) { const g = () => { i += 0.25; }; g(); add(i); }',
	'for (let i = 0; i < a.length; i++) for (let j = 0; j < b.length; j++) add(a[i] * b[j] + i / (j + 1));',
	'for (let i = 0; i < a.length; i++) for (let j = i; j < b.length; j++) add(i / 2 + j / 2);',
	'for (let i = 0; i < a.length - 1; i++) add(a[i + 1] - a[i]); for (let i = 1; i < a.length; i++) add(a[i] - a[i - 1]);',
	'for (let i = 0; i < b.length; i++) b[i] = i * 100.7; for (const x of b) add(x);',
	'for (let i = 0; i < a.length; i++) a[i] = i; for (const x of a) add(x / 2); a[0] = 0.5; add(a[0]);',
	'for (let i = 0; i < b.length; i++) b[i] += i / 2; for (let i = 0; i < b.length; i++) b[i]++; for (const x of b) add(x);',
	'for (let i = 0; i < s.length; i++) add(s.charCodeAt(i) / 2 + (s[i] === "b" ? 0.5 : 0));',
	'let r = ""; for (let i = 0; i < s.length; i++) r += s[i] + i + `${i / 2}`; add(r.length / 2);',
	'for (let i = 0; i < a.length; i++) { if (a.length < 8) a.push(i / 2); add(a[i]); }',
	'const o = { 0: "x", 1: "y" }; for (let i = 0; i < 2; i++) add(i in o ? i / 2 : -1);',
	'const m = new Map([[0, 0.5], [1, 7]]); for (let i = 0; i < m.size; i++) add((m.get(i) ?? 0) / 2);',
	'const m = new Set([0, 0.5, 2]); for (let i = 0; i < a.length; i++) add(m.has(i) ? i / 2 : m.has(i / 2) ? -1 : -2);',
	'const half = (/** @type {number} */ x) => { x /= 2; return x; }; for (let i = 0; i < a.length; i++) add(half(i));',
	'for (let i = 0; i < a.length; i++) { let j = i; j += 0.5; add(j); const { k } = { k: i }; add(k / 2); const [l] = [i]; add(l / 4); }',
	'for (let i = 0; i < b.length; i++) add((i << 30) + (i >>> 1) + (~i) + (i & 1) + -i / 2 + (i ** 2) + i % 2);',
	'for (let i = 0; i < a.length; i++) { add(1 / (i * -1)); add(1 / -i); }',
	'for (let i = 0; i < a.length; i++) { if (i) add(i / 2); add(i ? 1 : 0); add(i || 0.5); add(i && 0.25); }',
	'for (let i = 0; i < a.length; i++) { if (i < a[i] / 2) add(i); if (i === a.length - 1) add(-1); if (i == 1.0) add(-2); if (a[i] > i) add(-3); }',
	'for (let i = 0; i < a.length; i++) switch (i) { case 0: add(0.5); break; case a.length - 1: add(9); break; default: add(i / 2); }',
	'for (let i = 0; i < s.length; i++) add(s.slice(i, i + 2).length / 2 + b.subarray(i).length / 2 + s.indexOf("c", i) / 2);',
	'for (let i = 0; i < a.length; i++) add(Math.max(i, 1.5) + Math.sqrt(i) + Math.floor(i / 2) + Math.min(i, 1) / 2);',
	'for (let i = 0; i < a.length; i++) { const n = b.length; for (let j = 0; j < n; j++) add(b[j] / 2); }',
	'const n = a.length; let m = n; m /= 2; add(m); for (let i = 0; i < n; i++) { add(n / 2); add((n - i) / 2); }',
	'let n = a.length; for (let i = 0; i < n; i++) { n -= 0.5; add(i / 2 + n); }',
	'const n = a.length; for (let i = 0; i < n; i++) add(i < n / 2 ? i / 2 : (n > 2 ? n : 0.5) / 4);',
	'const i32 = 0.5; for (let i = 0; i < a.length; i++) add(i / 2 + i32);',
	'outer: for (let i = 0; i < a.length; i++) { for (let j = 0; j < b.length; j++) { if (j > i) continue outer; if (i === 2) break outer; add(i / 2 + j / 2); } }',
	'const l = [...a, ...b]; for (let i = 0; i < l.length; i++) l[i] /= 2; for (let i = 0; i < l.length; i++) add(l[i]);',
	'for (let i = 0; i < b.length; i++) add((b.at(i + 2) ?? 0.5) / 2);',
	'for (let i = 0; i < 1; i++) add(JSON.stringify({ i, n: [i, a.length] })?.length ?? 0); for (let i = 0; i < a.length; i++) add(JSON.stringify({ i, n: [i, 0.5] })?.length ?? 0);',
	'const c = new Float32Array(a.length); for (let i = 0; i < c.length; i++) c[i] = i / 3; for (let i = 0; i < c.length; i++) add(c[i] * 2);',
	'const d = new DataView(new ArrayBuffer(8)); for (let i = 0; i < d.byteLength; i++) d.setUint8(i, i * 40.5); add(d.getUint16(1) / 2); add(d.byteLength / 3);',
];

test('a JavaScript module can be read from a file', async t => {
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'script-file-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const script = `${S}function f(s) { return s.length + 1; }
${X}function g(x) { switch (x) { case 1: return 'one'; case NaN: return 'none'; default: return String(x / 2); } }`;
	const source = "import { f, g } from './one.js';\nconsole.log(f('abc'), g(1), g(5));";
	await writeFile(join(dir, 'one.js'), script);
	const main = join(dir, 'main.ts');
	assert.deepEqual(compileSource(source, { fileName: main }), compileSource(source, { fileName: main, files: { [join(dir, 'one.js')]: script } }));
});

test('a JavaScript default does not lose a fraction or the written value', () => {
	const rejects = ([source, value], message) => assert.throws(() => compileSource(`import { f } from './lib.js'; console.log(String(f(${value})));`,
		{ fileName: 'main.ts', files: { 'lib.js': source } }), message);
	for (const row of [
		['/** @param {int} n */ export function f(n, g = () => n) { n += 0.5; return g(); }', '1'],
		['/** @param {int} n */ export function f(n, m = n++) { n += 0.5; return n + m; }', '1'],
		['/** @param {{ a: int, g?: () => number }} o */ export function f({ a, g = () => a }) { a /= 2; return a + g(); }', '{ a: 3 }'],
	]) rejects(row, /A default value captures or assigns [an], which this code also assigns/);
	for (const row of [
		['/** @param {int} [n] */ export function f(n = 0.5) { return n / 2; }', ''],
		['/** @param {{ b?: int }} o */ export function f({ b = 0.5 }) { return b / 2; }', '{}'],
		['/** @param {{ a: u32, b?: int }} o */ export function f({ a, b = a }) { return a + b; }', '{ a: 3 }'],
	]) rejects(row, /This default can have a value that i32 cannot store/);
});

test('a JavaScript literal beside a declared container holds only numbers of its type', () => {
	const lib = body => ({ fileName: 'main.ts', files: { 'lib.js': '/** @param {{ a: int, b?: { a: int } }} o @param {number} x */\nexport function f(o, x) { ' + body + ' }' } });
	const main = "import { f } from './lib.js'; console.log(String(f({ a: 1 }, 0.5)));";
	for (const body of ['const b = o.b ?? { a: 0.5 }; return b.a;', 'const b = o.b ?? { a: x }; return b.a;', 'const l = [o, { a: o.a / 2 }]; return l[1].a;',
		'let a = o.a; a /= 2; const { b = { a } } = o; return b.a;', 'const b = o.b ?? { a: 5000000000 }; return b.a;'])
		assert.throws(() => compileSource(main, lib(body)), /The value beside this literal stores i32, which cannot hold every number/, body);
	compileSource(main, lib('const b = o.b ??\n/** @type {{ a: int }} */ ({ a: x }); return b.a;'));
	// A missing value is not a number that the slot has to hold.
	compileSource("import { f } from './lib.js'; console.log(String(f({})));", { fileName: 'main.ts', files: {
		'lib.js': '/** @param {{ b?: { c?: int | null } }} o */ export function f(o) { const b = o.b ?? { c: undefined }, d = o.b ?? { c: null }; return b.c === d.c; }' } });
});

test('a script cannot read two declared containers of different types as one', () => {
	for (const body of [
		'const l = on ? a : d; return l[0] / 2;',
		'const l = (on ? undefined : d) ?? a; return l[0] / 2;',
		'const l = [a, d]; return l[on ? 0 : 1][0] / 2;',
		'const g = () => { if (on) return a; return d; }; return g()[0] / 2;',
		'const o = { x: a }; const { x = d } = on ? {} : o; return x[0] / 2;',
	]) assert.throws(() => compileSource("import { f } from './lib.js'; console.log(String(f([1], [0.5], true)));", { fileName: 'main.ts', files: {
		'lib.js': '/** @param {int[]} a @param {number[]} d @param {boolean} on */ export function f(a, d, on) { ' + body + ' }' } }), /The alternatives store different numeric types/, body);
});

test('a script cannot copy two declared containers of different types into one collection', () => {
	const collections = '/** @param {Map<int, int[]>} m @param {Map<int, f32[]>} n @param {Map<int, Set<int>>} s @param {number[]} d @param {boolean} on */';
	for (const [body, message = /The alternatives store different numeric types/] of [
		['const c = new Map([...m, ...n]); return (c.get(7) ?? d)[0] / 2;'],
		['const c = new Map([...m, [7, d]]); return (c.get(7) ?? d)[0] / 2;'],
		['const c = new Map([...m, [7, [on ? m.get(5) ?? [] : d]]]); return c.size;', /./],
		['const c = new Map([...s, [7, new Set([3])]]); return c.size;'],
		['const c = new Map([...m, [7, [0.5]]]); return c.size;', /The value beside this literal stores i32, which cannot hold every number/],
	]) assert.throws(() => compileSource("import { f } from './lib.js'; console.log(String(f(new Map<int, int[]>([[5, [1]]]), new Map<int, f32[]>([[7, [0.5]]]), new Map<int, Set<int>>(), [0.5], true)));",
		{ fileName: 'main.ts', files: { 'lib.js': collections + ' export function f(m, n, s, d, on) { ' + body + ' }' } }), message, body);
});

test('a JavaScript constructor creates its fields in one order', () => {
	assert.throws(() => compileSource("import { C } from './lib.js'; console.log(String(new C(true).a));", { fileName: 'main.ts', files: {
		'lib.js': 'export class C { constructor(/** @type {boolean} */ x) { if (x) { this.a = 1; this.b = 2; } else { this.b = 3; this.a = 4; } } }' } }),
	/Both branches must create the fields in the same order/);
});

test('a JavaScript copy of an inferred TypeScript collection can store a fraction', t => compareTyped(t, {
	source: "import { f } from './copy.js'; console.log(f());",
	files: {
		'data.ts': 'export const list = [1, 2], map = new Map([[1, 2]]), set = new Set([1, 2]);',
		'copy.js': 'import { list, map, set } from "./data.js"; export function f() { const a = new Set(list), b = new Map(map), c = new Set(set); a.add(0.5); b.set(0.5, 0.25); c.add(0.5); return [[...a].join(), [...b].join(), [...c].join()].join(" "); }',
	},
}, ['1,2,0.5 1,2,0.5,0.25 1,2,0.5'], () => {}));

// Each literal of the chain gets its type from the one before it, so planning
// needs a round for every link. The other function must not lose its fraction.
test('a long chain of JavaScript literals leaves every number of the module planned', async t => {
	const links = Array.from({ length: 24 }, (_, i) => `const a${i + 1} = on ? a${i} : { x: ${i} };`).join(' ');
	const app = program([[`/** @param {{ x: int }} o @param {boolean} on */ export function f(o, on) { const a0 = o; ${links} return a24.x / 2; }
/** @param {string} s */ export function g(s) { let n = s.length; if (n) n = 0.5; const l = [s.length]; l.push(0.25); return n + l[1]; }`,
	"f({ x: 5 }, true) + ' ' + f({ x: 5 }, false) + ' ' + g('abc')"]]);
	return compareTyped(t, app, await inNode(t, app), () => {});
});

const integral = 'primitive integer conversion requires a finite integral value';
for (const [name, type, value, use, trap] of [
	['set', 'Set<int>', 'new Set<int>([1])', 's.add(2.5)', integral],
	['small set', 'Set<u8>', 'new Set<u8>([1])', 's.add(256)', 'primitive integer conversion is out of range'],
	['map', 'Map<int, int>', 'new Map<int, int>([[1, 1]])', 's.set(NaN, 1)', integral],
])
	test(`a JavaScript key that the ${name} cannot hold stops the program`, t => compareTyped(t, {
		source: `import { f } from './add.js'; console.log(f(${value}, true)); console.log(f(${value}, false));`,
		files: { 'add.js': `/** @param {${type}} s @param {boolean} fits */ export function f(s, fits) { if (!fits) ${use}; return "" + s.size; }` },
	}, ['1'], () => {}, trap));

test('JavaScript counted loops give the results of Node', async t => {
	const app = program(loops.map(body => ['/** @param {number[]} a @param {Uint8Array} b @param {string} s */ export function f(a, b, s) {\n/** @type {number[]} */ const out = []; const add = (/** @type {number} */ x) => { out.push(x); }; ' +
		body + ' return out.map(x => "" + x).join(" "); }', "f([1, 2.5, 7, 0.5], new Uint8Array([9, 250, 3]), 'abcd')"]));
	return compareTyped(t, app, await inNode(t, app), () => {});
});

test('a new name for a JavaScript variable never hides a variable of the module', t => compareTyped(t, {
	source: "import { add, first, sum } from './lib.js'; console.log(add(3), first([3, 4]), sum([1, 2]));",
	files: { 'lib.js': `const n$0 = 100, n$1 = 1000, \\u006e$2 = 10000;
		/** @param {int} n */ export function add(n) { n += 0.5; return n + n$0 + n$1 + n$2; }
		/** @param {int[]} list */ export function first([n, m]) { n += 0.5; m += 0.5; return n + m + n$3; }
		/** @param {int[]} list */ export function sum(list) { let t = 0; for (let n of list) { n += 0.5; t += n + n$4; } return t; }
		const n$3 = 20, n$4 = 40;` },
}, ['11103.5 28 84'], () => {}));

test('a new name for a JavaScript variable is new in every module of the program', t => compareTyped(t, {
	source: "import { n, up, down } from './all.js'; import { bump, k, k$0 } from './two.js'; console.log(n, up(), down()); console.log(k, k$0, bump(), k, k$0);",
	files: {
		'a.js': '/** @type {{ n: int }} */ const o = { n: 4 }; export let { n } = o; export function up() { n += 0.5; return n; }',
		'c.js': '/** @type {{ n: int }} */ const o = { n: 7 }; export let { n } = o; export function down() { n -= 0.5; return n; }',
		'all.js': "export * from './a.js'; export * from './c.js'; export const n = 1;",
		'd.js': '/** @type {{ k: int }} */ const o = { k: 4 }; export let { k } = o; export function bump() { k += 0.5; return k; }',
		'e.js': 'export const k$0 = 5;', 'two.js': "export * from './d.js'; export * from './e.js';",
	},
}, ['1 4.5 6.5', '4 5 4.5 4.5 5'], () => {}));

test('a JavaScript loop over bytes reads them with a native index', t => compareTyped(t, {
	source: "import { f } from './sum.js'; console.log(String(f(new Uint8Array([9, 250, 3]))));",
	files: { 'sum.js': '/** @param {Uint8Array} b */ export function f(b) { let t = 0; for (let i = 0, n = b.length; i < n; i++) t = (t + b[i]) | 0; return t; }' },
}, ['262'], ir => {
	const body = nativeFunctions(ir).get(1);
	assert.match(body, /^strip_\d+:/m);
	assert.doesNotMatch(body, /fcmp o?[lg][te] double/);
}));

test('a JavaScript function that returns constants delivers a number', t => compareTyped(t, {
	source: `import { all, each, flags, Bits, later, pick } from './lib.js'; const l: f64[] = [5, 20], f = flags(l); f.push(0.5); console.log(all(), each()); console.log(f.join(), pick(20) / 2, new Bits().half(), new Bits().first.join()); console.log((await later(l)).map(x => x / 2).join());`,
	files: { 'lib.js': `
		/** @param {number[]} l */ export const flags = l => l.map(x => x > 10 ? 1 : 0);
		/** @param {number[]} l */ export const signs = l => l.map(x => x > 10 ? 1 : x > 5 ? -1 : 0);
		/** @param {number} x */ export function pick(x) { return x > 10 ? 1 : 2; }
		export class Bits { constructor() { this.bits = [5, 20].map(x => x > 10 ? 1 : 0); } get first() { return this.bits.map(x => x + 0.5); } half() { return this.bits.map(x => x / 2).join(); } }
		/** @param {number[]} l */ export const later = async l => l.map(x => x > 10 ? 1 : 0);
		export const all = () => [flags([5, 20]).map(x => x / 2).join(), signs([5, 8, 20]).map(x => x / 2).join(), flags([5, 20]).reduce((a, x) => a + x, 0) / 2, flags([5, 20]).find(x => x === 1), [...flags([20]), 0.5].join(), pick(20) / 2].join(' ');
		export const each = () => { let n = 0; for (const x of flags([5, 20])) n += x / 2; flags([20]).forEach(x => { n += x / 4; }); return n; };
	` },
}, ['0,0.5 0,-0.5,0.5 0.5 1 1,0.5 0.5 0.75', '0,1,0.5 0.5 0,0.5 0.5,1.5', '0,0.5'], () => {}));

test('constants in a JSDoc type keep the storage that JavaScript gives them', t => compareTyped(t, {
	source: `import { all, make, half, list } from './lib.js'; console.log(all(), make(true).v / 2, make(true).l[0]! / 2, half({ v: 5 }), list()[0]! / 2);`,
	files: { 'lib.js': `
		/** @param {boolean} b @returns {{ v: 0.5 | 5, l: (0.5 | 5)[] }} */ export const make = b => ({ v: b ? 5 : 0.5, l: [5] });
		/** @param {{ v: 0.5 | 5 }} r */ export const half = r => r.v / 2;
		/** @returns {(0.5 | 5)[]} */ export const list = () => [5, 0.5];
		/** @param {(0.5 | 5)[]} l */ export const halves = l => l.map(x => x / 2).join();
		/** @typedef {{ kind: 1, a: number } | { kind: 2, b: string }} Item */
		/** @param {Item} e */ export const show = e => e.kind === 1 ? 'n' + e.a : e.b;
		export const all = () => [make(true).v / 2, make(false).l[0] / 2, half({ v: 5 }), halves(list()), show({ kind: 1, a: 0.5 }) + show({ kind: 2, b: 'x' })].join(' ');
	` },
}, ['2.5 2.5 2.5 2.5,0.25 n0.5x 2.5 2.5 2.5 2.5'], () => {}));
