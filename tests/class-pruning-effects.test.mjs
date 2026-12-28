// SilicTS class dependency and definition ordering. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { MACHINE_OP } from '../compiler/numeric-bytecode.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { instructionOffset } from './package-sections.mjs';

async function compare(t, source, expected, panic) {
	const runtime = process.env.UVM_RUNTIME ?? resolve(process.env.CARGO_TARGET_DIR ?? 'target', 'debug',
		process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'class-pruning-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const input = join(dir, 'app.uvm');
	const results = [];
	for (const prune of [true, false]) {
		const { binary, sourceMap: { functions } } = compileSourceArtifact(source, {
			fileName: 'pruning.ts', packageVersion: 40, prune,
		});
		await writeFile(input, binary);
		const run = spawnSync(runtime, [input], { input: 'reset\nquit\n', encoding: 'latin1', windowsHide: true, timeout: 10000 });
		assert.ifError(run.error);
		assert.equal(run.status, panic ? 1 : 0, run.stderr);
		const frames = decodeOutput(run.stdout);
		assert.equal(frames.length, 2);
		for (const frame of frames) {
			assert.equal(frame.faulted, !!panic, JSON.stringify(frame.failure));
			if (panic) {
				assert.ok(frame.disposed);
				assert.equal(frame.failure.message, panic);
			}
			assert.deepEqual(frame.logs, expected);
		}
		const body = name => {
			const start = instructionOffset(binary, functions.find(f => f.name === name).id);
			return Array.from({ length: binary.readUInt32LE(start - 4) }, (_, pc) => {
				const offset = start + pc * 8;
				return { op: binary[offset], b: binary.readUInt16LE(offset + 2), selector: binary.readUInt16LE(offset + 4) };
			});
		};
		results.push({ binary, body, names: functions.map(f => f.name) });
	}
	return results;
}

test('discarded statics, subclasses, dynamic writes and method bodies do not retain the parent', async t => {
	const [live, control] = await compare(t, `
	class Counter {
		constructor(public n:int){}
		read(){return this.n*3;}
		static hidden = 'UNUSED_FIELD';
		static unused() { return 'UNUSED_METHOD'; }
		static get label() { return 'UNUSED_GETTER'; }
		retired() { return Object.assign({}, {x: 1}); }
	}
	class Inactive extends Counter {
		static status='UNUSED_CHILD';
		store(){ return new Counter(5); }
	}
	function score() {
		const x=new Counter(10);
		if(false) { console.log(x.n, Object.assign({}, {x:2}).x); }
		return x.read();
	}
	console.log(score());
	`, ['30']);
	assert.deepEqual(live.names.sort(), ['score', 'startup']);
	assert.ok(live.body('score').some(i => i.op === OP.PRIMITIVE && i.selector === (MACHINE_OP.MUL << 8 | 6)));
	assert.ok(!live.body('score').some(({ op }) => [OP.CALL, OP.INVOKE_METHOD, OP.CELL_GET, OP.STRUCT_NEW].includes(op)));
	for (const name of ['UNUSED_FIELD', 'UNUSED_METHOD', 'UNUSED_GETTER', 'UNUSED_CHILD']) {
		assert.ok(control.binary.includes(name), name);
		assert.ok(!live.binary.includes(name), name);
	}
});

test('a shared call site passes only matching receivers into inherited and overridden methods', async t => {
	for (const modifier of ['', 'static ']) {
		const instance = name => modifier ? name : `new ${name}()`;
		const source = `
			class Base {
				${modifier}run() { return this.draw(); }
				${modifier}draw(): string { return 'UNUSED_BASE'; }
			}
			class Screen extends Base {
				${modifier}override draw() { return 'screen'; }
			}
			class Idle extends Base {
				${modifier}override run() { return 'idle'; }
				${modifier}override draw() { return 'UNUSED_IDLE'; }
			}
			class Badge extends Base {
				${modifier}override run() { return 'tag ' + super.run(); }
				${modifier}override draw() { return 'badge'; }
			}
			function show(device: ${modifier ? 'typeof Base' : 'Base'}) { return device.run(); }
			const later = () => show(${instance('Badge')});
			console.log(show(${instance('Screen')}), show(${instance('Idle')}), later());
		`;
		const [live, control] = await compare(t, source, ['screen idle tag badge']);
		for (const marker of ['UNUSED_IDLE', 'UNUSED_BASE']) {
			assert.ok(control.binary.includes(marker), marker);
			assert.ok(!live.binary.includes(marker), marker);
		}
		assert.ok(live.binary.length < control.binary.length);
	}
});

test('a ninth receiver keeps previous and later overrides reachable at the shared call site', async t => {
	const screens = Array.from({ length: 9 }, (_, i) => `
		class Screen${i} extends Base { override draw() { return 'screen${i}'; } }
		console.log(show(new Screen${i}()));
	`);
	const [live] = await compare(t, `
		class Base { run() { return this.draw(); } draw(): string { return 'base'; } }
		class Idle extends Base {
			override run() { return 'idle'; }
			override draw() { return 'CONSERVATIVE_IDLE'; }
		}
		function show(device: Base) { return device.run(); }
		console.log(show(new Idle()));
		${screens.join('\n')}
	`, ['idle', ...screens.map((_, i) => 'screen' + i)]);
	assert.ok(live.binary.includes('CONSERVATIVE_IDLE'));
});

test('Object.assign with fresh fields follows the inherited setter and the actual receiver', async t => {
	const [live, control] = await compare(t, `
		class Source {
			describe() { return 'attached'; }
			get reading(): int { console.log('source'); return 3; }
		}
		class Base {
			n = 1;
			get level(): int { console.log('get'); return this.n; }
			set level(input:int) { this.n = this.convert(input); console.log('set', this.n); }
			convert(input:int) { console.log('UNUSED_BASE'); return input; }
			idle() { return 'UNUSED_IDLE'; }
			set disabled(input:int) { console.log('UNUSED_SETTER', input); }
		}
		class Meter extends Base {
			offset: int = 0;
			source: Source | undefined;
			override convert(input:int) { return input * 2; }
			get disabledReading() { return 'UNUSED_GETTER'; }
		}
		function mark(): int { console.log('next'); return 4; }
		const meter = new Meter();
		const source = new Source();
		const same = Object.assign(meter, {level: source.reading}, {'offset': mark(), source});
		console.log(same === meter, same.level + same.offset, same.source.describe());
	`, ['source', 'next', 'set 6', 'get', 'true 10 attached']);
	for (const marker of ['UNUSED_BASE', 'UNUSED_IDLE', 'UNUSED_SETTER', 'UNUSED_GETTER']) {
		assert.ok(control.binary.includes(marker), marker);
		assert.ok(!live.binary.includes(marker), marker);
	}
	assert.ok(live.binary.length < control.binary.length);
});

test('Object.assign respects accessor overrides and keeps computed keys conservative', async t => {
	const source = `
		class Base {
			set level(input:int) { console.log('UNUSED_SETTER', input); }
			get level() { console.log('UNUSED_GETTER'); return 0; }
		}
		class Meter extends Base {
			n = 0;
			override set level(input:int) { this.n = input; console.log('write', input); }
			override get level() { console.log('read'); return this.n; }
		}
		const level: int = 8;
		const result = Object.assign(new Meter(), {level});
		console.log(result.level);
	`;
	const expected = ['write 8', 'read', '8'];
	const [live, control] = await compare(t, source, expected);
	assert.ok(control.names.some(name => name.startsWith('Base_level')));
	assert.ok(!live.names.some(name => name.startsWith('Base_level')));
	const key = "function key(): 'level' { console.log('key'); return 'level'; }\n";
	const computedSource = source.replace('{level}', '{[key()]: level}');
	const [open] = await compare(t, key + computedSource, ['key', ...expected]);
	assert.ok(open.names.some(name => name.startsWith('Base_level')));
	const computedTarget = source.replace('override set level', 'set [key()]').replace('override get level', 'get [key()]');
	const [dynamic] = await compare(t, key + computedTarget, ['key', 'key', ...expected]);
	assert.ok(dynamic.names.some(name => name.startsWith('Base_level')));
});

test('Object.assign follows an inherited static setter to a derived method', async t => {
	const [live, control] = await compare(t, `
		class Base {
			static set level(input:int) { console.log('updated', this.convert(input)); }
			static convert(input:int) { console.log('UNUSED_CONVERT'); return input; }
		}
		class Meter extends Base {
			static override convert(input:int) { return input * 2; }
			static hidden() { return 'UNUSED_STATIC'; }
		}
		Object.assign(Meter, {level: int(7)});
	`, ['updated 14']);
	for (const marker of ['UNUSED_CONVERT', 'UNUSED_STATIC']) {
		assert.ok(control.binary.includes(marker), marker);
		assert.ok(!live.binary.includes(marker), marker);
	}
});

test('computed names on an unconstructed class run before its static initializers in source order', async t => {
	await compare(t, `
	function key(value:string){console.log('key',value); return value;}
	function init(n:int){console.log('init',n);return n;}
	class Base {static x=init(1); static {console.log('base',this.x);} }
	class Dormant extends Base {
		[key('one')](){return 1;}
		static y=init(2);
		static {console.log('child',this.x,this.y);}
		[key('two')](){return 2;}
		static z=init(3);
	}
	console.log('done');
	`, ['init 1', 'base 1', 'key one', 'key two', 'init 2', 'child 1 2', 'init 3', 'done']);
});

test('a throwing computed key prevents subsequent static effects', async t => {
	await compare(t, `
	function failKey():string {console.log('key');throw new Error('abort');}
	function enter(){try { class Halt { [failKey()](){return 1;} static { console.log('unreachable'); } } } catch(e) {console.log('caught');} }
	enter();console.log('done');
	`, ['key', 'caught', 'done']);
});

test('decorator targets and their sibling methods remain observable', async t => {
	const [live] = await compare(t, `
	function logged<T extends () => int>(value:T,context:ClassMethodDecoratorContext<Service,T>) {console.log('decorate',String(context.name));return value;}
	class Service {
		@logged ping() { return 7; }
		extra() {return 'DECORATED_METHOD';}
		static {console.log('class');}
	}
	console.log(new Service().ping());
	`, ['decorate ping', 'class', '7']);
	assert.ok(live.binary.includes('DECORATED_METHOD'));
});

test('an active static initializer keeps the base identity, dynamic writes and callable aliases', async t => {
	const [live] = await compare(t, `
	class Counter { constructor(public n:int) {} read(){return this.n*3;} fixed(){return 1;} }
	class Inactive extends Counter {
		static result=Object.assign({}, {x:5});
		static { console.log('live',this.result.x); }
	}
	function score() { const x=new Counter(10); const alias = x.fixed; const same = alias === x.fixed; return (same ? 100:0) + x.read(); }
	console.log(score());
	`, ['live 5', '130']);
	// The type of x selects read, so the method lookup is gone. Both members stay on the class.
	assert.ok(!live.body('score').some(i => i.op === OP.INVOKE_METHOD));
	const members = live.body(live.names.find(name => name.startsWith('Object_definition')))
		.filter(i => i.op === OP.CLOSURE).map(i => live.names[i.b].replace(/_\d+$/, ''));
	assert.deepEqual(members, ['Counter_constructor', 'Counter_read', 'Counter_fixed']);
});

const uninitialized = 'Cannot access lexical variable before initialization';

test('unused static fields preserve lexical reads in a hoisted function', async t => {
	for (const initializer of ['Later', 'typeof Later', '{ Later }']) {
		await compare(t, `
			enter();
			class Later {}
			function enter() {
				class Dormant { static value = ${initializer}; }
				console.log('unreachable');
			}
		`, [], uninitialized);
	}
});

test('an unused computed method name still reads the outer lexical binding', async t => {
	await compare(t, `
		function enter() {
			class Dormant { [later]() { return 1; } }
			console.log('unreachable');
		}
		enter();
		let later = 'name';
	`, [], uninitialized);
});

test('earlier lexical bindings and the inner class name still allow definition pruning', async t => {
	const [live] = await compare(t, `
		let ready = 'name';
		class Base {}
		class Dormant extends Base {
			static value = ready;
			static self = Dormant;
			[ready]() { return 1; }
		}
		console.log('done');
	`, ['done']);
	assert.deepEqual(live.names, ['startup']);
});

test('an unread static initializer still evaluates its checked assertion', async t => {
	await compare(t, `
		function readNumber():int|undefined { return undefined; }
		const value = readNumber();
		class Unused { static n = (value!); }
		console.log('unreachable');
	`, [], 'panic: unwrap of null or undefined');
});
