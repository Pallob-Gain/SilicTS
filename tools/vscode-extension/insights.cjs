// SilicTS SDK reference, editing assistance and saved-project diagnostics. MIT.
'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createHash } = require('node:crypto');

const json = async file => JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
const relevant = file => /(?:\.[jt]sx?$|^silicts(?:\.lock)?\.json$)/i.test(path.basename(file));
function inside(root, file) {
	const rel = path.relative(root, file);
	return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

// A save can happen in a background tab. Resolve its own folder without
// consulting the active editor or walking past a nested project boundary.
async function locate(workspace, uri) {
	if (uri.scheme !== 'file' || !relevant(uri.fsPath)) return;
	const scope = workspace.getWorkspaceFolder(uri)?.uri;
	if (scope?.scheme !== 'file') return;
	const relative = path.relative(scope.fsPath, uri.fsPath);
	if (relative.split(path.sep).some(part => ['out', '.silicts', 'node_modules', '.git'].includes(part))) return;
	for (let root = path.dirname(uri.fsPath); inside(scope.fsPath, root); root = path.dirname(root)) {
		try {
			const app = await json(path.join(root, 'silicts.json'));
			if (app?.kind === 'app') return { root, app };
			return;
		} catch (error) {
			// The CLI can report a syntax error against the broken manifest.
			if (error instanceof SyntaxError) return { root, app: {} };
			if (error.code !== 'ENOENT') return;
		}
		if (root === path.dirname(root)) return;
	}
}

function publish(vscode, collection, root, issues) {
	const files = new Map();
	for (const issue of issues) {
		const file = typeof issue.file === 'string' ? issue.file : '';
		const local = file && !path.isAbsolute(file) && !file.includes(':') && inside(root, path.resolve(root, file));
		const name = local ? file : 'silicts.json';
		const uri = vscode.Uri.file(path.join(root, name));
		const { start, end } = local && issue.range || {};
		const valid = p => [p?.line, p?.character].every(n => Number.isSafeInteger(n) && n >= 0);
		const range = valid(start) && valid(end)
			? new vscode.Range(start.line, start.character, end.line, end.character) : new vscode.Range(0, 0, 0, 0);
		const message = [issue.message, issue.hint].filter(Boolean).join('\n');
		const diagnostic = new vscode.Diagnostic(range, message, issue.severity === 'warning'
			? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Error);
		diagnostic.source = 'SilicTS';
		diagnostic.code = issue.code;
		if (!files.has(uri.toString())) files.set(uri.toString(), [uri, []]);
		files.get(uri.toString())[1].push(diagnostic);
	}
	collection.set([...files.values()]);
	return [...files.values()].map(([uri]) => uri);
}

function watch(vscode, context, { selected, cli, resolveProject, delay = 550, onPublish }) {
	const { workspace, tasks } = vscode;
	const collection = vscode.languages.createDiagnosticCollection('SilicTS');
	const projects = new Map();
	const pending = new Map();
	const trusted = () => workspace.isTrusted && !vscode.env.remoteName;
	const enabled = uri => trusted() && workspace.getConfiguration('silicts', uri).get('checkOnSave', true);
	let disposed = false;

	function cancel(root) {
		const job = projects.get(root);
		if (!job) return;
		clearTimeout(job.timer);
		job.controller.abort();
		for (const file of job.files) collection.delete(file);
		projects.delete(root);
	}
	function reset() {
		pending.clear();
		for (const root of projects.keys()) cancel(root);
	}
	function invalidate(uri) {
		if (uri.scheme !== 'file' || !relevant(uri.fsPath)) return;
		pending.delete(uri.fsPath);
		for (const root of projects.keys()) if (inside(root, uri.fsPath)) cancel(root);
	}
	async function save({ uri }) {
		invalidate(uri);
		if (disposed || uri.scheme !== 'file' || !relevant(uri.fsPath) || !selected() || !enabled(uri)) return;
		const token = {};
		pending.set(uri.fsPath, token);
		const found = await locate(workspace, uri);
		if (pending.get(uri.fsPath) !== token) return;
		pending.delete(uri.fsPath);
		if (!found || disposed) return;
		const { root, app } = found;
		cancel(root);
		const job = { controller: new AbortController(), files: [] };
		projects.set(root, job);
		const project = vscode.Uri.file(root).toString();
		const current = () => projects.get(root) === job && enabled(uri) && workspace.getWorkspaceFolder(uri)
			&& !workspace.textDocuments.some(doc => doc.isDirty && doc.uri.scheme === 'file'
				&& relevant(doc.uri.fsPath) && inside(root, doc.uri.fsPath))
			&& !tasks.taskExecutions.some(t => t.task.definition.type === 'silicts' && t.task.definition.project === project);
		job.timer = setTimeout(async () => {
			const exe = selected();
			if (!exe || !current()) return;
			const args = ['check', '--project', root, '--offline'];
			if (Array.isArray(app.entries) && app.entries.length > 1) {
				const entry = app.entries.find(file => typeof file === 'string' && path.resolve(root, file) === uri.fsPath);
				if (entry && !entry.startsWith('-')) args.push('--entry', entry);
			}
			try {
				const tool = resolveProject ? await resolveProject(root) : { exe };
				if (!tool?.exe || exe !== selected() || !current()) return;
				const reply = await cli.run(tool.exe, [...(tool.prefix || []), ...args], { signal: job.controller.signal, diagnostics: true });
				if (exe === selected() && current()) {
					job.files = publish(vscode, collection, root, reply.diagnostics);
					onPublish?.(job.files);
				}
			} catch {
				if (exe === selected() && current()) job.files = publish(vscode, collection, root, [{
					code: 'checkOnSave', severity: 'warning',
					message: 'Could not run the SilicTS checker. Use SilicTS: Check Project to inspect the CLI output.',
				}]);
			}
		}, delay);
	}

	const manifests = workspace.createFileSystemWatcher('**/{silicts.json,silicts.lock.json}');
	context.subscriptions.push(
		workspace.onDidSaveTextDocument(save),
		workspace.onDidChangeTextDocument(({ document, contentChanges }) => { if (contentChanges.length) invalidate(document.uri); }),
		workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration('silicts.checkOnSave')) reset(); }),
		workspace.onDidChangeWorkspaceFolders(reset),
		manifests, manifests.onDidDelete(invalidate), manifests.onDidCreate(invalidate),
		manifests.onDidChange(uri => {
			if (!workspace.textDocuments.some(doc => doc.uri.fsPath === uri.fsPath)) invalidate(uri);
		}),
		tasks.onDidStartTask(({ execution }) => {
			const def = execution.task.definition;
			if (def.type === 'silicts' && def.project) {
				for (const root of projects.keys()) if (vscode.Uri.file(root).toString() === def.project) cancel(root);
			}
		}),
		{ dispose() { disposed = true; reset(); collection.dispose(); } },
	);
	return reset;
}

