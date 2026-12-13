// SilicTS synchronous ownership and indirect dispatch probe. Project license not selected.
function choose(x: boolean, y: boolean, z: boolean, a: number[], b: number[], c: number[]) {
	if (x) { if (y) return a; }
	if (z) return b;
	return c;
}

function descend(n: number, a: number[], b: number[], c: number[]): number[] {
	if (n === 0) return choose(true, false, true, a, b, c);
	return descend(n - 1, a, b, c);
}

function report() {
	console.log('Depth callback');
}

// Startup + 30 recursive entries + the selected return = 32 logical calls.
const a = [1], b = [2], c = [3];
const selected = descend(29, a, b, c);
selected[0]++;
console.log('Depth result', selected === b, a[0], b[0], c[0]);
// A target called directly and through a timer must remain addressable.
report();
setTimeout(report, 20);
