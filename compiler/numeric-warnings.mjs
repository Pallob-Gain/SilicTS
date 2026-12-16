// SilicTS machine numeric warnings (§11). Project license not selected.
import ts from 'typescript';
import { convert, convertConstant, isFloat, mixedBitWarning, promote, ringSilent, storageType, typeFact } from './numeric-rules.mjs';
import { abs, comparison, contains, layout, max, width } from './numeric-facts.mjs';

export const numericCategories = Object.freeze({
	98101: 'narrowing', 98102: 'constant', 98103: 'sign', 98104: 'inferred-narrow',
	98105: 'sign-mixing', 98106: 'fraction', 98107: 'float-range', 98108: 'int64-to-float',
	98109: 'float-precision', 98110: 'constant', 98111: 'overflow', 98112: 'late-widening',
	98113: 'integer-quotient', 98114: 'integer-quotient', 98115: 'double-promotion',
	98116: 'shift-count', 98117: 'unsigned-negation', 98118: 'zero-divisor',
	98119: 'write-back', 98120: 'constant-comparison', 98121: 'float-index',
	98122: 'element-copy', 98123: 'int32-to-f32',
});

const precedence = [
	98102, 98110, 98111, 98113, 98114, 98112, 98106, 98107, 98103,
	98101, 98108, 98123, 98115, 98109, 98105,
];

export function warningSettings(numericWarnings = {}, warningsAsErrors = false) {
	const names = new Set([...Object.values(numericCategories), 'default', 'libraries']);
	if (!numericWarnings || typeof numericWarnings !== 'object' || Array.isArray(numericWarnings)
		|| typeof warningsAsErrors !== 'boolean') throw new TypeError('Invalid numeric warning settings');
	for (const [name, value] of Object.entries(numericWarnings)) {
		if (!names.has(name)) throw new TypeError('Unknown numeric warning category ' + name);
		if (!['warn', 'error', 'off'].includes(value)) throw new TypeError('Invalid severity for ' + name);
	}
	return (category, library) => {
		const level = library ? numericWarnings.libraries ?? 'off'
			: numericWarnings[category] ?? numericWarnings.default ?? 'warn';
		if (level !== 'off') return level === 'error' || warningsAsErrors ? ts.DiagnosticCategory.Error : ts.DiagnosticCategory.Warning;
	};
}

function exactFloat(a, bits) {
	// Each trailing zero which all values share buys one exact bit.
	const step = a.factor & -a.factor;
	return max(abs(a.lo), abs(a.hi)) <= step << BigInt(bits);
}

// Facts crossing this boundary describe the source before conversion.
export function conversionWarning(a, destination, {
	pointer = 32, mode = 'implicit', range, ring, constant, writeBack = false, inferred = false,
} = {}) {
	const to = storageType(destination);
	const k = typeFact(to, pointer);
	if (mode === 'search') return comparison('===', a, k) === false ? 98120 : undefined;
	if (mode === 'index') return isFloat(a.kind) && (!a.integral || a.mayNaN) ? 98121 : undefined;
	if (mode === 'copy') {
		if (conversionWarning(a, to, { pointer })) return 98122;
		return;
	}
	if (mode !== 'implicit' && mode !== 'common') {
		if (mode === 'checked' || mode === 'trunc') {
			if (constant && !isFloat(to)) {
				try { convert(constant, to, pointer, mode); }
				catch (error) {
					if (error instanceof RangeError) return 98111;
					throw error;
				}
				return;
			}
			if (!isFloat(to)) {
				const l = mode === 'trunc' && isFloat(a.kind) ? Math.trunc(a.lo) : a.lo;
				const h = mode === 'trunc' && isFloat(a.kind) ? Math.trunc(a.hi) : a.hi;
				if (l > k.hi || h < k.lo || (isFloat(a.kind) && Math.ceil(l) > Math.floor(h))) return 98111;
			}
		}
		return;
	}
	if (constant) return convertConstant(constant, to, pointer).warning;
	if (a.kind === to) return;
	if (isFloat(a.kind)) {
		if (isFloat(to)) return to === 'f32' && !a.single ? 98109 : undefined;
		if (!a.integral) return 98106;
		if (!contains(k, a) || a.mayNaN && (a.lo > 0 || a.hi < 0)) return 98107;
		return;
	}
	if (isFloat(to)) {
		const bits = to === 'f32' ? 24 : 53;
		if (range && range[0] >= -(2 ** bits) && range[1] <= 2 ** bits) return;
		if (!exactFloat(a, bits)) return width(a.kind, pointer) === 64 ? 98108 : 98123;
		return;
	}
	const dest = layout(to, pointer);
	if (contains(k, a) || ringSilent(ring, dest)) return;
	if (mode === 'common' && !dest.signed && a.lo < 0n) return 98105;
	if (writeBack && dest.width < 32) return inferred ? 98104 : 98119;
	return dest.width < width(a.kind, pointer) ? 98101 : 98103;
}