const fence = (code, language = 'ts') => '```' + language + '\n' + code + '\n```';
const sdkTitle = ref => '# SilicTS SDK ' + ref.version;
function describe({ signature, doc, fields, methods, examples }) {
	const members = (fields ?? methods ?? []).map(item => '- `' + item.signature + '`' + (item.doc ? ' — ' + item.doc : ''));
	return [fence(signature), doc, members.join('\n'), ...(examples ?? [])].filter(Boolean).join('\n\n');
}
const entryText = entry => '## ' + entry.name + '\n\n' + describe(entry);
const nativeHelp = [
	'## Native argument types',
	'Follow **Go to Definition** on the imported function from `@silicts-libs/<id>`. Compare each argument with the generated declaration. Check signedness, width, callback parameters and the return type against the header. Use a value of the required type and validate its range before conversion. A type assertion does not convert the value.',
	'Run `silicts library list` to check the selected library. If generated declarations are missing, run `silicts restore --locked --offline` with the matching toolchain and cached inputs. If you changed a local C header, repeat the original bind command and review the resulting lock. Keep generated files unchanged.',
].join('\n\n');

function boardText(ref, target) {
	const board = ref.boards[target];
	const chip = ref.chips?.[board.chip];
	const display = board.display;
	const lines = [
		'## ' + target, board.name + ' · ' + board.chip,
		'Exposed GPIOs — ' + (board.exposedPins?.join(', ') || 'see installed board definition'),
		'Reserved GPIOs — ' + (Object.entries(board.reservedPins).map(([pin, why]) => pin + ' (' + why + ')').join(', ') || 'none listed'),
		'Onboard display — ' + (display ? [display.driver, display.width && display.width + '×' + display.height,
			display.rotation != null && display.rotation + '°'].filter(Boolean).join(' · ') : 'supply driver and connection'),
		'Touch — ' + (board.touch || 'none') + ' · Audio — ' + (board.audio || 'none') + ' · Drives — ' + (board.drives.join(', ') || 'none'),
	];
	if (ref.displayDrivers) lines.push('Bundled display drivers — ' + ref.displayDrivers.map(d =>
		d.id + ' (' + d.transport + (d.geometry ? ', ' + d.geometry.nativeWidth + '×' + d.geometry.nativeHeight : '') + ')').join(', '));
	if (chip) {
		lines.push(['spi', 'i2c', 'uart', 'i2s'].flatMap(kind => (chip[kind + 'Ports'] ?? []).map(n => kind.toUpperCase() + n)).join(' · '));
		const caps = chip.peripherals;
		if (caps) lines.push('ADC1 pins available on this board — ' +
			(caps.adcPins.filter(pin => board.exposedPins.includes(pin) && !Object.hasOwn(board.reservedPins, pin)).join(', ') || 'none'),
			'LEDC channels — ' + caps.ledcChannels + ' · PCNT units — ' + caps.pcntUnits + ' · MCPWM groups — ' + caps.mcpwmGroups +
			' · RMT TX channels — ' + caps.rmtTxChannels);
	}
	lines.push('Check wiring and console assignments before using a pin. Multiple aliases can name the same GPIO. Share a bus handle between devices on one controller.',
		['| Pin alias | GPIO | Capabilities or reservation |', '| --- | --- | --- |', ...Object.entries(board.pins).map(([name, pin]) =>
			'| `' + name + '` | ' + pin + ' | ' + (board.reservedPins[pin] || chip?.capabilities[pin]?.join(', ') || '') + ' |')].join('\n'));
	return lines.join('\n\n');
}

