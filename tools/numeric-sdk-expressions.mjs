// SilicTS N1 SDK expression migration. Project license not selected.
// UVM38 still accepts fractional inputs. Change its validation and arithmetic
// only in the generated machine copy, before the normal checker runs.
import ts from 'typescript';

function integerGuard(node, kinds) {
	if (!ts.isBinaryExpression(node) || !ts.isBinaryExpression(node.left)) return false;
	const remainder = node.left;
	if (remainder.operatorToken.kind !== ts.SyntaxKind.PercentToken ||
		remainder.right.getText() !== '1' || node.right.getText() !== '0') return false;
	const operand = remainder.left;
	const name = ts.isIdentifier(operand) ? operand.text :
		ts.isPropertyAccessExpression(operand) ? operand.name.text : undefined;
	return kinds?.get(name) === 'int';
}

export function migrateExpression(file, node, kinds, edit, replace) {
	const convert = (expr, kind, reason) => {
		replace(expr, kind + '(' + expr.getText() + ')', reason);
		return true;
	};
	if (ts.isBinaryExpression(node)) {
		const op = node.operatorToken.kind;
		const or = op === ts.SyntaxKind.BarBarToken;
		if (or || op === ts.SyntaxKind.AmpersandAmpersandToken) {
			const comparison = or ? ts.SyntaxKind.ExclamationEqualsEqualsToken : ts.SyntaxKind.EqualsEqualsEqualsToken;
			const redundant = side => integerGuard(side, kinds) && side.operatorToken.kind === comparison;
			// Keep actual range, parity and framing constraints. A signed int
			// cannot have fractional bits or exceed its positive limit.
			if (redundant(node.right) || (or && file === 'thread/index.ts' &&
				['value > 2147483647', 'milliseconds > 2147483647'].includes(node.right.getText())))
				edit(node.left.end, node.end, '', 'Already guaranteed by signed int storage');
			else if (redundant(node.left))
				edit(node.getStart(), node.right.getStart(), '', 'The machine argument is integral');
		}
	}
	if (file === 'system/deadline.ts' && ts.isCallExpression(node) && node.expression.getText() === 'Math.ceil' &&
		node.arguments[0]?.getText() === 'us / 1000') {
		// us is positive, with its high bound checked before adding anything.
		replace(node, 'i32(1 + (us - 1) / 1000)', 'Ceil positive microseconds in i64 before narrowing milliseconds');
		return true;
	}
	if (file === 'canvas/index.ts') {
		if (ts.isPropertyAssignment(node) && node.name.text === 'rgb' &&
			(ts.isCallExpression(node.initializer) || ts.isBinaryExpression(node.initializer)))
			return convert(node.initializer, 'u32', 'Validated hexadecimal or rounded RGB24 channels');
		if (ts.isPropertyAssignment(node) && node.name.text === 'alpha' && ts.isConditionalExpression(node.initializer))
			return convert(node.initializer, 'f32', 'Normalize hexadecimal alpha before conversion to Canvas precision');
		if (ts.isReturnStatement(node) && node.expression?.getText() === 'number')
			return convert(node.expression, 'f32', 'Validate a parsed channel before conversion to Canvas precision');
	}
	if (file === 'sntp/index.ts' && ts.isCallExpression(node)) {
		if (node.expression.getText() === 'data.readUInt32BE')
			return convert(node, 'i64', 'Widen before NTP era correction or scaling the 32-bit fraction');
		if (ts.isVariableDeclaration(node.parent) && node.parent.name.text === 'port')
			return convert(node, 'u16', 'Port validated by bounded before conversion');
	}
	if (file === 'http/encoding.ts' && ts.isBinaryExpression(node) &&
		node.operatorToken.kind === ts.SyntaxKind.EqualsToken && node.right.getText() === 'a * 16 + b')
		return convert(node.right, 'u8', 'Both percent-escape digits have been validated');
	if (file.startsWith('websocket/')) {
		if (ts.isCallExpression(node) && node.expression.getText() === 'Number' &&
			ts.isVariableDeclaration(node.parent) && node.parent.name.text === 'info') {
			replace(node, 'i64(' + node.arguments[0].getText() + ')', 'Exact packed frame header and negative status codes');
			return true;
		}
		if (ts.isVariableDeclaration(node) && node.initializer) {
			if (node.name.text === 'flags') return convert(node.initializer, 'int', 'Low nine frame bits');
			if (node.name.text === 'opcode' && node.initializer.getText() === '(flags >> 4) & 15')
				return convert(node.initializer, 'u8', 'Four-bit WebSocket opcode');
			if (node.name.text === 'take' && ts.isConditionalExpression(node.initializer))
				return convert(node.initializer.whenTrue, 'int', 'Remaining payload is smaller than available buffer');
		}
		if (ts.isElementAccessExpression(node) && node.expression.getText() === 'FRAME_ERRORS')
			return convert(node.argumentExpression, 'int', 'Native error index');
		if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
			if (node.expression.name.text === 'writeUInt16BE' && (file === 'websocket/common.ts' || node.arguments[0].getText() === 'size'))
				return convert(node.arguments[0], 'u16', 'Validated close code or short frame size');
			if (node.expression.getText() === 'reply.subarray' && node.arguments[0]?.getText() === 'end')
				return convert(node.arguments[0], 'int', 'Validated handshake response offset');
		}
	}
	return false;
}
