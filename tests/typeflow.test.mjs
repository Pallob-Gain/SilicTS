// SilicTS whole-program type flow and class-member pruning. Project license not selected.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import ts from 'typescript';
import { compileSourceArtifact, compileFileArtifact } from '../compiler/index.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

const root = resolve(import.meta.dirname, '..'), output = join(root, 'out');
const runtime = resolve(root, process.env.CARGO_TARGET_DIR ?? 'target', 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
let temporary, sequence = 0;
before(() => { fs.mkdirSync(output, { recursive: true }); temporary = fs.mkdtempSync(join(output, 'typeflow-')); });
after(() => { if (temporary) { assert.equal(dirname(resolve(temporary)), output); fs.rmSync(temporary, { recursive: true, force: true }); } });

function memberName(member) {
	const owner = member.parent.name?.text ?? '<anonymous>';
	const statics = member.modifiers?.some(item => item.kind === ts.SyntaxKind.StaticKeyword) ? 'static ' : '';
	const accessor = ts.isGetAccessorDeclaration(member) ? 'get ' : ts.isSetAccessorDeclaration(member) ? 'set ' : '';
	return `${owner}.${statics}${accessor}${ts.isConstructorDeclaration(member) ? 'constructor' : member.name.getText()}`;
}
function analyze(source, options = {}) {
	const artifact = compileSourceArtifact(source, { fileName: join(temporary, `case-${sequence++}.ts`), ...options });
	const flow = artifact.typeFlow;
	return { artifact, flow, pruned: new Set([...flow.unusedMembers].map(memberName)), classes: new Set([...flow.unusedClasses].map(node => node.name.text)) };
}
function includes(set, names, message) { for (const name of names) assert.ok(set.has(name), `${message ?? 'expected'} ${name} in [${[...set].join(', ')}]`); }
function excludes(set, names) { for (const name of names) assert.ok(!set.has(name), `${name} must be kept`); }
function run(binary) {
	const packageName = join(temporary, `run-${sequence++}.uvm`);
	fs.writeFileSync(packageName, binary);
	const actual = spawnSync(runtime, [packageName], { cwd: root, input: 'quit\n', encoding: 'latin1', timeout: 10000, windowsHide: true });
	assert.equal(actual.error, undefined); assert.equal(actual.status, 0, actual.stderr || actual.stdout);
	const snapshot = decodeOutput(actual.stdout)[0];
	assert.equal(snapshot.faulted, false, actual.stdout);
	return snapshot.logs;
}
// Pruned and unpruned packages print what Node prints for the same source.
function parity(source) {
	const pruned = analyze(source), kept = analyze(source, { prune: false });
	assert.equal(kept.flow.unusedMembers.size, 0);
	assert.equal(kept.flow.unusedClasses.size, 0);
	const javascript = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, useDefineForClassFields: true } }).outputText;
	const expected = spawnSync(process.execPath, ['--input-type=module', '--eval', javascript], { encoding: 'utf8', timeout: 10000, windowsHide: true });
	assert.equal(expected.error, undefined); assert.equal(expected.status, 0, expected.stderr);
	const lines = expected.stdout.replace(/\r?\n$/, '').split(/\r?\n/).filter(Boolean);
	assert.deepEqual(run(pruned.artifact.binary), lines);
	assert.deepEqual(run(kept.artifact.binary), lines);
	return pruned;
}

test('a getter-only read keeps the getter, not the setter or unread members', () => {
	const { pruned } = analyze(`
		class Temperature {
			#celsius: int = 20; unused = 1;
			get celsius() { return this.#celsius; }
			set celsius(value: int) { this.#celsius = value; }
			get kelvin() { return this.#celsius + 273; }
			describe() { return 'temperature'; }
		}
		console.log(new Temperature().celsius);
	`);
	includes(pruned, ['Temperature.set celsius', 'Temperature.get kelvin', 'Temperature.describe', 'Temperature.unused']);
	excludes(pruned, ['Temperature.get celsius', 'Temperature.#celsius', 'Temperature.constructor']);
});

test('compound assignment keeps both accessors; a plain write keeps only the setter', () => {
	const { pruned } = analyze(`
		class Level {
			raw = 1;
			get value() { return this.raw; }
			set value(next: int) { this.raw = next; }
			get limit() { return 10; }
			set limit(next: int) { console.log('limit', next); }
		}
		const level = new Level();
		level.value += 2;
		level.limit = 4;
		console.log(level.raw);
	`);
	excludes(pruned, ['Level.get value', 'Level.set value', 'Level.set limit', 'Level.raw']);
	includes(pruned, ['Level.get limit']);
});