function choices(ref) {
	const items = [{
		label: 'Choosing a numeric type', description: 'Global types', text: () => ref.numeric,
	}, {
		label: 'Native argument types', description: 'C and C++ bindings', text: () => nativeHelp,
	}, {
		label: 'Starter projects', description: 'Hello and Touch Counter',
		text: () => ref.examples.map(({ file, code }) =>
			'## ' + file + '\n\n' + fence(code, file.endsWith('tsx') ? 'tsx' : 'ts')).join('\n\n'),
	}];
	for (const [target, board] of Object.entries(ref.boards)) items.push({
		label: target, description: board.name, detail: board.chip,
		text: () => boardText(ref, target),
	});
	for (const [module, entries] of Object.entries(ref.modules)) {
		items.push({ label: module, description: 'All exports', text: () => entries.map(entryText).join('\n\n') });
		for (const entry of entries) items.push({
			label: entry.name, description: module, detail: (entry.doc || entry.signature).split('\n')[0].slice(0, 140),
			text: () => 'Import from `' + module + '`.\n\n' + entryText(entry),
		});
	}
	return items;
}

async function projectMarkdown(root, ref) {
	const app = await json(path.join(root, 'silicts.json'));
	const lock = await json(path.join(root, 'silicts.lock.json')).catch(() => undefined);
	const version = lock?.engine?.version;
	const compatible = version === ref.version && lock.target === app.target;
	const board = typeof app.target === 'string' && Object.hasOwn(ref.boards, app.target) && ref.boards[app.target];
	// The only values from the user project are allowlisted metadata. Never
	// splice source, comments, credentials, local paths or arbitrary JSON into a prompt.
	const context = [
		'# SilicTS project context',
		'Bundled SDK reference ' + ref.version + '. ' + (compatible ? 'The lock names this version and board.' :
			'The project lock is missing or differs. Verify the selected SDK and target before using these examples.'),
		board ? boardText(ref, app.target) :
			'This board is absent from the bundled reference. Consult its installed board definition.',
		'Use `silicts.json` for application entries, target, assets and build settings. The project’s `.silicts/tsconfig.json` maps installed SDK and local library imports to their declarations. Use `silicts restore --offline` to prepare missing editor settings with a matching installation.',
		'Use the strict TypeScript subset and global numeric types. Avoid `any`, `unknown` and `number` annotations. Use the editor hover and Go to Definition for the selected SDK. Check saved work with `silicts check --offline`. Simulation, firmware builds and device uploads are separate actions.',
		'## Global numbers\n\n' + ref.numeric,
		'Define static hardware resources at startup. Use `target.pins` aliases and check the exposed pins, claims and controller limits for the selected board. Keep UI bindings pure and update state from event handlers.',
		nativeHelp,
		'## Public modules\n\n' + Object.entries(ref.modules).map(([name, exports]) =>
			'- `' + name + '` — ' + exports.map(s => s.name).join(', ')).join('\n'),
		'## Starter for this board',
	];
	const touch = board?.display && board.touch;
	const example = ref.modules[touch ? '@silicts/ui' : '@silicts/hardware']?.find(e => e.name === (touch ? 'Slider' : 'input'));
	if (example) context.push(entryText(example));
	for (const { file, code } of ref.examples) if (file.startsWith(touch ? 'touch-counter/' : 'hello/'))
		context.push('### ' + file + '\n\n' + fence(code, file.endsWith('tsx') ? 'tsx' : 'ts'));
	return context.join('\n\n') + '\n';
}

