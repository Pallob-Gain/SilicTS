// SilicTS random list programs. Project license not selected.
import vm from 'node:vm';
import ts from 'typescript';

function choices(seed) {
	let state = seed * 2654435761 >>> 0 || 1;
	const random = n => {
		state ^= state << 13; state >>>= 0;
		state ^= state >>> 17;
		state ^= state << 5; state >>>= 0;
		return state % n;
	};
	return { random, pick: items => items[random(items.length)] };
}

/** A repeatable program that sends lists through functions, fields and closures. */
export function listProgram(seed) {
	const { random, pick } = choices(seed);
	const kind = pick(['i32', 'f32', 'f64', 'i16']);
	const escapes = random(3) === 0;
	const half = kind === 'f32' || kind === 'f64';
	const constant = () => half && random(2) ? `${random(9)}.5` : `${random(12)}`;
	const item = name => half ? `i32(${name} * 2)` : name;
	const functions = [];
	let names = 0;
	const fresh = prefix => `${prefix}_${names++}`;

	function use(scope, depth) {
		const { lists } = scope, v = pick(lists), w = pick(lists), x = fresh('x'), i = fresh('i');
		const act = () => depth > 0 && random(2) ? use(scope, depth - 1) : pick([
			`acc = (acc * 3 + ${item(x)}) % 1009;`,
			`acc += ${item(x)};`,
			`if (${v}.length < 14) ${v}.push(${x});`,
			`if (${w}.length < 14) ${w}.push(${constant()});`,
		]);
		const read = random(3) ? '' : `if (${x} > ${constant()}) ${pick(['continue;', 'break;', '{ acc += 1; continue; }'])}\n`;
		const leave = random(3) ? '' : `if (${x} > ${constant()}) return;\n`;
		return pick([
			() => `for (const ${x} of ${v}) { ${read}${act()} }`,
			() => `for (let ${i}: i32 = 0; ${i} < ${v}.length; ${i}++) { const ${x} = ${v}[${i}]; ${read}${act()} }`,
			() => `for (let ${i}: i32 = 1; ${i} < ${v}.length; ${i}++) { const ${x} = ${v}[${i}]; ${v}[${i}] = ${v}[${i} - 1]; ${v}[${i} - 1] = ${x}; }`,
			() => `for (let ${i}: i32 = 0; ${i} < ${v}.length; ${i}++) if (${v}[${i}] < 100) ${v}[${i}] += ${constant()};`,
			() => `${v}.forEach(${x} => { ${leave}${act()} });`,
			() => `${v}.forEach((${x}, ${i}) => { try { if (${i} === ${random(4)}) return; ${act()} } finally { acc += ${i}; } });`,
			() => `${v}.forEach((${x}, ${i}, all) => { if (${i} === 1 && all.length > 2) all.pop(); acc += ${item(x)}; });`,
			() => `if (${v}.length > 1) ${v}.pop();`,
			() => `if (${v}.length < 14) ${v}.push(${constant()});`,
			() => { const m = fresh('m'); return `const ${m} = ${v}.map((${x}): ${kind} => ${x} + ${constant()}); ${use({ ...scope, lists: [...lists, m] }, 0)}`; },
			() => { const m = fresh('m'); return `const ${m} = ${v}.filter((${x}, ${i}) => { ${pick(['', 'acc += 1;'])} return ${x} >= ${constant()} || ${i} === 0; }); ${use({ ...scope, lists: [...lists, m] }, 0)}`; },
			() => `acc = ${v}.reduce((sum, ${x}, ${i}) => (sum * 3 + ${item(x)} + ${i}) % 1009, acc);`,
			() => `if (${v}.some(${x} => { const ${i} = ${x} + 1; return ${i} > ${constant()}; })) acc += 3; else acc -= 1;`,
			() => `if (${v}.every(${x} => ${x} < ${constant()})) acc += 5;`,
			() => `acc += ${v}.findIndex(${x} => ${x} > ${constant()});`,
			() => { const m = fresh('m'); return `const ${m} = ${v}.find(${x} => { return ${x} > ${constant()}; }); if (${m} !== undefined) acc += ${item(m)};`; },
			() => { const f = fresh('f'); return `const ${f} = () => { if (${v}.length < 14) ${v}.push(${constant()}); acc += ${w}.length; }; ${f}(); ${f}();`; },
			() => { const m = fresh('m'); return `let ${m} = ${v}; acc += ${m}.length; ${m} = ${w}; ${use({ ...scope, lists: [...lists, m] }, 0)}`; },
			() => { const m = fresh('m'); return `const ${m} = { list: ${v}, tag: acc % 7 }; ${m}.tag += ${m}.list.length; acc += ${m}.tag; for (const ${x} of ${m}.list) { ${act()} }`; },
			() => `held.add(${v}); acc += held.total();`,
			() => `acc = (acc + rows(${pick(lists)}, ${pick(lists)})) % 1009;`,
			() => functions.length ? `acc = (acc + ${pick(functions)}(${v}, ${w}, acc % 5)) % 1009;` : 'acc += 2;',
			() => escapes ? pick([`acc += ${v}.join(',').length;`, `acc += (JSON.stringify(${v}) ?? "").length;`, `acc += ${v}.slice(1).length;`]) : `acc += ${v}.length;`,
		])();
	}
	const literal = () => `[${Array.from({ length: random(6) + 1 }, constant).join(', ')}]`;
	let text = `
		class Holder {
			private readonly items: ${kind}[] = [];
			private last: ${kind}[];
			constructor(first: ${kind}[]) { this.last = first; }
			add(next: ${kind}[]): void { this.last = next; for (const x of next) if (this.items.length < 9) this.items.push(x); }
			total(): i32 { let sum: i32 = 0; this.items.forEach(x => { sum += ${item('x')}; }); for (const x of this.last) sum -= ${item('x')}; return sum % 1009; }
		}
		const held = new Holder(${literal()});
		function rows(a: ${kind}[], b: ${kind}[]): i32 {
			const table: ${kind}[][] = [a, b];
			let sum: i32 = 0;
			for (let r: i32 = 0; r < table.length; r++) for (let c: i32 = 0; c < table[r].length; c++) sum += ${item('table[r][c]')};
			for (const row of table) sum += row.length;
			return sum;
		}
		function show(v: ${kind}[]): string { let s = ''; for (const x of v) s += x + ' '; return s; }
	`;
	for (let n = 0; n < 5; n++) {
		const name = `step${n}`, scope = { lists: ['v', 'w'] };
		let body = 'let acc: i32 = n;\n';
		if (random(2)) { body += `const own: ${kind}[] = ${literal()};\n`; scope.lists.push('own'); }
		for (let k = random(3) + 2; k > 0; k--) body += `{ ${use(scope, 1)} }\n`;
		text += `function ${name}(v: ${kind}[], w: ${kind}[], n: i32): i32 {\n${body}return acc % 1009;\n}\n`;
		functions.push(name);
	}
	for (let n = 0; n < 6; n++) {
		const a = `a${n}`, b = `b${n}`;
		text += `const ${a}: ${kind}[] = ${literal()}; const ${b}: ${kind}[] = ${random(3) ? literal() : a};\n`;
		text += `console.log(${pick(functions)}(${a}, ${b}, ${random(9)}), show(${a}), show(${b}), held.total());\n`;
	}
	return text;
}

