// SilicTS firmware defaults for VS Code. Project license not selected.
'use strict';

// Keep the standalone extension in sync with the build schema (checked in tests).
const fields = {
	console: ['Console', 'uart', ['uart', 'usb', 'none']],
	coreDebugLevel: ['Core log level', 'info', ['none', 'error', 'warn', 'info', 'debug', 'verbose']],
	cpuFrequency: ['CPU frequency', 'highest', [80, 160, 240, 'highest']],
	usbDfuOnBoot: ['USB DFU on boot', false, [false, true]],
	performanceProfile: ['Performance profile', 'baseline', ['baseline', 'speed']],
	icache: ['Instruction cache', undefined, ['16k', '32k']],
	mode: ['Execution mode', 'aot', ['aot', 'vm']],
	opt: ['LLVM optimization', 2, [0, 1, 2, 3, 's', 'z']],
	panicSites: ['Panic site lookup', 'device', ['device', 'host']],
	h264Decoder: ['H.264 decoder', 'esp-h264', ['esp-h264', 'openh264']],
};

function display(key, value) {
	if (key === 'cpuFrequency' && typeof value === 'number') return value + ' MHz';
	return ({ uart: 'UART', usb: 'USB', true: 'Enabled', false: 'Disabled', highest: 'Highest supported',
		aot: 'Native (AOT)', vm: 'Interpreter (VM)', '16k': '16 KiB', '32k': '32 KiB' })[value] ?? String(value);
}

async function pick(window, app) {
	let build = { ...app.build };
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
			if (build.usbDfuOnBoot && build.console === 'usb')
				void window.showWarningMessage('USB DFU needs the UART console or no console. Change the console or disable USB DFU.');
			else if (build.mode === 'vm' && build.panicSites === 'host')
				void window.showWarningMessage('Host panic site lookup needs native (AOT) mode. Select AOT or use device lookup.');
			else return build;
			continue;
		}
		const { key, label } = choice;
		const values = [undefined, ...fields[key][2]].map(value => ({
			value, label: value === undefined ? 'Use default (' + display(key, fallback(key)) + ')' : display(key, value),
			description: value === build[key] ? 'Current' : '',
		}));
		const selected = await window.showQuickPick(values, { title: label + ' · build.' + key });
		if (selected?.value !== undefined) build[key] = selected.value;
		else if (selected) delete build[key];
	}
}

// JSON.parse has validated the syntax. Locate the top-level object so editing it
// leaves all other values, whitespace and escapes byte-for-byte intact.
function replacement(text, build) {
	let depth = 0, field, start, end;
	const seen = new Set();
	for (const { 0: token, index } of text.matchAll(/"(?:\\.|[^"\\])*"(?:\s*:)?|[{}]/g)) {
		if (token === '{') {
			if (depth === 1 && field !== undefined && start === undefined) start = index;
			depth++;
		} else if (token === '}') {
			if (--depth === 1 && start !== undefined && end === undefined) end = index + 1;
		} else if (token.endsWith(':') && (depth === 1 || depth === 2 && start !== undefined && end === undefined)) {
			const name = JSON.parse(token.slice(0, -1));
			if (seen.has(depth + name)) throw new Error('Remove the duplicate key ' + name + ' in silicts.json first.');
			seen.add(depth + name);
			if (depth === 1 && name === 'build') field = index;
		}
	}
	if (!Object.keys(build).length) {
		const next = text.slice(end).match(/^\s*,\s*/);
		return next ? [field, end + next[0].length, ''] : [text.lastIndexOf(',', field), end, ''];
	}
	const indent = text.match(/\n([ \t]+)"/)?.[1] ?? '';
	const newline = text.includes('\r\n') ? '\r\n' : '\n';
	const value = JSON.stringify(build, null, indent).replaceAll('\n', newline + indent);
	if (start !== undefined) return [start, end, value];
	const at = text.slice(0, text.lastIndexOf('}')).trimEnd().length;
	return [at, at, ',' + (indent ? newline + indent : ' ') + '"build": ' + value];
}

async function configureBuild(vscode, uri) {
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
	for (const [key, value] of Object.entries(app.build ?? {})) {
		if (!Object.hasOwn(fields, key) || !fields[key][2].includes(value))
			throw new Error('Check build.' + key + ' in silicts.json before changing build flags.');
	}
	const build = await pick(window, app);
	if (!build || JSON.stringify(build) === JSON.stringify(app.build ?? {})) return;
	const [from, to, value] = replacement(text, build);
	const disk = Buffer.from(await workspace.fs.readFile(file)).toString('utf8');
	if (doc.isClosed || doc.isDirty || doc.version !== version || disk.replace(/^\uFEFF/, '') !== text.replace(/^\uFEFF/, ''))
		throw new Error('silicts.json changed. Open Build Flags again.');
	const edit = new vscode.WorkspaceEdit();
	edit.replace(file, new vscode.Range(doc.positionAt(from), doc.positionAt(to)), value);
	if (!await workspace.applyEdit(edit) || doc.isClosed || doc.getText() !== text.slice(0, from) + value + text.slice(to))
		throw new Error('Could not apply the build flags. Check silicts.json before saving.');
	if (!await doc.save()) throw new Error('Could not save silicts.json. Review the pending changes in the editor.');
}

module.exports = { configureBuild };
