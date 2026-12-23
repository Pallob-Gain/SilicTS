// SilicTS containers that one expression or function joins. Project license not selected.
import test from 'node:test';
import { compareTyped } from './typed-executors.mjs';

test('a new container takes the numeric type of the container beside it', t => compareTyped(t, `
	const on: boolean = [1].length > 3, map: Map<string, f64> = new Map([['k', 0.1]]), set: Set<f64> = new Set([0.1]), bytes: Set<u8> = new Set([1]);
	const later: Promise<f64> = Promise.resolve(0.1), rows: { m: Map<string, f64> }[] = [{ m: map }], options: { x?: Map<string, f64>; s?: Set<f64> } = {};
	function made(q: boolean) { if (q) return map; return new Map([['k', 1]]); }
	function held(q: boolean) { if (q) return { m: map }; return { m: new Map([['k', 1]]) }; }
	async function some(q: boolean) { if (q) return map; return new Map([['k', 1]]); }
	function soon(q: boolean) { if (q) return later; return Promise.resolve(1); }
	const read = (m: Map<string, f64>): f64 => m.get('k')! / 2;
	async function run(): Promise<void> {
		const list = [map, new Map([['k', 1]])], first = [new Map([['k', 1]]), map], records = [{ r: map }, { r: new Map([['k', 1]]) }], spread = [...rows, { m: new Map([['k', 1]]) }];
		console.log(read(list[1]), read(first[0]), read(records[1].r), read(spread[1].m), read(on ? map : new Map([['k', 1]])));
		console.log(read(made(false)), read(held(false).m), read(await some(false)), (await soon(false)) / 2);
		const byName = new Map([['x', bytes], ['y', new Set([2])]]);
		for (const x of [set, new Set([1])][1]) console.log(x / 2);
		for (const x of byName.get('y')!) console.log(x / 4, x / 4.0);
		const { x = new Map([['k', 1]]), s = new Set() } = options;
		s.add(3); for (const y of s) console.log(read(x), y / 2);
	}
	run().catch((error: Error) => console.log(error.message));
`, ['0.5 0.5 0.5 0.5 0.5', '0.5 0.5 0.5 0.5', '0.5', '0 0.5', '0.5 1.5'], () => {}));

test('a nested collection finds the exact type of every number inside it', t => compareTyped(t, `
	const d: f64 = 0.1;
	class Pair<K, V> { constructor(readonly k: K, readonly v: V) {} }
	function show(m: Map<int, f64>): void { for (const [k, v] of m) console.log(k / 2, k / 2.0, v / 3); }
	show(new Map([[1, new Map([[1, d]])]]).get(1)!);
	show(new Map([[1, new Map([[1, new Map([[1, d]])]])]]).get(1)!.get(1)!);
	show([1, 2].map(x => new Map([[x, d]]))[1]);
	const pair = new Pair(1, new Pair(3, d));
	console.log(pair.v.k / 2, pair.v.v / 3);
`, ['0 0.5 0.03333333333333333', '0 0.5 0.03333333333333333', '1 1 0.03333333333333333', '1 0.03333333333333333'], () => {}));