function register(vscode, context, options) {
	const { workspace, window } = vscode;
	if (!vscode.languages) return { reset() {} };

	const open = new Map();
	const scheme = 'silicts-reference';
	context.subscriptions.push(workspace.registerTextDocumentContentProvider(scheme, {
		provideTextDocumentContent: uri => open.get(uri.toString()),
	}), workspace.onDidCloseTextDocument(doc => open.delete(doc.uri.toString())));

	let reference;
	function load() {
		if (!reference) {
			// No loading or evaluating application code. The Marketplace
			// extension only reads the JSON shipped inside its own package.
			reference = json(path.join(__dirname, 'sdk-reference.json')).catch(async error => {
				const { Development, Test } = vscode.ExtensionMode;
				if (error.code !== 'ENOENT' || ![Development, Test].includes(context.extensionMode)) throw error;
				const generator = await import(pathToFileURL(path.join(__dirname, '../editor-reference.mjs')).href);
				return generator.editorReference();
			});
		}
		return reference;
	}

	async function show(title, content) {
		const id = createHash('sha256').update(content).digest('hex');
		const uri = vscode.Uri.from({ scheme, path: '/' + title.replace(/[^a-z0-9._-]/gi, '-') + '.md', query: id });
		open.set(uri.toString(), content);
		try {
			const doc = await workspace.openTextDocument(uri);
			await window.showTextDocument(doc);
		} catch (error) {
			open.delete(uri.toString());
			throw error;
		}
	}

	const onPublish = vscode.languages.registerHoverProvider && require('./live.cjs').register(vscode, context, {
		load, locate, describe,
		async showBoard(target) {
			const ref = await load();
			if (typeof target === 'string' && Object.hasOwn(ref.boards, target))
				await show(target, sdkTitle(ref) + '\n\n' + boardText(ref, target));
		},
		showNative: () => show('Native-bindings', nativeHelp),
	});
	const reset = watch(vscode, context, { ...options, onPublish });
	return {
		reset,
		async boardChip(target) {
			const ref = await load();
			if (Object.hasOwn(ref.boards, target)) return ref.chips[ref.boards[target].chip];
		},
		async sdkDocs() {
			const ref = await load();
			const choice = await window.showQuickPick(choices(ref), {
				title: 'SilicTS SDK ' + ref.version, placeHolder: 'Find a symbol, module, board, numeric type or starter',
				matchOnDescription: true, matchOnDetail: true,
			});
			if (choice) await show(choice.label, sdkTitle(ref) + '\n\n' + choice.text() + '\n');
		},
		async projectHelp(uri) {
			const ref = await load();
			await show('SilicTS-project', await projectMarkdown(uri.fsPath, ref));
		},
	};
}

module.exports = { register, watch, choices, projectMarkdown, locate, describe };
