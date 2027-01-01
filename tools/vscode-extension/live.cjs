// Offline editing assistance for trusted, local SilicTS apps. MIT.
'use strict';

const path = require('node:path');
const fs = require('node:fs');
const bundled = path.join(__dirname, 'typescript.cjs');
let parser;

const buses = new Map([['openSpi', 'spi'], ['openI2c', 'i2c'], ['openUart', 'uart'],
	['spi.open', 'spi'], ['i2c.open', 'i2c'], ['uart.open', 'uart']]);
const wires = {
	spi: { sck: ['output'], mosi: ['output'], miso: ['input'] },
	i2c: { sda: ['input', 'output', 'open-drain'], scl: ['input', 'output', 'open-drain'] },
	uart: { tx: ['output'], rx: ['input'] },
};
const numeric = [
	['int', 'signed 32-bit integer'], ['f32', 'single precision'], ['f64', 'double precision'],
	['uint', 'unsigned 32-bit integer'],
];

// Parse a single in-memory buffer. The binder distinguishes SDK imports from
// shadows, even when the user hasn't installed the SDK. Never resolve imports,
// evaluate a project config, read a tsconfig plugin or run an application.
function analyze(file, text, ref, app) {
	const ts = parser ??= require(fs.existsSync(bundled) ? bundled : 'typescript');
	file = file.replaceAll('\\', '/');
	const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
	const program = ts.createProgram([file], { allowJs: true, noLib: true, noResolve: true, types: [] }, {
		getSourceFile: name => name === file ? source : undefined,
		getCurrentDirectory: () => '', getCanonicalFileName: name => name,
		getDefaultLibFileName: () => '', useCaseSensitiveFileNames: () => true,
		getNewLine: () => '\n', fileExists: () => false, readFile: () => undefined,
	});
	const checker = program.getTypeChecker();
	const board = typeof app.target === 'string' && Object.hasOwn(ref.boards, app.target) ? ref.boards[app.target] : undefined;
	const chip = ref.chips?.[board?.chip];
	const issues = [], claims = new Map();
	const imports = new Map();
	for (const stmt of source.statements) {
		if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
		const module = stmt.moduleSpecifier.text.replace(/^@uvm\//, '@silicts/');
		if (!Object.hasOwn(ref.modules, module) && !module.startsWith('@silicts-libs/')) continue;
		const bindings = stmt.importClause?.namedBindings;
		if (!bindings) continue;
		if (ts.isNamespaceImport(bindings)) imports.set(bindings, [module]);
		else for (const field of bindings.elements) imports.set(field, [module, (field.propertyName ?? field.name).text]);
	}

	function binding(node) {
		const symbol = ts.isShorthandPropertyAssignment(node.parent) ?
			checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
		return symbol?.declarations?.length === 1 ? symbol.declarations[0] : undefined;
	}
	function sdk(node) {
		const keys = [];
		while (ts.isPropertyAccessExpression(node)) {
			keys.unshift(node.name.text);
			node = node.expression;
		}
		if (!ts.isIdentifier(node)) return [];
		const imported = imports.get(ts.isImportSpecifier(node.parent) ? node.parent : binding(node));
		return imported ? [...imported, ...keys] : [];
	}
	function issue(node, code, message, warning = false) {
		issues.push({ start: node.getStart(source), end: node.end, code, message, warning });
	}

	// Follow unambiguous scalar constants only. Leave arbitrary expressions,
	// spreads and mutations to the checked compiler on save.
	function literal(node, depth = 0) {
		if (!node || depth > 12) return;
		if (ts.isNumericLiteral(node)) return Number(node.text);
		if (ts.isStringLiteralLike(node)) return node.text;
		if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand))
			return -Number(node.operand.text);
		if (ts.isParenthesizedExpression(node)) return literal(node.expression, depth + 1);
		if (ts.isIdentifier(node)) {
			const d = binding(node);
			if (d && ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && (d.parent.flags & ts.NodeFlags.Const))
				return literal(d.initializer, depth + 1);
		}
		const [module, name, group, pin, ...extra] = sdk(node);
		if (board && module === '@silicts/target' && name === 'target' && group === 'pins' && !extra.length && Object.hasOwn(board.pins, pin))
			return board.pins[pin];
	}
	function field(obj, key) {
		if (!obj || !ts.isObjectLiteralExpression(obj)) return;
		const p = obj.properties.findLast(p => ts.isSpreadAssignment(p) || ts.isComputedPropertyName(p.name) || p.name.text === key);
		if (p && ts.isShorthandPropertyAssignment(p)) return p.name;
		if (p && ts.isPropertyAssignment(p) && !ts.isComputedPropertyName(p.name)) return p.initializer;
	}
	function claim(node, id, label) {
		const previous = claims.get(id);
		if (previous) issue(node, 'SIL-CLAIM', id + ' is already used by ' + previous +
			'. Reuse its handle or choose a different resource.', true);
		else claims.set(id, label + ' on line ' + (source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1));
	}
	function checkPin(node, label, required) {
		const pin = literal(node);
		if (typeof pin !== 'number') return;
		const id = 'GPIO' + pin;
		if (!board.exposedPins.includes(pin))
			return issue(node, 'SIL-PIN', id + ' is not exposed on ' + app.target + '. Select an exposed pin from the board reference.');
		if (Object.hasOwn(board.reservedPins, pin))
			return issue(node, 'SIL-PIN', id + ' is reserved on ' + app.target + ' (' + board.reservedPins[pin] + '). Select another pin.');
		const missing = required.find(c => !chip.capabilities[pin]?.includes(c));
		if (required.includes('adc') && !chip.peripherals?.adcPins.includes(pin))
			return issue(node, 'SIL-PIN', id + ' cannot read ADC1 on ' + app.target + '. ADC1 pins: ' +
				(chip.peripherals?.adcPins.filter(p => board.exposedPins.includes(p) && !Object.hasOwn(board.reservedPins, p)).join(', ') || 'none') + '.');
		if (missing) return issue(node, 'SIL-PIN', id + ' lacks ' + missing + ' support for ' + label + '. Choose a compatible pin.');
		claim(node, id, label);
	}

	function hardware(call, operation) {
		const options = call.arguments[0];
		const pin = field(options, 'pin'), pins = field(options, 'pins');
		const kind = buses.get(operation);
		if (kind) {
			const port = field(options, 'port'), name = literal(port);
			const available = chip[kind + 'Ports'].map(i => kind.toUpperCase() + i);
			if (typeof name === 'string') {
				if (!available.includes(name)) issue(port, 'SIL-PORT', 'Unavailable ' + kind.toUpperCase() +
					' controller on ' + app.target + '. Available: ' + (available.join(', ') || 'none') + '.');
				else claim(port, name, operation);
			}
			for (const [name, modes] of Object.entries(wires[kind]))
				checkPin(field(pins, name), kind + ' ' + name, [...modes, kind]);
		} else if (operation === 'gpio.input' || operation === 'input') {
			const pull = literal(field(options, 'pull'));
			checkPin(pin, operation, ['input', ...(['up', 'down'].includes(pull) ? ['pull-' + pull] : [])]);
		} else if (['gpio.output', 'output', 'pwm.open', 'ledc.open', 'mcpwm.open', 'rmt.open'].includes(operation)) {
			checkPin(pin, operation, ['output']);
			if (operation === 'pwm.open' || operation === 'ledc.open') {
				const channel = field(options, 'channel'), index = literal(channel);
				const limit = chip.peripherals?.ledcChannels;
				if (typeof index === 'number' && limit) {
					if (!Number.isInteger(index) || index < 0 || index >= limit)
						issue(channel, 'SIL-PORT', 'Choose an LEDC channel from 0 to ' + (limit - 1) + ' or omit channel to allocate one.');
					else claim(channel, 'LEDC channel ' + index, operation);
				}
			}
		} else if (operation === 'adc.open') checkPin(pin, operation, ['input', 'adc']);
		else if (operation === 'pcnt.open') checkPin(pin, operation, ['input']);
		else if (['pcnt.openEncoder', 'rmt.openEncoder'].includes(operation)) {
			for (const phase of ['a', 'b']) checkPin(field(pins, phase), operation + ' phase ' + phase, [operation.startsWith('pcnt.') ? 'input' : 'output']);
		}
	}

	function display(call) {
		const options = call.arguments[0];
		if (options && (!ts.isObjectLiteralExpression(options) || options.properties.some(p => ts.isSpreadAssignment(p) || ts.isComputedPropertyName(p.name)))) return;
		const driver = field(options, 'driver'), name = literal(driver);
		const connection = field(options, 'connection');
		const onboard = board.display?.driver;
		if (!driver && !onboard)
			return issue(call.expression, 'SIL-DISPLAY', app.target + ' has no onboard display. Specify a driver and connection in createDisplay.');
		if (typeof name !== 'string' || /[\\/]/.test(name)) return;
		const known = ref.displayDrivers.find(d => d.id === name);
		const hint = onboard ? ' The board default is ' + onboard + '.' : '';
		if (!known)
			issue(driver, 'SIL-DRIVER', 'Driver is absent from the bundled display catalog. Check the installed driver ID or use a local manifest path.' + hint, true);
		else if (known.transport === 'virtual' && (board.chip !== 'desktop' || connection))
			issue(driver, 'SIL-DISPLAY', 'A virtual display requires the desktop target and no connection.' + hint);
		else if (!connection && board.chip !== 'desktop' && name !== onboard)
			issue(driver, 'SIL-DISPLAY', 'Supply a ' + known.transport.toUpperCase() + ' connection for ' + name + ' on ' + app.target + '.' + hint);
	}
	function visit(node) {
		if (node.kind === ts.SyntaxKind.NumberKeyword)
			issue(node, 98017, 'Use int for ordinary counters, a fixed-width integer for a device format, or f32 or f64 for fractions.');
		if (node.kind === ts.SyntaxKind.AnyKeyword || node.kind === ts.SyntaxKind.UnknownKeyword)
			issue(node, node.kind === ts.SyntaxKind.AnyKeyword ? 98001 : 98014,
				'Choose a concrete type or a closed union and validate external data before use.');
		if (board && ts.isPropertyAccessExpression(node)) {
			const [module, name, group, pin, ...extra] = sdk(node);
			if (module === '@silicts/target' && name === 'target' && group === 'pins' && pin && !extra.length && !Object.hasOwn(board.pins, pin))
				issue(node.name, 'SIL-ALIAS', app.target + ' has no pin named ' + pin + '. Use completion after target.pins. to select an alias.');
		}
		if (chip && ts.isCallExpression(node)) {
			const [module, ...names] = sdk(node.expression);
			if (module === '@silicts/hardware') hardware(node, names.join('.'));
			if (module === '@silicts/display' && names.join('.') === 'createDisplay') display(node);
		}
		ts.forEachChild(node, visit);
	}
	visit(source);

	const pinDocs = board ? Object.entries(board.pins).map(([name, pin]) => ({
		name, signature: name + ' = GPIO' + pin, reserved: Object.hasOwn(board.reservedPins, pin),
		doc: app.target + ' · ' + (board.reservedPins[pin] ? 'Reserved for ' + board.reservedPins[pin] :
			chip?.capabilities[pin]?.join(', ') || 'Board pin'),
	})) : [];
	function members([module, name, group, ...rest]) {
		if (rest.length) return [];
		if (group) return module === '@silicts/target' && name === 'target' && group === 'pins' ? pinDocs : [];
		const entries = ref.modules[module] ?? [];
		if (!name) return entries;
		return entries.find(entry => entry.name === name)?.methods ?? [];
	}
	function props(opening) {
		const [module, name] = sdk(opening.tagName);
		return ref.modules[module]?.find(entry => entry.name === name)?.fields ?? [];
	}
	function nodeAt(offset) {
		let node = source;
		for (;;) {
			const child = ts.forEachChild(node, c => c.getStart(source) <= offset && offset <= c.end ? c : undefined);
			if (!child) return node;
			node = child;
		}
	}
	function hover(offset) {
		const node = nodeAt(offset);
		if (!ts.isIdentifier(node)) return;
		const parent = node.parent;
		if (ts.isJsxAttribute(parent) && parent.name === node)
			return props(parent.parent.parent).find(field => field.name === node.text);
		const keys = sdk(ts.isPropertyAccessExpression(parent) && parent.name === node ? parent : node);
		if (keys.length < 2) return;
		const name = keys.pop();
		return members(keys).find(entry => entry.name === name);
	}
	function completions(offset) {
		let node = nodeAt(offset);
		if (ts.isIdentifier(node)) node = node.parent;
		if (ts.isPropertyAccessExpression(node) && node.expression.end < offset) {
			const keys = sdk(node.expression);
			if (keys.length) return members(keys);
		}
		if (ts.isImportSpecifier(node)) node = node.parent;
		if (ts.isNamedImports(node)) {
			const module = node.parent.parent.moduleSpecifier.text?.replace(/^@uvm\//, '@silicts/');
			const existing = new Set(node.elements.map(el => (el.propertyName ?? el.name).text));
			return ref.modules[module]?.filter(entry => !existing.has(entry.name));
		}
		if (ts.isJsxAttribute(node)) node = node.parent;
		if (ts.isJsxAttributes(node)) node = node.parent;
		if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
			const existing = new Set(node.attributes.properties.map(prop => prop.name?.text));
			return props(node).filter(field => !existing.has(field.name));
		}
	}
	function nativeCall(offset) {
		for (let node = nodeAt(offset); node; node = node.parent) {
			if (ts.isCallExpression(node) && sdk(node.expression)[0]?.startsWith('@silicts-libs/')) return true;
		}
		return false;
	}
	return { issues, hover, completions, nativeCall, board };
}

