// SilicTS inherited data field liveness. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { compareTyped } from './typed-executors.mjs';

const build = (source, prune = true) =>
	compileSourceArtifact(source, { fileName: 'fields.ts', packageVersion: 40, prune });

const simple = `
	class Base {
		static tag = 'SILICTS_BASE_STATIC';
		id = 'SILICTS_BASE_INSTANCE';
		read() { return this.id; }
	}
	class Child extends Base {
		static override tag = 'SILICTS_CHILD_STATIC';
		override id = 'SILICTS_CHILD_INSTANCE';
	}
	console.log(Child.tag, new Child().read());
`;

test('shadowed static and instance literals disappear without losing the inherited method', () => {
	const { binary, typeFlow } = build(simple);
	const control = build(simple, false);
	for (const side of ['INSTANCE', 'STATIC']) {
		// A construction computes only the last value of each field.
		assert.equal(control.binary.includes('SILICTS_BASE_' + side), side === 'STATIC');
		assert.ok(!binary.includes('SILICTS_BASE_' + side));
		assert.ok(binary.includes('SILICTS_CHILD_' + side));
	}
	assert.deepEqual([...typeFlow.unusedMembers].map(m => m.parent.name.text + '.' + m.name.text).sort(),
		['Base.id', 'Base.tag']);
	assert.ok(binary.length < control.binary.length);
});

const guarded = `
	class Origin {
		constructor() { console.log('SILICTS_ORIGIN'); }
	}
	class Chosen extends Origin { overrideTag = 'chosen'; }
	function make(Ctor: typeof Chosen) { return new Ctor(); }
	const created = make(Chosen);
	console.log(created instanceof Chosen, created instanceof Origin);
	class Config { static id?: string = 'fallback'; }
	class Deletable extends Config { static override id?: string = 'own'; }
	console.log(Deletable.id);
	delete Deletable.id;
	console.log(Deletable.id);

	class Fields {
		id = 'OBSERVE_DURING_INIT';
		constructor() { console.log(this.id); }
	}
	class Changed extends Fields { override id = 'changed'; }
	console.log(new Changed().id);

	class StaticBase { static id = 'OBSERVE_SUPER'; }
	class StaticChild extends StaticBase {
		static override id = 'static';
		static original() { return super.id; }
	}
	console.log(StaticChild.original(), StaticChild.id);

	class Ordered { id = 'KEEP_ORDER'; second = 2; }
	class Extended extends Ordered { third = 3; override id = 'updated'; }
	const keys = new Extended();
	console.log(Object.keys(keys).join(','), keys.id);

	class Observed {
		id = 'OBSERVE_GETTER';
		get original() { return this.id; }
		constructor() { console.log(this.original); }
	}
	class Receiver extends Observed { override id = 'final'; }
	console.log(new Receiver().id);

	function mark() { console.log('INIT_EFFECT'); return 'old'; }
	class SideEffects { static id = mark(); }
	class Override extends SideEffects { static override id = 'effect'; }
	console.log(Override.id);
`;

test('base reads, constructor and initializer effects, accessors and key order retain their definitions', () => {
	const { binary } = build(simple + guarded);
	for (const marker of ['OBSERVE_DURING_INIT', 'OBSERVE_SUPER', 'OBSERVE_GETTER', 'INIT_EFFECT'])
		assert.ok(binary.includes(marker), marker);
	// The construction keeps the place of the key without its first value.
	assert.ok(!binary.includes('KEEP_ORDER'));
});

test('closed private keys omit the shadowed static value and the unread sibling', () => {
	const source = `
		class Dynamic { static id = 'DYNAMIC'; }
		class DynamicChild extends Dynamic { static override id = 'dynamic'; static other = 'other'; }
		function read(key: 'id' | 'other') { return DynamicChild[key]; }
		console.log(read('id'));
	`;
	const { binary } = build(source);
	assert.ok(binary.includes('dynamic'));
	assert.ok(!binary.includes('DYNAMIC'));
	assert.ok(!binary.includes('other'));
	const both = build(source + "console.log(read('other'));").binary;
	assert.ok(both.includes('dynamic') && both.includes('other'));
	assert.ok(!both.includes('DYNAMIC'));
});

test('direct, inherited, dynamic, reflective and computed declarations stay conservative', () => {
	const { binary } = build(`
		class Direct { static id = 'DIRECT'; }
		class Replaced extends Direct { static override id = 'override'; }
		console.log(Direct.id, Replaced.id);

		class Parent { id = 'INHERITED'; }
		class One extends Parent { override id = 'one'; }
		class Two extends Parent {}
		console.log(new One().id, new Two().id);

		class Dynamic { static id = 'DYNAMIC'; }
		class DynamicChild extends Dynamic { static override id = 'dynamic'; static other = 'other'; }
		function read(key: 'id' | 'other') { return DynamicChild[key]; }
		// An indirect call leaves the set of possible keys open.
		const viaCallback = read;
		console.log(viaCallback('id'), viaCallback('other'));

		class Reflected { id = 'REFLECTED'; }
		class Visible extends Reflected { override id = 'visible'; }
		const visible = new Visible();
		console.log(Object.keys(visible).join(','), visible.id);

		class Computed { ['id'] = 'COMPUTED'; }
		class ComputedChild extends Computed { override id = 'computed'; }
		console.log(new ComputedChild().id);
	`);
	for (const marker of ['DIRECT', 'INHERITED', 'DYNAMIC', 'COMPUTED'])
		assert.ok(binary.includes(marker), marker);
});