test('receiver-preserving extracted wrappers and callbacks retain called methods', () => {
	const { pruned } = analyze(`
		class Sensor {
			value = 3;
			read() { return this.value; }
			scaled(factor: int): int { return this.value * factor; }
			twice() { return this.value * 2; }
			calibrate() { return 0; }
		}
		const sensor = new Sensor();
		const read = () => sensor.read();
		console.log(read());
		const callbacks: { scaled: (factor: int) => int } = { scaled: (factor: int) => sensor.scaled(factor) };
		const { scaled } = callbacks;
		console.log(scaled(2));
		console.log([1, 2].map(() => sensor.twice()).length);
	`);
	excludes(pruned, ['Sensor.read', 'Sensor.scaled', 'Sensor.twice']);
	includes(pruned, ['Sensor.calibrate']);
});

test('an inherited call prunes unreachable sibling methods and pure data but preserves initializer effects', () => {
	const source = `
		function signal() { console.log("ACTIVE_EFFECT"); return 7; }
		class Base {
			tag = "UNUSED_BASE_DATA";
			run() { return this.describe() + this.tag; }
			describe(): string { return "UNUSED_BASE_METHOD"; }
		}
		class Active extends Base {
			override tag = "ACTIVE_DATA";
			override describe() { return "ACTIVE_METHOD"; }
		}
		class Idle extends Base {
			override tag = "UNUSED_IDLE_DATA";
			override describe() { return "UNUSED_IDLE_METHOD"; }
			audit = signal();
			status() { return 12; }
		}
		function read(device: Base) { return device.run(); }
		console.log(new Idle().status(), read(new Active()));
	`;
	const { artifact, pruned } = analyze(source);
	includes(pruned, ['Idle.tag', 'Idle.describe', 'Base.describe']);
	excludes(pruned, ['Base.run', 'Active.describe', 'Active.tag', 'Idle.status']);
	const unpruned = analyze(source, { prune: false }).artifact.binary;
	for (const marker of ['UNUSED_IDLE_METHOD', 'UNUSED_BASE_METHOD', 'UNUSED_IDLE_DATA']) {
		assert.ok(unpruned.includes(marker), marker);
		assert.ok(!artifact.binary.includes(marker), marker);
	}
	for (const marker of ['ACTIVE_EFFECT', 'ACTIVE_METHOD', 'ACTIVE_DATA']) assert.ok(artifact.binary.includes(marker), marker);
});

test('static and instance super calls look up the base but retain the actual subclass receiver', () => {
	for (const modifier of ['', 'static ']) {
		const { artifact, pruned } = analyze(`
			class Base {
				${modifier}run() { return this.draw(); }
				${modifier}draw(): string { return "UNUSED_BASE"; }
			}
			class Screen extends Base {
				${modifier}override run() { return super.run(); }
				${modifier}override draw() { return "ACTIVE_SCREEN"; }
			}
			class Idle extends Base {
				${modifier}override draw() { return "UNUSED_IDLE"; }
				${modifier}status() { return 1; }
			}
			console.log(${modifier ? 'Idle' : 'new Idle()'}.status(), ${modifier ? 'Screen' : 'new Screen()'}.run());
		`);
		includes(pruned, [`Base.${modifier}draw`, `Idle.${modifier}draw`]);
		excludes(pruned, [`Base.${modifier}run`, `Screen.${modifier}run`, `Screen.${modifier}draw`]);
		assert.ok(artifact.binary.includes('ACTIVE_SCREEN'));
		assert.ok(!artifact.binary.includes('UNUSED_'));
	}
});

test('inherited accessors retain only hooks selected by their getter and setter receivers', () => {
	const { artifact, pruned } = analyze(`
		class Base {
			get text() { return this.read(); }
			set text(next: string) { this.write(next); }
			read(): string { return "UNUSED_BASE_READ"; }
			write(next: string) { console.log("UNUSED_BASE_WRITE", next); }
		}
		class Input extends Base {
			override read() { return "ACTIVE_READ"; }
			override write(next: string) { console.log("UNUSED_INPUT_WRITE", next); }
		}
		class Output extends Base {
			override read() { return "UNUSED_OUTPUT_READ"; }
			override write(next: string) { console.log("ACTIVE_WRITE", next); }
		}
		const output = new Output();
		output.text = new Input().text;
	`);
	includes(pruned, ['Base.read', 'Base.write', 'Input.write', 'Output.read']);
	excludes(pruned, ['Base.get text', 'Base.set text', 'Input.read', 'Output.write']);
	assert.ok(artifact.binary.includes('ACTIVE_READ') && artifact.binary.includes('ACTIVE_WRITE'));
	assert.ok(!artifact.binary.includes('UNUSED_'));
});

