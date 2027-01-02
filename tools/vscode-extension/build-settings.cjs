// SilicTS firmware defaults for VS Code.
'use strict';

// Keep the standalone extension in sync with the build schema (checked in tests).
const projectFields = {
	assets: ['Assets', 'embedded', ['embedded', 'external']],
	warningsAsErrors: ['Warnings as errors', false, [false, true]],
};
const firmwareFields = {
	console: ['Console', 'uart', ['uart', 'usb', 'none']],
	coreDebugLevel: ['Core log level', 'info', ['none', 'error', 'warn', 'info', 'debug', 'verbose']],
	cpuFrequency: ['CPU frequency', 'highest', [48, 64, 80, 96, 120, 160, 240, 360, 600, 'highest']],
	usbDfuOnBoot: ['USB DFU on boot', false, [false, true]],
	performanceProfile: ['Performance profile', 'baseline', ['baseline', 'speed']],
	icache: ['Instruction cache', undefined, ['16k', '32k']],
	mode: ['Execution mode', 'aot', ['aot', 'vm']],
	opt: ['LLVM optimization', 2, [0, 1, 2, 3, 's', 'z']],
	panicSites: ['Panic site lookup', 'device', ['device', 'host']],
	h264Decoder: ['H.264 decoder', 'esp-h264', ['esp-h264', 'openh264']],
};

const fields = { ...projectFields, ...firmwareFields };
const assetDetails = {
	embedded: 'Include resources in the .uvm package.',
	external: 'Store resources beside the .uvm package and in the device asset partition.',
};

function display(key, value) {
	if (key === 'cpuFrequency' && typeof value === 'number') return value + ' MHz';
	return ({ embedded: 'Embedded', external: 'External', uart: 'UART', usb: 'USB', true: 'Enabled', false: 'Disabled', highest: 'Highest supported',
		aot: 'Native (AOT)', vm: 'Interpreter (VM)', '16k': '16 KiB', '32k': '32 KiB' })[value] ?? String(value);
}

async function pick(window, app, frequencies) {
	let build = { ...app.build };
	for (const key of Object.keys(projectFields)) if (Object.hasOwn(app, key)) build[key] = app[key];
	for (;;) {
		const fallback = key => fields[key][1] ?? (build.performanceProfile === 'speed' ? '32k' : '16k');
		const options = Object.entries(fields).map(([key, [label]]) => ({
			key, label, description: display(key, build[key] ?? fallback(key)) + (key in build ? '' : ' (default)'),
		}));
		options.unshift({ label: '$(save) Save', action: 'save', description: 'silicts.json' });
		options.push({ label: 'Reset all to defaults', action: 'reset' }, { label: 'Cancel', action: 'cancel' });
		const choice = await window.showQuickPick(options, {
			title: 'SilicTS Build Flags · ' + app.name, placeHolder: 'Select a setting, then save your changes',
		});
		if (!choice || choice.action === 'cancel') return;
		if (choice.action === 'reset') {
			build = {};
			continue;
		}
		if (choice.action === 'save') {
			if (build.cpuFrequency !== undefined && !frequencies.includes(build.cpuFrequency))
				void window.showWarningMessage('Select a CPU frequency supported by ' + app.target + ' or use the highest supported clock.');
			else if (build.usbDfuOnBoot && build.console === 'usb')
				void window.showWarningMessage('USB DFU needs the UART console or no console. Change the console or disable USB DFU.');
			else if (build.mode === 'vm' && build.panicSites === 'host')
				void window.showWarningMessage('Host panic site lookup needs native (AOT) mode. Select AOT or use device lookup.');
			else return build;
			continue;
		}
		const { key, label } = choice;
		const choices = key === 'cpuFrequency' ? frequencies : fields[key][2];
		const values = [undefined, ...choices].map(value => ({
			value, label: value === undefined ? 'Use default (' + display(key, fallback(key)) + ')' : display(key, value),
			description: value === build[key] ? 'Current' : '',
			detail: key === 'assets' ? assetDetails[value ?? fallback(key)] : undefined,
		}));
		const property = Object.hasOwn(projectFields, key) ? key : 'build.' + key;
		const selected = await window.showQuickPick(values, { title: label + ' · ' + property });
		if (selected?.value !== undefined) build[key] = selected.value;
		else if (selected) delete build[key];
	}
}

