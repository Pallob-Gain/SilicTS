// SilicTS async function bodies. Project license not selected.
// Each loop is one ordinary function and async copies of it that wait in
// different places. All copies return the same value. `tick` parks the caller
// until another job has run.

/** Every case leaves its result in `out`. It may not change its arguments. */
export const cases = {
	bytes: {
		data: 'const block = new Uint8Array(300);\nfor (let i = 0; i < 300; i++) block[i] = u8.wrap(i * 7 + 3);',
		params: 'data: Uint8Array', args: 'block', type: 'i32',
		body: 'for (let i = 0; i < data.length; i++) out += data[i];',
		value: Array.from({ length: 300 }, (_, i) => i * 7 + 3 & 255).reduce((a, b) => a + b),
	},
	views: {
		data: 'const lanes = new Float32Array(64);\nfor (let i = 0; i < 64; i++) lanes[i] = f32(i) * 0.5;',
		params: 'data: Float32Array', args: 'lanes', type: 'f32',
		body: 'const copy = new Float32Array(64);\nfor (let i = 0; i < 64; i++) copy[i] = data[i] * 2;\nfor (let i = 0; i < 64; i++) out += copy[63 - i];',
		value: 63 * 32,
	},
	list: {
		data: 'const words: i32[] = [];\nfor (let i = 0; i < 200; i++) words.push(i * 3 - 100);',
		params: 'list: i32[]', args: 'words', type: 'i32',
		body: 'for (let i = 0; i < list.length; i++) if (list[i] > 0) out += list[i];\nfor (const item of list) out -= item & 3;',
		value: Array.from({ length: 200 }, (_, i) => i * 3 - 100).reduce((a, n) => a + (n > 0 ? n : 0) - (n & 3), 0),
	},
	sieve: {
		data: '', params: 'limit: i32', args: '500', type: 'i32',
		body: `const marks: boolean[] = [];
for (let i = 0; i < limit; i++) marks.push(true);
for (let i = 2; i * i < limit; i++) if (marks[i]) for (let j = i * i; j < limit; j += i) marks[j] = false;
for (let i = 2; i < limit; i++) if (marks[i]) out++;`,
		value: 95,
	},
	records: {
		data: 'interface Item { id: i32; on: boolean; weight: f32; }\nconst items: Item[] = [];\nfor (let i = 0; i < 90; i++) items.push({ id: i, on: i % 3 === 0, weight: f32(i) * 0.5 });',
		params: 'list: Item[]', args: 'items', type: 'f32',
		body: 'for (const item of list) if (item.on) out += f32(item.id) + item.weight;',
		value: Array.from({ length: 30 }, (_, i) => i * 3 * 1.5).reduce((a, b) => a + b),
	},
	build: {
		data: 'interface Point { x: i32; y: i32; }', params: 'count: i32', args: '70', type: 'i32',
		body: `const points: Point[] = [];
for (let i = 0; i < count; i++) points.push({ x: i, y: i * 2 });
for (const point of points) { point.y += 1; out += point.x + point.y; }`,
		value: 3 * 2415 + 70,
	},
	pid: {
		data: `class Filter {
	private sum: f32 = 0;
	private last: f32 = 0;
	constructor(readonly gain: f32) {}
	step(x: f32): f32 {
		this.sum += x * 0.25;
		const y = this.gain * x + this.sum - this.last;
		this.last = x;
		return Math.max(-50, Math.min(50, y));
	}
}
const signal: f32[] = [];
for (let i = 0; i < 80; i++) signal.push(f32(i % 9) - 4);`,
		params: 'list: f32[]', args: 'signal', type: 'f32',
		body: 'const filter = new Filter(2);\nfor (const x of list) out += filter.step(x);',
		value: (() => {
			let sum = 0, last = 0, out = 0;
			for (let i = 0; i < 80; i++) {
				const x = i % 9 - 4;
				sum += x * 0.25;
				out += Math.max(-50, Math.min(50, 2 * x + sum - last));
				last = x;
			}
			return out;
		})(),
	},
	map: {
		data: 'const table = new Map<i32, i32>();\nfor (let i = 0; i < 60; i++) table.set(i, i * i);',
		params: 'table: Map<i32, i32>', args: 'table', type: 'i32',
		body: `for (let i = 0; i < 60; i++) out += table.get(i) ?? 0;
for (const [key, value] of table) out += value - key;
const cursor = table.values();
for (let i = 0; i < 60; i++) out += cursor.next().value ?? 0;`,
		value: 3 * 70210 - 1770,
	},
	fill: {
		data: '', params: 'count: i32', args: '120', type: 'i32',
		body: `const table = new Map<i32, i32>();
for (let i = 0; i < count; i++) table.set(i, i + 1);
const seen = new Set<i32>();
for (let i = 0; i < count; i++) seen.add(i % 7);
for (let i = 0; i < count; i++) if (seen.has(i)) out += table.get(i) ?? 0;
out += table.size + seen.size;`,
		value: 28 + 120 + 7,
	},
	text: {
		data: 'const phrase = \'the quick brown fox jumps over the lazy dog\';',
		params: 'text: string', args: 'phrase', type: 'i32',
		body: `let word = '';
for (let i = 0; i < text.length; i++) {
	const c = text.charCodeAt(i);
	if (c === 32) { out = (out * 31 + word.length) % 100003; word = ''; }
	else word += text[i];
}
switch (word) { case 'cat': out += 1; break; case 'dog': out += 2; break; default: out += 3; }`,
		value: [3, 5, 5, 3, 5, 4, 3, 4].reduce((a, n) => (a * 31 + n) % 100003, 0) + 2,
	},
	stack: {
		data: '', params: 'count: i32', args: '100', type: 'i32',
		body: 'const stack: i32[] = [];\nfor (let i = 0; i < count; i++) { stack.push(i * 2); out += stack.pop() ?? 0; }',
		value: 9900,
	},
	integers: {
		data: '', params: 'seed: i32', args: '77', type: 'i32',
		body: `let state = seed;
for (let i = 1; i < 200; i++) {
	state = (state * 1103 + 12345) & 0x7fffff;
	out += state % i + (state >> (i & 7)) / 3;
	out ^= i32(state << 1);
}`,
		value: (() => {
			let state = 77, out = 0;
			for (let i = 1; i < 200; i++) {
				state = state * 1103 + 12345 & 0x7fffff;
				out = out + (state % i + Math.trunc((state >> (i & 7)) / 3)) | 0;
				out ^= state << 1;
			}
			return out;
		})(),
	},
	closure: {
		data: 'let total: i32 = 0;\nfunction add(n: i32): void { total += n; }',
		params: 'count: i32', args: '50', type: 'i32',
		body: `total = 0;
let odd = 0;
const bump = (n: i32): void => { odd += n; };
for (let i = 0; i < count; i++) { add(i); if (i % 2 === 1) bump(i); }
out = total * 1000 + odd;`,
		value: 1225 * 1000 + 625,
	},
	optional: {
		data: 'interface Node { value: i32; scale?: i32; }\nconst nodes: Node[] = [];\nfor (let i = 0; i < 40; i++) nodes.push(i % 4 === 0 ? { value: i, scale: 3 } : { value: i });',
		params: 'list: Node[]', args: 'nodes', type: 'i32',
		body: 'for (let i = 0; i < 44; i++) { const node = list.at(i); if (node) out += node.value * (node.scale ?? 1); }',
		value: 780 + 2 * 180,
	},
	matrix: {
		data: '', params: 'size: i32', args: '9', type: 'f32',
		body: `const left: f32[] = [], right: f32[] = [], product: f32[] = [];
for (let i = 0; i < size * size; i++) { left.push(f32(i % 5)); right.push(f32(i % 3)); product.push(0); }
for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
	let cell: f32 = 0;
	for (let k = 0; k < size; k++) cell += left[y * size + k] * right[k * size + x];
	product[y * size + x] = cell;
}
for (const cell of product) out += cell;`,
		value: (() => {
			let out = 0;
			for (let y = 0; y < 9; y++) for (let x = 0; x < 9; x++) for (let k = 0; k < 9; k++) out += (y * 9 + k) % 5 * ((k * 9 + x) % 3);
			return out;
		})(),
	},
};

