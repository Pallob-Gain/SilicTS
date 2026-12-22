// SilicTS opt-in HTML JSX lowering. Project license not selected.
import path from 'node:path';
import ts from 'typescript';

const marker = /@jsxImportSource\s+@(silicts|uvm)\/ssr(?:\s|\*\/|$)/;
const voidTags = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '));
const htmlTags = new Set('html head title body address article aside footer header h1 h2 h3 h4 h5 h6 hgroup main nav section search blockquote div dl dt dd figure figcaption hr li menu ol p pre ul a abbr b bdi bdo br cite code data dfn em i kbd mark q rp rt ruby s samp small span strong sub sup time u var wbr area audio img map track video picture source caption col colgroup table tbody td tfoot th thead tr button datalist fieldset form input label legend meter optgroup option output progress select textarea details dialog summary slot template base link meta iframe noscript'.split(' '));
const booleans = new Set('allowfullscreen async autofocus autoplay checked controls default defer disabled formnovalidate hidden inert ismap itemscope loop multiple muted nomodule novalidate open playsinline readonly required reversed selected'.split(' '));
const urls = new Set(['href', 'src', 'action', 'formaction', 'poster', 'cite', 'background', 'longdesc', 'manifest']);
const forbiddenAttributes = new Set(['srcdoc', 'dangerouslysetinnerhtml', 'innerhtml', 'style', 'srcset', 'http-equiv']);
const scalarMethods = new Set(['charAt', 'charCodeAt', 'slice', 'substring', 'indexOf', 'includes', 'startsWith', 'endsWith', 'trim', 'toLowerCase', 'toUpperCase', 'replace', 'toString']);
const quietOperators = new Set([ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken, ts.SyntaxKind.AsteriskToken,
	ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
	ts.SyntaxKind.LessThanToken, ts.SyntaxKind.LessThanEqualsToken, ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.GreaterThanEqualsToken,
	ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken]);
const mathMethods = new Set(['abs', 'ceil', 'floor', 'round', 'trunc', 'min', 'max', 'sqrt', 'pow']);
export function isHtmlSource(text) { return marker.test(text); }

/** Source-to-source language lowering, before checking/ordinary bytecode generation.
 * No HTML or application source is evaluated by the compiler or host. */
