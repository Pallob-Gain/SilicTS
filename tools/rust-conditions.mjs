// SilicTS comparison of cfg conditions in Rust sources. Project license not yet selected.
// Host builds take the not(espidf) side of every firmware gate. This scan finds
// an item that some firmware feature list leaves out while a use of the item
// stays. It reads tokens and compares names, so it needs no Rust toolchain. It
// does not know types. A list that changes only the type of an item needs a
// compiler (tests/firmware-runtime-check.test.mjs).
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const open = Object.assign(Object.create(null), { '(': ')', '[': ']', '{': '}' });
const close = new Set([')', ']', '}']);

/** Tokens with line numbers. Comments are gone and a literal is one token. */
function rustTokens(text) {
	const tokens = [];
	const scan = /\s+|\/\/[^\n]*|(\/\*)|(b?r(#*)")|(b?"(?:[^"\\]|\\[\s\S])*"|b?'(?:[^'\\\n]|\\(?:u\{[^}]*\}|x[\da-fA-F]{2}|.))')|('[A-Za-z_]\w*)|((?:r#)?[A-Za-z_]\w*)|(\d[\w]*(?:\.\d[\w]*)?)|(::|=>|->|\.\.=|\.\.|&&|\|\||==|!=|<=|>=|[\s\S])/gy;
	let line = 1, match;
	while (scan.lastIndex < text.length && (match = scan.exec(text))) {
		const at = line;
		let end = scan.lastIndex;
		if (match[1]) {
			for (let depth = 1; depth;) {
				const next = /\/\*|\*\//g;
				next.lastIndex = end;
				const mark = next.exec(text);
				if (!mark) throw new Error('Unclosed comment');
				depth += mark[0] === '/*' ? 1 : -1;
				end = next.lastIndex;
			}
		} else if (match[2]) {
			const mark = '"' + match[3];
			end = text.indexOf(mark, end) + mark.length;
		}
		const value = text.slice(match.index, end);
		scan.lastIndex = end;
		for (const char of value) if (char === '\n') line++;
		if (match[2] || match[4]) tokens.push({ type: 'literal', value, line: at });
		else if (match[5]) tokens.push({ type: 'lifetime', value, line: at });
		else if (match[6]) tokens.push({ type: 'name', value: value.replace(/^r#/, ''), line: at });
		else if (match[7]) tokens.push({ type: 'number', value, line: at });
		else if (match[8]) tokens.push({ type: 'mark', value, line: at });
	}
	return tokens;
}

// A condition is true, false, an atom name, ['not', x], ['all', ...] or ['any', ...].
const all = (...items) => {
	const parts = [];
	for (const item of items) {
		if (item === false) return false;
		if (item === true) continue;
		for (const part of Array.isArray(item) && item[0] === 'all' ? item.slice(1) : [item])
			if (!parts.some(other => same(other, part))) parts.push(part);
	}
	return parts.length === 0 ? true : parts.length === 1 ? parts[0] : ['all', ...parts];
};
const any = (...items) => {
	const parts = [];
	for (const item of items) {
		if (item === true) return true;
		if (item === false) continue;
		for (const part of Array.isArray(item) && item[0] === 'any' ? item.slice(1) : [item])
			if (!parts.some(other => same(other, part))) parts.push(part);
	}
	return parts.length === 0 ? false : parts.length === 1 ? parts[0] : ['any', ...parts];
};
const not = item => typeof item === 'boolean' ? !item : Array.isArray(item) && item[0] === 'not' ? item[1] : ['not', item];
const same = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);

function show(condition) {
	if (typeof condition === 'boolean') return String(condition);
	if (!Array.isArray(condition)) return condition;
	return condition[0] + '(' + condition.slice(1).map(show).join(', ') + ')';
}
function atoms(condition, found = new Set()) {
	if (typeof condition === 'string') found.add(condition);
	else if (Array.isArray(condition)) for (const item of condition.slice(1)) atoms(item, found);
	return found;
}
function evaluate(condition, value) {
	if (typeof condition === 'boolean') return condition;
	if (typeof condition === 'string') return value(condition);
	const [kind, ...items] = condition;
	if (kind === 'not') return !evaluate(items[0], value);
	return kind === 'all' ? items.every(item => evaluate(item, value)) : items.some(item => evaluate(item, value));
}

/** The index of the bracket that closes tokens[start]. */
function closing(tokens, start) {
	let depth = 0;
	for (let index = start; index < tokens.length; index++) {
		if (tokens[index].type !== 'mark') continue;
		if (open[tokens[index].value]) depth++;
		else if (close.has(tokens[index].value) && --depth === 0) return index;
	}
	throw new Error('Unclosed bracket in line ' + tokens[start].line);
}

// The condition that starts at a token and the index behind it. A macro
// parameter stands for an unknown condition.
function parseCondition(tokens, start, end, constant) {
	const name = tokens[start].value;
	if (name === '$') return ['unknown', start + 2];
	if (tokens[start + 1]?.value === '(' && ['all', 'any', 'not'].includes(name)) {
		const stop = closing(tokens, start + 1), items = [];
		for (let index = start + 2; index < stop;) {
			const [item, next] = parseCondition(tokens, index, stop, constant);
			items.push(item);
			index = tokens[next]?.value === ',' ? next + 1 : next;
		}
		return [name === 'not' ? not(items[0]) : (name === 'all' ? all : any)(...items), stop + 1];
	}
	if (tokens[start + 1]?.value === '=') {
		if (tokens[start + 2].value === '$') return ['unknown', start + 4];
		const value = tokens[start + 2].value.slice(1, -1);
		return [constant(name, value), start + 3];
	}
	return [constant(name), start + 1];
}

const itemWords = new Set(['fn', 'impl', 'mod', 'struct', 'enum', 'trait', 'union', 'macro_rules', 'use', 'const', 'static', 'type', 'extern']);

function itemKind(tokens, index, end) {
	for (; index < end; index++) {
		const { value } = tokens[index];
		if (value === 'pub') { if (tokens[index + 1]?.value === '(') index = closing(tokens, index + 1); continue; }
		if (value === 'unsafe') { if (tokens[index + 1]?.value === '{') return; continue; }
		if (value === 'async' || value === 'default') continue;
		if (value === 'const' && ['fn', 'unsafe', 'async', 'extern'].includes(tokens[index + 1]?.value)) continue;
		if (value === 'const' && tokens[index + 1]?.value === '{') return;
		if (value === 'extern' && (tokens[index + 1]?.type === 'literal' || tokens[index + 1]?.value === 'fn')) {
			const abi = tokens[index + 1].type === 'literal' ? 1 : 0;
			if (tokens[index + 1 + abi]?.value === 'fn') { index += abi; continue; }
			return { word: 'extern', at: index };
		}
		if (value === 'macro_rules' && tokens[index + 1]?.value !== '!') return;
		return itemWords.has(value) ? { word: value, at: index } : undefined;
	}
}

/** The end of the item, statement, arm, field or expression that an attribute covers. */
function nodeEnd(tokens, start, end) {
	const item = itemKind(tokens, start, end);
	const bodied = item && !['use', 'const', 'static', 'type'].includes(item.word);
	const first = tokens[start].value;
	const control = ['if', 'match', 'for', 'while', 'loop', 'unsafe', '{'].includes(first) || tokens[start].type === 'lifetime' && tokens[start + 1]?.value === ':';
	let arrow = false, angle = 0;
	const typed = !item && (tokens[start + 1]?.value === ':' || first === 'pub');
	for (let index = start; index < end; index++) {
		const { type, value } = tokens[index];
		if (type !== 'mark') continue;
		if (value === ';') return index + 1;
		if (typed && value === '<') angle++;
		else if (typed && value === '>' && angle) angle--;
		if (value === ',' && !item && !angle) return index + 1;
		if (value === '=>' && !item && !control) {
			arrow = true;
			if (tokens[index + 1].value === '{') {
				const stop = closing(tokens, index + 1);
				if (!['.', '?'].includes(tokens[stop + 1]?.value)) return tokens[stop + 1]?.value === ',' ? stop + 2 : stop + 1;
				index = stop;
			}
			continue;
		}
		if (!open[value]) continue;
		const stop = closing(tokens, index);
		if (value === '{' && !arrow) {
			const next = tokens[stop + 1]?.value;
			// A brace inside a condition or a pattern does not end the statement.
			if (bodied || control && !['else', '.', '?', ...(['{', 'unsafe', 'loop'].includes(first) ? [] : ['{']), '=', '==', '!=', '<', '<=', '>', '>=', '&&', '||'].includes(next))
				return next === ';' && !bodied ? stop + 2 : stop + 1;
		}
		index = stop;
	}
	return end;
}

const upper = /^[A-Z]/;

/**
 * Definitions and uses of names with the condition of each. `crates` maps the
 * name of a crate to its entry file. `constant(name, value)` returns the value
 * of a condition that the target fixes, or the atom that stands for it.
 */
export function scanCrates(crates, constant) {
	const definitions = [], uses = [], imports = [], literals = [], locals = [], macros = new Map();
	const files = new Map();
	const load = file => {
		if (!files.has(file)) files.set(file, rustTokens(readFileSync(file, 'utf8')));
		return files.get(file);
	};
	const visit = (file, condition, module) => {
		const tokens = load(file);
		walk(tokens, 0, tokens.length, { file, condition, module });
	};
	function child(context, name, override) {
		const folder = path.dirname(context.file), base = path.basename(context.file, '.rs');
		if (override) return path.resolve(folder, ...(context.inline ?? []), override);
		const nested = ['lib', 'main', 'mod'].includes(base) ? folder : path.join(folder, base);
		const direct = path.join(nested, ...(context.inline ?? []), name + '.rs');
		return existsSync(direct) ? direct : path.join(nested, ...(context.inline ?? []), name, 'mod.rs');
	}
	function define(context, kind, name, token, extra = {}) {
		definitions.push({ kind, name, condition: context.condition, file: context.file, line: token.line, module: context.module, owner: context.owner, ...extra });
	}
	function use(context, kind, name, token, extra = {}) {
		uses.push({ kind, name, condition: context.condition, file: context.file, line: token.line, module: context.module, owner: context.owner, ...extra });
	}
	function importTree(tokens, index, end, context, prefix = []) {
		// One tree of a use declaration, up to a comma or the end.
		while (index < end) {
			const token = tokens[index];
			if (token.value === '{') {
				const stop = closing(tokens, index);
				for (let at = index + 1; at < stop;) {
					at = importTree(tokens, at, stop, context, prefix);
					if (tokens[at]?.value === ',') at++;
				}
				return stop + 1;
			}
			if (token.value === '*') { imports.push({ ...context, name: '*', path: prefix, line: token.line }); return index + 1; }
			if (token.value === ',') return index;
			if (token.type === 'name') {
				const next = tokens[index + 1]?.value;
				if (next === '::') { prefix = [...prefix, token.value]; index += 2; continue; }
				const alias = next === 'as' ? tokens[index + 2].value : token.value === 'self' ? prefix.at(-1) : token.value;
				const target = token.value === 'self' ? prefix : [...prefix, token.value];
				imports.push({ ...context, name: alias, path: target, line: token.line });
				return next === 'as' ? index + 3 : index + 1;
			}
			index++;
		}
		return index;
	}
	function parameters(tokens, start, end, context) {
		// Conditional parameters and receivers act as locals of the function.
		for (let index = start; index < end;) {
			let condition = context.condition;
			while (tokens[index]?.value === '#') {
				const stop = closing(tokens, index + 1);
				condition = all(condition, attribute(tokens, index + 2, stop));
				index = stop + 1;
			}
			let stop = index, depth = 0;
			for (; stop < end; stop++) {
				if (open[tokens[stop].value]) stop = closing(tokens, stop);
				else if (tokens[stop].value === '<') depth++;
				else if (tokens[stop].value === '>' && depth) depth--;
				else if (tokens[stop].value === ',' && !depth) break;
			}
			const at = tokens[index]?.value === 'mut' ? index + 1 : index;
			if (tokens[at]?.type === 'name' && tokens[at + 1]?.value === ':')
				locals.push({ function: context.function, name: tokens[at].value, condition, outer: condition === context.condition ? undefined : context.condition, from: end, to: Infinity, file: context.file, line: tokens[at].line });
			walk(tokens, index, stop, { ...context, condition });
			index = stop + 1;
		}
	}
	function attribute(tokens, start, end) {
		if (tokens[start].value === 'test') return constant('test');
		return tokens[start].value === 'cfg' ? parseCondition(tokens, start + 2, end, constant)[0] : true;
	}
	function item(tokens, start, end, context) {
		const found = itemKind(tokens, start, end);
		if (!found) return false;
		const { word, at } = found, name = tokens[at + 1];
		if (word === 'use') { importTree(tokens, at + 1, end - 1, context); return true; }
		if (word === 'mod') {
			define(context, 'mod', name.value, name);
			const module = [...context.module, name.value];
			if (tokens[at + 2].value === ';') {
				if (context.condition !== false) visit(child(context, name.value, context.path), context.condition, module);
			} else walk(tokens, at + 3, end - 1, { ...context, module, inline: [...(context.inline ?? []), name.value] });
			return true;
		}
		if (word === 'macro_rules') {
			macros.set(name.value === '!' ? tokens[at + 2].value : name.value, { tokens, start: at + 3, end, file: context.file });
			return true;
		}
		if (word === 'fn') {
			define(context, context.owner ? 'method' : 'fn', name.value, name);
			let index = at + 2;
			while (tokens[index].value !== '(') index++;
			const stop = closing(tokens, index), inner = { ...context, function: { name: name.value, line: name.line, file: context.file }, body: true };
			walk(tokens, at + 2, index, inner);
			parameters(tokens, index + 1, stop, inner);
			walk(tokens, stop + 1, end, inner);
			return true;
		}
		if (word === 'impl' || word === 'trait') {
			let index = at + 1, owner;
			if (word === 'trait') { define(context, 'type', name.value, name); owner = name.value; }
			let depth = 0;
			for (; tokens[index].value !== '{'; index++) {
				const { type, value } = tokens[index];
				if (value === '<') depth++;
				else if (value === '>') depth--;
				else if (value === '->') continue;
				else if (value === 'where') break;
				else if (value === 'for' && !depth) owner = undefined;
				else if (type === 'name' && !depth && word === 'impl') owner = value;
			}
			while (tokens[index].value !== '{') index++;
			walk(tokens, at + 1, index, context);
			walk(tokens, index + 1, end - 1, { ...context, owner });
			return true;
		}
		if (word === 'struct' || word === 'union' || word === 'enum') {
			define(context, 'type', name.value, name, { union: word === 'union' });
			let index = at + 2;
			while (index < end && !['{', '(', ';'].includes(tokens[index].value)) index++;
			walk(tokens, at + 2, index, context);
			if (tokens[index]?.value !== '{') { walk(tokens, index, end, context); return true; }
			members(tokens, index + 1, closing(tokens, index), { ...context, owner: name.value }, word === 'enum' ? 'variant' : 'field');
			return true;
		}
		if (word === 'const' || word === 'static') {
			const target = name.value === 'mut' ? tokens[at + 2] : name;
			if (target.value !== '_') define(context, 'const', target.value, target);
			walk(tokens, at + 2, end, context);
			return true;
		}
		if (word === 'type') {
			define(context, 'type', name.value, name);
			walk(tokens, at + 2, end, context);
			return true;
		}
		// extern "C" { ... }
		let index = at;
		while (index < end && tokens[index].value !== '{') index++;
		walk(tokens, index + 1, end - 1, context);
		return true;
	}
	function members(tokens, start, end, context, kind) {
		for (let index = start; index < end;) {
			let condition = context.condition;
			while (tokens[index]?.value === '#') {
				const stop = closing(tokens, index + 1);
				condition = all(condition, attribute(tokens, index + 2, stop));
				index = stop + 1;
			}
			if (index >= end) return;
			let stop = index, depth = 0;
			for (; stop < end; stop++) {
				if (open[tokens[stop].value]) stop = closing(tokens, stop);
				else if (tokens[stop].value === '<') depth++;
				else if (tokens[stop].value === '>' && depth) depth--;
				else if (tokens[stop].value === ',' && !depth) break;
			}
			if (tokens[index].value === 'pub') index = tokens[index + 1].value === '(' ? closing(tokens, index + 1) + 1 : index + 1;
			define({ ...context, condition }, kind, tokens[index].value, tokens[index]);
			if (kind === 'variant' && tokens[index + 1]?.value === '{') members(tokens, index + 2, closing(tokens, index + 1), { ...context, condition, owner: context.owner + '::' + tokens[index].value }, 'field');
			else walk(tokens, index + 1, stop, { ...context, condition });
			index = stop + 1;
		}
	}
	function literal(tokens, start, context) {
		// Fields of `Name { ... }`, a struct expression or a pattern.
		const stop = closing(tokens, start + 1), fields = [];
		let rest = false;
		for (let index = start + 2; index < stop;) {
			let condition = context.condition;
			while (tokens[index]?.value === '#') {
				const end = closing(tokens, index + 1);
				condition = all(condition, attribute(tokens, index + 2, end));
				index = end + 1;
			}
			if (tokens[index]?.value === '..') { rest = true; break; }
			while (['ref', 'mut'].includes(tokens[index]?.value)) index++;
			if (tokens[index]?.type !== 'name' || ![':', ',', '}'].includes(tokens[index + 1]?.value)) return;
			fields.push({ name: tokens[index].value, condition, line: tokens[index].line });
			for (; index < stop && tokens[index].value !== ','; index++) if (open[tokens[index].value]) index = closing(tokens, index);
			index++;
		}
		literals.push({ name: tokens[start].value === 'Self' ? context.owner : tokens[start].value, fields, rest, condition: context.condition, module: context.module, file: context.file, line: tokens[start].line });
	}
	function walk(tokens, start, end, context) {
		for (let index = start; index < end; index++) {
			const token = tokens[index];
			if (token.value === '#' && token.type === 'mark' && (tokens[index + 1]?.value === '[' || tokens[index + 1]?.value === '!' && tokens[index + 2]?.value === '[')) {
				if (tokens[index + 1].value === '!') {
					const stop = closing(tokens, index + 2);
					context = { ...context, condition: all(context.condition, attribute(tokens, index + 3, stop)) };
					index = stop;
					continue;
				}
				let condition = context.condition, override;
				while (tokens[index]?.value === '#') {
					const stop = closing(tokens, index + 1);
					condition = all(condition, attribute(tokens, index + 2, stop));
					if (tokens[index + 2].value === 'path') override = tokens[index + 4].value.slice(1, -1);
					index = stop + 1;
				}
				if (index >= end) return;
				const stop = Math.min(nodeEnd(tokens, index, end), end);
				if (condition !== false) node(tokens, index, stop, { ...context, condition, path: override }, condition === context.condition ? undefined : context.condition);
				index = stop - 1;
				continue;
			}
			const found = itemKind(tokens, index, end);
			if (found && statementStart(tokens, index, start)) {
				const stop = Math.min(nodeEnd(tokens, index, end), end);
				node(tokens, index, stop, context);
				index = stop - 1;
				continue;
			}
			if (token.type !== 'name') continue;
			name(tokens, index, context);
			if (tokens[index + 1]?.value === '!' && open[tokens[index + 2]?.value]) {
				const macro = macros.get(token.value);
				if (token.value === 'include') {
					// Generated sources have no literal path.
					if (tokens[index + 3].type === 'literal') visit(path.resolve(path.dirname(context.file), tokens[index + 3].value.slice(1, -1)), context.condition, context.module);
				}
				else if (macro && !(context.macros ?? []).includes(token.value))
					walk(macro.tokens, macro.start, macro.end, { ...context, macros: [...(context.macros ?? []), token.value], function: context.function && { ...context.function, line: context.function.line + token.value } });
			}
		}
	}
	function node(tokens, start, end, context, outer) {
		if (item(tokens, start, end, context)) return;
		if (tokens[start].value === 'let' && context.body && outer !== undefined) {
			// The binding is in scope from its end to the end of the block.
			let block = end, depth = 0;
			for (; block < tokens.length && depth >= 0; block++) {
				if (open[tokens[block].value]) depth++;
				else if (close.has(tokens[block].value)) depth--;
			}
			let pattern = start + 1;
			while (pattern < end && !['=', ':', ';'].includes(tokens[pattern].value)) pattern++;
			for (let index = start + 1; index < pattern; index++) {
				if (tokens[index].type === 'name' && !upper.test(tokens[index].value) && !['mut', 'ref'].includes(tokens[index].value) && !['(', '::', '{'].includes(tokens[index + 1]?.value))
					locals.push({ function: context.function, name: tokens[index].value, condition: context.condition, outer, start, pattern, from: end, to: block, file: context.file, line: tokens[index].line });
			}
		}
		walk(tokens, start, end, { ...context, path: undefined, scoped: outer === undefined ? context.scoped : start });
	}
	function statementStart(tokens, index, start) {
		return index === start || ['{', '}', ';', ']', ')'].includes(tokens[index - 1]?.value);
	}
	function name(tokens, index, context) {
		const token = tokens[index], before = tokens[index - 1]?.value, after = tokens[index + 1]?.value;
		if (before === '$') return;
		if (before === '.') {
			const called = after === '(' || after === '::';
			const receiver = tokens[index - 2]?.value === 'self' && tokens[index - 3]?.value !== '.' ? 'self' : undefined;
			use(context, called ? 'method' : 'field', token.value, token, { receiver });
			return;
		}
		if (before === '::') {
			const chain = [];
			for (let at = index - 2; tokens[at]?.type === 'name'; at -= 2) {
				chain.unshift(tokens[at].value);
				if (tokens[at - 1]?.value !== '::') break;
			}
			use(context, 'path', token.value, token, { chain });
		} else if (after === '(' && !['let', 'fn'].includes(before) || after === '::' || upper.test(token.value)) {
			use(context, 'bare', token.value, token, { function: context.function });
		}
		if (upper.test(token.value) && after === '{' && before !== '::' && !context.macros) literal(tokens, index, context);
		if (!context.body || upper.test(token.value) || token.value === '_') return;
		const binding = before === 'let' ? index - 1 : before === 'mut' && tokens[index - 2]?.value === 'let' ? index - 2 : -1;
		if (binding >= 0 && binding === context.scoped) return;
		if (binding >= 0)
			locals.push({ function: context.function, name: token.value, condition: context.condition, from: index, file: context.file, line: token.line });
		else if (before !== '::' && after !== '::' && after !== '!' && after !== ':')
			use(context, 'local', token.value, token, { function: context.function, index });
	}
	for (const [name, file] of Object.entries(crates)) visit(file, true, [name]);
	return { definitions, uses, imports, literals, locals };
}

// Methods of the standard library that a crate also defines for its own types.
// A call on an unknown receiver says nothing about the crate's definition.
const standard = new Set(('upgrade downgrade strong_count weak_count extend truncate expect resize peek insert remove get push pop ' +
	'len clear iter map take replace find split trim join slice concat reverse next clone drain retain swap is_empty as_ptr store load ' +
	'lock write_str keys sub field').split(' '));

/**
 * Uses whose condition can hold while every definition is compiled out.
 * `implied` maps a feature to the features it selects (Cargo.toml), and
 * `exclusive` lists pairs that no build selects together.
 */
export function conditionGaps({ definitions, uses, imports, literals, locals }, { implied = new Map(), exclusive = [] } = {}) {
	const closure = names => {
		const set = new Set(names);
		for (const name of set) for (const next of implied.get(name) ?? []) set.add(next);
		return set;
	};
	// One feature list that satisfies the condition, or undefined.
	function witness(condition) {
		if (condition === false) return;
		const names = [...atoms(condition)];
		if (names.includes('unknown')) return;
		if (names.length > 20) throw new Error('Too many conditions: ' + show(condition));
		for (let mask = 0; mask < 2 ** names.length; mask++) {
			const on = new Set(names.filter((_, index) => mask & 1 << index));
			if (!evaluate(condition, name => on.has(name))) continue;
			const full = closure(on);
			if (names.some(name => full.has(name) && !on.has(name)) || exclusive.some(pair => pair.every(name => full.has(name)))) continue;
			return [...on];
		}
	}
	const gaps = new Map(), proven = new Map();
	function report(kind, use, condition, missing) {
		const id = [kind, use.name, show(use.condition)].join(' ');
		if (!gaps.has(id)) gaps.set(id, { kind, name: use.name, at: [], condition: show(use.condition), definition: show(condition), witness: missing });
		gaps.get(id).at.push(path.basename(use.file) + ':' + use.line);
	}
	function check(kind, use, found, condition = any(...found.map(item => item.condition))) {
		if (!found.length || use.condition === false || condition === true) return;
		const gap = all(use.condition, not(condition)), id = show(gap);
		if (!proven.has(id)) proven.set(id, witness(gap));
		if (proven.get(id)) report(kind, use, condition, proven.get(id));
	}

	const key = (module, name) => module.join('::') + '|' + name;
	const group = (items, id) => {
		const map = new Map();
		for (const item of items) { const at = id(item); if (!map.has(at)) map.set(at, []); map.get(at).push(item); }
		return map;
	};
	const named = group(definitions, item => item.name);
	const free = group(definitions.filter(item => !item.owner && ['fn', 'const', 'type', 'mod'].includes(item.kind)), item => key(item.module, item.name));
	const scope = group(imports, item => key(item.module, item.name));
	const roots = new Set(definitions.map(item => item.module[0]));
	const child = (module, name) => free.get(key(module, name))?.some(item => item.kind === 'mod');
	/** The module that the path names, seen from `module`. */
	function locate(module, segments, seen = new Set()) {
		let at = module, rest = [...segments];
		if (rest[0] === 'crate') { at = [module[0]]; rest.shift(); }
		else if (roots.has(rest[0]) && !child(module, rest[0])) at = [rest.shift()];
		else while (['super', 'self'].includes(rest[0])) if (rest.shift() === 'super') at = at.slice(0, -1);
		for (const name of rest) {
			if (child(at, name)) { at = [...at, name]; continue; }
			const id = key(at, name);
			if (seen.has(id)) return;
			seen.add(id);
			at = (scope.get(id) ?? []).map(item => locate(item.module, item.path, seen)).find(Boolean);
			if (!at) return;
		}
		return at;
	}
	/** Definitions and imports that give the name in a module. */
	function resolve(module, name, seen = new Set()) {
		const id = key(module, name);
		if (seen.has(id)) return [];
		seen.add(id);
		const found = [...free.get(id) ?? [], ...scope.get(id) ?? []];
		for (const glob of scope.get(key(module, '*')) ?? []) {
			const target = locate(glob.module, glob.path);
			if (target) for (const item of resolve(target, name, seen)) found.push({ ...item, condition: all(item.condition, glob.condition) });
		}
		return found;
	}
	function types(module, name, seen = new Set()) {
		const id = key(module, name);
		if (seen.has(id)) return [];
		seen.add(id);
		return resolve(module, name).flatMap(item => {
			if (item.kind) return item.kind === 'type' ? [item] : [];
			const at = locate(item.module, item.path.slice(0, -1));
			return at ? types(at, item.path.at(-1), seen) : [];
		});
	}

	// Bindings of a function that only some lists have, and the reads of such names.
	const place = item => item.function.file + ':' + item.function.line + '|' + item.name;
	const inPattern = (use, item) => use.index >= item.start && use.index < item.pattern;
	const bindings = group(locals.filter(item => item.function), place);
	const conditional = group(locals.filter(item => item.function && item.outer !== undefined), place);
	const reads = uses.filter(use => use.kind === 'local' && use.function && conditional.has(place(use)) && !conditional.get(place(use)).some(item => inPattern(use, item)));
	const first = new Map(reads.map(use => [place(use), use.index]).reverse());
	for (const use of reads) {
		const items = conditional.get(place(use));
		// A name in use before the conditional binding has another binding, such as a match arm.
		if (items.every(item => first.get(place(use)) < item.from)) continue;
		if (bindings.get(place(use)).some(item => item.outer === undefined && item.from <= use.index)) continue;
		check('local', use, items.filter(item => item.from <= use.index && use.index < item.to));
	}
	const inner = new Set(imports.filter(item => item.body).map(item => item.file + '|' + item.name));
	for (const use of uses) {
		if (use.condition === false || use.kind === 'local') continue;
		if (use.kind === 'bare') {
			if (!inner.has(use.file + '|' + use.name) && !(use.function && bindings.has(place(use)))) check('name', use, resolve(use.module, use.name));
		} else if (use.kind === 'path') {
			const last = use.chain.at(-1) === 'Self' ? use.owner : use.chain.at(-1);
			if (!last) continue;
			if (upper.test(last)) check('path', use, (named.get(use.name) ?? []).filter(item => item.owner === last && item.kind !== 'field'));
			else {
				const module = locate(use.module, use.chain);
				if (module) check('path', use, resolve(module, use.name));
			}
		} else {
			let found = (named.get(use.name) ?? []).filter(item => item.kind === use.kind);
			const own = use.receiver && found.filter(item => item.owner === use.owner);
			if (own?.length) found = own;
			else if (use.receiver ? use.kind === 'field' : standard.has(use.name)) continue;
			check(use.kind, use, found);
		}
	}
	for (const item of imports) {
		if (item.name === '*') continue;
		const name = item.path.at(-1), module = locate(item.module, item.path.slice(0, -1));
		if (module) check('import', { ...item, name }, resolve(module, name).filter(other => other !== item));
	}
	const members = group(definitions.filter(item => item.kind === 'field'), item => key(item.module, item.owner));
	for (const literal of literals) {
		const found = types(literal.module, literal.name), homes = new Set(found.map(item => key(item.module, item.name)));
		if (homes.size !== 1 || found.some(item => item.union)) continue;
		const fields = group(members.get([...homes][0]) ?? [], item => item.name), given = group(literal.fields, item => item.name);
		if (![...given.keys()].some(name => fields.has(name))) continue;
		for (const [name, field] of fields) {
			if (literal.rest) break;
			const use = { ...literal, name: literal.name + '.' + name, condition: all(literal.condition, any(...field.map(item => item.condition))) };
			check('missing field', use, field, any(...(given.get(name) ?? []).map(item => item.condition)));
		}
		for (const item of literal.fields) check('field of ' + literal.name, { ...item, file: literal.file }, fields.get(item.name) ?? []);
	}
	return [...gaps.values()];
}

/** Features that a Cargo feature selects, from the [features] tables of the manifests. */
export function impliedFeatures(manifests) {
	const implied = new Map();
	for (const file of manifests) {
		const table = /^\[features\]\r?\n([\s\S]*?)(?=^\[)/m.exec(readFileSync(file, 'utf8'))[1].replace(/#.*$/gm, '');
		for (const [, name, list] of table.matchAll(/^([\w-]+)\s*=\s*\[([^\]]*)\]/gm)) {
			if (name === 'default') continue;
			const next = implied.get(name) ?? new Set();
			for (const [, item] of list.matchAll(/"([^"]+)"/g)) if (!item.startsWith('dep:')) next.add(item.split('/').at(-1));
			next.delete(name);
			implied.set(name, next);
		}
	}
	return implied;
}

/** The value of a condition that the ESP32-S3 fixes, or the atom of a feature or a build-script selection. */
export function chipCondition(name, value) {
	// Only host builds select these two.
	if (name === 'feature') return !['simulation', 'ownership-audit'].includes(value) && value;
	if (name.startsWith('uvm_')) return name;
	const target = { target_os: 'espidf', target_pointer_width: '32', target_endian: 'little', target_arch: 'xtensa' };
	return name in target ? target[name] === value : name === 'unix';
}
