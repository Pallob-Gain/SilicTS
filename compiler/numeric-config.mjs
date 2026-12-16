// SilicTS machine-numeric preview configuration (§11.4). Project license not selected.
// One entry graph, one effective policy. CLI/editor callers share this reader.
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { warningSettings } from './numeric-warnings.mjs';

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim() !== '';
function inside(root, file) {
	const relative = path.relative(root, file);
	return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

export function readNumericConfig(entryFile, projectRoot, overrides = {}) {
	const root = path.resolve(projectRoot), entry = path.resolve(root, entryFile);
	const result = { numericWarnings: {}, warningsAsErrors: false, entries: [entry],
		target: undefined, configFile: undefined, diagnostics: [] };
	let source;
	function report(messageText, node) {
		const file = node && source;
		result.diagnostics.push({ code: 98027, category: ts.DiagnosticCategory.Error, source: 'SilicTS',
			file, start: node?.getStart(file), length: node?.getWidth(file), messageText });
	}

	function properties(node) {
		const positions = new Map();
		if (!node || !ts.isObjectLiteralExpression(node)) return positions;
		for (const p of node.properties) {
			const key = p.name.text;
			if (positions.has(key)) report('Repeated configuration key ' + key, p.name);
			positions.set(key, p);
		}
		return positions;
	}
	function policy(settings, positions) {
		if (Object.hasOwn(settings, 'numericWarnings')) {
			const warnings = settings.numericWarnings;
			const node = positions.get('numericWarnings')?.initializer;
			if (!record(warnings)) report('numericWarnings must be an object', node);
			else {
				const names = properties(node);
				for (const [key, value] of Object.entries(warnings)) {
					try {
						warningSettings({ [key]: value });
						result.numericWarnings[key] = value;
					} catch (error) {
						report(error.message, names.get(key)?.name);
					}
				}
			}
		}
		if (Object.hasOwn(settings, 'warningsAsErrors')) {
			if (typeof settings.warningsAsErrors !== 'boolean')
				report('warningsAsErrors must be a boolean', positions.get('warningsAsErrors')?.initializer);
			else result.warningsAsErrors = settings.warningsAsErrors;
		}
	}

	function parse(file, raw) {
		source = ts.parseJsonText(file.split(path.sep).join('/'), raw);
		const node = source.statements[0]?.expression;
		let settings;
		try {
			settings = JSON.parse(raw);
		} catch {
			const syntax = source.parseDiagnostics[0];
			result.diagnostics.push({ code: 98027, source: 'SilicTS', category: ts.DiagnosticCategory.Error,
				file: source, start: syntax?.start ?? 0, length: syntax?.length ?? 0,
				messageText: 'Invalid silicts.json. Use strict JSON with quoted keys and no comments or trailing commas.' });
			return;
		}
		if (!record(settings)) return report('silicts.json must contain an object', node);
		const positions = properties(node);
		policy(settings, positions);
		if (Object.hasOwn(settings, 'target')) {
			if (text(settings.target)) result.target = settings.target;
			else report('target must name a board', positions.get('target')?.initializer);
		}
		if (Object.hasOwn(settings, 'entries')) {
			const names = settings.entries;
			const directory = path.dirname(file);
			if (!Array.isArray(names) || !names.length ||
				!names.every(value => text(value) && inside(root, path.resolve(directory, value))))
				report('entries must list project entry paths', positions.get('entries')?.initializer);
			else result.entries = [...new Set(names.map(value => path.resolve(directory, value)))];
		}
	}

	if (!inside(root, entry)) report('Entry file must be inside the project root');
	else for (let dir = path.dirname(entry); inside(root, dir); dir = path.dirname(dir)) {
		const file = path.join(dir, 'silicts.json');
		let raw;
		try {
			raw = fs.readFileSync(file, 'utf8');
		} catch (error) {
			if (error.code !== 'ENOENT') {
				report('Cannot read ' + file + ' (' + error.code + ')');
				break;
			}
			if (dir === root || path.dirname(dir) === dir) break;
			continue;
		}
		result.configFile = file;
		parse(file, raw.replace(/^\uFEFF/, ''));
		break;
	}
	policy(overrides, new Map());
	return result;
}
