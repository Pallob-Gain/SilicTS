// SilicTS TypeScript language service integration. Project license not yet selected.
'use strict';
const path = require('node:path');
const { filterBigIntDiagnostics } = require('../../compiler/bigint-comparisons.mjs');
const { checkProject } = require('../../compiler/source-check.mjs');
const { readNumericConfig } = require('../../compiler/numeric-config.mjs');
const { sdkDirectory } = require('../../compiler/builtins.mjs');
const { inSdkDirectory } = require('../../compiler/sdk-selection.mjs');

const key = file => path.resolve(file).replaceAll('\\', '/');
function analyze(ts, config, program, source, entries) {
	const root = path.dirname(config), file = key(source.fileName);
	const virtualFiles = new Map();
	for (const item of program.getSourceFiles()) {
		const name = path.resolve(item.fileName);
		if (inSdkDirectory(root, name) && !inSdkDirectory(sdkDirectory, name) &&
			!key(name).includes('/node_modules/')) virtualFiles.set(name, item.text);
	}
	const messages = new Map(), starts = new Map(), ends = new Map();
	let scopes = 0;
	for (const entryFile of entries) {
		let included = false;
		const diagnostics = checkProject(config, { entryFile, virtualFiles, onReport(graph, report) {
			const actual = graph.getSourceFile(file);
			if (!actual) return;
			included = true;
			scopes++;
			function record(map, pos, kind) {
				map.set(pos, map.has(pos) && map.get(pos) !== kind ? undefined : kind);
			}
			// Record only the token positions we need. Keeping checker nodes
			// here would retain a whole second Program for every open tab.
			for (const [decl, kind] of report?.bindings ?? []) {
				if (!decl.name || decl.getSourceFile() !== actual) continue;
				record(starts, decl.name.getStart(actual), kind);
				record(ends, decl.name.end, kind);
			}
			for (const [node, kind] of report?.kinds ?? []) {
				if (node.getSourceFile() === actual && ts.isIdentifier(node))
					record(starts, node.getStart(actual), kind);
			}
		} });
		if (!included) continue;
		for (const d of diagnostics) {
			// tsserver supplies ordinary TypeScript diagnostics for its own
			// Program. Only add diagnostics the SilicTS checker owns.
			if (!d.file || key(d.file.fileName) !== file || d.source?.toLowerCase() !== 'silicts') continue;
			const id = [d.start, d.length, d.code, d.category, d.messageText].join('\0');
			if (!messages.has(id)) messages.set(id, { diagnostic: { ...d, file: source }, entries: new Set() });
			messages.get(id).entries.add(path.relative(root, entryFile).replaceAll('\\', '/'));
		}
	}
	const extra = [];
	for (const { diagnostic, entries: affected } of messages.values()) {
		if (affected.size < scopes) {
			diagnostic.relatedInformation = [{
				file: source, start: diagnostic.start, length: diagnostic.length,
				code: diagnostic.code, category: ts.DiagnosticCategory.Message,
				messageText: 'Applies to ' + [...affected].join(', '),
			}];
		}
		extra.push(diagnostic);
	}
	return { extra, starts, ends, scopes };
}

function rewrite(info, kind) {
	if (!kind || !info?.displayParts) return info;
	return { ...info, displayParts: info.displayParts.map(part =>
		part.text === 'number' ? { ...part, text: kind } : part) };
}

module.exports = ({ typescript: ts }) => ({
	create(info) {
		const ls = info.languageService, proxy = Object.create(null);
		for (const name of Object.keys(ls)) proxy[name] = (...args) => ls[name](...args);
		let current;
		const cache = new Map();
		function query(name) {
			const program = ls.getProgram(), source = program?.getSourceFile(name);
			const config = program?.getCompilerOptions().configFilePath;
			if (!config || !source || source.isDeclarationFile || inSdkDirectory(sdkDirectory, name)) return;
			const root = path.dirname(config);
			// The extension can supply a probe location for every workspace.
			// Never enable SilicTS checking on an unrelated TypeScript project.
			const settings = readNumericConfig(name, root);
			const selected = program.getCompilerOptions().plugins?.some(p => p.name === '@silicts/typescript-plugin');
			if (!selected && (!settings.configFile || (settings.kind && settings.kind !== 'app'))) return;
			if (settings.diagnostics.length) return;
			if (program !== current) {
				cache.clear();
				current = program;
			}
			const { entries } = settings;
			// Include effective settings even for same-timestamp edits and renames.
			const policy = entries.map(entry => {
				const cfg = entry === path.resolve(name) ? settings : readNumericConfig(entry, root);
				return [entry, cfg.configFile, cfg.target, cfg.numericWarnings, cfg.warningsAsErrors,
					cfg.diagnostics.map(d => d.messageText)];
			});
			const id = key(name), version = JSON.stringify(policy);
			if (cache.get(id)?.version !== version) {
				const result = analyze(ts, config, program, source, entries);
				cache.set(id, { version, ...result });
			}
			return cache.get(id);
		}
		proxy.getSemanticDiagnostics = (file, ...args) => {
			const standard = ls.getSemanticDiagnostics(file, ...args);
			const result = query(file), program = ls.getProgram();
			return result?.scopes && program ? filterBigIntDiagnostics(program, standard).concat(result.extra) : standard;
		};
		proxy.getQuickInfoAtPosition = (file, position, ...args) => {
			const item = ls.getQuickInfoAtPosition(file, position, ...args);
			return item && rewrite(item, query(file)?.starts.get(item.textSpan.start));
		};
		proxy.getCompletionEntryDetails = (file, position, name, ...args) => {
			const item = ls.getCompletionEntryDetails(file, position, name, ...args);
			if (!item?.displayParts?.some(part => part.text === 'number')) return item;
			const program = ls.getProgram(), source = program?.getSourceFile(file);
			if (!source) return item;
			const symbol = program.getTypeChecker().resolveName(name, ts.getTokenAtPosition(source, position), ts.SymbolFlags.Value, false);
			const decl = symbol?.valueDeclaration;
			return decl?.name && decl.getSourceFile() === source ?
				rewrite(item, query(file)?.starts.get(decl.name.getStart(source))) : item;
		};
		proxy.provideInlayHints = (file, ...args) => {
			const hints = ls.provideInlayHints(file, ...args), result = query(file);
			if (!result) return hints;
			return hints.map(item => {
				const kind = result.ends.get(item.position);
				if (!kind || item.kind !== ts.InlayHintKind.Type) return item;
				return rewrite({ ...item, text: item.text.replace(/\bnumber\b/g, kind) }, kind);
			});
		};
		return proxy;
	},
});
