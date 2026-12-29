// SilicTS cumulative class dispatch budget regression. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { instructionOffset } from './package-sections.mjs';

test('factory dispatch shares a budget across sites and keeps the outer call when full', () => {
	// Seven alternating runs with four bodies cost 28 instructions each.
	// The first 36 sites fit, leaving too little for another complete tree.
	// The call in read() is the first one of them.
	const source = `
		class Base { id(){return 1;} read(){return this.id();} }
		class A extends Base { override id(){return 2;} }
		class B extends Base {}
		class C extends Base { override id(){return 3;} }
		class D extends Base {}
		class E extends Base { override id(){return 4;} }
		class F extends Base {}
		function make(i: int): Base {
			if (i===0) return new Base();
			if (i===1) return new A();
			if (i===2) return new B();
			if (i===3) return new C();
			if (i===4) return new D();
			if (i===5) return new E();
			return new F();
		}
		${Array.from({length: 4}, (_, i) => `
			function group${i}(x: Base) {
				let sum = 0;
				${'sum += x.id();'.repeat(9)}
				return sum;
			}
			console.log(group${i}(make(${i})));
		`).join('')}
		function overflow(x: Base) { return x.id() + x.read(); }
		console.log(overflow(make(5)));
		function smaller(i: int): Base { if (i===0) return new A(); return new C(); }
		function independent(x: Base) { return x.id() + 1; }
		console.log(independent(smaller(0)));
	`;
	const { binary, sourceMap: { functions } } = compileSourceArtifact(source, {
		fileName: 'dispatch-budget.ts', packageVersion: 40, expandCalls: false,
	});
	function calls(name) {
		const start = instructionOffset(binary, functions.find(fn => fn.name === name).id);
		const result = [];
		for (let i = 0; i < binary.readUInt32LE(start - 4); i++) {
			const offset = start + i * 8;
			if (binary[offset] === OP.CALL) result.push(functions[binary.readUInt16LE(offset + 2)].name);
			if (binary[offset] === OP.INVOKE_METHOD) result.push('dynamic');
		}
		return result.filter(name => !name.startsWith('__')).map(name => name.replace(/_\d+$/, ''));
	}
	assert.equal(calls(functions.find(fn => fn.name.startsWith('Base_read')).name).filter(name => name.endsWith('_id')).length, 4);
	for (let i = 0; i < 4; i++)
		assert.equal(calls('group' + i).filter(name => name.endsWith('_id')).length, i < 3 ? 36 : 32);
	assert.deepEqual(calls('overflow'), ['dynamic', 'Base_read']);
	assert.deepEqual(calls('independent'), ['A_id', 'C_id']);
});