export function lowerHtmlSource(text, fileName, readFile) {
	if (!isHtmlSource(text)) return text;
	const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TSX);
	const fail = (node, message) => {
		const position = source.getLineAndCharacterOfPosition(node.getStart(source));
		throw new Error(`${fileName}:${position.line + 1}:${position.character + 1}: SSR: ${message}`);
	};
	const functions = new Map(), imported = new Set(), listNames = new Set();
	for (const statement of source.statements) {
		if (ts.isImportDeclaration(statement)) {
			const clause = statement.importClause;
			if (clause?.isTypeOnly || (clause?.namedBindings && ts.isNamedImports(clause.namedBindings) && clause.namedBindings.elements.every(item => item.isTypeOnly))) continue;
			const module = statement.moduleSpecifier.text;
			if (/^@(silicts|uvm)\/ssr$/.test(module)) {
				if (!clause?.namedBindings || !ts.isNamedImports(clause.namedBindings) || clause.name) fail(statement, 'Import only each from the SSR module inside components');
				for (const item of clause.namedBindings.elements) {
					if ((item.propertyName ?? item.name).text !== 'each') fail(item, 'Only the lazy each helper may execute in a component');
					listNames.add(item.name.text);
				}
			} else if (module.startsWith('.')) {
				const base = path.resolve(path.dirname(fileName), module);
				const contents = [base, `${base}.jsx`, `${base}.tsx`, path.join(base, 'index.jsx'), path.join(base, 'index.tsx')].map(name => readFile(name)).find(value => value !== undefined);
				if (contents === undefined || !isHtmlSource(contents)) fail(statement, 'Runtime component imports must come from another module marked @jsxImportSource @silicts/ssr');
				if (clause?.name) imported.add(clause.name.text);
				if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) for (const item of clause.namedBindings.elements) imported.add(item.name.text);
				else if (clause?.namedBindings) fail(statement, 'Use named or default component imports');
			} else fail(statement, 'Components accept plain request data; device and other runtime imports belong in the request handler');
		} else if (ts.isFunctionDeclaration(statement) && statement.name) {
			functions.set(statement.name.text, statement);
		} else if (ts.isVariableStatement(statement)) {
			if (!(statement.declarationList.flags & ts.NodeFlags.Const)) fail(statement, 'Module values must be immutable primitive constants');
			for (const declaration of statement.declarationList.declarations) {
				if (!declaration.initializer || ![ts.SyntaxKind.StringLiteral, ts.SyntaxKind.NumericLiteral, ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(declaration.initializer.kind)) fail(declaration, 'Module values must be immutable primitive constants');
			}
		} else if (!ts.isInterfaceDeclaration(statement) && !ts.isTypeAliasDeclaration(statement) && !ts.isEmptyStatement(statement)) fail(statement, 'HTML modules contain synchronous function components and types');
	}
	const calls = new Map();
	function validate(node, owner) {
		if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && ts.isIdentifier(node.tagName) && functions.has(node.tagName.text)) calls.get(owner)?.add(node.tagName.text);
		if (ts.isFunctionLike(node) && node.modifiers?.some(item => item.kind === ts.SyntaxKind.AsyncKeyword)) fail(node, 'Components are synchronous; await device data in the request handler');
		if (ts.isCallExpression(node)) {
			const callee = node.expression;
			let allowed = false;
			if (ts.isIdentifier(callee)) {
				allowed = functions.has(callee.text) || imported.has(callee.text) || listNames.has(callee.text) || ['String', 'Number', 'Boolean'].includes(callee.text);
				if (functions.has(callee.text)) calls.get(owner)?.add(callee.text);
			} else if (ts.isPropertyAccessExpression(callee)) {
				const base = callee.expression;
				allowed = ts.isIdentifier(base) && base.text === 'Math' ? mathMethods.has(callee.name.text)
					: ts.isIdentifier(base) && base.text === 'Number' ? ['isFinite', 'isNaN', 'isInteger'].includes(callee.name.text)
					: scalarMethods.has(callee.name.text);
			}
			if (!allowed) fail(node, 'Only pure scalar helpers and components may execute while rendering; use each(items, mapper) for lists');
		}
		if (ts.isNewExpression(node) || ts.isAwaitExpression(node) || ts.isYieldExpression(node) || ts.isDeleteExpression(node) ||
			ts.isThrowStatement(node) || ts.isTryStatement(node) || ts.isClassDeclaration(node) || ts.isForStatement(node) ||
			ts.isForOfStatement(node) || ts.isForInStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node) ||
			ts.isGetAccessor(node) || ts.isSetAccessor(node) || ts.isMethodDeclaration(node) || ts.isSpreadAssignment(node) ||
			(ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) ||
			((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator))) fail(node, 'Component rendering must be free of mutation, hardware effects, and unbounded work');
		if (ts.isVariableDeclarationList(node) && !(node.flags & ts.NodeFlags.Const)) fail(node, 'Use const data inside components');
		if (ts.isExpressionStatement(node) && !ts.isStringLiteral(node.expression)) fail(node, 'Component expression statements are not data-only rendering');
		ts.forEachChild(node, child => validate(child, owner));
	}
	for (const [name, declaration] of functions) { calls.set(name, new Set()); validate(declaration, name); }
	const active = new Set(), checked = new Set();
	function checkCycle(name) {
		if (active.has(name)) fail(functions.get(name), 'Recursive render helpers are unsupported');
		if (checked.has(name)) return;
		active.add(name); for (const next of calls.get(name)) checkCycle(next); active.delete(name); checked.add(name);
	}
	for (const name of functions.keys()) checkCycle(name);
	const prefix = '__silicts_html_';
	if (text.includes(prefix)) fail(source, 'Reserved HTML compiler identifier');
	const js = /\.jsx$/i.test(fileName);
	const writer = `${prefix}writer`;
	const quote = JSON.stringify;
	let nodes = 0, chunks = 0;
	function wait(expression) {
		const pending = `${prefix}pending${chunks++}`;
		return `{ const ${pending} = ${expression}; if (${pending} !== undefined) await ${pending}; }`;
	}
	function entities(value, node) {
		return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name) => {
			const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
			if (Object.hasOwn(named, name)) return named[name];
			if (name.startsWith('#')) {
				const point = Number.parseInt(name.slice(name[1]?.toLowerCase() === 'x' ? 2 : 1), name[1]?.toLowerCase() === 'x' ? 16 : 10);
				if (point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff)) return String.fromCodePoint(point);
			}
			fail(node, `Unsupported HTML entity ${whole}; use a Unicode character or numeric entity`);
		});
	}
	const escape = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
	const escapeAttribute = value => escape(value).replaceAll('"', '&quot;').replaceAll("'", '&#39;');
	function literal(node) {
		if (!node) return undefined;
		if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node)) return literal(node.expression);
		if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return { value: node.text };
		if (ts.isNumericLiteral(node)) return { value: Number(node.text.replaceAll('_', '')) };
		if (node.kind === ts.SyntaxKind.TrueKeyword) return { value: true };
		if (node.kind === ts.SyntaxKind.FalseKeyword) return { value: false };
		if (node.kind === ts.SyntaxKind.NullKeyword) return { value: null };
		if (ts.isPrefixUnaryExpression(node) && ts.isNumericLiteral(node.operand) && [ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken].includes(node.operator)) {
			const value = Number(node.operand.text.replaceAll('_', ''));
			return { value: node.operator === ts.SyntaxKind.MinusToken ? -value : value };
		}
		return undefined;
	}
	function literalUrl(value, node) {
		// Same policy as the executable SDK; only an AST scalar literal reaches
		// this path. Runtime expressions retain the SDK check and evaluation order.
		if (value !== value.trim()) fail(node, 'URL contains leading or trailing whitespace');
		for (let index = 0; index < value.length; index++) {
			const code = value.charCodeAt(index);
			if (code <= 32 || code === 127 || code === 92) fail(node, 'URL contains forbidden whitespace or control characters');
		}
		const colon = value.indexOf(':');
		if (colon < 0) return;
		const slash = value.indexOf('/'), query = value.indexOf('?'), fragment = value.indexOf('#');
		if ((slash >= 0 && slash < colon) || (query >= 0 && query < colon) || (fragment >= 0 && fragment < colon)) return;
		const scheme = value.slice(0, colon).toLowerCase();
		if (scheme !== 'http' && scheme !== 'https') fail(node, 'URL scheme is not allowed');
	}
	function staticAttribute(name, value, node) {
		if (value === null) return '';
		if (booleans.has(name)) {
			if (typeof value !== 'boolean') fail(node, 'Boolean attribute requires a Boolean');
			return value ? ' ' + name : '';
		}
		const text = String(value);
		if (urls.has(name)) literalUrl(text, node);
		return ' ' + name + '="' + escapeAttribute(text) + '"';
	}
	function externalScript(opening, children) {
		const attributes = new Map();
		for (const property of opening.attributes.properties) {
			if (!ts.isJsxAttribute(property)) fail(property, 'External script attributes must be explicit');
			const name = property.name.getText(source);
			if (!['src', 'defer'].includes(name) || attributes.has(name)) fail(property, 'External script accepts exactly one src and defer attribute');
			const value = !property.initializer ? { value: true }
				: ts.isStringLiteral(property.initializer) ? { value: entities(property.initializer.text, property) }
				: ts.isJsxExpression(property.initializer) ? literal(property.initializer.expression) : undefined;
			if (!value) fail(property, 'External script attributes must be literals');
			attributes.set(name, value.value);
		}
		const src = attributes.get('src');
		// Only packaged, same-origin paths: no URL authority, percent escapes,
		// traversal, query or fragment. Browser code stays in a separate asset.
		if (typeof src !== 'string' || !/^\/(?:[A-Za-z0-9._~-]+\/)*[A-Za-z0-9._~-]+$/.test(src)
			|| src.split('/').some(part => part === '.' || part === '..')) fail(opening, 'External script src must be a literal same-origin root path');
		if (attributes.get('defer') !== true) fail(opening, 'External script requires literal defer');
		if (children.some(child => !ts.isJsxText(child) || child.text.trim())) fail(opening, 'Inline script content is unsupported; use an empty deferred external script');
		return '<script src="' + escapeAttribute(src) + '" defer></script>';
	}
	function expression(node) {
		const start = ts.isSourceFile(node) ? 0 : node.getStart(source);
		const edits = [];
		function visit(value) {
			if (ts.isJsxElement(value) || ts.isJsxSelfClosingElement(value) || ts.isJsxFragment(value)) edits.push({ start: value.getStart(source), end: value.end, value: template(value) });
			else ts.forEachChild(value, visit);
		}
		visit(node);
		let result = text.slice(start, node.end);
		for (const edit of edits.reverse()) result = result.slice(0, edit.start - start) + edit.value + result.slice(edit.end - start);
		return result;
	}
	// Component data is an immutable copy, so only an exception can reveal when
	// an expression ran. Reading fields and combining scalars cannot throw one.
	// A checked index, a division, a method or a component can stop rendering.
	// Those keep their place after all earlier output.
	function quiet(node) {
		if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node)) return quiet(node.expression);
		if (ts.isIdentifier(node) || literal(node) !== undefined) return true;
		if (ts.isPropertyAccessExpression(node)) return quiet(node.expression);
		if (ts.isTemplateExpression(node)) return node.templateSpans.every(span => quiet(span.expression));
		if (ts.isConditionalExpression(node)) return quiet(node.condition) && quiet(node.whenTrue) && quiet(node.whenFalse);
		if (ts.isTypeOfExpression(node)) return quiet(node.expression);
		if (ts.isPrefixUnaryExpression(node)) return quiet(node.operand);
		if (ts.isBinaryExpression(node)) return quietOperators.has(node.operatorToken.kind) && quiet(node.left) && quiet(node.right);
		return ts.isCallExpression(node) && ts.isIdentifier(node.expression) && ['String', 'Number', 'Boolean'].includes(node.expression.text) &&
			!functions.has(node.expression.text) && !imported.has(node.expression.text) && node.arguments.length === 1 && quiet(node.arguments[0]);
	}
	const named = name => `${prefix}${name}`;
	// Join adjacent static text, short children and attributes in one local
	// string. It never exceeds a writer chunk, and it is handed over before
	// anything else runs. Each line carries the number of its dynamic parts.
	function statements(pieces) {
		const result = [];
		let text = '', run;
		const send = value => `if (${writer}.tryWrite === undefined || !${writer}.tryWrite(${value})) await ${writer}.write(${value});`;
		const literalText = () => {
			if (!text) return;
			if (!run) result.push({ code: send(quote(text)), weight: 1 });
			else run.code.push(`if (${run.name}.length > ${256 - text.length}) { ${send(run.name)} ${run.name} = ${quote(text)}; } else ${run.name} += ${quote(text)};`);
			text = '';
		};
		const flush = () => {
			literalText();
			if (run) result.push({ code: `{ let ${run.name} = ${quote(run.first)};\n${run.code.join('\n')}\n${wait(`${named('write')}(${writer}, ${run.name})`)} }`, weight: run.weight });
			run = undefined;
		};
		for (const piece of pieces) {
			if (typeof piece === 'string') { flush(); result.push({ code: piece, weight: 1 }); continue; }
			if (piece.raw === undefined) {
				if (run?.weight === 6) flush();
				if (run) literalText();
				else { run = { name: named(`text${chunks++}`), first: text, code: [], weight: 0 }; text = ''; }
				run.code.push(piece.append(run.name));
				run.weight++;
				continue;
			}
			// Coalesce across tags, literal attributes, and text before grouping
			// functions. Constants obey the writer limit without runtime slicing.
			for (const character of piece.raw) {
				if (text.length + character.length > 256) literalText();
				text += character;
			}
		}
		flush();
		return result;
	}
	function append(name, value, fits, slow) {
		const input = named(`value${chunks}`), part = named(`part${chunks++}`);
		return `{ const ${input} = ${value}; const ${part} = ${fits(input, `${name}.length`)}; if (${part} !== undefined) ${name} += \`\${${part}}\`; else { await ${slow(name, input)}; ${name} = ''; } }`;
	}
	function closure(pieces, withWriter = false) {
		let parts = statements(pieces);
		// Bound registers in each generated function, even for large static pages.
		while (parts.reduce((sum, part) => sum + part.weight, 0) > 6) {
			const grouped = [];
			for (let index = 0; index < parts.length;) {
				const code = [];
				for (let weight = 0; index < parts.length && weight + parts[index].weight <= 6; index++) {
					weight += parts[index].weight;
					code.push(parts[index].code);
				}
				const name = `${prefix}chunk${chunks++}`;
				grouped.push({ code: `{ const ${name} = async () => {\n${code.join('\n')}\n}; await ${name}(); }`, weight: 1 });
			}
			parts = grouped;
		}
		const argument = withWriter ? js ? `/** @type {import('@silicts/ssr').Writer} */ ${writer}` : `${writer}: import('@silicts/ssr').Writer` : '';
		return `async (${argument}) => {\n${parts.map(part => part.code).join('\n')}\n}`;
	}
	function template(node) { return `(${closure(emit(node, 0), true)})`; }
	function emit(node, depth) {
		if (++nodes > 16384 || depth > 24) fail(node, 'HTML template exceeds compile-time size/depth limits');
		const lines = [], raw = value => { if (value) lines.push({ raw: value }); };
		if (ts.isJsxText(node)) { raw(escape(entities(node.text, node))); return lines; }
		if (ts.isJsxExpression(node)) {
			if (node.dotDotDotToken) fail(node, 'Spread children are unsupported; use each');
			if (node.expression) {
				const constant = literal(node.expression);
				if (constant !== undefined) {
					if (constant.value !== null && typeof constant.value !== 'boolean') raw(escape(String(constant.value)));
				} else if (quiet(node.expression)) {
					const value = expression(node.expression);
					lines.push({ append: name => append(name, value, (input, used) => `${prefix}scalar(${input}, ${used})`,
						(before, input) => `${prefix}ordered(${writer}, ${before}, ${input})`) });
				} else lines.push(wait(`${prefix}child(${writer}, ${expression(node.expression)})`));
			}
			return lines;
		}
		if (ts.isJsxFragment(node)) { for (const child of node.children) lines.push(...emit(child, depth + 1)); return lines; }
		const opening = ts.isJsxElement(node) ? node.openingElement : node;
		const tag = opening.tagName.getText(source), children = ts.isJsxElement(node) ? node.children : [];
		if (!/^[A-Za-z][A-Za-z0-9-]*$/.test(tag)) fail(opening, 'Use a literal HTML tag or a named function component');
		const component = /^[A-Z]/.test(tag);
		if (component && !functions.has(tag) && !imported.has(tag)) fail(opening, 'Function components must be declared or imported from an HTML module');
		if (!component && tag === 'script') { raw(externalScript(opening, children)); return lines; }
		if (!component && tag === 'style') fail(opening, 'Initial SSR uses external CSS; inline script/style elements are unsupported');
		if (!component && !htmlTags.has(tag)) fail(opening, `Unsupported HTML tag ${tag}; SVG/MathML and custom elements are outside the initial renderer`);
		const props = [];
		if (!component) raw('<' + tag);
		for (const property of opening.attributes.properties) {
			if (!ts.isJsxAttribute(property)) fail(property, 'Spread attributes are unsupported; pass attributes explicitly');
			const name = property.name.getText(source), lower = name.toLowerCase();
			if (!/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(name)) fail(property, 'Unsupported HTML attribute name');
			if (!component && (lower.startsWith('on') || forbiddenAttributes.has(lower))) fail(property, `Attribute ${name} is not allowed; use CSS classes and ordinary forms/links`);
			const value = !property.initializer ? 'true' : ts.isStringLiteral(property.initializer) ? quote(entities(property.initializer.text, property))
				: ts.isJsxExpression(property.initializer) && property.initializer.expression ? expression(property.initializer.expression) : undefined;
			if (value === undefined) fail(property, 'Attribute needs a scalar expression');
			if (component) props.push(`${quote(name)}: ${value}`);
			else {
				const attribute = name === 'className' ? 'class' : name === 'htmlFor' ? 'for' : lower;
				const constant = !property.initializer ? { value: true }
					: ts.isStringLiteral(property.initializer) ? { value: entities(property.initializer.text, property) }
					: ts.isJsxExpression(property.initializer) ? literal(property.initializer.expression) : undefined;
				if (constant !== undefined) raw(staticAttribute(attribute, constant.value, property));
				else if (!urls.has(attribute) && quiet(property.initializer.expression)) {
					const flag = booleans.has(attribute);
					lines.push({ append: name => append(name, value, (input, used) => `${prefix}scalarAttribute(${quote(attribute)}, ${input}, ${flag}, ${used})`,
						(before, input) => `${prefix}orderedAttribute(${writer}, ${before}, ${quote(attribute)}, ${input}, ${flag})`) });
				} else lines.push(wait(`${prefix}attribute(${writer}, ${quote(attribute)}, ${value}, ${booleans.has(attribute)}, ${urls.has(attribute)})`));
			}
		}
		if (component) {
			if (children.length) props.push(`children: (${closure(children.flatMap(child => emit(child, depth + 1)), true)})`);
			lines.push(wait(`${prefix}child(${writer}, ${tag}({${props.join(', ')}}))`));
		} else {
			if (voidTags.has(tag) && children.some(child => !ts.isJsxText(child) || child.text.trim())) fail(node, `Void element ${tag} cannot contain children`);
			raw('>');
			if (!voidTags.has(tag)) { for (const child of children) lines.push(...emit(child, depth + 1)); raw('</' + tag + '>'); }
		}
		return lines;
	}
	const transformed = expression(source);
	const helpers = ['child', 'attribute', 'write', 'scalar', 'ordered', 'scalarAttribute', 'orderedAttribute'];
	return `import { ${helpers.map(name => `${name} as ${prefix}${name}`).join(', ')} } from '@silicts/ssr';\n${transformed}`;
}
