// SilicTS equal code in ordinary and async functions. Project license not selected.
// A case is written once and compiled as an ordinary function, as an async
// function and as an async function that waits first. `ASYNC` starts a helper
// that is async in the last two. `AWAIT` and `Out<T>` follow it. `protect`
// puts the body of every function in a `try` block.
import ts from 'typescript';

/** Every case leaves its result in `out`. */
export const cases = {
	mapParameter: {
		data: 'const table = new Map<i32, i32>();\nfor (let i = 0; i < 30; i++) table.set(i * 3, i);',
		params: 'm: Map<i32, i32>, seen: Set<string>', args: "table, new Set<string>(['a', 'bc'])", type: 'i32',
		body: 'for (const [k, v] of m) out += k * v;\nfor (const v of m.values()) out -= v;\nfor (const name of seen) out += name.length;\nfor (let i = 0; i < 90; i++) out += m.get(i) ?? 1;',
	},
	textParameter: {
		data: '', params: 'text: string', args: "'a,bc,def,12'", type: 'i32',
		body: "for (let i = 0; i < text.length; i++) { const c = text.charCodeAt(i); if (c === 44) out += 100; else out += c; }\nfor (let i = 0; i < 5; i++) switch (text) { case 'x': out++; break; case 'a,bc,def,12': out += 7; break; default: out--; }",
	},
	recordParameter: {
		data: 'interface Sum { total: i32; count: i32; peak: f32; }',
		params: 'sum: Sum, rounds: i32', args: '{ total: 1, count: 0, peak: 0 }, 40', type: 'i32',
		body: 'for (let i = 0; i < rounds; i++) { sum.total += i; sum.count++; if (f32(i) > sum.peak) sum.peak = f32(i); }\nout = sum.total + sum.count + i32.trunc(sum.peak);',
	},
	callback: {
		data: '', params: 'list: i32[], f: (value: i32) => i32', args: '[3, 4, 5, 6], value => value * 3 + 1', type: 'i32',
		body: 'for (let i = 0; i < list.length; i++) out += f(list[i]);',
	},
	defaultParameter: {
		data: '', params: 'rounds: i32, step: i32 = 3', args: '25', type: 'i32',
		body: 'for (let i = 0; i < rounds; i++) out += i * step;',
	},
	forwarded: {
		data: 'const log: i32[] = [];\nfunction store(a: i32, b: i32): void { log.push(a); log.push(b); }',
		params: 'a: i32, b: i32', args: '4, 9', type: 'i32',
		body: 'for (let i = 0; i < 6; i++) store(a, b);\nfor (const value of log) out += value;\nlog.length = 0;',
	},
	classParameter: {
		data: 'class Plain { sum: i32 = 0; step(n: i32): i32 { this.sum += n; return this.sum; } }\nclass Twice extends Plain { override step(n: i32): i32 { this.sum += n * 2; return this.sum; } }',
		params: 'c: Plain, d: Plain', args: 'new Plain(), new Twice()', type: 'i32',
		body: 'for (let i = 0; i < 20; i++) out += c.step(i) - d.step(1);',
	},
	mixedReceivers: {
		data: 'let turns: i32 = 0;\ninterface Part { step(n: i32, by?: i32): i32; }\nclass Slow implements Part { sum: i32 = 0; step(n: i32): i32 { this.sum += n; turns++; return this.sum; } }\nclass Fast implements Part { sum: i32 = 0; step(n: i32, by: i32 = 2): i32 { this.sum += n * by; turns += 2; return this.sum; } }\nclass Host { parts: Part[] = [new Slow(), new Fast()]; }\nconst host = new Host();',
		params: 'h: Host', args: 'host', type: 'i32',
		body: 'for (let i = 0; i < 12; i++) out += h.parts[i & 1].step(i);\nfor (const part of h.parts) { if (part instanceof Fast) out++; out += part.step(2); }\nout += turns;\nturns = 0;',
	},
	mixedAccessors: {
		data: 'let changes: i32 = 0;\ninterface Dial { level: i32; turn(n: i32): i32; }\nclass Lamp implements Dial { sum: i32 = 0; get level(): i32 { return this.sum; } set level(n: i32) { this.sum = n; changes++; } turn(n: i32): i32 { changes += 3; return this.sum + n; } }\nclass Fan implements Dial { sum: i32 = 0; get level(): i32 { return this.sum * 2; } set level(n: i32) { this.sum = n; } turn(n: i32): i32 { return this.sum - n; } }\nclass Panel { dials: Dial[] = [new Lamp(), new Fan()]; spare: Dial | null = null; }\nconst panel = new Panel(), full = new Panel();\nfull.spare = new Fan();\npanel.dials[0].level = 1;',
		params: 'p: Panel, other: Panel', args: 'panel, full', type: 'i32',
		body: 'for (const dial of p.dials) dial.level = 1;\nfor (let i = 0; i < 6; i++) p.dials[i & 1].level += 3;\nfor (let i = 0; i < 4; i++) out += (p.spare?.turn(i) ?? 9) + (other.spare?.turn(i) ?? 7) + p.dials[i & 1].level;\nout += changes;\nchanges = 0;',
	},
	derivedLocal: {
		data: 'class Base { x: i32 = 0; constructor(public w: i32) {} area(): i32 { return this.x * this.w; } }\nclass Child extends Base { constructor() { super(4); } }',
		params: 'rounds: i32', args: '15', type: 'i32',
		body: 'const c = new Child();\nfor (let i = 0; i < rounds; i++) { c.x++; out += c.area(); }',
	},
	method: {
		data: 'class Meter {\n\ttotal: i32 = 0;\n\tcheck(n: i32): i32 { if (n > 90) throw new Error(\'range\'); this.total += n; return this.total; }\n}\nconst meter = new Meter();',
		params: 'm: Meter, rounds: i32', args: 'meter, 12', type: 'i32',
		body: 'for (let i = 0; i < rounds; i++) out += m.check(i);\nm.total = 0;',
	},
	textResult: {
		data: "ASYNC function digits(n: i32): Out<string> { let s = ''; for (let i = 0; i < n; i++) s += i; return s; }",
		params: 'n: i32', args: '14', type: 'i32',
		body: 'const text = AWAIT digits(n);\nfor (let i = 0; i < text.length; i++) out = (out * 7 + text.charCodeAt(i)) % 10007;',
	},
	recordResult: {
		data: 'interface Item { id: i32; on: boolean; w: f32; }\nASYNC function item(n: i32): Out<Item> { return { id: n, on: n % 2 === 0, w: 0.5 }; }',
		params: 'n: i32', args: '8', type: 'i32',
		body: 'const it = AWAIT item(n);\nfor (let i = 0; i < n; i++) { out += it.id; it.id += i; if (it.on) out++; }',
	},
	scalarResult: {
		data: 'function work(k: i32, n: i32): i32 { let s = 0; for (let i = 0; i < n; i++) s = (s * k + i) % 1009; return s; }\nASYNC function factor(n: i32): Out<i32> { if (n < 0) throw new Error(\'negative\'); return n + 2; }\nASYNC function scale(n: i32): Out<f32> { return f32(n) * 0.5; }',
		params: 'n: i32', args: '9', type: 'i32',
		body: 'const k = AWAIT factor(n), w = AWAIT scale(n);\nlet total: f32 = 0;\nfor (let i = 0; i < 5; i++) { out += work(k, i + n); total += w; }\nout += i32.trunc(total);',
	},
	listResult: {
		data: 'ASYNC function multiples(n: i32): Out<i32[]> { const list: i32[] = []; for (let i = 0; i < n; i++) list.push(i * 3); return list; }',
		params: 'n: i32', args: '20', type: 'i32',
		body: 'const list = AWAIT multiples(n), copy: i32[] = [];\nfor (let i = 0; i < list.length; i++) copy.push(list[i] + 1);\nfor (const value of copy) out += value;',
	},
	objectResult: {
		data: 'class Counter { hits: i32 = 0; constructor(public step: i32) {} add(n: i32): void { this.hits += n * this.step; } }\nASYNC function counter(step: i32): Out<Counter> { return new Counter(step); }',
		params: 'n: i32', args: '11', type: 'i32',
		body: 'const c = AWAIT counter(2);\nfor (let i = 0; i < n; i++) c.add(i);\nout = c.hits;',
	},
	jsonResult: {
		data: "interface Conf { gain: i32; steps: i32[]; }\nASYNC function read(text: string): Out<Conf> { return JSON.parse<Conf>(text); }",
		params: 'text: string', args: "'{\"gain\":3,\"steps\":[1,2,3,4]}'", type: 'i32',
		body: 'const conf = AWAIT read(text);\nfor (let i = 0; i < conf.steps.length; i++) out += conf.steps[i] * conf.gain;',
	},
	capturedHelper: {
		data: `class Tally { sum: i32 = 0; add(n: i32): void { this.sum += n; } }
const tally = new Tally(), weights: i32[] = [3, 5, 8];
let seen: i32 = 0;
ASYNC function weigh(i: i32, by: i32 = 2): Out<i32> { if (i > 900) throw new Error('range'); seen += by; tally.add(i); return weights[i % 3] * by + seen; }`,
		params: 'n: i32', args: '7', type: 'i32',
		body: 'for (let i = 0; i < n; i++) { out += AWAIT weigh(i); out += AWAIT weigh(i, 3); }\nout += tally.sum;',
	},
	passedCallback: {
		data: `ASYNC function each(n: i32, f: (value: i32) => Out<i32>): Out<i32> { let sum: i32 = 0; for (let i = 0; i < n; i++) sum += AWAIT f(i); return sum; }
let steps: i32 = 0;
ASYNC function visit(value: i32): Out<i32> { if (value > 900) throw new Error('range'); steps += value; return steps; }`,
		params: 'n: i32, k: i32', args: '6, 3', type: 'i32', also: ['each'],
		body: "let kept: i32 = 1;\nfor (let i = 0; i < 4; i++) out += AWAIT each(n, ASYNC v => { if (v > 900) throw new Error('range'); kept += v * k; return kept + i; });\nout += kept;",
	},
	namedCallback: {
		data: `ASYNC function apply(n: i32, f: (value: i32) => Out<i32>): Out<i32> { let sum: i32 = 0; for (let i = 0; i < n; i++) sum += AWAIT f(i); return sum; }
let moves: i32 = 0;
ASYNC function move(value: i32): Out<i32> { if (value > 900) throw new Error('range'); moves += value; return moves; }`,
		params: 'n: i32', args: '6', type: 'i32', also: ['apply'],
		body: 'for (let i = 0; i < 4; i++) out += AWAIT apply(n, move);',
	},
	localArrow: {
		data: '', params: 'n: i32, k: f64', args: '9, 1.5', type: 'f64',
		body: "let count: f64 = 0;\nconst add = ASYNC (v: f64): Out<f64> => { if (v > 900) throw new Error('range'); count += v; return v * k + count; };\nfor (let i = 0; i < n; i++) out += AWAIT add(i);\nout += count;",
	},
	listLoops: {
		data: '', params: 'list: i32[], n: i32', args: '[3, 4, 5, 6], 5', type: 'i32',
		body: 'for (let k = 0; k < n; k++) for (let i = 0; i < list.length; i++) out += list[i] * k;\nfor (const v of list) out += v * 3;\nfor (let i = 0; i < list.length; i++) list[i] = list[i] * 2 + 1;\nout += list[3];',
	},
	byteLoops: {
		data: '', params: 'b: Uint8Array', args: 'new Uint8Array([3, 4, 5, 6, 200])', type: 'i32',
		body: 'for (let i = 0; i < b.length; i++) { out += b[i]; b[i] = u8(i); }',
	},
	recordList: {
		data: 'interface Point { x: i32; y: f32; on: boolean; }',
		params: 'list: Point[]', args: '[{ x: 1, y: 2, on: true }, { x: 3, y: 4, on: false }]', type: 'i32',
		body: 'for (const p of list) { if (p.on) out += p.x; p.x += 2; }\nfor (let i = 0; i < list.length; i++) out += list[i].x;',
	},
	rowLoops: {
		data: '', params: 'rows: f32[][]', args: '[[1, 2, 3], [4, 5, 6]]', type: 'i32',
		body: 'let total: f32 = 0;\nfor (let i = 0; i < rows.length; i++) for (let j = 0; j < rows[i].length; j++) total += rows[i][j];\nout = i32.trunc(total);',
	},
	listGrowth: {
		data: '', params: 'n: i32', args: '20', type: 'i32',
		body: 'const list: i32[] = [];\nfor (let i = 0; i < n; i++) list.push(i * 2);\nout = list.length + list[7];',
	},
	mapCounts: {
		data: '', params: 'm: Map<string, i32>, keys: string[]', args: "new Map<string, i32>(), ['a', 'b', 'a']", type: 'i32',
		body: "for (const k of keys) m.set(k, (m.get(k) ?? 0) + 1);\nout = m.get('a') ?? 0;",
	},
	constantTable: {
		data: 'const TABLE: i32[] = [1, 2, 4, 8, 16, 32, 64, 128];', params: 'n: i32', args: '30', type: 'i32',
		body: 'for (let i = 0; i < n; i++) out += TABLE[i & 7];',
	},
	controlLoop: {
		data: 'class Pid { k: f32 = 0.5; sum: f32 = 0; last: f32 = 0; step(e: f32): f32 { this.sum += e * this.k; const d = e - this.last; this.last = e; return this.sum + d; } }',
		params: 'p: Pid, n: i32', args: 'new Pid(), 20', type: 'i32',
		body: 'let y: f32 = 0;\nfor (let i = 0; i < n; i++) y = p.step(f32(i) - y * 0.1);\nout = i32.trunc(y * 100);',
	},
	listCallbacks: {
		data: '', params: 'list: i32[]', args: '[3, 4, 5, 6]', type: 'i32',
		body: 'const more = list.map(v => v * 2).filter(v => v > 6);\nout = more.reduce((a, v) => a + v, 0);\nlist.forEach(v => { out += v; });',
	},
	moduleList: {
		data: 'const samples: f32[] = [1, 2, 3, 4];\nlet head: i32 = 0;', params: 'n: i32', args: '20', type: 'i32',
		body: 'for (let i = 0; i < n; i++) { samples[head] = f32(i); head = (head + 1) % samples.length; }\nlet total: f32 = 0;\nfor (const v of samples) total += v;\nout = i32.trunc(total);',
	},
	countedNumbers: {
		data: 'const noted: f64[] = [];\nfunction note(v: f64): void { if (v > 900) throw new Error(\'range\'); noted.push(v); if (noted.length > 6) noted.length = 0; }',
		params: 'n: f64', args: '12', type: 'f64',
		body: 'for (let i: f64 = 0; i < n; i++) { note(i); out += i; }\nfor (let i: f64 = 0; i < 9; i++) { note(i); out += i; }',
	},
	temporary: {
		data: '', params: 'n: i32', args: '16', type: 'i32',
		body: 'for (let i = 0; i < n; i++) { const r = { a: i, b: i * 2 }; r.a += r.b; out += r.a; }',
	},
};