function register(vscode, context, { load, locate, describe, showBoard, showNative, delay = 230 }) {
	const { workspace, languages } = vscode;
	const collection = languages.createDiagnosticCollection('SilicTS live');
	const records = new Map();
	const selector = ['typescript', 'typescriptreact', 'javascript', 'javascriptreact'].map(language => ({ language, scheme: 'file' }));
	function supported(doc) {
		return !doc.isClosed && workspace.isTrusted && !vscode.env.remoteName && doc.uri.scheme === 'file' &&
			/\.[jt]sx?$/i.test(doc.uri.fsPath) && !/\.d\.ts$/i.test(doc.uri.fsPath);
	}
	function invalidate(doc) {
		clearTimeout(records.get(doc)?.timer);
		records.delete(doc);
		collection.delete(doc.uri);
	}
	// A single versioned result serves diagnostics, completion and hover.
	// A stale read of the manifest can never republish a closed or edited file.
	async function query(doc, token) {
		if (!supported(doc) || token?.isCancellationRequested) return;
		let record = records.get(doc);
		if (record?.version !== doc.version) {
			invalidate(doc);
			record = { version: doc.version };
			records.set(doc, record);
		}
		const current = () => records.get(doc) === record && doc.version === record.version && supported(doc);
		record.result ??= (async () => {
			const found = await locate(workspace, doc.uri);
			if (!current() || found?.app.kind !== 'app') return;
			const ref = await load();
			if (!current()) return;
			const text = doc.getText();
			if (text.length > 1024 * 1024) return;
			const result = analyze(doc.uri.fsPath, text, ref, found.app);
			return { ...result, ref, target: found.app.target };
		})();
		const result = await record.result;
		if (current() && !token?.isCancellationRequested) return result;
	}
	function schedule(doc) {
		invalidate(doc);
		if (!supported(doc) || !workspace.getConfiguration('silicts', doc.uri).get('liveDiagnostics', true)) return;
		const record = { version: doc.version };
		records.set(doc, record);
		record.timer = setTimeout(async () => {
			try {
				const result = await query(doc);
				if (!result || records.get(doc) !== record) return;
				const diagnostics = result.issues.map(issue => {
					const range = new vscode.Range(doc.positionAt(issue.start), doc.positionAt(issue.end));
					const diagnostic = new vscode.Diagnostic(range, issue.message,
						issue.warning ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Error);
					diagnostic.source = 'SilicTS';
					diagnostic.code = issue.code;
					return diagnostic;
				});
				collection.set(doc.uri, diagnostics);
			} catch (error) {
				console.error('Could not run SilicTS editing checks.', error);
			}
		}, delay);
	}
	const refresh = () => workspace.textDocuments.forEach(schedule);
	const manifests = workspace.createFileSystemWatcher('**/{silicts.json,silicts.lock.json}');
	function markdown(ref, entry) {
		const text = new vscode.MarkdownString(describe(entry) + '\n\n_SilicTS SDK ' + ref.version + '_');
		text.isTrusted = false;
		return text;
	}
	async function provideHover(doc, position, token) {
		const result = await query(doc, token);
		const entry = result?.hover(doc.offsetAt(position));
		if (entry) return new vscode.Hover(markdown(result.ref, entry));
	}
	async function provideCompletionItems(doc, position, token) {
		const result = await query(doc, token);
		return result?.completions(doc.offsetAt(position))?.map(entry => {
			const item = new vscode.CompletionItem(entry.name, vscode.CompletionItemKind.Field);
			item.detail = entry.signature;
			item.documentation = markdown(result.ref, entry);
			if (entry.reserved) item.sortText = 'zz-' + entry.name;
			return item;
		});
	}
	async function provideCodeActions(doc, range, { diagnostics }, token) {
		if (!workspace.isTrusted || vscode.env.remoteName) return;
		const actions = [];
		function action(title, diagnostic) {
			const item = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix);
			item.diagnostics = [diagnostic];
			actions.push(item);
			return item;
		}
		for (const diagnostic of diagnostics) {
			if (diagnostic.source === 'SilicTS' && diagnostic.code === 'SIL1501') {
				const title = 'Choose a SilicTS chip core to install…';
				action(title, diagnostic).command = { command: 'silicts.installCore', title };
			}
		}
		if (!diagnostics.some(d => d.source === 'SilicTS' || d.source === 'ts' && [2345, 2554, 2769].includes(Number(d.code)))) return;
		const result = await query(doc, token);
		if (!result) return actions;
		for (const diagnostic of diagnostics) {
			const { code, source, range: span } = diagnostic;
			if (source === 'SilicTS' && code === 98017 && doc.getText(span) === 'number') {
				for (const [replacement, detail] of numeric) {
					const item = action('Use ' + replacement + ' (' + detail + ')', diagnostic);
					item.edit = new vscode.WorkspaceEdit();
					item.edit.replace(doc.uri, span, replacement);
				}
			} else if (source === 'SilicTS' && result.board && String(code).startsWith('SIL-')) {
				const title = 'Review ' + result.target + ' pins and peripherals';
				action(title, diagnostic).command = { command: 'silicts.showBoard', title, arguments: [result.target] };
			} else if (['ts', 'SilicTS'].includes(source) && [2345, 2554, 2769].includes(Number(code)) && result.nativeCall(doc.offsetAt(span.start))) {
				const title = 'Check the SilicTS native argument types';
				action(title, diagnostic).command = { command: 'silicts.nativeHelp', title };
			}
		}
		return actions;
	}
	context.subscriptions.push(
		languages.registerHoverProvider(selector, { provideHover }),
		languages.registerCompletionItemProvider(selector, { provideCompletionItems }, '.', ' '),
		languages.registerCodeActionsProvider([...selector, { scheme: 'file', pattern: '**/silicts.json' }], { provideCodeActions }, { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }),
		vscode.commands.registerCommand('silicts.showBoard', showBoard),
		vscode.commands.registerCommand('silicts.nativeHelp', showNative),
		workspace.onDidOpenTextDocument(schedule), workspace.onDidCloseTextDocument(invalidate),
		workspace.onDidChangeTextDocument(({ document, contentChanges }) => { if (contentChanges.length) schedule(document); }),
		workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration('silicts.liveDiagnostics')) refresh(); }),
		workspace.onDidChangeWorkspaceFolders(refresh), manifests, manifests.onDidChange(refresh),
		manifests.onDidCreate(refresh), manifests.onDidDelete(refresh),
		{ dispose() { for (const doc of records.keys()) invalidate(doc); collection.dispose(); } },
	);
	refresh();
	// Saved CLI diagnostics supersede the matching live check for this version.
	return files => {
		for (const uri of files) {
			const doc = workspace.textDocuments.find(d => d.uri.fsPath === uri.fsPath);
			if (doc && !doc.isDirty) invalidate(doc);
		}
	};
}

module.exports = { analyze, register };
