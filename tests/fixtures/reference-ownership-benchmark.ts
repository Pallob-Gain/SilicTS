// SilicTS borrowed references and captured state. Project license not selected.
import { timer } from '@silicts/system';

function choose(flag: boolean, left: number[], right: number[]) {
	return flag ? left : right;
}
function route(first: boolean, second: boolean, third: boolean, a: number[], b: number[], c: number[], d: number[]) {
	return first ? (second ? a : b) : (third ? c : d);
}
function work(round: number) {
	const a = [1], b = [2], c = [3], d = [4];
	let value = 0;
	const start = timer.getMicroseconds();
	for (let i = 0; i < 1024; i++) value += choose((i & 1) === 0, a, b)[0];
	const middle = timer.getMicroseconds();
	for (let i = 0; i < 1024; i++) value += route((i & 1) === 0, (i & 2) === 0, (i & 4) === 0, a, b, c, d)[0];
	const end = timer.getMicroseconds();
	let state = 0;
	{
		const count = (n: number) => { state += n; return state; };
		for (let i = 0; i < 1024; i++) count(i & 1);
	}
	console.log('REF_BENCH', round, middle - start, end - middle, timer.getMicroseconds() - end, value, state);
}
for (let i = 0; i < 13; i++) work(i);
console.log('REF_DONE');
