// SilicTS programs with fields that a loop can load in advance. Project license not selected.
const ring = `class Ring { readonly data = new Int32Array(8); at: i32 = 0; put(v: i32): i32 { this.data[this.at & 7] = v; this.at++; return this.at; } }`;
const box = 'class Box { data = new Int32Array(2); } const box = new Box(), next = new Int32Array(2); box.data[0] = 1; box.data[1] = 2; next[0] = 7; next[1] = 8;';
const sum = body => `{ let all: i32 = 0; for (let i: i32 = 0; i < n; i++) { ${body} } return all; }`;

/** Each entry has a title, a program and how many loads of a reference field stay in the loops of `run`. */
export const loopFields = [
	['a function with more registers than an instruction can name', `${ring}
		const ring = new Ring();
		function run(n: i32): i32 {
			let all: i32 = 0;
			${Array.from({ length: 40 }, (_, i) => `{ const a = all + ${i}, b = a * 3 & 255, c = b ^ a; all = all + (a < b ? c : a - b) & 4095; }`).join('\n')}
			for (let i: i32 = 0; i < n; i++) { ring.data[i & 7] = all + i; all = all + ring.data[i * 3 & 7] & 4095; }
			return all;
		}
		console.log(run(20), run(0), ring.data[3]);`, 0],
	['a field that the constructor declares', `class Meter { constructor(readonly data: Int32Array, readonly step: i32) {} }
		const meter = new Meter(new Int32Array(4), 2);
		for (let i: i32 = 0; i < 4; i++) meter.data[i] = i + 1;
		function run(n: i32): i32 ${sum('all += meter.data[i & 3] * meter.step;')}
		console.log(run(6), run(0));`, 0],
	['a path of fields', `class Inner { readonly data = new Int32Array(4); }
		class Outer { readonly inner = new Inner(); }
		const outer = new Outer();
		function run(n: i32): i32 ${sum('outer.inner.data[i & 3] += i; all += outer.inner.data[i + 1 & 3];')}
		console.log(run(9), run(0));`, 0],
	['a method with a loop of its own', `class Filter {
			readonly taps = new Int32Array(4); readonly past = new Int32Array(4); at: i32 = 0;
			run(v: i32): i32 {
				this.past[this.at] = v;
				let all: i32 = 0;
				for (let i: i32 = 0; i < 4; i++) all += this.taps[i] * this.past[this.at + i & 3];
				this.at = this.at + 1 & 3;
				return all;
			}
		}
		const filters = [new Filter(), new Filter()];
		for (const { taps } of filters) for (let i: i32 = 0; i < 4; i++) taps[i] = i * 2 + 1;
		for (let i: i32 = 0; i < 6; i++) console.log(filters[i & 1].run(i));`, 0],
	['a log and an error in the loop', `${ring}
		const ring = new Ring();
		function run(n: i32): i32 ${sum("if (i === 5) throw new Error('too far ' + all); if (i === 2) console.log('two', all); ring.data[i] = i; all += ring.data[i];")}
		console.log(run(4)); try { run(9); } catch (error) { console.log(error instanceof Error ? error.message : ''); }`, 0],
	['a call that only changes other places', `${ring}
		const ring = new Ring();
		let calls: i32 = 0;
		function step(k: i32): i32 { calls++; ring.at = calls; return k < 2 ? k : step(k - 2) + 1; }
		function run(n: i32): i32 ${sum('ring.data[i & 7] = step(i); all += ring.data[i & 7];')}
		console.log(run(9), calls, ring.at);`, 0],
	['several names of one object', `${ring}
		function run(n: i32, first: Ring, second: Ring): i32 ${sum('const one = first, two = one; two.data[i & 7] = i; all += second.data[i & 7];')}
		const ring = new Ring(); console.log(run(9, ring, ring), run(5, ring, new Ring()));`, 0],
	['a handler inside and around the loop', `${ring}
		const ring = new Ring();
		function check(k: i32): i32 { if (k % 3 === 1) throw new Error('k' + k); return k; }
		function run(n: i32): i32 {
			let all: i32 = 0;
			try {
				for (let i: i32 = 0; i < n; i++) {
					try { all += check(i); ring.data[i & 7] = all; } catch { all += ring.data[i & 7] + 10; } finally { all++; }
					if (i === 8) check(4);
				}
			} catch (error) { all += error instanceof Error ? error.message.length : 0; }
			return all;
		}
		console.log(run(5), run(12), run(0));`, 0],
	['labels, break and continue', `${ring}
		const ring = new Ring();
		function run(n: i32): i32 {
			let all: i32 = 0;
			outer: for (let i: i32 = 0; i < n; i++) {
				for (let k: i32 = 0; k < 4; k++) {
					if (k === 2 && i % 2 === 0) continue outer;
					if (i === 6) break outer;
					ring.data[k] = i + k;
					all += ring.data[k + i & 7];
				}
			}
			return all;
		}
		console.log(run(9), run(0));`, 0],
	['an async function without an await in the loop', `${ring}
		const ring = new Ring();
		async function run(n: i32): Promise<i32> {
			await Promise.resolve();
			let all: i32 = 0;
			for (let i: i32 = 0; i < n; i++) { ring.data[i & 7] = i; all += ring.data[i & 3]; }
			await Promise.resolve();
			return all;
		}
		console.log(await run(9), await run(0));`, 0],
	['an await in the loop', `${box}
		async function change(): Promise<void> { await Promise.resolve(); box.data = next; }
		async function run(n: i32): Promise<i32> { let all: i32 = 0; for (let i: i32 = 0; i < n; i++) { all += box.data[i & 1]; await Promise.resolve(); } return all; }
		const [all] = await Promise.all([run(6), change()]); console.log(all);`, 1],
	// Another array stands in the field after a while.
	['a store in the loop', `${box}
		function run(n: i32): i32 ${sum('all += box.data[i & 1]; if (i === 2) box.data = next;')}
		console.log(run(6));`, 1],
	['a store through another name', `${box}
		function run(n: i32, box: Box, same: Box): i32 ${sum('all += box.data[i & 1]; if (i === 2) same.data = next;')}
		console.log(run(6, box, box));`, 1],
	['a store in a function that a function calls', `${box}
		let calls: i32 = 0;
		function change(k: i32): void { calls++; if (k === 2) box.data = next; else if (k > 9) step(k - 9); }
		function step(k: i32): i32 { calls++; change(k); if (k > 9) return step(k - 9); return k; }
		function run(n: i32): i32 ${sum('all += box.data[i & 1] + step(i);')}
		console.log(run(6), calls);`, 1],
	['a store in a function that nobody knows here', `${box}
		const steps = [(k: i32): i32 => k, (k: i32): i32 => { box.data = next; return k; }];
		function run(n: i32): i32 ${sum('all += box.data[i & 1] + steps[i >> 2](i);')}
		console.log(run(6));`, 1],
	// The loop never reads the field of a value that is missing or has no such field.
	['a test of the object in the loop', `class Ring { readonly data = new Int32Array(2); get(k: i32): i32 { return this.data[k & 1] + 1; } }
		function read(ring: Ring, k: i32): i32 { return ring.data[k & 1] + 1; }
		function run(n: i32, ring: Ring | null): i32 ${sum('if (ring) { const same = ring; all += same.data[i & 1] + ring.get(i) + read(ring, i); } else all++;')}
		console.log(run(5, null), run(5, new Ring()));`, 3],
	['an object of another class', `interface Data { readonly data: Int32Array }
		class First implements Data { readonly data = new Int32Array(2); readonly name = 'first'; }
		class Second implements Data { get data(): Int32Array { console.log('get'); return new Int32Array(2); } readonly name = 'second'; }
		class Base { readonly step: i32 = 1; }
		class More extends Base { readonly data = new Int32Array(2); }
		function add(first: First, k: i32): i32 { return first.data[k & 1] + 1; }
		function run(n: i32, value: First | Second, base: Base): i32 ${sum('if (value instanceof First) all += add(value, i); if (base instanceof More) { const more = base; all += more.data[i & 1] + 1; } else all += base.step;')}
		console.log(run(5, new Second(), new Base()), run(5, new First(), new More()));`, 1],
	['two classes with the same base', `abstract class Base { n: i32 = 0; abstract run(k: i32): i32; }
		class First extends Base { readonly data = new Int32Array(4); override run(k: i32): i32 { let all: i32 = 0; for (let i: i32 = 0; i < k; i++) all += this.data[i & 3] + 1; return all; } }
		class Second extends Base { readonly more = new Int32Array(4); override run(k: i32): i32 { let all: i32 = 0; for (let i: i32 = 0; i < k; i++) all += this.more[i & 3] + 2; return all; } }
		const all: Base[] = [new First(), new Second()];
		for (const each of all) console.log(each.run(0), each.run(3));`, 0],
	['a test of the class in the loop', `abstract class Base { n: i32 = 0; }
		class First extends Base { readonly data = new Int32Array(4); at(k: i32): i32 { return this.data[k & 3] + 1; } }
		class Second extends Base { readonly more = new Int32Array(4); at(k: i32): i32 { return this.more[k & 3] + 2; } }
		function run(n: i32, value: Base): i32 ${sum('if (value instanceof First) all += value.at(i); else if (value instanceof Second) { const same = value; all += same.at(i) + same.more[0]; }')}
		console.log(run(3, new First()), run(3, new Second()), run(0, new First()));`, 4],
	['an object or a function', `class Ring { readonly data = new Int32Array(2); }
		function run(n: i32, value: Ring | (() => i32)): i32 ${sum("if (typeof value === 'function') all += value(); else all += value.data[i & 1] + 1;")}
		console.log(run(5, () => 2), run(5, new Ring()));`, 1],
	['a variable that has no value yet', `class Ring { readonly data = new Int32Array(2); }
		let ring: Ring;
		function run(n: i32, ring: Ring): i32 ${sum('all += ring.data[i & 1] + 1;')}
		const start = (n: i32): i32 => { const now = ring; let all: i32 = 0; for (let i: i32 = 0; i < n; i++) all += now.data[i & 1] + 1; return all + run(n, ring); };
		console.log(start(0)); ring = new Ring(); console.log(start(3));`, 1],
	['a list with fewer elements than names', `class Ring { readonly data = new Int32Array(2); }
		function run(n: i32, ring: Ring): i32 ${sum('all += ring.data[i & 1] + 1;')}
		const rings: Ring[] = [new Ring()], [first, second] = rings;
		console.log(run(3, first), run(0, second));`, 1],
	['a static field without a value yet', `class Ring {
			static readonly copy: Ring = Ring.find(); static readonly first: Ring = new Ring();
			static find(): Ring { return Ring.first; }
			readonly data = new Int32Array(2);
		}
		function run(n: i32, ring: Ring): i32 ${sum('all += ring.data[i & 1] + 1;')}
		console.log(run(0, Ring.copy), run(3, Ring.first));`, 1],
	['a receiver of each round', `class Ring { readonly data = new Int32Array(2); }
		const rings = [new Ring(), new Ring()];
		function run(n: i32): i32 { let all: i32 = 0; for (const ring of rings) for (let i: i32 = 0; i < n; i++) { all += ring.data[i & 1] + 1; ring.data[i & 1] = all; } return all; }
		console.log(run(5), run(0), run(2));`, 1],
	['records of a list', `interface Line { readonly points: { x: i32[] }; scale: i32 }
		const lines: Line[] = [{ points: { x: [1, 2] }, scale: 2 }, { points: { x: [3, 4] }, scale: 3 }];
		function run(n: i32, line: Line): i32 ${sum('all += line.points.x[i & 1] * line.scale; line.scale++;')}
		console.log(run(5, lines[0]), run(0, lines[1]), run(3, lines[1]));`, 0],
];

/** What Node prints for a program. The fixtures use numbers that need no conversion. */
export async function printed(ts, source) {
	const logs = [], AsyncFunction = (async () => {}).constructor;
	const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ESNext } });
	await new AsyncFunction('console', outputText)({ log: (...values) => logs.push(values.map(String).join(' ')) });
	return logs;
}
