// SilicTS N1 checker validation corpus (§§3–4). Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import { check, checkFiles } from './helpers/numeric-machine.mjs';
import { convert, convertConstant, typedOperation } from '../compiler/numeric-rules.mjs';
import fixture from './fixtures/numeric-inference.json' with { type: 'json' };

const parameters = 'words:u32[], bytes:Uint8Array, wide:i64[], big:u64[], sizes:usize[], signed:i16[], ' +
	'samples:Float32Array, doubles:f64[], raw:int, x:f32';

test('§3.2 complete assignment examples and independent inference goldens', () => {
	for (const [source, want] of fixture.assignments) {
		const r = check('function f(' + parameters + '){' + source + '}');
		if (want === '98016') {
			assert.ok(r.codes.includes(98016), source);
			continue;
		}
		assert.deepEqual(r.codes, [], source);
		for (const pair of want.split(' ')) {
			const [name, type] = pair.split(':');
			assert.equal(r.bindings[name], type, source);
		}
	}
});

test('§4.2 every ordered pair is selected by the expression checker for each pointer width', () => {
	const narrow = ['i8','u8','i16','u16'];
	const types = [...narrow, 'i32','u32','i64','u64','f32','f64','isize','usize'];
	const args = types.map(t => 'a_' + t + ':' + t);
	const ops = types.flatMap(a => types.map(b => ['a_' + a + ' + a_' + b, a, b]));
	const source = 'function f(' + args.join(',') + '){' + ops.map(([s]) => s + ';').join('') + '}';
	for (const pointer of [32,64]) {
		const r = check(source, { pointer });
		assert.deepEqual(r.codes, []);
		const u = pointer === 32 ? 'i64' : 'usize', i = pointer === 32 ? 'u32' : 'isize';
		const matrix = {
			i32:   ['i32','u32','i64','u64','f32','f64','isize','usize'],
			u32:   ['u32','u32','i64','u64','f32','f64',i,      'usize'],
			i64:   ['i64','i64','i64','u64','f32','f64','i64',  u],
			u64:   ['u64','u64','u64','u64','f32','f64','u64',  'u64'],
			f32:   ['f32','f32','f32','f32','f32','f64','f32',  'f32'],
			f64:   ['f64','f64','f64','f64','f64','f64','f64',  'f64'],
			isize: ['isize',i,  'i64','u64','f32','f64','isize','usize'],
			usize: ['usize','usize',u,'u64','f32','f64','usize','usize'],
		};
		const promoted = t => narrow.includes(t) ? 'i32' : t;
		for (const [s, a, b] of ops)
			assert.equal(r.kinds[s], matrix[promoted(a)][Object.keys(matrix).indexOf(promoted(b))], pointer + ': ' + s);
	}
});

test('module storage width stays fixed regardless of entry point or consumer writes', () => {
	const sources = {
		'lib.ts': 'export class Device { value=0; store(x:u32){this.value=x;} }',
		'first.ts': "import {Device} from './lib'; const box=new Device();box.value=1;",
		'second.ts': "import {Device} from './lib'; const box=new Device();box.value=1.5;",
	};
	const inspect = file => {
		const r = checkFiles(file, sources);
		assert.deepEqual(r.codes, []);
		const lib = r.program.getSourceFiles().find(f => f.fileName.endsWith('lib.ts'));
		assert.ok(lib);
		assert.equal(r.raw.bindings.get(lib.statements[0].members[0]), 'u32');
		assert.equal(r.kinds['box.value'], 'u32');
		assert.deepEqual(r.diagnostics.map(d => d.code), file === 'first.ts' ? [] : [98106]);
		return [...r.raw.kinds].filter(([node]) => node.getSourceFile() === lib).map(([n,k]) => [n.getText(),k]);
	};
	assert.deepEqual(inspect('first.ts'), inspect('second.ts'));
});

