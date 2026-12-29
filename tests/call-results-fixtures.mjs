// SilicTS programs with variables that take the result of a call. Project license not selected.
const loop = (start, body) => `{ let r: ${start}; for (let i: i32 = 0; i < n; i++) { ${body} } return r; }`;
// The caller never takes over the body of a long function.
const long = Array.from({ length: 30 }, (_, i) => `if (v === ${7001 + i}) return ${i};`).join(' ');

/** Each entry has a title, a program and how many copies and checks of a value without a type stand in the loops of `run`. */
export const callResults = [
	['the argument of the call is the variable', `function clamp(v: i32, low: i32, high: i32): i32 { return v < low ? low : v > high ? high : v; }
		function run(n: i32): i32 ${loop('i32 = 0', 'r = r ^ i; r = clamp(r, 0, 5000);')}
		console.log(run(100), run(0));`, 0],
	['a function with statements', `function clamp(v: i32): i32 { ${long} if (v > 5000) return 5000; return v; }
		function run(n: i32): i32 ${loop('i32 = 0', 'r = r * 3 + i; r = clamp(r);')}
		console.log(run(100), clamp(6000));`, 0],
	['a function that passes the value on', `function least(a: i32, b: i32): i32 { return a < b ? a : b; }
		function most(a: i32, b: i32): i32 { return a > b ? a : b; }
		function clamp(v: i32, low: i32, high: i32): i32 { return least(most(v, low), high); }
		function outer(v: i32): i32 { return clamp(v, 1, 700); }
		function run(n: i32): i32 ${loop('i32 = 0', 'r = r ^ i; r = outer(r);')}
		console.log(run(1000));`, 0],
	['two variables that feed each other', `function least(a: i32, b: i32): i32 { return a < b ? a : b; }
		function most(a: i32, b: i32): i32 { return a > b ? a : b; }
		function run(n: i32): i32 ${loop('i32 = 0, q: i32 = 9', 'r = least(r + 1 > i ? q : r, q); q = most(q, r); r = r + 1; q = q ^ 3;').replace('return r', 'return r * 100 + q')}
		console.log(run(30));`, 0],
	['a call on one side of a condition', `function up(v: i32): i32 { ${long} if (v > 5000) return 5000; return v > 50 ? 0 : v; }
		function run(n: i32, w: boolean): i32 ${loop('i32 = 0', 'r = w ? up(r) : r + 1; r = r + (i & 1 ? up(r) : 2) & 255;')}
		console.log(run(30, true), run(30, false));`, 0],
	['a function that calls itself', `function gcd(a: i32, b: i32): i32 { return b === 0 ? a : gcd(b, a % b); }
		function run(n: i32): i32 ${loop('i32 = 0', 'r = r + gcd(i, 12); r = gcd(r, 1000);')}
		console.log(run(30));`, 0],
	['an f32', `function least(v: f32, k: f32): f32 { return v > k ? k : v; }
		function run(n: i32): f32 ${loop('f32 = 0', 'r = r + 1.25; r = least(r, 10);')}
		console.log(run(3), run(30));`, 0],
	['a boolean', `function flip(v: boolean, k: i32): boolean { return k % 3 === 0 ? !v : v; }
		function keep(v: boolean, k: i32): boolean { return k % 3 === 0 ? true : v; }
		function run(n: i32): boolean ${loop('boolean = false', 'r = keep(r, i); r = flip(r, i); if (r) r = !r;')}
		console.log(run(3), run(30));`, 0],
	['a handler around the call', `function clamp(v: i32): i32 { ${long} if (v > 5000) return 5000; if (v % 13 === 5) throw new Error('five'); return v; }
		function run(n: i32): i32 ${loop('i32 = 0', "try { r = r + i * i; r = clamp(r); } catch (e) { r = 7; }")}
		console.log(run(30), run(50), clamp(1));`, 0],
	['a method', `class Clamp { seen: i32 = 0; clamp(v: i32): i32 { this.seen++; ${long} if (v > 5000) return 5000; return v; } }
		const each = new Clamp();
		function run(n: i32): i32 ${loop('i32 = 0', 'r = r * 3 ^ i; r = each.clamp(r);')}
		console.log(run(50), each.clamp(3), each.seen);`, 0],
	['an async function', `async function up(v: i32): Promise<i32> { ${long} if (v > 5000) return 5000; return v > 50 ? 0 : v; }
		async function run(n: i32): Promise<i32> ${loop('i32 = 0', 'r = r + i; r = await up(r);')}
		console.log(await run(30), await up(1));`, 0],
	['an async function that waits', `async function up(v: i32): Promise<i32> { await Promise.resolve(); ${long} if (v > 5000) return 5000; return v > 50 ? 0 : v; }
		async function run(n: i32): Promise<i32> ${loop('i32 = 0', 'r = r + i; r = await up(r);')}
		console.log(await run(30), await up(1));`, 0],
	['a variable that functions share', `let level: i32 = 0, calls: i32 = 0;
		function clamp(v: i32, high: i32): i32 { calls++; ${long} return v > high ? high : v; }
		function step(k: i32): void { ${long.replaceAll('v ===', 'k ===').replace(/return \d+/g, 'return')} level = level + k; level = clamp(level, 100); }
		function run(n: i32): i32 { let all: i32 = 0; for (let i: i32 = 0; i < n; i++) { step(i); level = level ^ i; level = clamp(level, 90); all = all + level & 1023; } return all; }
		console.log(run(50), level, calls);`, 0],
	['a variable of a function around it', `function least(v: f64, k: f64): f64 { return v > k ? k : v; }
		function run(n: i32): string {
			let heat: f64 = 0.5; const add = (v: f64): void => { heat = heat * 0.75 + v; heat = least(heat, 40); };
			for (let i: i32 = 0; i < n; i++) { add(i); heat = least(heat + 0.25, 30); if (heat > 20) heat = heat - 15; }
			const later = [add]; later[0](3); return String(heat);
		}
		console.log(run(3), run(40));`, 0],
	// These results have more than one type, or nobody knows it here.
	['a result that can be null', `function step(v: i32 | null, k: i32): i32 | null { ${long.replaceAll('v ===', 'k ===')} return k > 5 ? null : v; }
		function run(n: i32): i32 | null ${loop('i32 | null = 0', 'r = step(r, i); if (i === 3) r = 4;')}
		console.log(run(3), run(5), run(10), step(1, 2));`, 1],
	['a value that is not there yet', `let late: i32;
		const get = (v: i32): i32 => { ${long} return v > 3 ? late : v; };
		function run(n: i32): i32 ${loop('i32 = 0', 'r = r + 1; r = get(r);')}
		console.log(run(3), run(4)); late = 9; console.log(run(5));`, 2],
	['a shared variable without a value yet', `let level: i32;
		function clamp(v: i32, high: i32): i32 { ${long} return v > high ? high : v; }
		function show(): void { console.log(level); }
		function run(n: i32): i32 { let all: i32 = 0; for (let i: i32 = 0; i < n; i++) { level = clamp(level, 100); all = all + level & 1023; level = all; } return all; }
		show(); level = 7; console.log(run(9)); show();`, 1],
	['a shared variable that can be null', `let level: i32 | null = 0;
		function step(v: i32 | null, k: i32): i32 | null { ${long.replaceAll('v ===', 'k ===')} return k === 3 ? null : v; }
		function run(n: i32): i32 { let all: i32 = 0; for (let i: i32 = 0; i < n; i++) { level = step(level, i); all = all + (level ?? 50); if (level === null) level = i; } return all; }
		console.log(run(9), level);`, 1],
	['another number type', `let calls: i32 = 40;
		function half(v: i32): f64 { ${long} return v > 50 ? 0.5 : v; }
		function run(n: i32): f64 ${loop('f64 = 0', 'r = r + i; r = half(calls++);')}
		console.log(run(30), half(3));`, 0],
	['a function for every type', `function pick<T>(v: T, k: i32, o: T): T { ${long.replace(/v (===[^)]*)\) return \d+/g, 'k $1) return o')} return k & 1 ? v : o; }
		function run(n: i32): i32 { let r: i32 = 0, s = 'a'; for (let i: i32 = 0; i < n; i++) { r = r + i; r = pick(r, i, r); s = pick(s, i, 'bcd'); } return r + s.length; }
		console.log(run(30), pick('x', 1, 'y'));`, 2],
	['a function that nobody knows here', `function run(n: i32, f: (v: i32) => i32): i32 ${loop('i32 = 0', 'r = r + i; r = f(r);')}
		console.log(run(30, v => v > 50 ? 0 : v), run(30, v => v & 15));`, 2],
	['a function that calls an unknown one', `function step(v: i32, f: (v: i32) => i32): i32 { ${long} if (v > 5000) return 5000; return v & 1 ? f(v) : v; }
		function run(n: i32, f: (v: i32) => i32): i32 ${loop('i32 = 0', 'r = r + i; r = step(r, f);')}
		console.log(run(30, v => v > 50 ? 0 : v), run(30, v => v & 15), step(3, v => v));`, 2],
];