const fails = node => ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isThrowStatement(node) || !!ts.forEachChild(node, fails);
/**
 * The same program with the body of each function in a `try` block that passes
 * the error on. A method that only calculates has nothing to catch.
 */
export const protect = source => enclose(source, '} catch (caught) { throw caught; } ');

/** The same program with the body of each function before a `finally` block. */
export const finish = source => enclose(source, '} finally { let left: i32 = 0; left++; } ');

function enclose(source, end) {
	const file = ts.createSourceFile('parity.ts', source, ts.ScriptTarget.Latest, true), edits = [];
	(function visit(node) {
		if (ts.isFunctionLike(node) && node.body && ts.isBlock(node.body) && node.body.statements.length && !ts.isConstructorDeclaration(node) &&
			!(ts.isMethodDeclaration(node) && !fails(node.body)))
			edits.push([node.body.getStart() + 1, ' try {'], [node.body.end - 1, end]);
		ts.forEachChild(node, visit);
	})(file);
	return edits.sort(([a], [b]) => b - a).reduce((text, [at, insert]) => text.slice(0, at) + insert + text.slice(at), source);
}

/** The three forms: 'plain', 'async' and 'waits'. */
export function paritySource(form, names = Object.keys(cases)) {
	const own = form !== 'plain', word = own ? 'async ' : '';
	const shape = text => text.replaceAll('ASYNC ', word).replaceAll('AWAIT ', own ? 'await ' : '').replace(/Out<(.*?)>(?= \{| =>|\))/g, own ? 'Promise<$1>' : '$1');
	const lines = ['function tick(): Promise<void> { return Promise.resolve(0).then(() => {}); }'];
	for (const name of names) {
		const { data, params, type, body } = cases[name];
		lines.push(shape(data), `${word}function ${name}(${params}): ${own ? `Promise<${type}>` : type} {`,
			form === 'waits' ? 'await tick();' : '', `let out: ${type} = 0;`, shape(body), 'return out;', '}');
	}
	lines.push(`${word}function main(): ${own ? 'Promise<void>' : 'void'} {`);
	for (const name of names) lines.push(`console.log('${name}', ${own ? 'await ' : ''}${name}(${cases[name].args}));`);
	// Every function has two callers. Its arguments are then no constants.
	for (const name of names) lines.push(`${own ? 'await ' : ''}${name}(${cases[name].args});`);
	lines.push("console.log('done');", '}', 'main();');
	return lines.join('\n');
}
