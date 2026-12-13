// SilicTS inherited layout and resumed record parity. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compareTyped } from './typed-executors.mjs';

test('retained inherited calls keep checked indexes, object identity and override selection across awaits', async t => {
	await compareTyped(t, `
		class Counter {
			constructor(public n:number, public name:string) {}
			step(d:number){ return this.n+=d; }
		}
		class Offset extends Counter { bias=1; }
		class Scaled extends Counter { override step(d:number){return this.n-=d;} }
		class Child extends Scaled { active=true; }
		function run() {
			const first=new Offset(3,'one');
			const rows:Counter[]=[first,new Child(7,'two')];
			const previous=rows[1];
			rows[1]=new Offset(10,'next');
			rows.push(new Scaled(4,'three'));
			let sum=0;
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