test('callbacks, later arguments and dynamic keys preserve newly reachable inherited call targets', () => {
	const source = `
		class Base { run() { return this.draw(); } draw(): string { return "BASE"; } }
		class First extends Base { override draw() { return "ACTIVE_FIRST"; } }
		class Later extends Base { override draw() { return "ACTIVE_LATER"; } status() { return "ok"; } }
		function read(device: Base) { return device.run(); }
		const other = new Later();
		console.log(read(new First()));
	`;
	for (const path of [
		'console.log(read(other));',
		'console.log([1].map(() => other.run()).length);',
		'function key(): "status" | "run" { return "run"; } console.log(other[key()]());',
	]) {
		const { artifact, pruned } = analyze(source + path);
		excludes(pruned, ['Base.run', 'First.draw', 'Later.draw']);
		assert.ok(artifact.binary.includes('ACTIVE_FIRST') && artifact.binary.includes('ACTIVE_LATER'), path);
	}
});

test('unproved but valid dynamic keys keep every member of the reachable class', () => {
	const { pruned } = analyze(`
		class Commands {
			start() { return 'start'; }
			stop() { return 'stop'; }
			get state() { return 'idle'; }
		}
		class Other { hidden() { return 1; } }
		function select(): 'start' | 'stop' { return 'stop'; }
		const commands = new Commands();
		new Other();
		const name = select();
		console.log(commands[name]());
	`);
	excludes(pruned, ['Commands.start', 'Commands.stop', 'Commands.get state']);
	includes(pruned, ['Other.hidden']);
});

test('never-instantiated classes lose their instance side; unreferenced classes disappear', () => {
	const { pruned, classes, flow } = analyze(`
		class Unused { constructor() { console.log('never'); } run() { return 1; } static helper() { return 2; } }
		class Factory {
			label = 'factory';
			constructor() { console.log('never'); }
			describe() { return this.label; }
			static make() { return 4; }
			static unusedStatic() { return 5; }
		}
		console.log(Factory.make());
	`);
	includes(classes, ['Unused']);
	assert.ok(!classes.has('Factory'));
	includes(pruned, ['Factory.constructor', 'Factory.label', 'Factory.describe', 'Factory.static unusedStatic']);
	excludes(pruned, ['Factory.static make']);
	assert.equal([...flow.instantiated].length, 0);
});

test('SDK classes the program never uses are removed without an SDK allow-list', () => {
	const { classes, flow } = analyze(`
		import { Thread, Shared, Mutex, Signal, Notify, SignalQueue } from '@silicts/thread';
		let shared: Shared<int> | undefined;
		console.log('unused', shared === undefined);
	`);
	includes(classes, ['Thread', 'ThreadResult', 'Shared', 'Mutex', 'Signal', 'Notify', 'SignalQueue']);
	assert.equal([...flow.definedClasses].length, 0);
});

test('decorators keep their targets and every member of a decorated class', () => {
	const { pruned, flow } = analyze(`
		function logged<T extends () => int>(value: T, context: ClassMethodDecoratorContext<Service, T>) { console.log('decorate', String(context.name)); return value; }
		class Service {
			@logged ping() { return 1; }
			other() { return 2; }
			get status() { return 'ok'; }
		}
		new Service();
	`);
	excludes(pruned, ['Service.ping', 'Service.other', 'Service.get status', 'Service.constructor']);
	assert.ok([...flow.reachable].some(node => node.name?.text === 'logged'));
});

test('decorator replacements of members and classes are followed', { skip: !fs.existsSync(runtime) && 'build uvm-runtime first' }, () => {
	const { pruned } = parity(`
		class Extra { describe() { return 'extra'; } unused() { return 0; } }
		function wrap(value: (this: Service) => Extra | null, context: ClassMethodDecoratorContext<Service, (this: Service) => Extra | null>) {
			return function (this: Service) { return new Extra(); };
		}
		class Service { @wrap ping(): Extra | null { return null; } }
		const result = new Service().ping(); if (result !== null) console.log(result.describe());
		function enhanced(Base: typeof Counter, context: ClassDecoratorContext<typeof Counter>) { return class extends Base { override read() { return super.read() + 10; } }; }
		@enhanced class Counter { value = 2; read() { return this.value; } }
		const counter = new Counter();
		console.log(counter.read(), counter instanceof Counter);
	`);
	excludes(pruned, ['Extra.describe', 'Service.ping', 'Counter.read', 'Counter.value']);
	includes(pruned, ['Extra.unused']);
});