test('inherited field initialization and observation agree across executors', async t => {
	await compareTyped(t, simple + guarded, [
		'SILICTS_CHILD_STATIC SILICTS_CHILD_INSTANCE', 'SILICTS_ORIGIN', 'true true', 'own', 'fallback',
		'OBSERVE_DURING_INIT', 'changed',
		'OBSERVE_SUPER static', 'id,second,third updated', 'OBSERVE_GETTER', 'final', 'INIT_EFFECT', 'effect',
	], () => {});
});

const separated = `
	class Reader {
		static key='HIDDEN_STATIC';
		prefix='prefix';
		first='HIDDEN_FIRST';
		second='HIDDEN_SECOND';
		read() { return this.prefix+this.first+this.second; }
	}
	class Indirect extends Reader {
		scratch='UNREAD';
	}
	class A1 extends Indirect {
		static override key='one';
		override first='A';
		override second='1';
	}
	class B2 extends Indirect {
		static override key='two';
		override first='B';
		override second='2';
	}
	console.log(A1.key,new A1().read(),B2.key,new B2().read());
`;

test('ordered replacement groups survive intermediate classes without retaining obsolete values', async t => {
	const { binary } = build(separated);
	const control = build(separated, false);
	for (const value of ['HIDDEN_STATIC','HIDDEN_FIRST','HIDDEN_SECOND','UNREAD']) {
		// A construction computes only the last value of each field.
		assert.equal(control.binary.includes(value), !/FIRST|SECOND/.test(value), value);
		assert.ok(!binary.includes(value), value);
	}
	await compareTyped(t, separated, ['one prefixA1 two prefixB2'], () => {});
});

test('intermediate reads and direct construction independently preserve inherited values', () => {
	const statics = build(separated + 'console.log(Indirect.key);').binary;
	assert.ok(statics.includes('HIDDEN_STATIC'));
	assert.ok(!statics.includes('HIDDEN_FIRST'));
	const instances = build(separated + 'console.log(new Indirect().read());').binary;
	assert.ok(instances.includes('HIDDEN_FIRST') && instances.includes('HIDDEN_SECOND'));
	assert.ok(!instances.includes('HIDDEN_STATIC'));
});

test('conflicting key order on one branch cancels grouped pruning for every shared ancestor', () => {
	for (const source of [
		separated.replace("override first='B';\n\t\toverride second='2';", "override second='2'; override first='B';"),
		separated + 'console.log(new B2().scratch);',
	]) {
		const { binary, typeFlow } = build(source), unused = new Set([...typeFlow.unusedMembers].map(m => m.parent.name.text + '.' + m.name.text));
		assert.ok(!unused.has('Reader.first') && !unused.has('Reader.second') && unused.has('Reader.key'));
		assert.ok(!binary.includes('HIDDEN_STATIC'));
	}
});

const levels = `
	class Root {
		static key = 'hidden_root_static';
		id = 'hidden_root_id';
		identify() { return this.id; }
	}
	class Middle extends Root {
		static override key = 'hidden_middle_static';
		override id = 'hidden_middle_id';
	}
	class A extends Middle {
		static override key = 'A';
		override id = 'a';
	}
	class B extends Middle {
		static override key = 'B';
		override id = 'b';
	}
	function read(item: Root) { return item.identify(); }
	console.log(A.key, read(new A()), B.key, read(new B()));
`;

test('both branches of a deep family replace consecutive fields without discarding the shared method', async t => {
	const current = build(levels);
	const control = build(levels, false);
	for (const marker of levels.match(/hidden_\w+/g)) {
		assert.equal(control.binary.includes(marker), marker.endsWith('static'), marker);
		assert.ok(!current.binary.includes(marker), marker);
	}
	await compareTyped(t, levels, ['A a B b'], () => {});
});

test('an inherited value is retained at the exact depth that can observe it', () => {
	for (const extra of [
		'console.log(Middle.key, new Middle().identify());',
		'class C extends Middle {} console.log(C.key, new C().identify());',
	]) {
		const { binary } = build(levels + extra);
		for (const key of ['static', 'id']) {
			assert.ok(binary.includes('hidden_middle_' + key), extra);
			assert.ok(!binary.includes('hidden_root_' + key), extra);
		}
	}
	const { binary } = build(levels + `
		class C extends Middle {
			static override key = 'C';
			static previous() { return super.key; }
		}
		console.log(C.previous());
	`);
	assert.ok(binary.includes('hidden_middle_static'));
});

test('a multilevel proof keeps intermediate effects and the order of the keys', async t => {
	const source = `
		class Origin {
			id = 'first';
			constructor() { console.log(this.id); }
		}
		class Stage extends Origin { override id = 'second'; }
		class End extends Stage { override id = 'third'; }
		console.log(new End().id);

		class Start { id = 'marker'; }
		class Gap extends Start { other = 2; }
		class Final extends Gap { override id = 'kept'; }
		const row = new Final();
		console.log(Object.keys(row).join(','), row.id);
	`;
	const { binary } = build(source);
	assert.ok(binary.includes('first') && !binary.includes('marker'));
	await compareTyped(t, source, ['first', 'third', 'id,other kept'], () => {});
});