const indent = text => text.replace(/^(?=.)/gm, '\t');

/** The copies of a case by the suffix of their names. */
export const copies = {
	Plain: body => `${body}\nreturn out;`,
	Waited: body => `await tick();\n${body}\nreturn out;`,
	Ready: body => `let seven = 7;\nseven += await seven;\n${body}\nif (seven !== 14) throw new Error('ready');\nreturn out;`,
	Between: (body, type) => `let last: ${type} = 0;
for (let turn = 0; turn < 3; turn++) {
	if (turn !== 1) await tick();
	out = 0;
${indent(body)}
	last = out;
	await turn;
	if (last !== out) throw new Error('between');
}
await tick();
return last;`,
	Caught: (body, type) => `let phase = 0;
try {
	phase = 1;
	await tick();
${indent(body)}
	phase = 2;
	await fail(phase);
	phase = 3;
} catch (error) {
	return phase === 2 && error.message === 'late 2' ? out : ${type}(-1);
} finally {
	phase = 4;
}
return ${type}(-2);`,
};

export function caseSource(name) {
	const { data, params, args, type, body } = cases[name];
	const lines = [`// ${name}
function tick(): Promise<void> { return Promise.resolve(0).then(() => {}); }
async function fail(state: i32): Promise<void> { await tick(); throw new Error('late ' + state); }
void tick; void fail;`, data, `function ${name}(${params}): ${type} {
	let out: ${type} = 0;
${indent(body)}
	return out;
}`];
	for (const [suffix, shape] of Object.entries(copies)) {
		lines.push(`async function ${name}${suffix}(${params}): Promise<${type}> {
	let out: ${type} = 0;
${indent(shape(body, type))}
}`);
	}
	lines.push(`async function main(): Promise<void> {
	const plain = ${name}(${args});
	console.log('${name}', plain);
${Object.keys(copies).map(suffix => `	{ const value = await ${name}${suffix}(${args}); if (value !== plain) console.log('${suffix}', value); }`).join('\n')}
	const both = await Promise.all([${name}Waited(${args}), ${name}Between(${args}), ${name}Caught(${args})]);
	for (const value of both) if (value !== plain) console.log('together', value);
	console.log('done');
}
main();`);
	return lines.filter(Boolean).join('\n');
}