test('implicit protocol members of instantiated classes are kept', () => {
	const { pruned } = analyze(`
		class Version { constructor(private major: int) {} toString() { return 'v' + this.major; } unused() { return 0; } }
		class Range {
			constructor(private end: int) {}
			[Symbol.iterator]() { let index = 0; const end = this.end; return { next: () => index < end ? { value: index++, done: false } : { value: 0, done: true } }; }
		}
		function same(version: Version, wanted: Version | string) { return version == wanted; }
		console.log(same(new Version(2), 'v2'));
		for (const value of new Range(2)) console.log(value);
	`);
	excludes(pruned, ['Version.toString', 'Range.[Symbol.iterator]']);
	includes(pruned, ['Version.unused']);
});

test('analysis exports class sets, call targets and effect summaries', () => {
	const source = `
		class Circle { constructor(public radius: int) {} area() { return this.radius * this.radius * 3; } }
		class Square { constructor(public side: int) {} area() { return this.side * this.side; } }
		function make(round: boolean) { return round ? new Circle(1) : new Square(2); }
		function total(shape: Circle | Square) { return shape.area(); }
		const shapes = [true, false].map(make);
		console.log(total(make(true)) + total(make(false)) + shapes.length);
	`;
	const { flow, artifact } = analyze(source);
	assert.ok(artifact.binary.length > 0);
	const file = [...flow.reachable].find(node => node.name?.text === 'total').getSourceFile();
	let call, shape;
	const visit = node => {
		if (ts.isCallExpression(node) && node.getText() === 'shape.area()') call = node;
		if (ts.isIdentifier(node) && node.text === 'shape' && ts.isPropertyAccessExpression(node.parent)) shape = node;
		ts.forEachChild(node, visit);
	};
	visit(file);
	assert.deepEqual([...flow.classesAt(shape).instances].map(node => node.name.text).sort(), ['Circle', 'Square']);
	assert.deepEqual([...flow.callTargets(call).functions].map(node => `${node.parent.name.text}.${node.name.text}`).sort(), ['Circle.area', 'Square.area']);
	const make = [...flow.reachable].find(node => node.name?.text === 'make');
	assert.deepEqual([...flow.effects(make).allocates].map(node => node.name.text).sort(), ['Circle', 'Square']);
	assert.equal(flow.effects(make).unknownCalls, false);
});

test('pruned packages keep reflection, plain-record spread and in results', { skip: !fs.existsSync(runtime) && 'build uvm-runtime first' }, () => {
	const { pruned } = parity(`
		class Point {
			x = 1; y = 2; spare = 3;
			label() { return 'point'; }
			unused() { return 'never'; }
		}
		class Hidden { kept = 1; dropped = 2; read() { return this.kept; } }
		const point = new Point();
		console.log(Object.keys(point).join(','), JSON.stringify(point));
		const plain = { x: 1, y: 2, spare: 3 }; const copy = { ...plain };
		console.log(Object.keys(copy).join(','), 'spare' in point, point.label());
		console.log(new Hidden().read());
	`);
	excludes(pruned, ['Point.x', 'Point.y', 'Point.spare', 'Point.label']);
	includes(pruned, ['Point.unused', 'Hidden.dropped']);
});

test('pruned packages run accessors, inheritance and statics like the unpruned ones', { skip: !fs.existsSync(runtime) && 'build uvm-runtime first' }, () => {
	parity(`
		class Base {
			raw = 2;
			get value() { return this.raw; }
			set value(next: int) { this.raw = next * 2; }
			describe() { return 'base ' + this.value; }
			unusedBase() { return 0; }
		}
		class Child extends Base {
			override get value() { return super.value + 1; }
			override set value(next: int) { super.value = next + 1; }
			override describe() { return 'child ' + super.describe(); }
			static create() { return new Child(); }
			static unusedStatic() { return 0; }
		}
		const child = Child.create();
		child.value = 3;
		child.value += 1;
		console.log(child.describe(), child.raw);
		class Never { constructor() { console.log('never'); } }
		const read = () => child.describe();
		console.log(read());
	`);
});

