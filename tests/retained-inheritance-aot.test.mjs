// SilicTS inherited layout and resumed record parity. Project license not selected.
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { helperCensus, machineFixture } from '../tools/escaping-record-baseline.mjs';
import { buildAot } from '../tools/aot.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { compareTyped } from './typed-executors.mjs';

test('retained inherited calls keep checked indexes, object identity and override selection across awaits', async t => {
	await compareTyped(t, `
		class Counter {
			constructor(public n:int, public name:string) {}
			step(d:int){ return this.n+=d; }
		}
		class Offset extends Counter { bias=1; }
		class Scaled extends Counter { override step(d:int){return this.n-=d;} }
		class Child extends Scaled { active=true; }
		function run() {
			const first=new Offset(3,'one');
			const rows:Counter[]=[first,new Child(7,'two')];
			const previous=rows[1];
			rows[1]=new Offset(10,'next');
			rows.push(new Scaled(4,'three'));
			let sum:int=0;
			for (const row of rows) sum+=row.step(2)+(row instanceof Scaled?100:0);
			return {sum, old:previous.step(4), same:first===rows[0], label:rows[1].name};
		}
		async function work() {
			const item=run();
			const result=await item;
			const label=await result.label;
			console.log(result.sum,result.old,label,item===result,result.same);
		}
		await work();
	`, ['119 3 next true true'], ir => {
		assert.match(ir, /call .*@uvm_aot_(?:class_id|class_tag)\(/);
	});
});

const fixture = file => readFileSync(new URL('./fixtures/escaping-record/' + file, import.meta.url), 'utf8');

test('escaping records preserve alias, super, getter, catch and reentrant reads', async t => {
	const expected = [
		'finally a0=3', 'get scaled a0', 'a0 a0=3 6 true none',
		'finally a1=5+1', 'get scaled a1', 'a1 a1=7+1 14 true over a1',
		'finally a2=5', 'get scaled a2', 'b2 a2=5 10 false none',
		'finally a3=7+1', 'get scaled a3', 'b3 a3=9+1 18 false over a3',
		'5 42', '208',
	];
	await compareTyped(t, machineFixture, expected, ir => {
		const historical = JSON.parse(fixture('ir-baseline.json'));
		// Do not make function order or a cold helper count part of the ABI.
		// Require the old general-property paths to give way to typed fields.
		const calls = report => Object.values(report.functions).reduce((n, row) =>
			n + (row.uvm_aot_try_property_call ?? 0) + (row.uvm_aot_try_property_scalar ?? 0), 0);
		const current = helperCensus(ir);
		assert.ok(calls(current) < calls(historical), 'expected fewer generic own-property calls');
		assert.match(ir, /call .*@uvm_aot_struct_new\(/);
		assert.match(ir, /call .*@uvm_aot_field_get(?:_scalar)?\(/);
		assert.match(ir, /call .*@uvm_aot_field_set\(/);
	}, undefined, async ({ runtime, input, output, clang, check }) => {
		function observe(exe, args) {
			const run = spawnSync(exe, args, { input: 'quit\n', windowsHide: true, timeout: 15000 });
			assert.ifError(run.error);
			const [{ logs, failure, metrics, faulted }] = decodeOutput(run.stdout);
			assert.equal(run.status, faulted ? 1 : 0, run.stderr.toString());
			return { logs, failure, instructions: metrics.instructions };
		}
		const total = observe(runtime, [input]).instructions;
		const budgets = new Set([total, total + 1]);
		for (let n = 1; n < total; n += Math.ceil(total / 64)) budgets.add(n);
		for (let n = total - 8; n < total; n++) budgets.add(n);
		for (const n of budgets) {
			const args = ['--budget', String(n)];
			assert.deepEqual(observe(output, args), observe(runtime, [input, ...args]), 'budget ' + n);
		}
		check(runtime, [input, '--typed-debug'], expected);
		// Legacy lowering has no machine-number or descriptor contract.
		await assert.rejects(buildAot({ input, output, clang, legacyLowering: true }, { quiet: true, build: false }),
			/machine numbers require typed AOT/);
	});
});

test('dirty scalar locals survive throwing calls and getters at both managed and native readers', async t => {
	await compareTyped(t, `
		function fail():int { throw new Error('call'); }
		class Reader { get value():int { throw new Error('getter'); } }
		function probe(reader:Reader, mode:boolean, start:int) {
			let sum=start+7;
			try {
				console.log('before');
				if (mode) sum=fail();
				else sum=reader.value;
			} catch {
				console.log('caught',sum);
				sum+=2;
			}
			return sum;
		}
		const reader=new Reader();
		console.log(probe(reader,true,3),probe(reader,false,5));
	`, ['before', 'caught 10', 'before', 'caught 12', '12 14'], () => {});
});
