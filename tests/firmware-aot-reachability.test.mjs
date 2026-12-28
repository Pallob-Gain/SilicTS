// SilicTS fixed-ABI linked reachability. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateFirmwareNativeDispatch } from '../tools/firmware-package-policy.mjs';
import { validateLinkedAotReachability } from '../tools/verify-firmware.mjs';

const registration = `
unsafe extern "C" fn uvm_direct_only(_: *mut Context) -> i32 { uvm_runtime::aot::TRAP }
    let functions: &'static [NativeFunction] = &[
        uvm_aot_fn_0,
        uvm_direct_only, // fn 1
        uvm_direct_only, // fn 2
        uvm_aot_fn_3,
    ];
    let scalar_kernels: &'static [Option<&'static ScalarKernel>] = &[
        Some(&ScalarKernel { invoke: uvm_aot_scalar_adapter_3 }),
    ];
    let compiled = unsafe { CompiledProgram::new_with_fixed_kernels(42u64, functions, scalar_kernels, property_kernels) }.with_typed_features(5)?.fast_only();
`;
const llvm = `; AOT ABI 10, program fingerprint 000000000000002a.
; AOT feature STRINGS
declare i32 @uvm_aot_class_id(ptr, i32)
declare i32 @uvm_aot_class_tag(ptr, i32, i32, i32)
define i32 @uvm_aot_fn_0(ptr %ctx) strictfp !dbg !5 {
entry:
  ; %comment = call i32 @uvm_aot_fn_2(ptr %ctx)
  ret i32 0
}
define i32 @uvm_aot_fn_1(ptr %ctx) {
  %id = call i32 @uvm_aot_class_id(ptr %ctx, i32 0)
  %next = call i32 @uvm_aot_fn_2(ptr %ctx)
  ret i32 %next
}
define i32 @uvm_aot_fn_2(ptr %ctx) {
  %next = call i32 @uvm_aot_fn_1(ptr %ctx)
  ret i32 %next
}
define i32 @uvm_aot_fn_3(ptr %ctx) {
  ret i32 3
}
define i32 @uvm_aot_scalar_adapter_3(ptr %arg, ptr %out) {
  %x = call fastcc i32 @uvm_aot_scalar_kernel_3()
  ret i32 %x
}
define internal fastcc i32 @uvm_aot_scalar_kernel_3() {
  ret i32 3
}
!5 = !{!"@uvm_aot_fn_1"}
`;
const linked = '40000100 T uvm_aot_fn_0\n40000200 T uvm_aot_fn_3\n';

test('a dead direct-only cycle cannot justify retaining either body or its class helper', () => {
	const symbols = linked + '40000300 t uvm_aot_fn_1\n40000400 W uvm_aot_fn_2\n';
	// The global list of incoming edges is complete, but neither caller
	// is reachable from a real registration entry.
	assert.equal(validateFirmwareNativeDispatch('fast-only', 'aot', {
		llvm, registration, symbols, packageVersion: 40, aotAbiVersion: 10,
		directCallsOnly: [1, 2],
	}), 'fast-only');
	assert.throws(() => validateLinkedAotReachability(llvm, registration, symbols), /unreachable.*uvm_aot_fn_1/);
	for (const name of ['class_id', 'class_tag', 'alloc_scalar', 'field_get', 'field_set', 'try_scalar_field', 'record_view', 'try_property_call', 'try_property_scalar'])
		assert.throws(() => validateLinkedAotReachability(llvm, registration, linked + '40000500 w uvm_aot_' + name),
			new RegExp('unreachable.*uvm_aot_' + name));
});

test('a registered callback can reach a recursive chain even if one callee disappears during inlining', () => {
	const live = llvm.replace('  ret i32 3', '  %n = tail call i32 @uvm_aot_fn_1(ptr %ctx)\n  ret i32 %n');
	const symbols = linked + '40000300 t uvm_aot_fn_2\n40000400 W uvm_aot_class_id\n' +
		'40000500 T uvm_aot_scalar_adapter_3\n40000600 t uvm_aot_scalar_kernel_3\n';
	assert.deepEqual(validateLinkedAotReachability(live.replaceAll('\n', '\r\n'), registration, symbols), {
		registeredBodies: 2, reachableBodies: 4, linkedBodies: 3, foldedAliases: 0,
	});
});

test('a specialized copy counts like the function that it comes from', () => {
	const dead = `define internal i32 @uvm_aot_fn_1_body(ptr %ctx, ptr %position) {
  ret i32 1
}
`;
	const live = llvm.replace('  ret i32 3', '  %n = call i32 @uvm_aot_fn_1_body(ptr %ctx, ptr %position)\n  ret i32 %n');
	for (const copy of ['uvm_aot_fn_1_body', 'uvm_aot_fn_1_body.4', 'uvm_aot_fn_1_body.specialized.1']) {
		const symbols = linked + '40000300 t ' + copy + '\n';
		assert.equal(validateLinkedAotReachability(live + dead, registration, symbols).foldedAliases, 0);
		assert.throws(() => validateLinkedAotReachability(llvm + dead, registration, symbols), /unreachable linked symbol uvm_aot_fn_1_body/);
	}
	const kernel = linked + '40000300 t uvm_aot_scalar_kernel_3.specialized.2\n';
	assert.equal(validateLinkedAotReachability(llvm, registration, kernel).foldedAliases, 0);
	assert.throws(() => validateLinkedAotReachability(llvm, registration.replace(/.*invoke:.*\n/, ''), kernel), /unreachable linked symbol uvm_aot_scalar_kernel_3/);
});

test('an emitted adapter needs a registration or another reachable reference', () => {
	const absent = registration.replace(/.*invoke:.*\n/, '');
	for (const name of ['scalar_adapter_3', 'scalar_kernel_3', 'fn_99'])
		assert.throws(() => validateLinkedAotReachability(llvm, absent, linked + '40000300 T uvm_aot_' + name),
			new RegExp('unreachable.*uvm_aot_' + name));
});

test('folded entry aliases occupy no separate body and non-code symbols are ignored', () => {
	const symbols = linked + '40000100 t uvm_aot_fn_1\n40000200 W uvm_aot_class_tag\n' +
		'40000500 D uvm_aot_class_id\n40000600 t uvm_aot_fn_2.local\n40000700 T uvm_aot_value_op\n';
	assert.deepEqual(validateLinkedAotReachability(llvm, registration, symbols), {
		registeredBodies: 2, reachableBodies: 2, linkedBodies: 3, foldedAliases: 2,
	});
});

test('an address taken by a live callback is a dependency but a stale external declaration is not a generated body', () => {
	const indirect = llvm.replace('  ret i32 3', '  call void @save(ptr @uvm_aot_fn_2)\n  ret i32 3');
	const symbols = linked + '40000300 t uvm_aot_fn_2\n';
	assert.equal(validateLinkedAotReachability(indirect, registration, symbols).reachableBodies, 4);
	const stale = llvm.replace('  ret i32 3', '  %id = call i32 @uvm_aot_fn_90(ptr %ctx)\n  ret i32 %id') +
		'declare i32 @uvm_aot_fn_90(ptr)\n';
	assert.throws(() => validateLinkedAotReachability(stale, registration, linked + '40000300 T uvm_aot_fn_90'),
		/unreachable.*uvm_aot_fn_90/);
});