test('static methods named like members of Function.prototype stay reachable', { skip: !fs.existsSync(runtime) && 'build uvm-runtime first' }, () => {
	parity(`
		class Conf {
			static scale: int = 3;
			static apply(v: int): int { return v * Conf.scale; }
			static call(v: int): int { return v + Conf.scale; }
			static bind(v: int): int { return this.apply(v) + 1; }
		}
		class Near extends Conf { static override call(v: int): int { return v - Near.scale; } }
		console.log(Conf.apply(2), Conf.call(2), Conf.bind(2), Near.apply(5), Near.call(5), Near.bind(5));
	`);
});

test('short-circuited flags prune dormant diagnostic dependencies and preserve evaluated calls', () => {
	const source = `
		const trace = false;
		const checks = ['SKIPPED_TABLE'];
		class Diagnostics {
			test() { console.log(checks[0]); return true; }
			report() { console.log('SKIPPED_REPORT'); }
		}
		function diagnose() { return new Diagnostics().test(); }
		function effect() { console.log('observed'); return true; }
		if (trace && diagnose()) new Diagnostics().report();
		if (!trace || diagnose()) console.log('live'); else new Diagnostics().report();
		if (!(true && (!trace || diagnose()))) new Diagnostics().report();
		if (effect() && false) console.log('never');
		if (effect() || true) console.log('after');
		if (!trace && effect()) console.log('rhs');
	`;
	const { artifact, classes } = analyze(source, { packageVersion: 40 });
	const control = analyze(source, { packageVersion: 40, prune: false }).artifact;
	includes(classes, ['Diagnostics']);
	for (const marker of ['SKIPPED_TABLE', 'SKIPPED_REPORT']) {
		assert.ok(control.binary.includes(marker), marker);
		assert.ok(!artifact.binary.includes(marker), marker);
	}
	assert.ok(artifact.binary.length < control.binary.length);
	if (fs.existsSync(runtime)) {
		const expected = ['live', 'observed', 'observed', 'after', 'observed', 'rhs'];
		assert.deepEqual(run(artifact.binary), expected);
		assert.deepEqual(run(control.binary), expected);
	}
});

test('--no-prune keeps every class and member', () => {
	const source = `class A { used() { return 1; } unused() { return 2; } } class B { never() {} } console.log(new A().used());`;
	const pruned = analyze(source), kept = analyze(source, { prune: false });
	includes(pruned.pruned, ['A.unused']);
	includes(pruned.classes, ['B']);
	assert.equal(kept.flow.unusedMembers.size, 0);
	assert.equal(kept.flow.unusedClasses.size, 0);
	assert.ok(kept.artifact.binary.length > pruned.artifact.binary.length);
});

// The example's private config.ts is replaced by its committed template.
const example = (name, entry = 'main.tsx') => {
	const directory = join(root, 'examples', name, 'src');
	// Exercise each app with its own checked-in template, never private settings.
	const settings = '../config';
	const template = join(directory, settings + '.example.ts');
	return { file: join(directory, entry), files: fs.existsSync(template) ? { [settings + '.ts']: fs.readFileSync(template, 'utf8') } : {} };
};

test('voice assistant keeps members reachable through unproved keys and drops the unreachable TLS Server', () => {
	const { file, files } = example('voice-assistant');
	const flow = compileFileArtifact(file, { target: 'ES3C28P', assets: 'external', files }).typeFlow;
	const pruned = new Set([...flow.unusedMembers].map(memberName));
	// Dynamic keys cannot rely on erased TypeScript annotations. The unknown
	// pool can reach Context, so preserve these methods until sound key proofs
	// exist; direct projection alone does not make a method unreachable.
	const methods = ['beginPath', 'closePath', 'moveTo', 'lineTo', 'quadraticCurveTo', 'bezierCurveTo', 'rect', 'stroke', 'fillRect', 'strokeRect',
		'clearRect', 'setTransform', 'transform', 'resetTransform', 'translate', 'rotate', 'scale', 'arc', 'ellipse', 'clip', 'save', 'restore', 'reset',
		'isContextLost', 'roundRect', 'roundFirstHalf', 'roundSecondHalf', 'strokeLines'];
	excludes(pruned, methods.map(name => `Context.${name}`));
	excludes(pruned, ['fillStyle', 'strokeStyle', 'globalAlpha', 'lineWidth', 'lineCap', 'lineJoin', 'miterLimit'].map(name => `Context.get ${name}`));
	excludes(pruned, ['globalAlpha', 'lineJoin', 'miterLimit'].map(name => `Context.set ${name}`));
	excludes(pruned, ['Context.fill', 'Context.set fillStyle', 'Context.set strokeStyle', 'Context.set lineWidth', 'Context.set lineCap', 'Context.constructor']);
	excludes(pruned, ['Device.close', 'Device.setVolume', 'Parser.digit']);
	includes(pruned, ['Server.accept', 'Server.info', 'Server.constructor']);
	assert.ok([...flow.unusedClasses].some(node => node.name.text === 'Server' && /[\\/]sdk[\\/]tls[\\/]/.test(node.getSourceFile().fileName)));
});

