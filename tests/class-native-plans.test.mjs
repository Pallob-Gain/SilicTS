// SilicTS native class layout and selector regression checks. Project license not selected.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { MACHINE_OP } from '../compiler/numeric-bytecode.mjs';
import { VALUE } from '../compiler/library.mjs';
import { instructionOffset } from './package-sections.mjs';
import { compareTyped } from './typed-executors.mjs';

const intOp = op => i => i.op === OP.PRIMITIVE && i.start === (op << 8 | 6);

// Without expansion, the calls show which function each receiver selects.
function inspect(source, expandCalls = false) {
	const { binary, sourceMap: { functions } } = compileSourceArtifact(source, {
		fileName: 'class-native.ts', packageVersion: 40, expandCalls,
	});
	const body = name => {
		const start = instructionOffset(binary, functions.find(f => f.name === name).id);
		return Array.from({ length: binary.readUInt32LE(start - 4) }, (_, i) => {
			const offset = start + i * 8;
			return { op: binary[offset], dest: binary[offset + 1], b: binary.readUInt16LE(offset + 2),
				start: binary.readUInt16LE(offset + 4), argc: binary.readUInt16LE(offset + 6) };
		});
	};
	const targets = name => body(name).filter(i => i.op === OP.CALL).map(i => functions[i.b].name.replace(/_\d+$/, ''));
	// The methods whose body stands at the call. A copied instruction keeps
	// the source position it has in the method.
	const expanded = name => {
		const at = ({ line, column }) => line + ':' + column;
		const own = new Set(functions.find(f => f.name === name).positions.map(at));
		return functions.filter(f => f.name !== name && f.positions.some(p => own.has(at(p))))
			.map(f => f.name.replace(/_\d+$/, ''));
	};
	return { body, targets, expanded, functions };
}

const factorySelections = `
class BaseMeter {
	constructor(public label:string) {}
	read() { return this.label; }
}
class Voltage extends BaseMeter {}
class Current extends BaseMeter {}
class Alternate extends BaseMeter { override read() { return 'other'; } }
function meter(kind:int):BaseMeter {
	console.log('make',kind);
	if (kind < 0) throw new Error('invalid');
	if (kind === 0) return new Voltage('voltage');
	const current = new Current('current');
	return current;
}
function mixedFactory(flag:boolean):BaseMeter {
	const item = new Voltage('voltage');
	if (flag) return item;
	return new Alternate('alternate');
}
function direct(kind:int) { return meter(kind).read(); }
function dynamic(flag:boolean) { return mixedFactory(flag).read(); }
console.log(direct(0),direct(1),dynamic(true),dynamic(false));
try { direct(-1); } catch (e) { console.log('caught'); }
`;

test('private factories share inherited targets only across proven normal exits', async t => {
	const { body, targets } = inspect(factorySelections);
	assert.ok(!body('direct').some(i => i.op === OP.INVOKE_METHOD));
	assert.ok(targets('direct').includes('BaseMeter_read'));
	assert.ok(!body('dynamic').some(i => i.op === OP.INVOKE_METHOD));
	assert.ok(body('dynamic').some(i => i.op === OP.VALUE_OP && i.b === VALUE.CLASS_TAG));
	assert.deepEqual(targets('dynamic').filter(n => n.endsWith('_read')).sort(), ['Alternate_read','BaseMeter_read']);
	await compareTyped(t, factorySelections, [
		'make 0', 'make 1', 'voltage current voltage other', 'make -1', 'caught',
	], () => {});
});

const guardedFactories = `
class Sensor { read() { return 'base'; } }
class A extends Sensor {}
class B extends Sensor {}
class C extends Sensor { override read() { return 'override'; } }
function selectSensor(i:int):Sensor {
	switch (i) {
		case 0: case 1: return new A();
		case 2: break;
		default: throw new Error('no sensor');
	}
	return new B();
}
function shared(i:int) { return selectSensor(i).read(); }
function withBreak(i:int):Sensor {
	switch (i) {
		case 0: if (i === 0) break;
		default: return new A();
	}
	return new C();
}
function uncertain(i:int) { return withBreak(i).read(); }
function guarded(sensor:Sensor) {
	if (!(sensor instanceof C)) return sensor.read();
	return sensor.read();
}
function combined(sensor:Sensor) {
	return sensor instanceof C && sensor.read() === 'override';
}
function fallsThrough(sensor:Sensor) {
	if (sensor instanceof C) { console.log('fallthrough'); }
	return sensor.read();
}
console.log(shared(1), shared(2), uncertain(0), uncertain(1));
console.log(guarded(new A()), guarded(new C()), combined(new B()), combined(new C()));
console.log(fallsThrough(new A()), fallsThrough(new C()));
`;

test('switch exits, early returns and short-circuit guards prove direct receiver targets', async t => {
	const {body, targets} = inspect(guardedFactories);
	assert.ok(targets('shared').includes('Sensor_read'));
	assert.ok(!body('uncertain').some(i => i.op === OP.INVOKE_METHOD));
	assert.ok(body('uncertain').some(i => i.op === OP.VALUE_OP && i.b === VALUE.CLASS_TAG));
	assert.deepEqual(targets('uncertain').filter(n => n.endsWith('_read')).sort(), ['C_read','Sensor_read']);
	assert.deepEqual(targets('guarded').filter(name => name.endsWith('_read')), ['Sensor_read', 'C_read']);
	assert.ok(!body('guarded').some(i => i.op === OP.INVOKE_METHOD || i.op === OP.CELL_GET ||
		i.op === OP.VALUE_OP && [VALUE.CLASS_TAG, VALUE.IS_PROTOTYPE].includes(i.b)));
	assert.deepEqual(targets('combined').filter(name => name.endsWith('_read')), ['C_read']);
	await compareTyped(t, guardedFactories, [
		'base base override base', 'base override false true', 'fallthrough', 'base override',
	], () => {});
});

const taggedFactories = `
class BaseTag {
	constructor(public v: int) {}
	read(n: int) { return this.v + n; }
	get level() { return this.v; }
	set level(n: int) { this.v = n; }
}
class GroupTag extends BaseTag {}
class LeafTag extends GroupTag {
	override read(n: int) { return this.v * n; }
	override get level() { return this.v + 1; }
	override set level(n: int) { this.v = n + 1; }
}
class TwinTag extends BaseTag {}
function makeTag(i: int): BaseTag {
	if (i === 0) return new BaseTag(10);
	if (i === 1) return new GroupTag(20);
	if (i === 2) return new LeafTag(30);
	return new TwinTag(40);
}
function useTag(i: int) {
	const value = makeTag(i);
	value.level = value.level + 2;
	return (value instanceof GroupTag ? 1000 : 0) + (value instanceof LeafTag ? 500 : 0) + value.read(2);
}
function inspectTag(x: BaseTag) {
	return (x instanceof GroupTag ? 100 : 0) + (x instanceof LeafTag ? 50 : 0) +
		(x instanceof TwinTag ? 25 : 0) + x.read(2);
}
console.log(useTag(0), useTag(1), useTag(2), useTag(3));
console.log(inspectTag(new BaseTag(1)), inspectTag(new GroupTag(2)), inspectTag(new LeafTag(3)), inspectTag(new TwinTag(4)));
`;

test('factory results retain their most-derived slot with or without a class guard', async t => {
	const { body, targets } = inspect(taggedFactories);
	// The class tag is shared by the getter, setter, both guards and the call.
	assert.equal(body('useTag').filter(i => i.op === OP.VALUE_OP && i.b === VALUE.CLASS_TAG).length, 1);
	assert.ok(!body('inspectTag').some(i => i.op === OP.VALUE_OP && i.b === VALUE.CLASS_TAG));
	for (const name of ['useTag', 'inspectTag']) {
		assert.ok(!body(name).some(i => i.op === OP.INVOKE_METHOD ||
			i.op === OP.VALUE_OP && i.b === VALUE.IS_PROTOTYPE));
		assert.deepEqual(targets(name), name === 'useTag' ? ['makeTag'] : []);
		assert.equal(body(name).filter(i => i.op === OP.FIELD_SET).length, name === 'useTag' ? 1 : 0);
	}
	await compareTyped(t, taggedFactories, ['14 1024 1568 44', '3 104 156 31'], ir => {
		assert.match(ir, /%class_key_\d+ = call i32 @uvm_aot_class_id\(ptr %ctx, i32 \d+\)/);
		assert.doesNotMatch(ir, /fptoui double %class_number_/);
	});
});