function explain(code, from, to, pointer) {
	switch (code) {
		case 98101: return `Implicit conversion from '${from}' to '${to}' keeps only the low ${width(to, pointer)} bits. Use ${to}(x) to check the value, or ${to}.wrap(x) if this is intended.`;
		case 98103: return `Implicit conversion from '${from}' to '${to}' can change the sign. Use ${to}(x) to check the value or ${to}.wrap(x) to wrap it.`;
		case 98104: return `The inferred '${to}' value can wrap on write-back. Declare the intended width explicitly.`;
		case 98105: return `A negative '${from}' operand becomes a large positive value in '${to}'. Choose a common signed type or convert explicitly.`;
		case 98106: return `Implicit conversion from '${from}' to '${to}' drops the fraction. Use ${to}.trunc(x), or round first.`;
		case 98107: return `Implicit conversion from '${from}' to '${to}' limits values to ${typeFact(to, pointer).lo}..${typeFact(to, pointer).hi} and turns NaN into 0. Use ${to}.saturate(x) if this is intended, or ${to}(x) to check.`;
		case 98108: case 98123: return `Implicit conversion from '${from}' to '${to}' is exact only up to ${2 ** (to === 'f32' ? 24 : 53)}. Scale first or use ${to}(x).`;
		case 98109: return "Implicit conversion from 'f64' to 'f32' keeps about 7 of 16 digits. Use f32(x) if this is intended.";
		case 98111: return `The checked conversion from '${from}' to '${to}' always fails. Check the range or choose another type.`;
		case 98112: return `Arithmetic in '${from}' can wrap before conversion to '${to}'. Convert one operand to ${to} first.`;
		case 98113: return `Integer division in '${from}' can discard the fraction before conversion to ${to}. Convert an operand first or use Math.trunc to acknowledge the quotient.`;
		case 98119: return `Writing the result back to '${to}' can wrap. Use ${to}.wrap(x) or ${to}.saturate(x) explicitly.`;
		case 98120: return `A '${from}' value in this range cannot equal any '${to}' element. Check the search value.`;
		case 98121: return `An index of type '${from}' can drop its fraction or be NaN. Supply an integer index.`;
		case 98122: return `Copying '${from}' elements into '${to}' storage can lose values. Convert elements explicitly.`;
		default: throw new Error('Missing warning text for ' + code);
	}
}

const quotientLoss = ({ op, a, b, result }) => op === '/' && !isFloat(result.kind)
	&& !(b.lo === b.hi && b.lo !== 0n && a.factor % b.lo === 0n);