test('every example compiles with pruning and never grows', () => {
	const scripts = JSON.parse(fs.readFileSync(join(root, 'package.json'), 'utf8')).scripts;
	const builds = new Map();
	for (const script of Object.values(scripts)) for (const match of script.matchAll(/silicts:build -- (examples\/[^ ]+\/main\.tsx?)((?: --[a-z-]+ [^ ]+)*) -o/g)) {
		if (builds.has(match[1])) continue;
		const options = {};
		for (const [, key, value] of match[2].matchAll(/--([a-z-]+) ([^ ]+)/g)) {
			if (key === 'target') options.target = value; else if (key === 'assets') options.assets = value; else if (key === 'public-dir') options.publicDir = join(root, value);
		}
		builds.set(match[1], options);
	}
	// Generated project bindings exist only after `silicts bind`/`add`.
	const libraries = { 'native-library': 'native-example', 'native-callback': 'native-callback', 'native-numbers': 'native-numbers', 'tft-espi': 'tft-espi' };
	let compiled = 0;
	for (const name of fs.readdirSync(join(root, 'examples'))) {
		const entry = ['main.ts', 'main.tsx'].find(item => fs.existsSync(join(root, 'examples', name, 'src', item)));
		if (!entry || (libraries[name] && !fs.existsSync(join(root, '.uvm/libraries', libraries[name], 'binding.json')))) continue;
		const { file, files } = example(name, entry);
		const { target } = JSON.parse(fs.readFileSync(join(root, 'examples', name, 'silicts.json'), 'utf8'));
		const options = { target, ...builds.get(`examples/${name}/src/${entry}`), assets: 'external', files };
		const pruned = compileFileArtifact(file, options), kept = compileFileArtifact(file, { ...options, prune: false });
		assert.ok(pruned.binary.length <= kept.binary.length, name);
		compiled++;
	}
	assert.ok(compiled >= 35, `compiled ${compiled} examples`);
});

test('unsafe property-key assertions are rejected before pruning', () => {
	for (const source of [
		"class Commands { run() { return 'run'; } unused() { return 'unused'; } } const key = 'run' as 'unused'; console.log(new Commands()[key]());",
		"class Commands { run() { return 'run'; } } const key = 'run' as unknown as number; const commands = new Commands() as unknown as { [key: number]: () => string }; console.log(commands[key]());",
	]) assert.throws(() => analyze(source), /Unsafe type assertion/);
});

test('construction effects include constructors, base classes and field initializers', () => {
	const { flow } = analyze(`
		const state = { fromBase: 0, fromChild: 0, fromField: 0 };
		function field() { state.fromField = 1; return 2; }
		class Base { constructor() { state.fromBase = 1; console.log('base'); } }
		class Child extends Base { value = field(); constructor() { super(); state.fromChild = 1; } }
		function make() { return new Child(); }
		console.log(make().value);
	`);
	const make = [...flow.reachable].find(node => node.name?.text === 'make');
	const effects = flow.effects(make);
	includes(effects.writes, ['fromBase', 'fromChild', 'fromField']);
	assert.equal(effects.unknownCalls, true);
});

test('constructor replacement by a nominal subclass stays reachable', { skip: !fs.existsSync(runtime) && 'build uvm-runtime first' }, () => {
	parity(`
		class A { constructor(replace: boolean) { if (replace) return new B(false); return this; } run() { return 1; } }
		class B extends A { override run() { return 2; } }
		console.log(new A(true).run());
	`);
	assert.throws(() => analyze(`
		class B { run() { return 2; } }
		class A { constructor() { return new B(); } run() { return 1; } }
		console.log(new A().run());
	`), /class types are nominal/);
});

