// SilicTS shortest texts of floating-point numbers. Project license not selected.
import test from 'node:test';
import { compareTyped } from './typed-executors.mjs';

test('a number between two shortest texts prints the even last digit in every form', t => {
	// Many of the values lie exactly between two texts of the same length.
	const steps = { A: 2 ** -24, B: 2 ** -17, C: 2 ** -18 };
	const loops = `for (let i = 0; i < 24; i++) { c = c * 0.5 + 1.25; add(c); }
		for (let i = 0; i < 40; i++) { add((2 * i + 1) * A); add(-(4097 + 2 * i) * B - 1); add((16777217 + 2 * i) * C); }`;
	const lines = new Function('A', 'B', 'C', `const lines = []; let c = 1; ${loops}
		function add(x) { lines.push([x, x, 'x' + x, x + '!', JSON.stringify({ x }), JSON.stringify([x])].join(' ')); } return lines;`)(...Object.values(steps));
	return compareTyped(t, `let c: f64 = 1; ${Object.entries(steps).map(([name, step]) => `const ${name}: f64 = ${step};`).join(' ')}
		function add(x: f64): void { console.log(x, \`\${x}\`, 'x' + x, String(x) + '!', JSON.stringify({ x }), JSON.stringify([x])); }
		${loops}`, lines, () => {});
});

test('a binary32 number between two shortest texts prints the even last digit', t => compareTyped(t, `
	function show(x: f32): void { console.log(x, \`\${x}\`, 'x' + x, JSON.stringify({ x })); }
	const step: f32 = 0.000244140625; show(step); show(step * 3); show(-step * 5);
	for (let i: i32 = 65; i < 69; i += 2) show(f32(i) / 512);
	show(f32(1048576.25)); show(f32(1048576.75)); show(f32(0.1));`,
['0.00024414062', '0.0007324219', '-0.0012207031', '0.12695312', '0.13085938', '1048576.2', '1048576.8', '0.1']
	.map(x => `${x} ${x} x${x} {"x":${x}}`), () => {}));