/** The same for lists of records, whose fields are read and written in place. */
export function recordProgram(seed) {
	const { random, pick } = choices(seed);
	const text = random(2) === 0, functions = [];
	const escapes = random(3) === 0 ? pick(['JSON', 'chain', 'pattern']) : '';
	const literal = () => `{ x: ${random(9)}, y: ${random(9)}.5, on: ${!random(2)}${text ? `, name: '${pick(['a', 'b', 'cc'])}'` : ''} }`;
	const list = () => `[${Array.from({ length: random(4) + 1 }, literal).join(', ')}]`;
	let names = 0;
	const fresh = prefix => `${prefix}_${names++}`;
	const write = p => pick([
		`${p}.x += ${random(5)};`, `${p}.x++;`, `${p}.y = ${p}.y + 0.5;`, `${p}.on = !${p}.on;`, `${p}.x = i32(${p}.y * 2) % 10;`,
		...text ? [`${p}.name = ${p}.name === 'b' ? 'dd' : 'b';`] : [],
	]);
	const read = p => pick([
		`acc = (acc * 3 + ${p}.x) % 1009;`, `if (${p}.on) acc += i32(${p}.y * 2);`,
		...text ? [`if (${p}.name !== 'b') acc += ${p}.name.length;`] : [],
	]);
	const act = p => random(2) ? read(p) : write(p) + ' ' + read(p);
	const use = lists => {
		const v = pick(lists), w = pick(lists), p = fresh('p'), i = fresh('i');
		return pick([
			() => `for (const ${p} of ${v}) { ${act(p)} }`,
			() => `for (let ${i}: i32 = 0; ${i} < ${v}.length; ${i}++) { ${act(`${v}[${i}]`)} }`,
			() => `for (let ${i}: i32 = 1; ${i} < ${v}.length; ${i}++) { const ${p} = ${v}[${i}]; ${v}[${i}] = ${v}[${i} - 1]; ${v}[${i} - 1] = ${p}; }`,
			() => `${v}.forEach((${p}, ${i}) => { if (${p}.x > ${random(9)}) return; ${act(p)} acc += ${i}; });`,
			() => `if (${v}.length < 9) ${v}.push(${random(2) ? literal() : `${w}[0]`});`,
			() => `if (${v}.length > 2) ${v}.pop();`,
			() => `const ${p} = ${v}.find(q => q.x > ${random(9)}); if (${p} !== undefined) { ${act(p)} }`,
			() => `for (const ${p} of ${v}.filter(q => q.on)) { ${act(p)} }`,
			() => `acc += ${v}.map(q => q.x + ${random(5)}).reduce((sum, x) => sum + x, 0) % 1009;`,
			() => `const ${p} = ${v}[${v}.length - 1]; if (${p} === ${w}[0]) acc += 7; ${act(p)}`,
			() => `let ${p} = ${v}[0]; ${read(p)} ${p} = ${literal()}; ${act(p)} ${v}[0] = ${p};`,
			() => `const ${p} = { inner: ${v}[0], tag: acc % 5 }; ${act(`${p}.inner`)} acc += ${p}.tag;`,
			() => `path.add(${v}[0]); acc += path.total() % 1009;`,
			() => functions.length ? `acc = (acc + ${pick(functions)}(${v}, ${w}[0], acc % 5)) % 1009;` : `acc += ${v}.length;`,
			() => escapes === 'JSON' ? `acc += (JSON.stringify(${v}) ?? '').length;` : escapes === 'chain' ? `acc += ${v}.find(q => q.on)?.x ?? 1;` :
				escapes === 'pattern' ? `for (const { x, y } of ${v}) acc += i32(y * 2) - x;` : `acc += ${v}.length;`,
		])();
	};
	let source = `
		interface Item { x: i32; y: f32; on: boolean;${text ? ' name: string;' : ''} }
		class Path {
			private readonly items: Item[] = [];
			last: Item;
			constructor(first: Item) { this.last = first; }
			add(next: Item): void { this.last = next; if (this.items.length < 9) this.items.push(next); }
			total(): i32 { let sum: i32 = this.last.x; this.items.forEach(p => { sum += p.x; p.y += 0.5; }); return sum % 1009; }
		}
		const path = new Path(${literal()});
		function show(v: Item[]): string { let s = ''; for (const p of v) s += p.x + ':' + p.y + (p.on ? '+' : '-')${text ? ' + p.name' : ''}; return s; }
	`;
	for (let n = 0; n < 5; n++) {
		const lists = ['v'];
		let body = 'let acc: i32 = n;\n';
		if (random(2)) { body += `const own: Item[] = ${list()};\n`; lists.push('own'); }
		for (let k = random(3) + 2; k > 0; k--) body += `{ ${use(lists)} }\n`;
		source += `function step${n}(v: Item[], one: Item, n: i32): i32 {\n${body}${act('one')}\nreturn acc % 1009;\n}\n`;
		functions.push(`step${n}`);
	}
	for (let n = 0; n < 6; n++) {
		source += `const a${n}: Item[] = ${list()}; const b${n}: Item[] = ${random(3) ? list() : `a${n}`};\n`;
		source += `console.log(${pick(functions)}(a${n}, b${n}[0], ${random(9)}), show(a${n}), show(b${n}), path.total());\n`;
	}
	return source;
}

