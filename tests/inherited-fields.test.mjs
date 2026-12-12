// SilicTS inherited data field liveness. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { compareTyped } from './typed-executors.mjs';

const build = (source, prune = true) =>
	compileSourceArtifact(source, { fileName: 'fields.ts', packageVersion: 38, prune });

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
		assert.ok(control.binary.includes('SILICTS_BASE_' + side));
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
	for (const marker of ['OBSERVE_DURING_INIT', 'OBSERVE_SUPER', 'KEEP_ORDER', 'OBSERVE_GETTER', 'INIT_EFFECT'])
		assert.ok(binary.includes(marker), marker);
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
		console.log(read('id'));

		class Reflected { id = 'REFLECTED'; }
		class Visible extends Reflected { override id = 'visible'; }
		const visible = new Visible();
		console.log(Object.keys(visible).join(','), visible.id);

		class Computed { ['id'] = 'COMPUTED'; }
		class ComputedChild extends Computed { override id = 'computed'; }
		console.log(new ComputedChild().id);
	`);
	for (const marker of ['DIRECT', 'INHERITED', 'DYNAMIC', 'REFLECTED', 'COMPUTED'])
		assert.ok(binary.includes(marker), marker);
});

test('inherited field initialization and observation agree across executors', async t => {
	await compareTyped(t, simple + guarded, [
		'SILICTS_CHILD_STATIC SILICTS_CHILD_INSTANCE', 'SILICTS_ORIGIN', 'true true', 'own', 'fallback',
		'OBSERVE_DURING_INIT', 'changed',
		'OBSERVE_SUPER static', 'id,second,third updated', 'OBSERVE_GETTER', 'final', 'INIT_EFFECT', 'effect',
	], () => {});
});