test('numeric setters and mutating methods update the same owner through inherited aliases', async t => {
	const source = `
		class Meter {
			constructor(public n:int) {}
			set value(v:int) { this.n = v + 1; }
			get value(){ return this.n * 2; }
			add(d:int){ this.n += d; return this.n; }
		}
		class Offset extends Meter {
			override set value(v:int) { this.n = v * 3; }
			override get value(){ return this.n + 10; }
			override add(d:int){this.n -= d; return this.n;}
		}
		class Next extends Offset {}
		class Other extends Meter {}
		function make(i:int):Meter{
			if (i===1) return new Offset(6);
			if (i===2) return new Next(7);
			return new Other(8);
		}
		function edit(a:Meter,v:int){
			const alias=a;
			a.value = v;
			const before=alias.value;
			const last=a.add(2);
			return before+last+alias.n+(a instanceof Next?100:0);
		}
		console.log(edit(make(0),4),edit(make(1),4),edit(make(2),4));
	`;
	const { body, functions, targets } = inspect(source);
	assert.ok(!functions.some(f => /_definition|_constructor/.test(f.name)));
	assert.deepEqual(targets('edit'), []);
	assert.equal(body('edit').filter(i => i.op === OP.VALUE_OP && i.b === VALUE.CLASS_TAG).length, 1);
	assert.equal(body('edit').filter(i => i.op === OP.FIELD_SET).length, 2);
	await compareTyped(t, source, ['24 42 142'], ir => {
		assert.doesNotMatch(ir, /call i32 @uvm_aot_invoke_method\(/);
	});
});

test('mutating overrides keep different fields, postfix values and observable effects', async t => {
	const source = `
		class A {
			constructor(public x:int, public y:int) {}
			set n(v:int) { this.x = v; }
			step() { return ++this.x; }
			before() { return this.x++; }
		}
		class B extends A {
			override set n(v:int) { this.y = v; }
			override step() { return --this.y; }
			override before() { console.log('effect');return this.y++; }
		}
		function update(a:A,v:int) {
			a.n=v;
			const result=a.step();
			return result * 100 + a.x * 10 + a.y;
		}
		function opaque(a:A) { return a.before()*100 + a.x*10 + a.y; }
		console.log(update(new B(3,4),7),update(new A(3,4),7));
		console.log(opaque(new A(3,4)),opaque(new B(3,4)));
	`;
	const { body, targets } = inspect(source);
	assert.deepEqual(targets('update'), []);
	assert.equal(body('update').filter(i => i.op === OP.FIELD_SET).length, 4);
	assert.ok(targets('opaque').length || body('opaque').some(i => i.op === OP.INVOKE_METHOD));
	await compareTyped(t, source, ['636 884', 'effect', '344 435'], ir => {
		assert.match(ir, /call i32 @uvm_aot_field_set\(/);
	});
});

test('the caller preserves guards with effects and can remove equivalent pure forwarding branches', async t => {
	const source = `
	class MeterBase { read(){return 11;} }
	class FirstMeter extends MeterBase {}
	class OtherMeter extends MeterBase { override read(){return 23;} }
	class LastMeter extends OtherMeter {}
	function plain(x:MeterBase) { return x.read(); }
	function conditional(x:MeterBase) {
		if (!(x instanceof OtherMeter)) return x.read();
		return x.read();
	}
	function observe(x:MeterBase) {
		if (x instanceof OtherMeter) console.log('override');
		return x.read();
	}
	const a=new FirstMeter(), b=new LastMeter();
	let sum=0;
	for (let i=0;i<4;i++) {
		sum+=conditional(i%2===0?a:b);
		sum+=plain(i%2===0?a:b);
	}
	console.log(sum,observe(a),observe(b));`;
	const { body, targets } = inspect(source);
	assert.ok(!targets('startup').includes('conditional'));
	assert.ok(!targets('startup').includes('plain'));
	assert.ok(!body('observe').some(i => i.op === OP.INVOKE_METHOD || i.op === OP.CELL_GET ||
		i.op === OP.VALUE_OP && i.b === VALUE.IS_PROTOTYPE));
	await compareTyped(t, source, ['override', '136 11 23'], () => {});
});

test('an early call cannot suppress a constructor temporal dead zone', () => {
	const { body } = inspect(`
		class A { read(){return 1;} }
		function check(a:A) { return a instanceof Later; }
		console.log(check(new A()));
		class Later extends A {}
		console.log(check(new Later()));`);
	assert.ok(body('check').some(i => i.op === OP.VALUE_OP && i.b === VALUE.IS_PROTOTYPE));
});

const staticInitializer = `
function assess(value: Meter) { return value instanceof Meter; }
class Meter {
	constructor() { console.log('inner', this instanceof Meter); }
	static initialized = assess(new Meter());
}
console.log(Meter.initialized);
`;

test('an external helper captures the outer class binding during static initialization', () => {
	const { body, functions } = inspect(staticInitializer);
	const startup = body('startup');
	const outer = startup.find(i => i.op === OP.CELL && i.b === 65535);
	const define = startup.find(i => i.op === OP.CLOSURE);
	assert.equal(define.argc, 1);
	assert.equal(define.start, outer.dest);
	assert.ok(startup.findIndex(i => i.op === OP.CELL_SET && i.dest === outer.dest) >
		startup.findIndex(i => i.op === OP.INVOKE && i.b === define.dest));

	const definition = body(functions[define.b].name);
	const inner = definition.find(i => i.op === OP.CELL && i.b === 65535);
	const closure = name => definition.find(i => i.op === OP.CLOSURE && functions[i.b].name === name);
	// The first argument of a direct call, or the slot it was copied from.
	const passed = (code, name) => {
		const call = code.find(i => i.op === OP.CALL && functions[i.b].name === name);
		return code.slice(0, code.indexOf(call)).findLast(i => i.dest === call.start && i.op === OP.MOVE)?.b ?? call.start;
	};
	assert.ok(definition.some(i => i.op === OP.CELL_SET && i.dest === inner.dest));
	assert.equal(closure('Meter_constructor').start, inner.dest);
	assert.notEqual(inner.dest, 0);
	assert.equal(passed(definition, 'assess'), 0);
	assert.ok(body('assess').some(i => i.op === OP.CELL_GET && i.b === 0));
});

test('a static method forwards the outer class binding to a helper default argument', () => {
	const { body, functions } = inspect(`
		function check(value: Meter, matches = value instanceof Meter) { return matches; }
		function relay(value: Meter) { return check(value); }
		class Meter {
			static read() { return relay(new Meter()); }
			static initialized = Meter.read();
		}
		console.log(Meter.initialized);`);
	const method = body(functions.find(f => f.name.startsWith('Meter_read_')).name);
	const relay = method.find(i => i.op === OP.CALL && functions[i.b].name === 'relay');
	assert.equal(relay.argc, 2);
	const binding = method.slice(0, method.indexOf(relay)).findLast(i => i.dest === relay.start);
	assert.equal(binding.op, OP.MOVE);
	assert.notEqual(binding.b, method.find(i => i.op === OP.CELL_GET).b);
	// The binding, the value and the omitted argument.
	assert.ok(body('relay').some(i => i.op === OP.CALL && functions[i.b].name === 'check' && i.argc === 3));
	assert.ok(!body('relay').some(i => i.op === OP.CLOSURE));
	assert.ok(body('check').some(i => i.op === OP.CELL_GET && i.b === 0));
});

test('static construction sees the inner class before an external helper traps', t =>
	compareTyped(t, staticInitializer, ['inner true'], () => {}, 'Cannot access lexical variable before initialization'));

test('one class test or virtual slot inside a loop reads the invariant ID before its back edge', () => {
	const {body} = inspect(`
		class A { read() { return 1; } }
		class B extends A { override read() { return 2; } }
		function make(flag:boolean): A { if (flag) return new A(); return new B(); }
		function measure(x:A) {
			let n = 0;
			for (let i = 0; i < 8; i++) if (x instanceof B) n++;
			return n;
		}
		function apply(flag:boolean) {
			const x = make(flag);
			let n = 0;
			for (let i = 0; i < 8; i++) n += x.read();
			return n;
		}
		function different() {
			let n = 0;
			for (let i = 0; i < 8; i++) {
				const x = make(i === 0);
				n += x.read();
			}
			return n;
		}
		console.log(measure(make(true)), measure(make(false)), apply(true), apply(false), different());
	`);
	for (const name of ['measure', 'apply', 'different']) {
		const ops = body(name);
		const poll = ops.findIndex(op => op.op === OP.POLL);
		const tags = ops.flatMap((op, i) => op.op === OP.VALUE_OP && op.b === VALUE.CLASS_TAG ? [i] : []);
		assert.ok(poll >= 0);
		assert.equal(tags.length, 1);
		assert.equal(tags[0] < poll, name !== 'different', name);
	}
});

test('captured state leaves a closed receiver on direct inherited slots', () => {
	const {body, targets} = inspect(`
		class A { read(){return 1;} get level(){return 3;} }
		class B extends A { override read(){return 2;} override get level(){return 4;} }
		class C extends B {}
		let n = 0;
		function apply(a:A){n++; return a.read() + a.level;}
		console.log(apply(new A()), apply(new B()), apply(new C()), n);
	`);
	assert.equal(body('apply').filter(i => i.op === OP.VALUE_OP && i.b === VALUE.CLASS_TAG).length, 1);
	assert.ok(!body('apply').some(i => i.op === OP.INVOKE_METHOD));
	assert.deepEqual(targets('apply').filter(name => name.endsWith('_read')).sort(), ['A_read','B_read']);
});

test('a transitive default argument capture keeps the class ID available without a selector', async t => {
	const source = `
		class A {}
		class B extends A {}
		let counter = 0;
		function bump(n = ++counter) { return n; }
		function check(x: A) { bump(); return x instanceof B; }
		console.log(check(new A()), check(new B()), counter);
	`;
	const {body} = inspect(source);
	assert.ok(body('check').some(i => i.op === OP.VALUE_OP && i.b === VALUE.CLASS_TAG));
	await compareTyped(t, source, ['false true 2'], () => {});
});

test('a relay can carry a guard selector to a later private helper without reading the prototype', () => {
	const {body, targets} = inspect(`
		class ReadBase { read(){return 1;} }
		class Cal extends ReadBase { override read(){return 2;} }
		class Sub extends Cal {}
		class Other extends ReadBase {}
		function relay(x:ReadBase){return testValue(x);}
		function testValue(x:ReadBase){return x instanceof Cal ? x.read():x.read()+2;}
		const a = new Sub(), b=new Other();
		console.log(relay(a),relay(b));
	`);
	assert.deepEqual(targets('testValue').sort(), ['Cal_read', 'ReadBase_read']);
	for (const name of ['testValue', 'relay']) {
		assert.ok(!body(name).some(i => i.op === OP.INVOKE_METHOD ||
			i.op === OP.VALUE_OP && [VALUE.CLASS_TAG, VALUE.IS_PROTOTYPE].includes(i.b)));
	}
});

const indexedReceivers = `
class Sensor { read() { return 10; } }
class Analog extends Sensor {}
class Digital extends Sensor { override read() { return 20; } }
function readSensor(sensor: Sensor) {
	if (!(sensor instanceof Digital)) return sensor.read();
	return sensor.read();
}
const output = new PackedArray<f32>(2);
for (let i: u32 = u32(0); i < u32(2); i++) output[i] = f32(i);
console.log(readSensor(new Analog()), readSensor(new Digital()), output[1]);
`;

test('a proven primitive index does not invalidate unrelated guarded method calls', async t => {
	const { targets, body } = inspect(indexedReceivers);
	assert.deepEqual(targets('readSensor').filter(name => name.endsWith('_read')), ['Sensor_read', 'Digital_read']);
	assert.ok(!body('readSensor').some(i => i.op === OP.INVOKE_METHOD));
	const open = inspect(indexedReceivers + `
		function put(table: Record<string, int>, key: string) { table[key] = 1; }
		const table: Record<string, int> = {};
		put(table, 'value');
	`);
	assert.ok(open.body('readSensor').some(i => i.op === OP.INVOKE_METHOD));
	await compareTyped(t, indexedReceivers, ['10 20 1'], () => {});
});

test('numeric property names remain checked through forwarding helpers', () => {
	const source = `
		class Reading { NaN() { return 3; } }
		class Other extends Reading { override NaN() { return 4; } }
		function invoke(value: Reading) { return value.NaN(); }
		const output = new PackedArray<u8>(1);
		const index = u32(0);
		output[index] = u8(5);
		console.log(invoke(new Reading()), invoke(new Other()), output[0]);
	`;
	assert.ok(inspect(source).body('invoke').some(i => i.op === OP.INVOKE_METHOD));
	const named = inspect(source.replaceAll('NaN', 'read'));
	assert.deepEqual(named.targets('startup').filter(name => name.endsWith('_read')), ['Reading_read', 'Other_read']);
	// The type of the receiver allows only one method here.
	const single = inspect(source.replace(/class Other.*/, '').replace('invoke(new Other())', '0'));
	assert.ok(single.targets('invoke').includes('Reading_NaN'));
	assert.ok(!single.functions.some(f => single.body(f.name).some(i => i.op === OP.INVOKE_METHOD)));
});

const mixed = `
class Sample {label='idle'; constructor(public x:int, public values:int[]){}}
class Meter {
	constructor(public label:string, public n:int, public payload:int[]){}
}
function update(input:int[]){
	const sample=new Sample(1,input);
	const old=sample.values;
	sample.values=[4];
	sample.label=sample.label+'!';
	sample.x+=3;
	console.log(sample.label,sample.x,old===input,sample.values[0]);
}
const root=new Sample(5,[7]);
root.label='new';
root.values[0]++;
root.x++;
console.log(root.x,root.values[0],root.label);
update([3]);

const original=[4];
const device=new Meter('A',2,original);
function bump(){const r=device; r.n++; r.label='B'; return r.n;}
function show(){return device.label;}
function get(){return device.payload;}
console.log(bump(),show(),get()===original);

class Packet {
	constructor(public id:int, public text:string){}
}
class Reply extends Packet {
	constructor(id:int, text:string, public extra:int[]){super(id,text);}
}
function create(items:int[]){return new Reply(7,'ok',items);}
const items=[1];
const reply=create(items);
items[0]=3;
console.log(reply instanceof Packet,reply instanceof Reply,reply.extra===items,JSON.stringify(reply));
`;

test('mixed classes retain managed identities and pass one module instance through private consumers', () => {
	const { body } = inspect(mixed);
	assert.equal(body('startup').filter(i => i.op === OP.STRUCT_NEW).length, 1);
	assert.ok(!body('update').some(i => [OP.CALL, OP.INVOKE, OP.STRUCT_NEW, OP.FIELD_GET, OP.FIELD_SET].includes(i.op)));
	assert.ok(body('create').some(i => i.op === OP.STRUCT_NEW));
	assert.ok(body('bump').some(i => i.op === OP.FIELD_SET));
	assert.ok(body('bump').some(i => i.op === OP.FIELD_SET && i.argc === 13));
	for (const consumer of ['show', 'get']) {
		assert.ok(body(consumer).some(i => i.op === OP.FIELD_GET && i.argc === 13));
		assert.ok(!body(consumer).some(i => [OP.CALL, OP.INVOKE, OP.VALUE_OP, OP.CELL].includes(i.op)));
	}
});

test('mixed and reference-only constructors both use verified storage', () => {
	const { body } = inspect(`
		class Big {constructor(public one:int,public two:int,public three:int,public four:int,public five:int,public name:string){}}
		class Many {constructor(public one:int,public a:string,public b:string,public c:string){}}
		class TextOnly {constructor(public a:string,public b:string){}}
		function big(){return new Big(1,2,3,4,5,'big');}
		function many(){return new Many(1,'a','b','c');}
		function only(){return new TextOnly('a','b');}
		console.log(big().name,many().a,only().b);`);
	for (const name of ['big','many','only']) assert.ok(body(name).some(i => i.op === OP.STRUCT_NEW));
});

test('nullable constructors preserve absent inputs, root identity and insertion order', async t => {
	const source = `
		class Holder { constructor(public id:int, public text:string|null, public link?:int[]) {} }
		class Relay { note?:string; constructor(public text:string, public next:Holder|null) {} }
		class Frame { label?:string; id:i32; note?:string; end:i32;
			constructor(id:i32,end:i32){this.id=id;this.end=end;} }
		function frame(){return new Frame(31,42);}
		const f=frame();
		console.log(Object.keys(f).join(','), f.label===undefined, f.note===undefined, JSON.stringify(f));
		function first(){return new Holder(1,null);}
		function second(a:int[]){return new Holder(2,'ok',a);}
		function third(item:Holder){return new Relay('wrap',item);}
		const a=first(), items=[7], b=second(items), r=third(b);
		console.log(a.text, a.link===undefined, Object.keys(a).join(','), r.next===b, b.link===items);
		console.log(Object.keys(r).join(','), JSON.stringify(r));
		items[0]=8;
		r.note='new';
		console.log(JSON.stringify(r));
	`;
	const { body } = inspect(source);
	for (const name of ['first','second','third','frame']) assert.ok(body(name).some(i => i.op === OP.STRUCT_NEW));
	await compareTyped(t, source, [
		'label,id,note,end true true {"id":31,"end":42}',
		'null true id,text,link true true',
		'text,next,note {"text":"wrap","next":{"id":2,"text":"ok","link":[7]}}',
		'{"text":"wrap","next":{"id":2,"text":"ok","link":[8]},"note":"new"}',
	], () => {});
});

const dispatch = `
interface Read {v:int; apply(n:int):int;}
class Base {v=1; apply(n:int){return n+this.v;}}
class Child extends Base {override apply(n:int){return n+this.v+3;}}
class Leaf extends Child {}
function run(input:Read,n:int){
	const item=input;
	let sum=0;
	for(let i=0;i<n;i++)sum+=item.apply(i);
	return sum;
}
function invoke(flag:boolean){
	const x=flag?new Base():new Leaf();
	flag=!flag;
	return run(x,2)+run(flag?new Leaf():new Base(),2);
}
console.log(invoke(true),invoke(false),run(new Base(),2));
class Step {run(n:int){return n+1;}}
class Twice extends Step {override run(n:int){return n*2;}}
class Also extends Twice {}
class Minus extends Step {override run(n:int){return n-3;}}
function apply(times:int){
	let op:Step=new Step();
	let n=0;
	for(let i=0;i<times;i++){
		if(i===2)op=new Also();
		if(i===4)op=new Minus();
		n=op.run(n);
	}
	return n;
}
console.log(apply(2),apply(3),apply(4),apply(5));
class Block {
	x=1;
	get count(){return this.x;}
	set count(n:int){this.x=n;}
}
class Other extends Block {
	override get count(){return this.x*2;}
	override set count(n:int){this.x=n*3;}
}
function twice(flag:boolean){
	let current=new Block();
	if(flag) current=new Other();
	current.count+=2;
	return current.count;
}
console.log(twice(false),twice(true));
`;

test('closed overrides use direct calls after dynamic arguments and local receiver stores', () => {
	const { body, targets } = inspect(dispatch);
	assert.deepEqual(targets('run'), []);
	assert.ok(body('run').some(i => i.op === OP.FIELD_GET));
	assert.ok(body('run').some(intOp(MACHINE_OP.ADD)));
	assert.deepEqual(body('invoke').filter(i => i.op === OP.CALL).map(i => i.argc), [3,3]);
	assert.deepEqual(targets('apply'), []);
	for (const op of [MACHINE_OP.ADD, MACHINE_OP.MUL, MACHINE_OP.SUB])
		assert.ok(body('apply').some(intOp(op)));
	assert.deepEqual(targets('twice'), Array(3).fill(['Block_count','Other_count']).flat());
	for (const name of ['run','apply','twice']) assert.ok(!body(name).some(i => i.op === OP.INVOKE_METHOD));
});

test('unknown writes, destructuring and captures cannot leave a stale selector', async t => {
	const source = `
		class A {run(){return 1;}}
		class B extends A {override run(){return 2;}}
		function capture(){let op=new A(); const change=()=>{op=new B();}; change(); return op.run();}
		function escape(other:A){let op=new A();op=other;return op.run();}
		const indirect = escape;
		function storedParam(other:A){let op=new A();op=other;return op.run();}
		function replacement(op:A){op=new B();return op.run();}
		function assigned(flag:boolean){let op=new A();[op]=[new B()];if(flag)op=new A();return op.run();}
		console.log(capture(),escape(new B()),indirect(new A()),replacement(new A()),assigned(false));
		console.log(assigned(true),storedParam(new A()),storedParam(new B()));`;
	const { body } = inspect(source);
	// Each call reads the class of the object that its variable has at that time.
	for (const name of ['storedParam','capture','escape','replacement','assigned']) {
		assert.ok(body(name).some(i => i.op === OP.VALUE_OP && i.b === VALUE.CLASS_TAG), name);
		assert.ok(!body(name).some(i => i.op === OP.INVOKE_METHOD), name);
	}
	await compareTyped(t, source, ['2 2 1 2 2', '1 1 2'], () => {});
});

const persistent = `
class Gauge {constructor(public value:int, public label:string){}}
const gauge = new Gauge(7, 'rpm');
const meter = { total: 4, label: 'idle', samples: [2] };
function currentLabel(){
	const a=gauge, b=a;
	return b.label;
}
function currentValue(){return gauge.value;}
function increment(){
	const first=meter;
	const second=first, third=second;
	third.total += 2;
	second.samples[0]++;
	first.label='active';
	return third.total + second.samples[0];
}
function total(){return meter.total;}
console.log(currentLabel(), currentValue(), increment(), increment(), total(), meter.label, meter.samples[0]);
`;

test('persistent receivers pass through const chains and trace mixed single-scalar module fields', () => {
	const { body } = inspect(persistent);
	const records = body('startup').filter(i => i.op === OP.STRUCT_NEW);
	assert.ok(records.some(i => i.argc === 4));
	for (const name of ['currentLabel', 'currentValue', 'increment', 'total'])
		assert.ok(!body(name).some(i => [OP.CELL_GET, OP.CELL_SET, OP.CLOSURE, OP.INVOKE].includes(i.op)), name);
	assert.ok(body('currentValue').some(i => i.op === OP.FIELD_GET));
	assert.ok(body('increment').some(i => i.op === OP.FIELD_SET));
	assert.ok(body('currentLabel').some(i => i.op === OP.FIELD_GET && i.argc === 13));
	assert.ok(body('increment').some(i => i.op === OP.FIELD_SET && i.argc === 13));
});

test('escaping callbacks copy a stable receiver while escaping objects keep checked access', () => {
	const { body } = inspect(`
		class Gauge {constructor(public value:int){}}
		const shared=new Gauge(1), state={total:1, label:'a'};
		function capture(){const first=shared; const next=first; return () => next.value++;}
		function get(){const first=state; const next=first;next.total++;return next;}
		const f=capture();
		console.log(f(), f(), get()===state);`);
	assert.ok(!body('capture').some(i => i.op === OP.CELL_GET));
	assert.ok(body('capture').some(i => i.op === OP.CLOSURE));
	// The constant itself needs no cell, and only typed code reaches its object.
	assert.ok(!body('get').some(i => i.op === OP.CELL_GET));
});

const stableAliases = `
class Pair {
	constructor(public n:int,public name:string, public data:int[]){}
}
function local(data:int[]) {
	let p=new Pair(5,'live',data);
	const first=p;
	let next=first;
	const old=next.data;
	for(let i=0;i<2;i++) {
		const tail=next;
		tail.n++;
		tail.data[0]++;
	}
	next.name='done';
	first.data=[4];
	console.log(p.n,first.name,old===data,data[0],next.data[0]);
}
function plain() {
	let point={x:1,y:8}, copy=point;
	copy.x++;
	const again=copy;
	again.y++;
	return point.x*10+point.y;
}
function replaced() {
	const start={x:2};
	let current=start;
	const before=current;
	current={x:6};
	return before.x*10+current.x;
}
function captured() {
	const obj={x:7};
	let copy=obj;
	const saved=copy;
	return ()=>saved.x++;
}
function sameReference(){
	const v={x:1};
	let alias=v;
	return alias===v;
}
const counter=new Pair(2,'counter',[1]);
function tick(){
	let item=counter;
	return ++item.n;
}
local([3]);
const get=captured();
console.log(plain(),replaced(),get(),get(),sameReference(),tick(),tick());

class BaseOp {
	constructor(public x:int) {}
	read(n:int){return this.x+n;}
}
class SameOp extends BaseOp {}
class OtherOp extends BaseOp { override read(n:int){return this.x*n;} }
function shared(flag:boolean) {
	let item=new BaseOp(3);
	if(flag)item=new SameOp(5);
	return item.read(4);
}
function stable(flag:boolean) {
	let item=flag?new BaseOp(3):new OtherOp(5);
	let copy=item;
	flag=!flag;
	return copy.read(4);
}
function aliasOfArg(item:BaseOp) {
	let alias=item;
	return alias.read(4)+1;
}
function replacedTarget() {
	let item=new BaseOp(3);
	let alias=item;
	[alias]=[new OtherOp(5)];
	return alias.read(4);
}
console.log(shared(false),shared(true),stable(false),stable(true));
console.log(aliasOfArg(new BaseOp(3)),aliasOfArg(new OtherOp(5)),replacedTarget());
`;

test('stable aliases share local field registers and inherited calls use their common target', () => {
	const { body, targets } = inspect(stableAliases);
	for (const fn of ['local', 'plain']) {
		assert.ok(!body(fn).some(i => [OP.CELL, OP.STRUCT_NEW, OP.FIELD_GET, OP.FIELD_SET].includes(i.op)), fn);
	}
	for (const fn of ['captured', 'sameReference'])
		assert.ok(body(fn).some(i => i.op === OP.STRUCT_NEW), fn);
	// Both records of this variable stay in registers.
	assert.ok(!body('replaced').some(i => i.op === OP.STRUCT_NEW));
	assert.ok(!body('tick').some(i => i.op === OP.CELL_GET));
	// The common inherited method also qualifies for a numeric projection.
	assert.deepEqual(targets('shared'), []);
	assert.ok(!body('shared').some(i => i.op === OP.FIELD_GET || i.op === OP.STRUCT_NEW));
	assert.ok(body('shared').some(intOp(MACHINE_OP.ADD)));
	assert.ok(!body('shared').some(i => i.op === OP.INVOKE_METHOD));
	assert.equal(body('shared').filter(i => i.op === OP.JUMP_FALSE).length, 1);
	assert.deepEqual(targets('stable'), ['BaseOp_read','OtherOp_read']);
	assert.deepEqual(targets('aliasOfArg'), []);
	assert.ok(body('aliasOfArg').some(i => i.op === OP.FIELD_GET));
	assert.ok(body('aliasOfArg').some(intOp(MACHINE_OP.MUL)));
	for (const fn of ['stable','aliasOfArg']) assert.ok(!body(fn).some(i => i.op === OP.INVOKE_METHOD));
	// A list pattern hands the new object to the alias.
	assert.ok(!body('replacedTarget').some(i => i.op === OP.INVOKE_METHOD));
});

test('stable aliases preserve shared mutation, identity, replacement snapshots and captures', async t => {
	await compareTyped(t, stableAliases, [
		'7 done true 5 4', '29 26 7 8 true 3 4', '7 9 20 7', '8 21 20',
	], () => {});
});

const remapped = `
class LeftOp { calc(n:int){return n+10;} }
class MidOp extends LeftOp { override calc(n:int){return n+20;} }
class RightOp extends LeftOp { override calc(n:int){return n+30;} }
function readOne(item:LeftOp,n:int){const result=item.calc(n); return result+1;}
function readTwo(item:LeftOp,n:int){const result=item.calc(n); return result+2;}
console.log(readOne(new RightOp(),3),readTwo(new MidOp(),3));
function branches(flag:boolean){
	const item=flag?new LeftOp():new MidOp();
	const original=item.calc(0);
	flag=!flag;
	return original+readOne(item,1)+readTwo(item,2);
}
function reverse(k:int){
	const item=k===0?new MidOp():k===1?new RightOp():new LeftOp();
	return readOne(item,k);
}
function repeated(k:int){
	return readOne(k===0?new LeftOp():k===1?new MidOp():new LeftOp(),k);
}
console.log(branches(true),branches(false),reverse(0),reverse(1),reverse(2),repeated(0),repeated(1),repeated(2));
`;

test('one selector serves direct calls and private helpers with different receiver sets and orders', () => {
	const { body, targets } = inspect(remapped);
	assert.deepEqual(targets('readOne').sort(), ['LeftOp_calc','MidOp_calc','RightOp_calc']);
	assert.deepEqual(targets('readTwo').sort(), ['LeftOp_calc','MidOp_calc']);
	for (const fn of ['readOne','readTwo','branches','reverse','repeated'])
		assert.ok(!body(fn).some(i => i.op === OP.INVOKE_METHOD), fn);
	assert.equal(body('branches').filter(i => i.op === OP.CALL && i.argc === 3).length, 2);
	assert.equal(body('reverse').filter(i => i.op === OP.JUMP_FALSE).length, 2);
});

function checkProjected(fixture) {
	const { body } = inspect(fixture, true);
	const code = body('measure');
	assert.ok(!code.some(i => [OP.CALL, OP.INVOKE_METHOD, OP.STRUCT_NEW, OP.FIELD_GET].includes(i.op)));
	assert.ok(code.some(intOp(MACHINE_OP.ADD)));
	// Retain the observable identity in a separate copy of the fixture.
	// It must still use the proven receiver selector and retain its data.
	const observed = fixture.replace('let sum = 0;', 'console.log(item === item); let sum = 0;');
	return { calls: inspect(observed), ...inspect(observed, true) };
}

test('twelve assigned classes share data across methods and getters or use three tables if observed', () => {
	const fixture = readFileSync(new URL('./fixtures/receiver-families.ts', import.meta.url), 'utf8');
	const { body, targets, expanded } = checkProjected(fixture);
	assert.deepEqual(targets('measure'), []);
	assert.deepEqual(expanded('measure').sort(), ['Base_offset', 'Base_read', 'Last_offset', 'Middle_read']);
	assert.ok(!body('measure').some(i => i.op === OP.INVOKE_METHOD));
});

test('twelve distinct assigned overrides project once or share a window when identity escapes', () => {
	const fixture = readFileSync(new URL('./fixtures/receiver-distinct.ts', import.meta.url), 'utf8');
	const { body, targets, expanded, calls: plain } = checkProjected(fixture);
	const calls = plain.body('measure').filter(i => i.op === OP.CALL);
	assert.equal(calls.length, 12);
	assert.equal(new Set(plain.targets('measure')).size, 12);
	assert.equal(new Set(calls.map(i => i.start)).size, 1);
	assert.equal(new Set(calls.map(i => i.dest)).size, 1);
	// The loop has room for all of these bodies.
	assert.deepEqual(targets('measure'), []);
	assert.equal(expanded('measure').filter(n => n.endsWith('_read')).length, 12);
	for (const code of [body('measure'), plain.body('measure')]) assert.ok(!code.some(i => i.op === OP.INVOKE_METHOD));
});

const replacement = `
class Probe {
	constructor(public x: int) {}
	read(k: int) { return (this.x + k) * 2; }
	get bias() { return this.x; }
}
class Adjusted extends Probe {
	override read(k: int) { return (this.x + k) * 3; }
	override get bias() { return this.x + 5; }
}
function change() {
	let p = new Probe(2);
	let sum = 0;
	for (let i = 0; i < 5; i++) {
		if (i === 1) p = new Adjusted(i);
		if (i === 3) p = new Probe(0);
		sum += p.read(i) + p.bias;
	}
	return sum;
}
class Identity {
	constructor(public origin: f64) {}
	read() { return this.origin; }
}
class Shift extends Identity { override read() { return this.origin + 2; } }
function signedZero(flag: boolean) {
	let a = new Identity(-f64(0));
	if (flag) a = new Shift(-f64(0));
	return 1 / a.read() < 0;
}
class Word {
	constructor(public n:i32) {}
	add(k:i32):i32 { return this.n + k; }
}
function wrap() {
	const w = new Word(i32(2147483647));
	return Number(w.add(i32(1)));
}
function alias() {
	const p = new Probe(2);
	const other = p;
	other.x = 13;
	return p.read(1);
}
class Increase { read(n:int) { return n + 3; } }
class Scale extends Increase { override read(n:int) { return n * 2; } }
class Decrease extends Increase { override read(n:int) { return n - 5; } }
function branches(index: int) {
	const r = index++ === 0 ? new Probe(9) : index++ === 2 ? new Adjusted(7) : new Probe(3);
	return r.read(2) + index;
}
function select() {
	let r = new Increase();
	let sum = 0;
	for (let i = 0; i < 7; i++) {
		if (i === 1) r = new Scale();
		if (i === 4) r = new Decrease();
		sum += r.read(i);
	}
	return sum;
}
function optional() {
	const p = new Probe(2);
	return p?.read(1) + p?.bias;
}
console.log(change(),signedZero(false),signedZero(true),wrap(),alias(),optional(),select(),branches(0),branches(1),branches(2));
`;

test('projected methods keep replacements, getter selection, signed zero and exact primitive arithmetic', { timeout: 180000 }, async t => {
	const { body } = inspect(replacement);
	// A chain following a scalar result also uses the receiver during chain lowering.
	const chain = `
		class Name { constructor(public text: string) {} read() { return this.text; } }
		function optional() { const p = new Name('ab'); return p.read()?.length; }
		console.log(optional());
	`;
	assert.ok(!inspect(chain, true).body('optional').some(i => i.op === OP.STRUCT_NEW || i.op === OP.CALL));
	await compareTyped(t, chain, ['2'], () => {});
	for (const name of ['change', 'signedZero', 'wrap', 'select', 'branches'])
		assert.ok(!body(name).some(i => [OP.CALL, OP.STRUCT_NEW, OP.INVOKE_METHOD, OP.FIELD_GET].includes(i.op)), name);
	assert.ok(body('wrap').some(intOp(MACHINE_OP.ADD)));
	await compareTyped(t, replacement, ['47 true false -2147483648 28 8 15 23 30 14'], () => {});
});

test('structural views cannot hide incompatible scalar returns or parameters', () => {
	assert.throws(() => inspect(`
		interface Reading { readonly size: int; read(): int }
		class ByteReading {
			constructor(public value: u8) {}
			get size(): u8 { return this.value; }
			read(): u8 { return this.value; }
		}
		function exposed() {
			const view: Reading = new ByteReading(u8(7));
			return view.size + view.read();
		}
		console.log(exposed());
	`), /native numeric kinds are disjoint/);
	assert.throws(() => inspect(`
		interface ByteInput { accept(n: u8): int }
		class Plain { accept(n: int) { return n + 1; } }
		function contextual() {
			const view: ByteInput = new Plain();
			const x = 2;
			return view.accept(x);
		}
		console.log(contextual());
	`), /function parameters\/return are incompatible/);
});

test('structural setter writes through a wrapper keep their observable effect', () => {
	const { body } = inspect(`
		class WithSetter {
			get n(): int { return 1; }
			set n(x: int) { console.log(x); }
		}
		function write() {
			const view = new WithSetter();
			(view.n as int) = 2;
		}
		write();
	`);
	assert.ok(body('write').some(i => i.op === OP.CALL || i.op === OP.INVOKE_METHOD));
});

const family = Array.from({length: 16}, (_, i) => i);
const wide = `
class Family {
	n = 1;
	get score() { return this.n; }
	set score(value:int) { this.n = value; }
	read(a:int,b:int,c:int) { return -1; }
}
class OtherFamily extends Family {
	override get score() { return this.n + 1; }
	override set score(value:int) { this.n = value * 2; }
}
${family.map(i => `class V${i} extends ${i % 2 ? 'OtherFamily' : 'Family'} {
	override read(a:int,b:int,c:int) { return 100*a + 10*b + c + ${i}${i % 2 ? ' + this.n' : ''}; }
}`).join('\n')}
function consumeFamily(item:Family) {
	let state=1;
	const result = item.read(state++, state++, state++);
	return result*10+state;
}
function exerciseFamily(k:int) {
	const item = ${family.slice(0,-1).map(i => `k===${i} ? new V${i}() : `).join('')}new V15();
	item.score += 1;
	return consumeFamily(item);
}
for (let k=0; k<16; k++) console.log(exerciseFamily(k));
`;

test('a full receiver table coalesces alternating inherited accessors and mixed this windows', () => {
	const { body, targets } = inspect(wide);
	assert.deepEqual(targets('exerciseFamily').filter(name => name.endsWith('_score')).sort(),
		['Family_score','Family_score','OtherFamily_score','OtherFamily_score']);
	assert.equal(targets('consumeFamily').length, 16);
	// The two alternating accessor implementations share a single boolean
	// selector, independent of the helper's sixteen distinct methods.
	assert.equal(body('exerciseFamily').filter(i => i.op === OP.LT || i.op === OP.PRIMITIVE &&
		[MACHINE_OP.LT, MACHINE_OP.MIXED_LT].includes(i.start >>> 8)).length, 0);
	const calls = body('consumeFamily').filter(i => i.op === OP.CALL);
	assert.deepEqual([...new Set(calls.map(i => i.argc))].sort(), [3,4]);
	assert.equal(new Set(calls.map(i => i.start + i.argc)).size, 1);
	for (const name of ['consumeFamily','exerciseFamily'])
		assert.ok(!body(name).some(i => i.op === OP.INVOKE_METHOD), name);
});

const many = (() => {
	const variants = Array.from({ length: 17 }, (_, i) =>
		`class W${i} extends WideBase {override run(){return ${i};}}`).join('\n');
	const calls = Array.from({ length: 17 }, (_, i) => `consumeWide(new W${i}())`).join(',');
	const stores = Array.from({ length: 16 }, (_, i) => `if(k===${i+1}) item=new W${i+1}();`).join('\n');
	return `
		class WideBase {run(){return -1;} shared(k:int){return k+5;}}
		${variants}
		function consumeWide(v:WideBase){const n=v.run();return n+1;}
		function selectWide(k:int){
			let item:WideBase=new W0();
			${stores}
			return item.run()+item.shared(k);
		}
		console.log(${calls},selectWide(16));`;
})();

test('seventeen distinct overrides keep every target and one inherited implementation', () => {
	const { body, targets } = inspect(many);
	for (const name of ['consumeWide','selectWide'])
		assert.ok(!body(name).some(i => i.op === OP.INVOKE_METHOD));
	assert.equal(new Set(targets('consumeWide').filter(name => name.endsWith('_run'))).size, 17);
	// Local construction selects the result at each store. The shared
	// inherited addition and final sum execute directly once each.
	assert.deepEqual(targets('selectWide'), []);
	assert.equal(body('selectWide').filter(i => i.op === OP.JUMP_FALSE).length, 16);
	assert.equal(body('selectWide').filter(intOp(MACHINE_OP.ADD)).length, 2);
});

const chain = `
interface StepOp {run(x:int):int; extra():int}
class AddOp {run(x:int){return x+1} extra(){return 3}}
class ScaleOp {run(x:int){return x*3} extra(){return 4}}
class OffsetOp extends ScaleOp {override run(x:int){return x-1}}
function finalStep(item:StepOp,x:int){const n=item.run(x);return n+1}
function relayStep(item:StepOp,x:int){
	const alias=(item as StepOp);
	return finalStep(alias,x)+item.extra();
}
function enterStep(item:StepOp,x:int){return relayStep(item,x)+1}
function exchangeStep(flag:boolean){
	let obj:StepOp=new AddOp();
	if(flag)obj=new ScaleOp();
	return enterStep(obj,3);
}
function chooseStep(flag:boolean){
	const obj:StepOp=flag?new ScaleOp():new AddOp();
	return enterStep(obj,7);
}
console.log(exchangeStep(false),exchangeStep(true),chooseStep(false),chooseStep(true),finalStep(new OffsetOp(),5));
function keepStep(item:StepOp){return item;}
function makeStep(){return new ScaleOp();}
function shadowStep(flag:boolean){
	const item=keepStep((flag?new AddOp():new ScaleOp()) as StepOp);
	let sum=0;
	{ const item=makeStep(); sum+=item.run(2); }
	return sum+item.run(2);
}
function changeStep(item:StepOp,next:StepOp){item=next;return item;}
function changedStep(){return changeStep(new AddOp(),new ScaleOp()).run(2);}
console.log(shadowStep(true),shadowStep(false),changedStep());`;

test('one selector survives nested calls, aliases, mutable stores and a larger downstream family', () => {
	const { body, targets } = inspect(chain);
	assert.deepEqual(targets('finalStep').sort(), ['AddOp_run','OffsetOp_run','ScaleOp_run']);
	assert.deepEqual(targets('relayStep').sort(), ['AddOp_extra','ScaleOp_extra','finalStep']);
	assert.deepEqual(targets('shadowStep').filter(name => name.endsWith('_run')).sort(),
		['AddOp_run','ScaleOp_run','ScaleOp_run']);
	// The flow of the values joins all places that these objects can reach.
	assert.deepEqual(targets('changedStep').filter(name => name.endsWith('_run')).sort(), ['AddOp_run','OffsetOp_run','ScaleOp_run']);
	for (const name of ['enterStep','relayStep','finalStep','changedStep'])
		assert.ok(!body(name).some(i => i.op === OP.INVOKE_METHOD));
	for (const name of ['enterStep','relayStep']) {
		const calls = body(name).filter(i => i.op === OP.CALL && i.argc === 3);
		assert.equal(calls.length, 1);
	}
});

test('forwarding cannot invent a selector for captured or escaped parameters', () => {
	const captured = chain.replace('function enterStep', 'let bias=1; function enterStep')
		.replace('return relayStep(item,x)+1', 'return relayStep(item,x)+bias');
	const escaped = chain + '\nconst indirect=relayStep; console.log(indirect(new ScaleOp(),2));';
	// A capture prevents an extra selector parameter, but every actual
	// class is still known. A function that is also a value gets no selector,
	// but every place that can call it is in the program.
	const closed = inspect(captured);
	assert.ok(closed.body('relayStep').some(i => i.op === OP.CALL && i.argc === 2));
	assert.ok(closed.body('finalStep').some(i => i.op === OP.VALUE_OP && i.b === VALUE.CLASS_TAG));
	assert.deepEqual(closed.targets('finalStep').sort(), ['AddOp_run','OffsetOp_run','ScaleOp_run']);
	const open = inspect(escaped);
	assert.ok(open.body('relayStep').some(i => i.op === OP.CALL && i.argc === 2));
	assert.deepEqual(open.targets('finalStep').sort(), ['AddOp_run','OffsetOp_run','ScaleOp_run']);
});

test('mixed layout and closed selector execution agree across interpreter and native resets', { timeout: 300000 }, async t => {
	await compareTyped(t, mixed + dispatch + persistent + remapped + wide + many + chain, [
		'6 8 new',
		'idle! 4 true 4',
		'3 B true',
		'true true true {"id":7,"text":"ok","extra":[3]}',
		'6 18 3',
		'2 4 8 5',
		'3 24',
		'rpm 7 9 12 8 active 4',
		'34 25',
		'36 66 21 32 13 11 22 13',
		...family.map(i => String((123 + i + (i % 2 ? 6 : 0)) * 10 + 4)),
		'1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 37',
		'9 15 13 27 5',
		'9 12 6',
	], () => {});
});

const storedTags = `
class BaseValue {
	constructor(public n: int) {}
	read() { return this.n; }
}
class FirstValue extends BaseValue {}
class SecondValue extends BaseValue {}
class NestedValue extends SecondValue {}
class OtherValue extends BaseValue { override read() { return this.n * 2; } }
function inspectValue(v: BaseValue) {
	return (v instanceof SecondValue ? 100 : 0) + (v instanceof NestedValue ? 10 : 0) + v.read();
}
function relayValue(v: BaseValue) { return inspectValue(v); }
function changeValue() {
	let item: BaseValue = new FirstValue(1);
	for (let i = 0; i < 4; i++) {
		if (i === 1) item = new SecondValue(2);
		if (i === 2) item = new NestedValue(3);
		if (i === 3) item = new OtherValue(4);
		console.log(item instanceof FirstValue, item instanceof SecondValue, item.read(), relayValue(item));
	}
}
function sameMethod(flag: boolean) {
	let v: BaseValue = new FirstValue(5);
	const before = v instanceof FirstValue;
	if (flag) v = new SecondValue(6);
	console.log(before, v instanceof FirstValue, v instanceof SecondValue);
}
function factory(flag: boolean): BaseValue {
	if (flag) return new OtherValue(7);
	return new NestedValue(8);
}
function mixedStore(flag: boolean) {
	let v: BaseValue = new FirstValue(0);
	if (flag) v = factory(flag);
	console.log(v instanceof OtherValue, v.read());
}
changeValue();
sameMethod(false);
sameMethod(true);
mixedStore(false);
mixedStore(true);`;

test('local stores keep sibling IDs distinct across inherited calls and private relays', async t => {
	const { body, targets } = inspect(storedTags);
	for (const name of ['changeValue', 'inspectValue', 'sameMethod', 'mixedStore']) {
		assert.ok(!body(name).some(i => i.op === OP.INVOKE_METHOD ||
			i.op === OP.VALUE_OP && i.b === VALUE.IS_PROTOTYPE), name);
		if (name !== 'mixedStore')
			assert.ok(!body(name).some(i => i.op === OP.VALUE_OP && i.b === VALUE.CLASS_TAG), name);
	}
	assert.ok(body('mixedStore').some(i => i.op === OP.VALUE_OP && i.b === VALUE.CLASS_TAG));
	assert.deepEqual(targets('inspectValue').sort(), ['BaseValue_read', 'OtherValue_read']);
	await compareTyped(t, storedTags, [
		'true false 1 1', 'false true 2 102', 'false true 3 113', 'false false 8 8',
		'true true false', 'true false true', 'false 0', 'true 14',
	], ir => assert.match(ir, /call i32 @uvm_aot_class_id\(ptr %ctx, i32 \d+\)/));
});

const inheritedThis = `
class Channel {
	constructor(public value: int) {}
	read(delta: int) { return this.convert(delta); }
	convert(delta: int) { return this.value + delta; }
}
class Inherited extends Channel {}
class Scaled extends Channel {
	override convert(delta: int) { return this.value * delta; }
}
class Remote extends Scaled {}
function makeChannel(index: int): Channel {
	if (index === 0) return new Inherited(4);
	if (index === 1) return new Scaled(5);
	return new Remote(6);
}
function throughFactory(index: int) {
	let calls = 2;
	const ch = makeChannel(index);
	const result = ch.read(++calls);
	return result + calls;
}
function viaBase(ch: Channel, n: int) {
	const reading = ch.read(n);
	return reading + 1;
}
function oneTarget(n: int) {
	const ch = new Remote(n);
	console.log(ch instanceof Channel);
	return ch.read(3);
}
class DerivedChannel extends Channel {
	override read(delta: int) { return super.read(delta) + 1; }
	override convert(delta: int) { return this.value - delta; }
}
console.log(throughFactory(0), throughFactory(1), throughFactory(2));
console.log(viaBase(new Inherited(4), 2), viaBase(new Remote(6), 2), oneTarget(8));
console.log(new DerivedChannel(9).read(2));
`;

test('an inherited pass-through selects the actual inner override, including a grandchild and a lexical super caller', async t => {
	const { body, targets } = inspect(inheritedThis);
	for (const name of ['throughFactory', 'viaBase']) {
		assert.deepEqual(targets(name).filter(n => /_(read|convert)$/.test(n)), []);
		assert.ok(body(name).some(i => i.op === OP.FIELD_GET));
		assert.ok(body(name).some(intOp(MACHINE_OP.MUL)));
		assert.ok(!body(name).some(i => i.op === OP.INVOKE_METHOD));
	}
	assert.ok(body('throughFactory').some(i => i.op === OP.VALUE_OP && i.b === VALUE.CLASS_TAG));
	assert.ok(!body('viaBase').some(i => i.op === OP.VALUE_OP && i.b === VALUE.CLASS_TAG));
	assert.deepEqual(targets('oneTarget'), []);
	assert.ok(body('oneTarget').some(intOp(MACHINE_OP.MUL)));
	await compareTyped(t, inheritedThis, ['10 18 21', 'true', '7 13 24', '8'], () => {});
});

test('forwarding keeps side effects, reordered parameters, mutable fields and overrides of the outer method', async t => {
	const source = `
		class Meter {
			n = 0;
			step(x: int) { this.n++; return this.gain(x); }
			gain(x: int) { return this.n + x; }
			read(a: int, b: int) { return this.diff(b, a); }
			diff(a: int, b: int) { return a - b; }
			measure(x: int) { return this.gain(x); }
		}
		class Other extends Meter { override measure(x: int) { return x + 10; } }
		class Mutable {
			apply = (n: int): int => n;
			run(x: int) { return this.apply(x); }
		}
		function testMeter(m: Meter) { return m.step(2) + m.read(5, 3) + m.measure(2); }
		function testMutable(m: Mutable) {
			m.apply = (n: int): int => n + 20;
			return m.run(1);
		}
		console.log(testMeter(new Meter()), testMeter(new Other()), testMutable(new Mutable()));
	`;
	const { targets } = inspect(source);
	assert.deepEqual(targets('testMeter').sort(), ['Meter_measure','Meter_read','Meter_step','Other_measure']);
	assert.deepEqual(targets('testMutable'), ['Mutable_run']);
	await compareTyped(t, source, ['4 13 21'], () => {});
});

test('repeated calls keep a shared wrapper after two polymorphic expansions', () => {
	const fixture = `
		class Value {
			read() { return this.convert(); }
			convert() { return 1; }
		}
		class High extends Value { override convert() { return 2; } }
		class Low extends Value {}
		function make(flag: boolean): Value {
			if (flag) return new High();
			return new Low();
		}
		function repeated(flag: boolean) {
			const v = make(flag);
			return v.read() + v.read() + v.read() + v.read();
		}
		console.log(repeated(true), repeated(false));
	`;
	const { targets, body } = inspect(fixture);
	assert.equal(body('repeated').filter(i => i.op === OP.VALUE_OP && i.b === VALUE.CLASS_TAG).length, 1);
	assert.deepEqual(targets('repeated').filter(n => /_(read|convert)$/.test(n)).sort(),
		['High_convert','High_convert','Value_convert','Value_convert','Value_read','Value_read']);
});

const fiveReaders = `
interface Reader { read(n: int): int }
class Base implements Reader {
	read(n: int) { return this.convert(n); }
	convert(n: int) { return n + 1; }
}
class A extends Base {}
class B extends Base { override convert(n: int) { return n + 2; } }
class C extends Base { override convert(n: int) { return n + 3; } }
class D extends Base { override convert(n: int) { return n + 4; } }
class Fifth extends Base { override convert(n: int) { return n + 5; } }
class E extends Fifth {}
`;

test('inherited interface wrappers share the target budget across one, two and five implementations', async t => {
	const fixture = fiveReaders + `
function one(r: Reader, n: int) { const y = r.read(n); return y + 100; }
function two(r: Reader, n: int) { const y = r.read(n); return y + 100; }
function five(r: Reader, n: int) { const y = r.read(n); return y + 100; }
console.log(one(new E(), 10), two(new A(), 10), two(new E(), 10));
console.log(five(new E(), 10), five(new A(), 10), five(new D(), 10), five(new B(), 10), five(new C(), 10));
`;
	const { targets, body } = inspect(fixture);
	assert.deepEqual(targets('one'), ['Fifth_convert']);
	assert.deepEqual(targets('two').sort(), ['Base_convert', 'Fifth_convert']);
	assert.deepEqual(targets('five').sort(), ['B_convert', 'Base_convert', 'C_convert', 'D_convert', 'Fifth_convert']);
	for (const name of ['one', 'two', 'five'])
		assert.ok(!body(name).some(i => i.op === OP.INVOKE_METHOD || i.op === OP.VALUE_OP && i.b === VALUE.CLASS_TAG));
	await compareTyped(t, fixture, ['115 111 115', '115 111 114 112 113'], () => {});
});

test('a five-way class ID split leaves the second large call on the shared inherited wrapper', async t => {
	const fixture = fiveReaders + `
function make(i: int): Reader {
	if (i === 0) return new A();
	if (i === 1) return new B();
	if (i === 2) return new C();
	if (i === 3) return new D();
	return new E();
}
function viaID(i: int) { return make(i).read(20); }
function again(i: int) { return make(i).read(30); }
for (let i = 0; i < 5; ++i) console.log(viaID(i), again(i));
`;
	const { targets, body } = inspect(fixture);
	assert.equal(body('viaID').filter(i => i.op === OP.VALUE_OP && i.b === VALUE.CLASS_TAG).length, 1);
	assert.deepEqual(targets('viaID').sort(), ['B_convert', 'Base_convert', 'C_convert', 'D_convert', 'Fifth_convert', 'make']);
	assert.deepEqual(targets('again'), ['make', 'Base_read']);
	await compareTyped(t, fixture, ['21 31', '22 32', '23 33', '24 34', '25 35'], () => {});
});

test('a captured inner method takes the captured variable where one class is possible, while native reference forwarding preserves identity', async t => {
	const source = `
		let bias = 2;
		class Input {
			read(n: int) { return this.apply(n); }
			apply(n: int) { return bias + n; }
		}
		class Twice extends Input { override apply(n:int){return n*2;} }
		function one(x:Input){const y=x.read(4); return y;}
		function both(x: Input) {const y=x.read(3); return y;}
		console.log(one(new Input()), both(new Input()), both(new Twice()));
		bias=5;
		console.log(one(new Input()));
		interface RecordRef { n: int }
		class Selector {
			pick(a: RecordRef, b: RecordRef) { return this.select(a, b); }
			select(a: RecordRef, b: RecordRef) { return a; }
		}
		class Last extends Selector {
			override select(a: RecordRef, b: RecordRef) { return b; }
		}
		function use(s: Selector, first: RecordRef, last: RecordRef) {
			const picked = s.pick(first, last);
			picked.n++;
			return picked === last;
		}
		const left: RecordRef = { n: 1 }, right: RecordRef = { n: 2 };
		console.log(use(new Selector(), left, right), use(new Last(), left, right), left.n, right.n);
	`;
	const { targets, body } = inspect(source);
	// The call skips the wrapper and passes the captured variable and the number.
	assert.deepEqual(targets('one'), ['Input_apply']);
	assert.equal(body('one').find(i => i.op === OP.CALL).argc, 2);
	// The other class overrides the method that the wrapper calls.
	assert.deepEqual(targets('both').sort(), ['Input_apply', 'Twice_apply']);
	for (const name of ['one', 'both']) assert.ok(!body(name).some(i => i.op === OP.INVOKE_METHOD));
	assert.deepEqual(targets('use').filter(n => n.endsWith('_select')).sort(), ['Last_select', 'Selector_select']);
	await compareTyped(t, source, ['6 5 6', '9', 'false true 2 3'], () => {});
});

test('forwarding chains resolve the first actual split and preserve an intermediate override', async t => {
	const source = `
		class Reading {
			read(x:int) { return this.transform(x); }
			transform(x:int) { return this.convert(x); }
			convert(x:int) { return this.finish(x); }
			finish(x:int) { return x + 1; }
		}
		class Sensor extends Reading {}
		class Scaled extends Sensor { override finish(x:int) { return x * 3; } }
		class Remote extends Scaled {}
		class Offset extends Scaled {
			override transform(x:int) { return this.convert(x) + 10; }
		}
		function deep(ch:Reading, x:int) { const result = ch.read(x); return result; }
		function middle(ch:Reading, x:int) { const result = ch.read(x); return result; }
		function exact(ch:Reading, x:int) { const result = ch.read(x); return result; }
		let calls = 0;
		const r = new Remote();
		console.log(deep(new Sensor(), 5), deep(r, 5), exact(r, ++calls), calls);
		console.log(middle(new Offset(), 5), middle(r, 5));
	`;
	const { targets } = inspect(source);
	assert.deepEqual(targets('exact'), ['Scaled_finish']);
	assert.deepEqual(targets('deep').sort(), ['Reading_finish', 'Scaled_finish']);
	assert.deepEqual(targets('middle').sort(), ['Offset_transform', 'Reading_transform']);
	await compareTyped(t, source, ['6 15 3 1', '25 15'], () => {});
});

test('cyclic forwarding preserves the outer entry and never recurses in the compiler', () => {
	const { targets } = inspect(`
		class Recursive {
			read(x:int):int { return this.next(x); }
			next(x:int):int { return this.read(x); }
		}
		function use(ch:Recursive, x:int) { const result = ch.read(x); return result; }
		console.log(use(new Recursive(), 1));
	`);
	assert.deepEqual(targets('use'), ['Recursive_read']);
});

test('private record arguments stay scalar across early returns, relays and shadowed locals', async t => {
	const source = `
		interface Pair { x: int; y: int }
		function pick(p: Pair, mode: int) {
			if (mode < 0) return p.x;
			const a = p.y;
			if (mode === 0) {
				const a = p.x;
				return a + p.y;
			} else {
				if (mode === 1) return a * 2;
				return p.x - a;
			}
		}
		function relay(p: Pair, mode: int) {
			if (mode === 4) return p.y;
			return pick(p, mode);
		}
		function read(mode: int) {
			const pair: Pair = { y: 5, x: 2 };
			return relay(pair, mode);
		}
		console.log(read(-1), read(0), read(1), read(2), read(4));
	`;
	const { body } = inspect(source);
	for (const name of ['pick', 'relay', 'read']) {
		assert.ok(!body(name).some(i => [OP.FIELD_GET, OP.STRUCT_NEW].includes(i.op)), name);
		if (name !== 'pick') assert.equal(body(name).find(i => i.op === OP.CALL)?.argc, 3, name);
	}
	await compareTyped(t, source, ['2 7 10 -3 5'], () => {});
});

test('a write in the cold branch keeps the shared argument and its identity', async t => {
	const source = `
		interface Pair { x: int; y: int }
		function read(p: Pair, write: boolean) {
			if (!write) return p.x;
			p.x = p.y;
			return p.x;
		}
		const pair: Pair = { x: 2, y: 5 };
		console.log(read(pair, false), read(pair, true), pair.x);
	`;
	const { body } = inspect(source);
	assert.ok(body('read').some(i => i.op === OP.FIELD_SET));
	assert.deepEqual(body('startup').filter(i => i.op === OP.CALL).map(i => i.argc), [2, 2]);
	await compareTyped(t, source, ['2 5 5'], () => {});
});

test('sealed sibling layouts keep distinct IDs through a switch factory and immutable aliases', async t => {
	const source = `
		class Root { constructor(public n: int) {} }
		class Left extends Root {}
		class Leaf extends Left {}
		class Right extends Root {}
		function make(i: int): Root {
			switch (i) {
				case 0: return new Left(10);
				case 1: return new Leaf(20);
				default: return new Right(30);
			}
		}
		function score(x: Root) {
			const a = x;
			return a.n + (x instanceof Left ? 100 : 0) + (a instanceof Leaf ? 200 : 0) + (a === x ? 1 : 0);
		}
		console.log(score(make(0)), score(make(1)), score(make(2)));
	`;
	const { body, functions } = inspect(source);
	assert.ok(!functions.some(f => /_constructor|_definition/.test(f.name)));
	const layouts = body('make').filter(i => i.op === OP.STRUCT_NEW).map(i => i.b);
	assert.equal(new Set(layouts).size, 3);
	assert.equal(body('score').filter(i => i.op === OP.VALUE_OP && i.b === VALUE.CLASS_TAG).length, 1);
	await compareTyped(t, source, ['111 321 31'], ir => {
		assert.equal(ir.match(/call i32 @uvm_aot_class_id\(/g)?.length, 1);
		assert.doesNotMatch(ir, /call i32 @uvm_aot_invoke_method\(/);
	});
});

test('a mutable receiver and its earlier snapshot do not share a class ID', async t => {
	const source = `
		class Base { constructor(public n: int) {} }
		class Child extends Base {}
		function score(flag: boolean) {
			let r = new Base(2);
			const first = r;
			if (flag) r = new Child(5);
			return (r instanceof Child ? 10 : 0) + r.n + (first instanceof Child ? 100 : 0) + first.n;
		}
		console.log(score(true), score(false));
	`;
	const { body, functions } = inspect(source);
	assert.equal(body('score').filter(i => i.op === OP.STRUCT_NEW).length, 2);
	assert.ok(!functions.some(f => /_definition/.test(f.name)));
	await compareTyped(t, source, ['17 4'], () => {});
});

test('a traced sibling shares the class ID scheme and preserves writes through its alias', async t => {
	const source = `
		class Base { constructor(public n: int) {} }
		class Child extends Base { label = 'child'; }
		function make(flag: boolean): Base { if (flag) return new Base(1); return new Child(5); }
		function run(flag: boolean) {
			const r = make(flag);
			const a = r;
			a.n++;
			return (r instanceof Child ? 10 : 0) + r.n;
		}
		console.log(run(true), run(false));
	`;
	const { functions } = inspect(source);
	assert.ok(!functions.some(f => /_definition/.test(f.name)));
	await compareTyped(t, source, ['2 16'], () => {});
});

const scalarSlots = `
	class Root {
		constructor(public n: int) {}
		read(d: int) { return this.n + d; }
		get scale() { return this.n * 2; }
	}
	class Left extends Root {
		override read(d: int) { return this.n * d; }
		override get scale() { return this.n + 2; }
	}
	class Leaf extends Left {}
	class Right extends Root {}
	function make(i: int): Root {
		switch (i) {
			case 0: return new Left(10);
			case 1: return new Leaf(20);
			default: return new Right(30);
		}
	}
	function score(x: Root) {
		const a = x;
		const first = a.read(3);
		x.n = 7;
		return first + a.scale + (x instanceof Left ? 100 : 0) + (a instanceof Leaf ? 200 : 0) + (a === x ? 1 : 0);
	}
	console.log(score(make(0)), score(make(1)), score(make(2)));
`;

test('factory overrides and inherited getters use the same immutable ID and observe later writes', async t => {
	const { body, functions, targets } = inspect(scalarSlots);
	assert.ok(!functions.some(f => /_constructor|_definition|_read_|_scale_/.test(f.name)));
	assert.deepEqual(targets('score'), []);
	const code = body('score');
	assert.equal(code.filter(i => i.op === OP.VALUE_OP && i.b === VALUE.CLASS_TAG).length, 1);
	assert.equal(code.filter(i => i.op === OP.FIELD_GET).length, 2);
	assert.equal(code.filter(i => i.op === OP.FIELD_SET).length, 1);
	await compareTyped(t, scalarSlots, ['140 370 48'], ir => {
		assert.equal(ir.match(/call i32 @uvm_aot_class_id\(/g)?.length, 1);
		assert.doesNotMatch(ir, /call i32 @uvm_aot_invoke_method\(/);
	});
});

test('scalar dispatch without an instanceof guard still selects the actual inherited body', async t => {
	const source = scalarSlots.replace(' + (x instanceof Left ? 100 : 0) + (a instanceof Leaf ? 200 : 0)', '');
	const { body, functions } = inspect(source);
	assert.ok(!functions.some(f => /_constructor|_definition/.test(f.name)));
	assert.equal(body('score').filter(i => i.op === OP.VALUE_OP && i.b === VALUE.CLASS_TAG).length, 1);
	await compareTyped(t, source, ['40 70 48'], ir => {
		assert.equal(ir.match(/call i32 @uvm_aot_class_id\(/g)?.length, 1);
	});
});

test('one side-effecting override keeps the actual receiver and call for the entire family', async t => {
	const source = scalarSlots.replace('return this.n * d;', 'this.n = this.n + 1; return this.n * d;');
	const { functions } = inspect(source);
	assert.ok(functions.some(f => /_definition/.test(f.name)));
	await compareTyped(t, source, ['143 373 48'], () => {});
});

test('rooted class slots keep traced writes and override selection without property windows', async t => {
	const source = `
		class Item {
			constructor(public n: int, public label: string) {}
			read(d: int) { return this.n + d; }
		}
		class Selected extends Item {
			override read(d: int) { return this.n * d; }
		}
		function select(on: boolean): Item {
			if (on) return new Selected(7, 'first');
			return new Item(11, 'other');
		}
		function update(x: Item) {
			const a = x;
			const before = x.label;
			a.label = 'new';
			return before + '/' + x.label + '/' + a.read(4) + '/' + (x instanceof Selected ? 1 : 0);
		}
		console.log(update(select(true)), update(select(false)));
	`;
	const { functions, body } = inspect(source);
	assert.ok(!functions.some(f => /_definition|_constructor/.test(f.name)));
	const app = body('update');
	assert.equal(app.filter(i => i.op === OP.FIELD_SET && i.argc === 13).length, 1);
	assert.equal(app.filter(i => i.op === OP.FIELD_GET && i.argc === 13).length, 2);
	assert.ok(!app.some(i => i.op === OP.VALUE_OP && (i.b === VALUE.GET || i.b === VALUE.SET)));
	await compareTyped(t, source, ['first/new/28/1 other/new/15/0'], ir => {
		assert.match(ir, /call i32 @uvm_aot_field_set\(/);
	});
});

test('guarded scalar locals and reassignments remove all allocations, prototype reads and calls', async t => {
	const source = `
		class Root {
			constructor(public n: int) {}
			read(d: int) { return this.n + d; }
		}
		class Left extends Root { override read(d: int){return this.n * d;} }
		class Leaf extends Left {}
		class Right extends Root {}
		function score(i: int) {
			const x = i === 0 ? new Left(10) : i === 1 ? new Leaf(20) : new Right(30);
			return x.read(3) + (x instanceof Left ? 100 : 0) + (x instanceof Leaf ? 200 : 0);
		}
		function change(i: int) {
			let x: Root = new Left(10);
			const old = x instanceof Left;
			if (i === 1) x = new Leaf(20);
			if (i === 2) x = new Right(30);
			return (old ? 1000 : 0) + x.read(3) + (x instanceof Left ? 100 : 0) + (x instanceof Leaf ? 200 : 0);
		}
		console.log(score(0), score(1), score(2), change(0), change(1), change(2));
	`;
	const { functions, body } = inspect(source);
	assert.deepEqual(functions.map(f => f.name).sort(), ['change', 'score', 'startup']);
	for (const name of ['score', 'change']) {
		assert.ok(!body(name).some(i => [OP.VALUE_OP, OP.CELL_GET, OP.STRUCT_NEW, OP.CALL,
			OP.INVOKE, OP.INVOKE_METHOD, OP.FIELD_GET].includes(i.op)));
	}
	await compareTyped(t, source, ['130 360 33 1130 1360 1033'], ir => {
		assert.doesNotMatch(ir, /call i32 @uvm_aot_(class_id|class_tag|invoke_method|struct_new)\(/);
	});
});

test('a top-level effect allows late family erasure only when every caller runs after initialization', () => {
	const before = "console.log('early');\n";
	const { functions } = inspect(before + scalarSlots);
	assert.ok(!functions.some(f => /_definition|_constructor/.test(f.name)));
	const early = inspect('console.log(make(1).n);\n' + scalarSlots);
	assert.ok(early.functions.some(f => /_definition/.test(f.name)));
});

test('local setters and mutating overrides keep active field projections coherent without allocating', async t => {
	const source = `
		class Meter {
			constructor(public n:int) {}
			set value(v:int) { this.n = v + 1; }
			get value(){ return this.n * 2; }
			add(d:int){ this.n += d; return this.n; }
		}
		class Offset extends Meter {
			override set value(v:int) { this.n = v * 3; }
			override get value(){ return this.n + 10; }
			override add(d:int){this.n -= d; return this.n;}
		}
		class Next extends Offset {}
		class Other extends Meter {}

		function calc(on:boolean){
			const x:Meter = on ? new Next(4) : new Other(7);
			x.value=5;
			let total=0;
			for (let i=0;i<4;i++) total+=x.add(2);
			return total + x.value + x.n + (x instanceof Offset ? 100 : 0);
		}
		console.log(calc(true),calc(false));
		class First {
			constructor(public x:int, public y:int) {}
			step(){ return ++this.x; }
		}
		class Second extends First { override step(){return ++this.y;} }
		function keep(on:boolean){
			const p: First = on ? new First(2,5) : new Second(3,7);
			return p.step()*100 + p.x*10 + p.y;
		}
		console.log(keep(true),keep(false));
	`;
	const { body, functions } = inspect(source);
	assert.deepEqual(functions.map(f => f.name).sort(), ['calc', 'keep', 'startup']);
	for (const name of ['calc', 'keep']) {
		assert.ok(!body(name).some(i => [OP.FIELD_GET, OP.FIELD_SET, OP.STRUCT_NEW, OP.CALL,
			OP.INVOKE_METHOD, OP.INVOKE, OP.VALUE_OP, OP.CELL_GET].includes(i.op)));
	}
	await compareTyped(t, source, ['164 86', '335 838'], ir => {
		assert.doesNotMatch(ir, /call i32 @uvm_aot_(invoke_method|struct_new|field_set|field_get|class_id)\(/);
	});
});

test('writes through unrelated literal arguments cannot disable numeric setter projection', async t => {
	const source = `
		class Gauge {
			constructor(public x: int) {}
			get value() { return this.x; }
			set value(v: int) { this.x = v + 1; }
		}
		class Scaled extends Gauge {
			override get value() { return this.x * 2; }
			override set value(v: int) { this.x = v * 3; }
		}
		function update(on: boolean) {
			const g: Gauge = on ? new Scaled(0) : new Gauge(0);
			g.value = 4;
			return g.value;
		}
		function unrelated(c: { value: int }) { const p = c; p.value += 1; }
		const c: { value: int } = { value: 4 };
		unrelated(c);
		console.log(update(true), update(false), c.value);`;
	const code = inspect(source).body('update');
	assert.ok(code.some(intOp(MACHINE_OP.MUL)));
	assert.ok(!code.some(i => [OP.CALL, OP.INVOKE_METHOD, OP.STRUCT_NEW].includes(i.op)));
	await compareTyped(t, source, ['24 5 5'], () => {});
	// A private helper with one actual class instance among its inputs
	// cannot use this non-alias proof, even through a structural view.
	const mixed = source.replace('unrelated(c);', 'unrelated(c); unrelated(new Gauge(1));');
	assert.ok(inspect(mixed).body('update').some(i => i.op === OP.INVOKE || i.op === OP.CALL));
	await compareTyped(t, mixed, ['24 5 5'], () => {});
});

test('inherited fixed-width updates share a single ID and preserve wrapping and rounding', async t => {
	// More than three sites, but the entire family fits the formula budget.
	// The ordinary numeric next method has no iterator protocol.
	const counter = `
	class Meter {
		constructor(public n:TYPE) {}
		get value():TYPE {return this.n;}
		set value(d:TYPE){this.n=d;}
		step(d:TYPE):TYPE {this.n+=d;return this.n;}
		next():TYPE {return ++this.n;}
	}
	class Reverse extends Meter {
		override step(d:TYPE):TYPE {this.n-=d;return this.n;}
		override next():TYPE {return --this.n;}
	}
	function update(row:Meter) {
		row.value=TYPE('START');
		const first=row.next();
		const second=row.step(TYPE(3));
		const third=row.next();
		console.log(first,second,third,row.value,row instanceof Reverse);
	}
	function run() {
		const rows:Meter[]=[new Meter(TYPE(5)),new Reverse(TYPE(6))];
		for (const row of rows) update(row);
	}
	run();
	`;
	const cases = [
		['u8', '255', '0 3 4 4 false', '254 251 250 250 true'],
		['i32', '2147483647', '-2147483648 -2147483645 -2147483644 -2147483644 false',
			'2147483646 2147483643 2147483642 2147483642 true'],
		['u64', '18446744073709551615', '0 3 4 4 false',
			'18446744073709551614 18446744073709551611 18446744073709551610 18446744073709551610 true'],
		['f32', '16777216', '16777216 16777220 16777220 16777220 false',
			'16777215 16777212 16777211 16777211 true'],
		['f64', '0.5', '1.5 4.5 5.5 5.5 false', '-0.5 -3.5 -4.5 -4.5 true'],
	];
	const source = cases.map(([kind, start], i) => counter.replaceAll('TYPE', kind).replace('START', start)
		.replace(/\b(Meter|Reverse|update|run)\b/g, '$1_' + i)).join('\n');
	const { functions, body } = inspect(source);
	assert.equal(functions.length, 1 + cases.length * 2);
	for (const i of cases.keys()) {
		const code = body('update_' + i);
		assert.equal(code.filter(row => row.op === OP.FIELD_SET).length, 4);
		assert.equal(code.filter(row => row.op === OP.VALUE_OP && row.b === VALUE.CLASS_TAG).length, 1);
		assert.ok(!code.some(row => [OP.INVOKE_METHOD, OP.INVOKE, OP.CALL].includes(row.op)));
	}
	await compareTyped(t, source, cases.flatMap(row => row.slice(2)), ir =>
		assert.doesNotMatch(ir, /call i32 @uvm_aot_invoke_method\(/));
});

const machineDispatch = `
class Measure {
	constructor(public base:i32) {}
	read(k:i32):i32 { return this.base+k; }
	get doubled():i32 { return this.base*2; }
}
class ScaledMeasure extends Measure {
	override read(k:i32):i32 { return super.read(k)*2; }
}
class DirectMeasure extends Measure {}
function selectMeasure(scale:boolean):Measure {
	return scale ? new ScaledMeasure(4) : new DirectMeasure(5);
}
function measure(scale:boolean):i32 {
	const point=selectMeasure(scale);
	const n:i32=point.read(3)+point.doubled;
	return point instanceof ScaledMeasure ? n+1 : n-1;
}
console.log(measure(true),measure(false));
`;

test('machine class ranges choose the actual override and reuse one tag for a later guard', () => {
	const { body, targets } = inspect(machineDispatch);
	assert.deepEqual(targets('measure').filter(n => n.endsWith('_read')).sort(), ['Measure_read','ScaledMeasure_read']);
	assert.equal(body('measure').filter(i => i.op === OP.VALUE_OP && i.b === VALUE.CLASS_TAG).length, 1);
	assert.ok(!body('measure').some(i => i.op === OP.INVOKE_METHOD));
});

test('machine class ranges keep lexical super and inherited getter semantics', t =>
	compareTyped(t, machineDispatch, ['23 17'], () => {}));

const machineRetained = machineDispatch.split('function selectMeasure')[0] + `
function retained(index:i32):i32 {
	const sample:Measure[]=[new ScaledMeasure(3),new DirectMeasure(8)];
	const other=sample;
	const first=sample[index];
	other[index]=new DirectMeasure(4);
	let total=first.read(2);
	for (const p of sample) total+=p.read(3);
	return total;
}
console.log(retained(0),retained(1));
`;

test('retained machine classes preserve indexed reads and current override targets', () => {
	const plain = inspect(machineRetained), app = inspect(machineRetained, true);
	for (const { body } of [plain, app]) {
		assert.ok(body('retained').some(i => i.op === OP.SEQ_GET));
		assert.ok(body('retained').some(i => i.op === OP.SEQ_SET));
		assert.ok(body('retained').some(i => i.op === OP.VALUE_OP && i.b === VALUE.CLASS_TAG));
		assert.ok(!body('retained').some(i => i.op === OP.INVOKE_METHOD));
	}
	// The read before the loop and the one in the loop each choose between both methods.
	assert.deepEqual(plain.targets('retained').filter(n => n.endsWith('_read')).sort(),
		['Measure_read','Measure_read','ScaledMeasure_read','ScaledMeasure_read']);
	assert.deepEqual(app.targets('retained'), []);
	assert.deepEqual(app.expanded('retained').filter(n => n.endsWith('_read')).sort(), ['Measure_read','ScaledMeasure_read']);
});

test('a retained alias still points at its original object after replacement', t =>
	compareTyped(t, machineRetained, ['28 29'], () => {}));

test('inherited inferred numeric signatures compare actual machine widths on both sides', () => {
	const base = 'class Base { constructor(public n:int){} read(d=1){return this.n+d;} }';
	assert.doesNotThrow(() => inspect(base + 'class Child extends Base {} console.log(new Child(2).read());'));
	assert.doesNotThrow(() => inspect(base + 'class Child extends Base {override read(d=1){return this.n*d;}}'));
	assert.throws(() => inspect(base + 'class Child extends Base {override read(d=1):f64{return this.n*d;}}'),
		/Class heritage|incompatible|numeric kind/);
});

test('a retained mixed constructor over the layout budget keeps ordinary managed property reads', () => {
	const field = 's'.repeat(4096);
	const { body } = inspect(
		'class Box { constructor(public ' + field + ':string, public n:int){} }' +
		'function use() { const rows=[new Box("a",2)]; console.log(rows[0].' + field + '); } use();');
	assert.ok(!body('use').some(i => i.op === OP.FIELD_GET && i.argc === 13));
});