/** Callbacks that leave through every kind of statement, over arrays that can lose elements. */
export function callbackProgram(seed) {
	const { random, pick } = choices(seed);
	const text = random(2) === 0, kind = text ? 'string' : 'i32', generators = random(3) === 0, outside = random(2) === 0;
	const literal = () => text ? `'${'abcde'.slice(0, random(4) + 1)}'` : `${random(9)}`;
	const list = () => `[${Array.from({ length: random(5) + 1 }, literal).join(', ')}]`;
	const made = () => !outside || random(2) ? list() : `JSON.parse<${kind}[]>('${list().replaceAll("'", '"')}')`;
	const number = name => text ? `${name}.length` : name;
	let names = 0;
	const fresh = prefix => `${prefix}_${names++}`;

	// `result` writes the value of one return. `loop` allows break and continue.
	function statement(scope, depth) {
		const { x, i, result, loop } = scope, y = fresh('y'), k = fresh('k');
		const test = () => pick([`${number(x)} > ${random(6)}`, `${i} === ${random(4)}`, `(${i} + ${number(x)}) % 2 === 0`, `seen.length % 3 === ${random(3)}`]);
		const block = (inner = scope, n = random(2) + 1) => Array.from({ length: n }, () => statement(inner, depth - 1)).join(' ');
		const simple = [
			() => `seen += '${pick(['p', 'q', 'r'])}';`,
			() => `seen += ${i};`,
			() => `if (${test()}) ${result()}`,
			() => `if (${test()}) { ${result()} } else seen += '-';`,
			() => scope.shrinks ? `if (${test()} && v.length > 1) v.pop();` : `if (v.length < 9) v.push(${literal()});`,
			...loop ? [() => `if (${test()}) ${pick(['break;', 'continue;'])}`] : [],
		];
		if (depth <= 0) return pick(simple)();
		return pick([...simple,
			() => `if (${test()}) { ${block()} } else { ${block()} }`,
			() => `try { ${block()} } finally { seen += 'f'; ${random(3) ? '' : block({ ...scope, loop: false }, 1)} }`,
			() => `try { ${block()} if (${test()}) throw new Error('${pick(['s', 't'])}'); } catch (error) { seen += error.message; ${block()} }`,
			() => `for (const ${y} of w) { ${block({ ...scope, x: y, loop: true })} }`,
			() => `for (const ${y} of ${generators ? `upto(${random(3) + 1})` : 'w'}) { try { ${block({ ...scope, loop: true })} } finally { seen += '${pick(['g', 'h'])}'; } }`,
			() => `for (let ${k}: i32 = 0; ${k} < ${random(3) + 1}; ${k}++) { ${block({ ...scope, i: k, loop: true })} }`,
			() => `let ${k}: i32 = 0; while (true) { ${k}++; if (${k} > ${random(3) + 1}) ${pick(['break;', result()])} ${block()} }`,
			() => `switch (${i} % 3) { case 0: ${block()} break; case 1: { ${result()} } default: ${block()} }`,
			() => `w.forEach((${y}, ${k}) => { ${block({ x: y, i: k, result: () => 'return;' })} });`,
			() => `if (w.some((${y}, ${k}) => { ${block({ x: y, i: k, result: () => `return ${number(y)} > ${random(6)};` })} return false; })) seen += 's';`,
		])();
	}
	function body(result, shrinks) {
		const scope = { x: 'x', i: 'i', result, shrinks }, k = fresh('k');
		const first = Array.from({ length: random(3) + 1 }, () => statement(scope, 2)).join('\n\t\t');
		return `${first}\n\t\t${pick([result, result,
			() => `try { ${statement(scope, 1)} ${result()} } finally { seen += 'z'; }`,
			() => `let ${k}: i32 = 0; while (true) { ${k}++; ${statement({ ...scope, i: k }, 1)} if (${k} > ${random(4)}) ${result()} }`,
			() => `let ${k}: i32 = 0; do { ${k}++; if (${k} > ${random(4)}) { ${result()} } } while (true);`,
			() => `if (i > ${random(3)}) { ${result()} } else { ${result()} }`,
			() => `for (;;) { try { ${result()} } finally { seen += 'l'; } }`,
		])()}`;
	}
	const flag = () => `return ${pick([`${number('x')} > ${random(6)}`, `i !== ${random(4)}`, 'seen.length % 2 === 0'])};`;
	const same = () => `return ${pick(['x', literal(), text ? "x + '!'" : 'x + i'])};`;
	let source = `
		let seen = '';
		${generators ? 'function* upto(n: i32): Generator<i32, void, void> { try { for (let i: i32 = 0; i < n; i++) yield i; } finally { seen += \'u\'; } }' : ''}
		function show(v: ${kind}[]): string { let s = v.length + ':'; v.forEach((x, i) => { s += i + '=' + x + ' '; }); return s; }
	`;
	const steps = 5;
	for (let n = 0; n < steps; n++) {
		const parts = Array.from({ length: 3 }, () => pick([
			() => `v.forEach((x, i) => {\n\t\t${body(() => 'return;', true)}\n\t});`,
			() => `{ const m = v.map((x, i): ${kind} => {\n\t\t${body(same, true)}\n\t}); out += show(m); v = m; }`,
			() => `out += show(v.filter((x, i) => {\n\t\t${body(flag, true)}\n\t}));`,
			() => `out += v.some((x, i) => {\n\t\t${body(flag, true)}\n\t}) + ' ';`,
			() => `out += v.every((x, i) => {\n\t\t${body(flag, true)}\n\t}) + ' ';`,
			() => `out += v.reduce((a, x, i): i32 => {\n\t\t${body(() => `return ${pick(['a', `(a * 3 + ${number('x')}) % 1009`, 'a + i'])};`, true)}\n\t}, i32(${random(5)})) + ' ';`,
			() => `if (v.length > 0) out += v.reduce((a, x, i) => {\n\t\t${body(() => `return ${pick(['a', 'x'])};`, true)}\n\t}) + ' ';`,
			// These two also visit an element that is missing.
			() => `if (whole(v)) out += String(v.find((x, i) => {\n\t\t${body(flag)}\n\t})) + ' ';`,
			() => `if (whole(v)) out += v.findIndex((x, i) => {\n\t\t${body(flag)}\n\t}) + ' ';`,
		])()).join('\n\t');
		source += `function step${n}(v: ${kind}[], w: ${kind}[]): string {\n\tlet out = '';\n\t${parts}\n\treturn out + show(v);\n}\n`;
	}
	source += `function whole(v: ${kind}[]): boolean { let n: i32 = 0; v.forEach(x => { n++; }); return n === v.length; }\n`;
	for (let n = 0; n < 6; n++) source += `seen = ''; console.log(step${n % steps}(${made()}, ${made()}), seen);\n`;
	return source;
}

