// SilicTS native call depth limits. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compareCountdown, compareTyped } from './typed-executors.mjs';

const message = 'call stack depth exceeds 32 frames';

// A kernel deeper than one frame calls its ordinary function at the limit.
// The poll before it is no source of the trap's position. A function that
// stands in its caller needs no frame, so the program itself gets further.
function limit(t, source, logs, owner) {
	return compareTyped(t, { source, expandCalls: false, checkExpanded: false }, logs, (ir, failure) => {
		assert.equal(failure.function, owner);
		assert.ok(failure.pc > 0);
	}, message, async app => {
		const ir = await compareCountdown(app, logs, message);
		const { pc } = app.interpreted[0].failure;
		const block = ir.match(new RegExp(`^kernel_depth_${pc}:\\n[^]*?@uvm_aot_prepare_call\\(`, 'm'));
		assert.ok(block, 'the failing call takes the depth path');
		assert.match(block[0], /br i1 %attention_depth_\d+, label %attend_depth_\d+, label %after_checkpoint_depth_\d+/);
	});
}

const nest = body => `
	function leaf(v: i32): i32 { return v * 3 + 1; }
	${body}
	function nest(depth: i32, i: i32): i32 {
		if (depth > 0) { const r = nest(depth - 1, i); return r + 1; }
		return entry(list, i);
	}
`;

test('a branching kernel that cannot enter reports its call, not the earlier read', { timeout: 240000 }, t => limit(t, `
	const list: i32[] = [30, 40, 90];
	${nest(`
	function kernel(v: i32, w: i32): i32 { if (v < 200) return v * 5 + w; return leaf(v) - w; }
	function entry(a: i32[], i: i32): i32 {
		let s = a[i];
		s = s * 3;
		return kernel(s, i);
	}`)}
	console.log(nest(0, 1), nest(0, 2), nest(27, 2), nest(28, 1));
	console.log(nest(29, 1));
`, ['601 809 836 629'], 'entry'));

test('a kernel that enters but cannot call the next one reports its own call', { timeout: 240000 }, t => limit(t, `
	const list: i32[] = [30, 400];
	${nest(`
	function middle(v: i32, w: i32): i32 { if (v < 200) return v * 5 + w; return leaf(v) - w; }
	function kernel(v: i32, w: i32): i32 { if (v < 200) return v - w; return middle(v, w); }
	function entry(a: i32[], i: i32): i32 { return kernel(a[i], i); }`)}
	console.log(nest(26, 1), nest(28, 0));
	console.log(nest(28, 1));
`, ['1226 58'], 'kernel'));

test('a straight kernel that cannot enter reports its call', { timeout: 240000 }, t => limit(t, `
	const list: i32[] = [30, 40];
	${nest(`
	function kernel(v: i32, w: i32): i32 { return leaf(v) * 2 - w; }
	function entry(a: i32[], i: i32): i32 {
		const s = a[i] + 7;
		return kernel(s, i);
	}`)}
	console.log(nest(27, 1));
	console.log(nest(29, 1));
`, ['310'], 'entry'));

// An async body starts one level below its caller. After a wait it continues
// near the scheduler, so the same call then has more room.
test('calls of async functions reach the same limit', { timeout: 240000 }, t => compareTyped(t, `
	const list: i32[] = [30, 40];
	function leaf(v: i32): i32 { return v * 3 + 1; }
	function kernel(v: i32, w: i32): i32 { if (v < 200) return v * 5 + w; return leaf(v) - w; }
	async function entry(i: i32): Promise<i32> { return kernel(list[i] * 3, i) + kernel(list[i] * 9, i); }
	async function nest(depth: i32, i: i32): Promise<i32> {
		if (depth > 0) { const r = await nest(depth - 1, i); return r + 1; }
		return await entry(i);
	}
	async function rested(depth: i32, i: i32): Promise<i32> {
		if (depth === 0) await 0;
		if (depth > 0) return await rested(depth - 1, i) + 1;
		return await nest(20, i);
	}
	async function main(): Promise<void> {
		console.log(await nest(0, 0), await nest(20, 1), await rested(20, 0));
		console.log(await nest(40, 1));
	}
	main();
`, ['1261 1701 1301'], () => {}, message));
