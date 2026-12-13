// SilicTS projected field loads shared by parity and sanitizer checks. Project license not selected.
export const borrowedSource = `
		interface Row { count: number; active: boolean; tiny: u8; ratio: f32; wide: u64 }
		function pick(flag: boolean, a: Row, b: Row) { if (flag) return a; return b; }
		function chain(x: boolean, y: boolean, a: Row, b: Row, c: Row) {
			const prev = pick(x, b, a);
			const next = pick(y, c, prev);
			let selected = prev;
			if (y) selected = next;
			return selected.count;
		}
		function tiny(x: boolean, a: Row, b: Row) { return pick(x, b, a).tiny; }
		function active(x: boolean, a: Row, b: Row) { return pick(x, b, a).active; }
		function ratio(x: boolean, a: Row, b: Row) { return pick(x, b, a).ratio; }
		function wide(x: boolean, a: Row, b: Row) { return pick(x, b, a).wide; }
		const a: Row = { count: 11, active: false, tiny: u8(1), ratio: f32(0.5), wide: u64(3) };
		const b: Row = { count: 22, active: true, tiny: u8(255), ratio: f32(1.5), wide: u64('9007199254740993') };
		const c: Row = { count: 33, active: false, tiny: u8(2), ratio: f32(2.5), wide: u64(5) };
		for (let i=0; i<4; i++) {
			const x = (i&1) === 1, y = (i&2) === 2;
			console.log(chain(x,y,a,b,c), tiny(x,a,b), active(x,a,b), ratio(x,a,b), wide(x,a,b));
		}
	`;
export const borrowedLogs = ['11 1 false 0.5 3', '22 255 true 1.5 9007199254740993', '33 1 false 0.5 3', '33 255 true 1.5 9007199254740993'];