// The public lowerer still runs the old dialect. Exercise only the small
// grammar of the checked-in kernels using the checker's expression widths
// and the same target-independent arithmetic primitives as constant folding.
// Unsupported syntax and absent kinds fail the test, never fall back to JS.
function evaluate(r, inputs) {
	const env = new Map(), { kinds, bindings, constant } = r.raw;
	const kind = node => {
		const type = kinds.get(node);
		assert.ok(type, 'Missing width for ' + node.getText());
		return type;
	};
	function store(name, value, type) {
		const stored = convert(value, type);
		env.set(name, stored);
		return stored;
	}
	function expr(node) {
		const c = constant(node);
		if (c) return convertConstant(c, kind(node));
		if (ts.isIdentifier(node)) {
			const v = env.get(node.text);
			assert.equal(v?.kind, kind(node), node.getText());
			return v;
		}
		if (ts.isParenthesizedExpression(node)) return expr(node.expression);
		if (ts.isElementAccessExpression(node) || ts.isPropertyAccessExpression(node)) {
			const array = inputs[node.expression.text];
			const key = node.name?.text ?? Number(expr(node.argumentExpression).value);
			return convert({kind:'f64', value:array[key]}, kind(node));
		}
		if (ts.isConditionalExpression(node)) return convert(expr(expr(node.condition).value ? node.whenTrue : node.whenFalse),kind(node));
		if (ts.isCallExpression(node) && node.expression.name?.text === 'reduce') {
			const [fn, seed] = node.arguments;
			const [sum, item] = fn.parameters;
			const type = bindings.get(sum);
			let current = store(sum.name.text, expr(seed), type);
			for (const x of inputs[node.expression.expression.text]) {
				store(item.name.text, {kind:'f64',value:x}, bindings.get(item));
				current = store(sum.name.text, expr(fn.body), type);
			}
			return current;
		}
		if (ts.isPostfixUnaryExpression(node) && node.operator === ts.SyntaxKind.PlusPlusToken) {
			const old = expr(node.operand);
			store(node.operand.text, typedOperation('+', old, {kind:'i32',value:1n}), kind(node));
			return old;
		}
		let result;
		if (ts.isPrefixUnaryExpression(node)) result = typedOperation(ts.tokenToString(node.operator),expr(node.operand));
		else if (ts.isCallExpression(node) && node.expression.getText() === 'Math.imul')
			result = typedOperation('imul', expr(node.arguments[0]), expr(node.arguments[1]));
		else if (ts.isBinaryExpression(node)) {
			const op = ts.tokenToString(node.operatorToken.kind);
			if (ts.isAssignmentOperator(node.operatorToken.kind)) {
				const value = op === '=' ? expr(node.right) : typedOperation(op.slice(0,-1), expr(node.left), expr(node.right));
				return store(node.left.text, value, kind(node));
			}
			result = typedOperation(op, expr(node.left), expr(node.right));
		} else assert.fail('Unsupported corpus expression: ' + node.getText());
		if (result.kind !== 'bool') assert.equal(result.kind, kind(node), node.getText());
		return result;
	}
	let budget = 10000;
	function run(node) {
		assert.ok(--budget > 0, 'Nonterminating numeric test loop');
		if (ts.isBlock(node)) node.statements.forEach(run);
		else if (ts.isVariableStatement(node)) run(node.declarationList);
		else if (ts.isVariableDeclarationList(node)) {
			for (const d of node.declarations) store(d.name.text,expr(d.initializer),bindings.get(d));
		} else if (ts.isForStatement(node)) {
			for (run(node.initializer); expr(node.condition).value; expr(node.incrementor)) run(node.statement);
		} else if (ts.isExpressionStatement(node)) expr(node.expression);
		else assert.fail('Unsupported corpus statement: ' + node.getText());
	}
	run(r.source.statements[0].body);
	return env.get('result').value;
}

test('hashes, filters, coupled accumulators and reduce match Node or request an annotation', () => {
	const table = Array.from({length:256}, (_, n) => {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? (0xEDB88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
		return c;
	});
	const inputs = {
		bytes: new TextEncoder().encode('123456789 temperature-sensor'), table,
		shorts: [-5,300,32767,-32768,12,-1], samples: new Float32Array([5,10,15,20]), words: [10,20,30],
	};
	const mustReject = ['crc -1','crc ~0','crc 0, inverted','fnv1a imul','fnv1a imul one line','murmur mix','reduce mixed'];
	for (const [name, body] of fixture.programs) {
		const r = check('function sample(bytes:Uint8Array, table:u32[], shorts:i16[], samples:Float32Array, words:u32[]){' + body + '}');
		if (mustReject.includes(name)) {
			assert.ok(r.codes.includes(98016), name + ': ' + r.codes);
			continue;
		}
		assert.deepEqual(r.codes, [], name);
		const js = ts.transpileModule(body, { compilerOptions:{ target:ts.ScriptTarget.ESNext } }).outputText;
		// ECMAScript computes arithmetic in double. For the f32 filter,
		// make each single-precision rounding explicit in the Node oracle.
		const round = Math.fround;
		const expected = name === 'iir' ? inputs.samples.reduce((prev, x) =>
			round(round(round(0.2) * x) + round(round(0.8) * prev)), 0)
			: new Function(...Object.keys(inputs), js + '; return result;')(...Object.values(inputs));
		assert.equal(Number(evaluate(r, inputs)), expected, name);
	}
});