export function numericDiagnostics(file, { pointer = 32, constant, conversions, softwareDouble,
	numericWarnings, warningsAsErrors }, { facts, operations, proofs, origins }) {
	const setting = warningSettings(numericWarnings, warningsAsErrors);
	const library = /(^|[\\/])node_modules[\\/]/.test(file.fileName);
	const messages = new Map();
	function warn(node, code, messageText) {
		const name = numericCategories[code], category = setting(name, library);
		if (category === undefined) return;
		const old = messages.get(node);
		if (old && precedence.indexOf(old.code) <= precedence.indexOf(code)) return;
		messages.set(node, { file, start: node.getStart(file), length: node.getWidth(file),
			category, code, source: 'SilicTS', messageText });
	}
	const destination = node => {
		const item = conversions.get(node);
		return typeof item === 'string' ? { to: item } : item;
	};
	const lostPrecision = new Set();
	function quotient(node, to, round) {
		const origin = origins.get(node) ?? node;
		const q = operations.get(origin);
		if (!q || !quotientLoss(q) || constant(origin)) return;
		if (round === 'floor' && q.a.lo >= 0n && q.b.lo > 0n) return;
		warn(origin, 98113, explain(98113, q.result.kind, to, pointer));
	}
	function silentRing(node) {
		let current = node;
		while (current && proofs.has(current)) {
			const to = destination(current)?.to;
			if (to) return !isFloat(to) && ringSilent(proofs.get(current), layout(to, pointer));
			current = current.parent;
		}
		return false;
	}
	for (const [node, info] of operations) {
		const { op, a, b, left, right, result } = info;
		if (info.repeated) {
			warn(node, 98120, 'Repeated numeric case constant. Check the case value.');
			continue;
		}
		if (info.comparison) {
			const known = comparison(op, a, b);
			if (known !== undefined && (!constant(left) || !constant(right))) {
				warn(node, 98120, `This comparison between '${a.kind}' and '${b.kind}' is always ${known}. Check the bounds.`);
			}
			continue;
		}
		if (op === 'text') { quotient(left, 'text'); continue; }
		const literal = constant(node);
		if (literal?.warning === 98114)
			warn(node, 98114, `${constant(left).value} / ${constant(right).value} is an integer division and gives ${literal.value}. Write a floating operand.`);
		if (op === 'floor' || op === 'ceil' || op === 'round') quotient(left, op, op);
		const kind = result.kind;
		if (isFloat(kind)) {
			if (b && !['min', 'max'].includes(op)) {
				quotient(left, kind);
				quotient(right, kind);
			}
			if (kind !== 'f64' || !softwareDouble || literal) continue;
			const operands = b ? [[a, left], [b, right]] : [[a, left]];
			const typed = t => operands.some(([fact, n]) => fact.kind === t && !constant(n));
			const real = operands.find(([, n]) => constant(n)?.family === 'floating');
			const mixed = typed('f32') && typed('f64');
			if (mixed || !typed('f64') && destination(node)?.to !== 'f64'
				&& (real && operands.some(([fact]) => !isFloat(fact.kind))
					|| (ts.isCallExpression(node) || op === '**') && operands.every(([fact]) => !isFloat(fact.kind)))) {
				warn(real?.[1] ?? node, 98115, "This calculation uses software 'f64'. Convert the integer operand to f32 or specify f64 explicitly.");
				lostPrecision.add(node);
			}
			continue;
		}
		const k = layout(kind, pointer);
		if (op === '-' && !b && !k.signed && (a.lo !== 0n || a.hi !== 0n))
			warn(node, 98117, `Negating a '${kind}' wraps. Convert to a signed type first.`);
		if (['<<', '>>', '>>>'].includes(op) && (b.lo >= k.width || b.hi < 0n))
			warn(right, 98116, `Shift count is outside 0..${k.width - 1} for '${kind}'. Check the count before shifting.`);
		if ((op === '/' || op === '%') && b.lo === 0n && b.hi === 0n)
			warn(right, 98118, 'This integer divisor is always 0. Supply a nonzero value.');
		if (literal || silentRing(node)) continue;
		if (!k.signed && b && ['+', '-', '*', '/', '%', '|', '^'].includes(op)) {
			for (const [fact, operand] of [[a, left], [b, right]]) {
				if (fact.lo < 0n && (!['|', '^'].includes(op) || mixedBitWarning(op, k.width, width(promote(fact.kind), pointer), fact.lo)))
					warn(operand, 98105, explain(98105, fact.kind, kind, pointer));
			}
		}
		const exact = proofs.get(node)?.exact;
		if (exact && (exact.hi < k.lo || exact.lo > k.hi) && ['+', '-', '*', '<<'].includes(op))
			warn(node, 98111, `This '${kind}' operation always wraps. Widen an operand before evaluating it.`);
	}
	for (const node of conversions.keys()) {
		if (node.getSourceFile() !== file) continue;
		const item = destination(node);
		const { to, from, mode } = item;
		const op = operations.get(node) ?? operations.get(ts.skipParentheses(node));
		const a = mode === 'copy' && from ? typeFact(from, pointer)
			: op?.write ? op.result : facts.get(node) ?? (from && typeFact(from, pointer));
		if (!a || !to) continue;
		const c = constant(node);
		const code = conversionWarning(a, to, {
			...item, pointer, ring: proofs.get(node), constant: c, writeBack: op?.writeBack ?? item.writeBack, inferred: item.inferred ?? op?.inferred,
		});
		if (!mode || mode === 'implicit' || mode === 'common') {
			if (isFloat(to)) quotient(node, to);
			if (op && width(a.kind, pointer) === 32 && !isFloat(a.kind) && width(to, pointer) === 64
				&& ['*', '+', '-', '<<'].includes(op.op) && op.b && !c) {
				const exact = proofs.get(node)?.exact;
				if (!exact || !contains(typeFact(a.kind, pointer), exact)) warn(node, 98112, explain(98112, a.kind, to, pointer));
			}
		}
		if (!code || code === 98109 && lostPrecision.has(node)) continue;
		if ([98108, 98123].includes(code) && messages.get(origins.get(node))?.code === 98113) continue;
		if (code === 98102 || code === 98110) {
			const { value } = convertConstant(c, to, pointer);
			warn(node, code, `The value ${c.text ?? c.value} does not fit '${to}' and becomes ${value}. Choose a wider type.`);
		} else warn(node, code, explain(code, a.kind, to, pointer));
	}
	return [...messages.values()].sort((a, b) => a.start - b.start || a.code - b.code);
}