test('class summaries expose nonclass and implicit undefined alternatives without claiming proof', () => {
	const { flow } = analyze(`
		class A { value = 1; }
		async function ready() { return new A(); }
		function optional(value?: A) { return value; }
		function maybe(flag: boolean) { if (flag) return new A(); return undefined; }
		function inspect(flag: boolean) {
			let uninitialized: A | undefined;
			const direct = new A();
			const mixed = flag ? new A() : 'text';
			const object = flag ? new A() : { value: 2 };
			const promise = flag ? new A() : ready();
			const omitted = optional();
			const fallthrough = maybe(flag);
			console.log(direct, mixed, object, promise, uninitialized, omitted, fallthrough);
		}
		inspect(true);
	`);
	const inspect = [...flow.reachable].find(node => node.name?.text === 'inspect');
	const uses = new Map();
	const visit = node => {
		if (ts.isIdentifier(node) && ts.isCallExpression(node.parent) && node.parent.arguments.includes(node)) uses.set(node.text, node);
		ts.forEachChild(node, visit);
	};
	visit(inspect);
	const summary = name => flow.classesAt(uses.get(name));
	assert.deepEqual([...summary('direct').kinds], ['instance']);
	for (const name of ['mixed', 'uninitialized', 'omitted', 'fallthrough']) assert.ok(summary(name).kinds.has('primitive'), name);
	assert.ok(summary('object').kinds.has('object'));
	assert.ok(summary('promise').kinds.has('promise'));
	for (const name of ['direct', 'mixed', 'object', 'promise', 'uninitialized', 'omitted', 'fallthrough']) {
		assert.equal(summary(name).observed, true);
		assert.equal(summary(name).proofComplete, false);
	}
	assert.equal(flow.classesAt(inspect.name), undefined);
});
test('computed delete keys retain called methods', { skip: !fs.existsSync(runtime) && 'build uvm-runtime first' }, () => {
	parity(`
		class A { key(): 'x' { console.log('key'); return 'x'; } }
		function run() { const a = new A(); const obj: { x?: int } = { x: 1 }; delete obj[a.key()]; console.log(obj.x); }
		run();
	`);
});

test('source key proof follows immutable string aliases and conditional choices while preserving effects', { skip: !fs.existsSync(runtime) && 'build uvm-runtime first' }, () => {
	const { pruned } = parity(`
		class Choice { red() { return 'red'; } blue() { return 'blue'; } unused() { return 'unused'; } }
		function mark(flag: boolean) { console.log('choose'); return flag; }
		function choose(flag: boolean) {
			const original = 'red'; const alias = original;
			const key = mark(flag) ? alias : 'blue';
			console.log(new Choice()[key]());
		}
		choose(true); choose(false);
	`);
	excludes(pruned, ['Choice.red', 'Choice.blue']);
	includes(pruned, ['Choice.unused']);
});

test('source key proof respects shadowing and leaves valid mutable/captured aliases conservative', () => {
	const body = "class Choice { red() { return 'red'; } blue() { return 'blue'; } unused() { return 0; } }";
	const exact = analyze(body + `
		const key = 'red';
		function run() { const key = 'blue'; console.log(new Choice()[key]()); }
		run();
	`);
	excludes(exact.pruned, ['Choice.blue']);
	includes(exact.pruned, ['Choice.red', 'Choice.unused']);
	// The constant always has its value when the function runs.
	const captured = analyze(body + " const key = 'red'; function run() { console.log(new Choice()[key]()); } run();");
	excludes(captured.pruned, ['Choice.red']);
	includes(captured.pruned, ['Choice.blue', 'Choice.unused']);
	for (const code of [
		"let key: 'red' | 'blue' = 'red'; console.log(new Choice()[key]());",
		"let key: 'red' | 'blue'; key = 'red'; console.log(new Choice()[key]());",
		"function keyValue(): 'red' | 'blue' { return 'red'; } const key = keyValue(); console.log(new Choice()[key]());",
		"let key: 'red' | 'blue' = 'red'; function write() { key = 'blue'; } console.log(new Choice()[key]());",
		"let key: 'red' | 'blue' = 'red'; function write() { [key] = ['blue']; } console.log(new Choice()[key]());",
		"let key: 'red' | 'blue' = 'red'; function write() { ({ value: key } = { value: 'blue' }); } console.log(new Choice()[key]());",
		"let key: 'red' | 'blue' = 'red'; function write() { for (key of ['blue'] as const) {} } console.log(new Choice()[key]());",
	]) excludes(analyze(body + '\n' + code).pruned, ['Choice.red', 'Choice.blue', 'Choice.unused']);
	assert.throws(() => analyze(body + " function run() { console.log(new Choice()[key]()); } run(); const key = 'red';"), /before initialization/);
	for (const write of ["(key as any) = 'blue';", "[key] = ['blue'];", "({value: key} = {value: 'blue'});", "for (key of ['blue']) {}"]) {
		assert.throws(() => analyze(body + " const key = 'red'; function write() { " + write + " } console.log(new Choice()[key]());"), /Cannot assign|any is forbidden|any is not supported/);
	}
});