// JSON.parse already checked the syntax. Locate the top-level member without
// normalizing unrelated fields, large numbers, whitespace or escaped strings.
function replaceSetting(text, key, setting) {
	let depth = 0, member, field, start, end;
	const seen = new Set();
	for (const { 0: token, index } of text.matchAll(/"(?:\\.|[^"\\])*"(?:\s*:)?|[{}\[\],]/g)) {
		if (depth === 1 && member === key && (token === ',' || token === '}'))
			end = text.slice(0, index).trimEnd().length;
		if (token === '{' || token === '[') depth++;
		else if (token === '}' || token === ']') depth--;
		else if (token.endsWith(':') && (depth === 1 || depth === 2 && member === 'build')) {
			const name = JSON.parse(token.slice(0, -1));
			if (seen.has(depth + name)) throw new Error('Remove the duplicate key ' + name + ' in silicts.json first.');
			seen.add(depth + name);
			if (depth === 1) {
				member = name;
				if (member === key) {
					field = index;
					start = index + token.length;
					while (/\s/.test(text[start])) start++;
				}
			}
		}
	}
	if (setting === undefined) {
		const next = text.slice(end).match(/^\s*,\s*/);
		if (next) return text.slice(0, field) + text.slice(end + next[0].length);
		return text.slice(0, text.lastIndexOf(',', field)) + text.slice(end);
	}
	const indent = text.match(/\n([ \t]+)"/)?.[1] ?? '';
	const newline = text.includes('\r\n') ? '\r\n' : '\n';
	const value = JSON.stringify(setting, null, indent).replaceAll('\n', newline + indent);
	if (start !== undefined) return text.slice(0, start) + value + text.slice(end);
	const at = text.slice(0, text.lastIndexOf('}')).trimEnd().length;
	return text.slice(0, at) + ',' + (indent ? newline + indent : ' ') + '"' + key + '": ' + value + text.slice(at);
}

async function configureBuild(vscode, uri, cpuFrequenciesMHz) {
	const { workspace, window } = vscode;
	const file = vscode.Uri.joinPath(uri, 'silicts.json');
	const doc = await workspace.openTextDocument(file);
	if (doc.isDirty) throw new Error('Save silicts.json before changing build flags.');
	const { version } = doc;
	const text = doc.getText();
	const app = JSON.parse(text.replace(/^\uFEFF/, ''));
	if (app?.schemaVersion !== 1 || app.kind !== 'app') throw new Error('Select a SilicTS application.');
	if ('build' in app && (!app.build || typeof app.build !== 'object' || Array.isArray(app.build)))
		throw new Error('Set build to an object in silicts.json.');
	const frequencies = Array.isArray(cpuFrequenciesMHz) && cpuFrequenciesMHz.length &&
		cpuFrequenciesMHz.every(value => Number.isSafeInteger(value) && value > 0)
		? [...cpuFrequenciesMHz, 'highest'] : firmwareFields.cpuFrequency[2];
	for (const [key, value] of Object.entries(app.build ?? {})) {
		// A board switch may leave the old clock in the file. Let the user
		// open the picker and correct it, but never save a mismatched value.
		if (key === 'cpuFrequency' && frequencies.includes(value)) continue;
		if (!Object.hasOwn(firmwareFields, key) || !firmwareFields[key][2].includes(value))
			throw new Error('Check build.' + key + ' in silicts.json before changing build flags.');
	}
	for (const [key, field] of Object.entries(projectFields)) {
		if (Object.hasOwn(app, key) && !field[2].includes(app[key]))
			throw new Error('Check ' + key + ' in silicts.json before changing build flags.');
	}
	const flags = await pick(window, app, frequencies);
	if (!flags) return;
	const { assets, warningsAsErrors, ...build } = flags;
	let updated = text;
	for (const [key, value] of Object.entries({ assets, warningsAsErrors })) {
		if (app[key] !== value) updated = replaceSetting(updated, key, value);
	}
	if (JSON.stringify(build) !== JSON.stringify(app.build ?? {}))
		updated = replaceSetting(updated, 'build', Object.keys(build).length ? build : undefined);
	if (updated === text) return;
	const disk = Buffer.from(await workspace.fs.readFile(file)).toString('utf8');
	if (doc.isClosed || doc.isDirty || doc.version !== version || disk.replace(/^\uFEFF/, '') !== text.replace(/^\uFEFF/, ''))
		throw new Error('silicts.json changed. Open Build Flags again.');
	const edit = new vscode.WorkspaceEdit();
	edit.replace(file, new vscode.Range(doc.positionAt(0), doc.positionAt(text.length)), updated);
	if (!await workspace.applyEdit(edit) || doc.isClosed || doc.getText() !== updated)
		throw new Error('Could not apply the build flags. Check silicts.json before saving.');
	if (!await doc.save()) throw new Error('Could not save silicts.json. Review the pending changes in the editor.');
}

module.exports = { configureBuild };
