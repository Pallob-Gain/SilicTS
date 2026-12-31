// SilicTS machine numeric configuration (§11.4). Project license not selected.
// One entry graph, one effective policy. CLI/editor callers share this reader.
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { warningSettings } from './numeric-warnings.mjs';
import { projectIdentity } from './project-identity.mjs';
export { listWorkspaceMembers } from './project-identity.mjs';

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim() !== '';
function inside(root, file) {
	const relative = path.relative(root, file);
	return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

export function readNumericConfig(entryFile, projectRoot, overrides = {}) {
	const root = path.resolve(projectRoot), entry = path.resolve(root, entryFile);
	return readSettings(path.dirname(entry), root, entry, overrides);
}

// A file or directory selects the nearest project, up to the IDE workspace
// boundary. An explicit folder or manifest must never fall back to a parent.
export function readProject(location, { root, explicit = false } = {}) {
	const file = path.resolve(location);
	const manifest = path.basename(file) === 'silicts.json';
	const source = !manifest && !explicit && fs.statSync(file, { throwIfNoEntry: false })?.isFile();
	const folder = manifest || source ? path.dirname(file) : file;
	const boundary = path.resolve(root ?? path.parse(folder).root);
	return readSettings(folder, boundary, undefined, {}, explicit || manifest);
}

function readSettings(start, root, entry, overrides, explicit = false) {
	const result = { numericWarnings: {}, warningsAsErrors: false, entries: entry ? [entry] : [],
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
		const directory = path.dirname(file);
		const identity = projectIdentity(settings, directory, positions, (message, field) => report(message, field ?? node));
		if (identity) {
			Object.assign(result, identity);
			if (identity.kind !== 'app') return;
			properties(positions.get('dependencies')?.initializer);
		} else if (Object.hasOwn(settings, 'kind') || Object.hasOwn(settings, 'schemaVersion')) return;
		policy(settings, positions);
		if (Object.hasOwn(settings, 'target')) {
			if (text(settings.target)) result.target = settings.target;
			else report('target must name a board', positions.get('target')?.initializer);
		}
		if (!identity && Object.hasOwn(settings, 'entries')) {
			const names = settings.entries;
			if (!Array.isArray(names) || !names.length ||
				!names.every(value => text(value) && inside(root, path.resolve(directory, value))))
				report('entries must list project entry paths', positions.get('entries')?.initializer);
			else result.entries = [...new Set(names.map(value => path.resolve(directory, value)))];
		}
	}

	if (!inside(root, start)) report('Entry file must be inside the project root');
	else for (let dir = start; inside(root, dir); dir = path.dirname(dir)) {
		const file = path.join(dir, 'silicts.json');
		let raw;
		try {
			const info = fs.lstatSync(file);
			if (!info.isFile() || !inside(fs.realpathSync(root), fs.realpathSync(file))) {
				report('Expected a regular silicts.json inside the project root at ' + file);
				break;
			}
			raw = fs.readFileSync(file, 'utf8');
		} catch (error) {
			if (error.code !== 'ENOENT') {
				report('Cannot read ' + file + ' (' + error.code + ')');
				break;
			}
			if (explicit || dir === root || path.dirname(dir) === dir) break;
			continue;
		}
		result.configFile = file;
		parse(file, raw.replace(/^\uFEFF/, ''));
		break;
	}
	if (!entry && !result.configFile && !result.diagnostics.length) report('No silicts.json found for ' + start);
	policy(overrides, new Map());
	return result;
}