test('source key proof caps finite unions and rejects an unknown branch', () => {
	const members = Array.from({ length: 9 }, (_, i) => `k${i}() { return ${i}; }`).join(' ');
	for (const count of [8, 9]) {
		const expression = Array.from({ length: count - 1 }, (_, i) => `n === ${i} ? 'k${i}' : `).join('') + `'k${count - 1}'`;
		const { pruned } = analyze(`
			class Choice { ${members} unused() { return -1; } }
			function run(n: int) { const key = ${expression}; console.log(new Choice()[key]()); } run(0);
		`);
		excludes(pruned, Array.from({ length: count }, (_, i) => `Choice.k${i}`));
		if (count === 8) includes(pruned, ['Choice.unused', 'Choice.k8']);
		else excludes(pruned, ['Choice.unused']);
	}
	const { pruned } = analyze(`
		class Choice { red() { return 1; } blue() { return 2; } unused() { return 3; } }
		function unknownKey(): 'red' | 'blue' { return 'blue'; }
		function run(flag: boolean) { const key = flag ? 'red' : unknownKey(); console.log(new Choice()[key]()); } run(true);
	`);
	excludes(pruned, ['Choice.red', 'Choice.blue', 'Choice.unused']);
});

test('native numeric dictionary keys preserve wrapped lookup and callable reachability', { skip: !fs.existsSync(runtime) && 'build uvm-runtime first' }, () => {
	const source = `
		class Choice { negative() { return 'wrapped'; } literal() { return 'literal'; } unused() { return 'unused'; } }
		const choice = new Choice();
		const table: { [key: string]: (() => string) | undefined } = Object.create(null);
		table[-1] = () => choice.negative(); table[255] = () => choice.literal();
		const key: i8 = -1;
		const command = table[key]; if (command === undefined) throw new Error('Missing command'); console.log(command());
	`;
	const pruned = analyze(source), kept = analyze(source, { prune: false });
	excludes(pruned.pruned, ['Choice.negative', 'Choice.literal']);
	includes(pruned.pruned, ['Choice.unused']);
	assert.deepEqual(run(pruned.artifact.binary), ['wrapped']);
	assert.deepEqual(run(kept.artifact.binary), ['wrapped']);
	assert.throws(() => analyze("class Choice { '-1'() { return 'wrapped'; } } const key:i8=-1; console.log((new Choice() as unknown as {[key:number]:()=>string})[key]());"), /Unsafe type assertion/);
});

test('cross-case uninitialized keys are rejected before pruning', () => {
	assert.throws(() => analyze(`
		class Choice { red() { return 1; } unused() { return 2; } }
		function run(n: number) {
			switch (n) {
				case 0: const key = 'red'; break;
				case 1: console.log(new Choice()[key]());
			}
		}
		run(0);
	`), /used before being assigned|used before its declaration/);
});

test('S1a rejects formerly erased unsafe forms before reachability analysis', () => {
	for (const [source, expected] of [
		["class C { value=1; read(){return this.value;} } const c=new C();const read=c.read;read();", /method cannot be extracted|method cannot be destructured|Invalid method receiver/],
		["class C { value=1; read(){return this.value;} } const c=new C();const {read}=c;read();", /method cannot be extracted|method cannot be destructured|Invalid method receiver/],
		["class C { value=1; read(){return this.value;} } const copy={...new C()};console.log(copy.value);", /Object spread requires a proven plain record/],
		["function maybe(flag:boolean){if(flag)return 1;}console.log(maybe(true));", /Not all code paths return a value/],
		["// @ts-nocheck\nconst value:any=1;console.log(value);", /any is not supported|any is forbidden/],
	]) assert.throws(() => analyze(source), expected);
});