/** Class instances in variables, lists, maps, sets, results and fields of each other. */
export function classProgram(seed) {
	const { random, pick } = choices(seed);
	const derived = random(3) > 0, copied = random(2) === 0, computed = !copied && random(2) === 0;
	const escape = random(2) ? pick(['JSON', 'keys', 'pattern', 'literal', 'index', 'chain', 'method']) : '';
	// A part of its own, created by the class or by its constructor.
	const part = pick(['', 'field', 'constructor', 'counted']);
	const make = () => {
		const id = pick([`${random(9)}`, 'acc % 7', 'n']);
		const base = copied || computed ? `new Unit(${id}, ${random(9)}.5)` : 'new Unit()';
		return derived && random(3) === 0 ? copied || computed ? `new Big(${id}, 1.5)` : 'new Big()' : base;
	};
	let names = 0;
	const fresh = prefix => `${prefix}_${names++}`;
	const write = p => pick([
		`${p}.id += ${random(5)};`, `${p}.id++;`, `${p}.weight = ${p}.weight * 0.5 + 1;`, `${p}.on = !${p}.on;`, `${p}.name += '${pick(['a', 'b'])}';`,
		`${p}.id = i32(Math.trunc(${p}.weight * 2)) % 10;`, `${p}.tags.push(${p}.id);`, `${p}.next = ${pick(['spare', 'null', p])};`, `${p}.total = acc % 5;`, `${p}.step(${random(4)});`,
		...part ? [`${p}.part.turn(acc % 6);`, `${p}.part = spare.part;`] : [],
	]);
	const read = p => pick([
		`acc = (acc * 3 + ${p}.id) % 1009;`, `if (${p}.on) acc += i32(Math.trunc(${p}.weight * 2)) % 50;`, `acc += ${p}.name.length % 9;`, `acc += ${p}.score();`,
		`for (const tag of ${p}.tags) acc += tag;`, `const other = after(${p}); if (other !== null) acc += other.id;`, `acc += ${p}.total;`,
		...part ? [`acc += ${p}.part.turns + ${p}.part.dial.at;`] : [],
		...derived ? [`const any: Unit = ${p}; if (any instanceof Big) { const big = any; big.extra++; acc += big.extra; }`] : [],
	]);
	const act = p => random(2) ? `{ ${read(p)} }` : `${write(p)} { ${read(p)} }`;
	const use = () => {
		const p = fresh('p');
		return pick([
			() => `for (const ${p} of list) { ${act(p)} }`,
			() => `if (list.length < 9) list.push(${pick([make(), 'one', 'twin(one)'])});`,
			() => `const ${p} = byName.get('${pick(['a', 'b', 'c'])}'); if (${p}) { ${act(p)} }`,
			() => `byName.set('${pick(['a', 'b', 'c'])}', ${pick([make(), 'one', 'list[0]'])});`,
			() => `for (const [key, ${p}] of byName) { ${act(p)} acc += key.length; }`,
			() => `for (const ${p} of byName.values()) { ${act(p)} }`,
			() => `all.add(${pick([make(), 'one'])}); for (const ${p} of all) { ${act(p)} } if (all.size > 6) all.clear();`,
			() => `byName.forEach((${p}, key) => { ${act(p)} acc += key.length; });`,
			() => `let ${p} = ${pick(['one', 'list[0]'])}; ${read(p).startsWith('const') ? '' : read(p)} ${p} = ${pick([make(), 'twin(one)', 'holder.unit'])}; ${act(p)}`,
			() => `let maybe_${p}: Unit | null = null; if (acc % 2 === 0) maybe_${p} = ${make()}; const ${p} = maybe_${p}; if (${p}) { ${act(p)} }`,
			() => `holder.keep(${pick(['one', make()])}); { ${act('holder.unit')} } acc += holder.changes;`,
			() => `const ${p} = { unit: list[0], tag: acc % 5 }; { ${act(`${p}.unit`)} } acc += ${p}.tag;`,
			() => `const ${p} = list.find(u => u.id > ${random(6)}); if (${p} !== undefined) { ${act(p)} }`,
			() => `const later_${p} = () => { ${act('one')} }; later_${p}(); later_${p}();`,
			() => `const ${p} = list.map(u => u.twice()); acc += ${p}.length + ${p}[0].id;`,
			() => ({
				JSON: `acc += (JSON.stringify(one.tags) ?? '').length % 7; acc += (JSON.stringify(holder.unit.name) ?? '').length % 7;`,
				keys: `acc += Object.keys(one).join().length;`,
				pattern: `const { id, name } = one; acc += id + name.length % 5;`,
				literal: `const ${p}: Named = { name: 'lit' }; const named_${p}: Named[] = [${p}, one]; for (const item of named_${p}) { item.name += '.'; acc += item.name.length % 9; }`,
				index: `const key_${p}: 'id' | 'total' = acc % 2 === 0 ? 'id' : 'total'; one[key_${p}] = 5; acc += one[key_${p}];`,
				chain: `acc += byName.get('b')?.id ?? 1; acc += one.next?.next?.id ?? 2;`,
				method: `acc += one.hook(acc % 9); one.hook = value => value + 2;`,
			})[escape] ?? 'acc += all.size + byName.size;',
		])();
	};
	const fields = "name: string = 'u'; on: boolean = false; tags: i32[] = [1, 2]; next: Unit | null = null; total: i32 = 0;" +
		(part === 'constructor' && (copied || computed) ? ' part: Part;' : part ? ' part: Part = new Part(3);' : '');
	const attach = part === 'constructor' ? ' this.part = new Part(id + 1);' : '';
	const start = copied ? '\tid: i32; weight: f32;\n\tconstructor(id: i32, weight: f32) { this.id = id; this.weight = weight;' + attach + ' }' :
		computed ? '\tid: i32; weight: f32;\n\tconstructor(id: i32, weight: f32) { this.id = id * 2 + 1; this.weight = weight > 4 ? weight : 4.5;' + attach + ' }' :
			'\tid: i32 = 3; weight: f32 = 2.5;';
	let source = `
		interface Named { name: string; }
		${part ? `let made: i32 = 0;
		class Dial { at: i32 = 0; }
		class Part { turns: i32; dial: Dial = new Dial(); constructor(turns: i32) { this.turns = turns;${part === 'counted' ? ' made++;' : ''} } turn(by: i32): void { this.turns += by; this.dial.at = this.turns % 7; } }` : ''}
		class Unit {
			${fields}${escape === 'method' ? ' hook: (value: i32) => i32 = value => value + 1;' : ''}
		${start}
			step(by: i32): void { this.id = (this.id + by) % 97; this.touch(); }
			protected touch(): void { this.on = !this.on; }
			score(): i32 { return this.id % 10 + (this.on ? 1 : 0); }
			twice(): Unit { const copy = twin(this); copy.id = this.id * 2 % 97; return copy; }
		}
		${derived ? `class Big extends Unit { extra: i32 = 4;${random(2) ? ' override score(): i32 { return super.score() + this.extra; }' : ''} grow(): void { this.extra += this.id; } }` : ''}
		class Holder { unit: Unit; changes: i32 = 0; constructor(unit: Unit) { this.unit = unit; } keep(unit: Unit): void { if (this.unit !== unit) this.changes++; this.unit = unit; } }
		function twin(unit: Unit): Unit { const made = ${copied || computed ? 'new Unit(unit.id, unit.weight)' : 'new Unit()'}; made.name = unit.name + unit.name.length; if (made.name.length > 20) made.name = 't'; made.next = unit; return made; }
		function after(unit: Unit): Unit | null { return unit.next; }
		function show(unit: Unit): string { return unit.id + ':' + unit.weight + unit.name + unit.tags.length + (unit.on ? '+' : '-') + (unit.next === null ? '' : unit.next.id) + '/' + unit.total${part ? " + 'p' + unit.part.turns + unit.part.dial.at + 'm' + made" : ''}; }
		let n: i32 = 2, acc: i32 = 1;
		const spare = ${make()}, holder = new Holder(${make()});
	`;
	for (let i = 0; i < 4; i++) {
		source += `function step${i}(list: Unit[], one: Unit, byName: Map<string, Unit>, all: Set<Unit>): i32 {\nlet acc: i32 = ${random(5)};\n`;
		for (let k = random(4) + 3; k > 0; k--) source += `{ ${use()} }\n`;
		source += 'return acc % 1009;\n}\n';
	}
	for (let i = 0; i < 3; i++) {
		source += `const list${i}: Unit[] = [${make()}, ${make()}], byName${i}: Map<string, Unit> = new Map(), all${i}: Set<Unit> = new Set();\n`;
		source += `byName${i}.set('b', list${i}[1]);\n`;
		for (let k = 0; k < 4; k++) source += `console.log(step${random(4)}(list${i}, ${pick([`list${i}[0]`, 'spare', 'holder.unit'])}, byName${i}, all${i}), list${i}.map(show).join(' '), show(holder.unit), byName${i}.size, all${i}.size);\n`;
	}
	return source;
}

/** What Node logs for a program whose values stay exact in binary64. */
export function nodeLogs(source) {
	const logs = [], same = x => x, whole = Math.trunc;
	const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.CommonJS } }).outputText;
	vm.runInNewContext(code, { exports: {}, console: { log: (...values) => logs.push(values.map(String).join(' ')) },
		i32: whole, i16: whole, f32: Math.fround, f64: same, u64: BigInt });
	return logs;
}
