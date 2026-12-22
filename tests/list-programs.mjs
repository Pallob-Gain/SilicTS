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

/** What Node logs for a program whose values stay exact in binary64. */
export function nodeLogs(source) {
	const logs = [], same = x => x, whole = Math.trunc;
	const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.CommonJS } }).outputText;
	vm.runInNewContext(code, { exports: {}, console: { log: (...values) => logs.push(values.map(String).join(' ')) },
		i32: whole, i16: whole, f32: Math.fround, f64: same, u64: BigInt });
	return logs;
}
