// Local development tools for the SilicTS extension. MIT licensed.
'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { launcher } = require('./host.cjs');

// Never let an opened project choose executables or code to run on save.
function paths(workspace) {
	const config = workspace.getConfiguration('silicts');
	const get = key => config.inspect?.(key)?.globalValue || '';
	return { sourcePath: get('sourcePath'), simulatorPath: get('simulatorPath') };
}

function choices(workspace) {
	const { sourcePath, simulatorPath } = paths(workspace);
	const options = [
		{ label: 'Select Simulator Executable…', development: 'simulatorPath',
			description: simulatorPath || 'Use a local GUI build for Simulate' },
		{ label: 'Select Development Checkout…', development: 'sourcePath',
			description: sourcePath || 'Use a trusted SilicTS source tree for project tasks' },
	];
	if (simulatorPath) options.push({ label: 'Use Default Simulator', development: 'simulatorPath', clear: true });
	if (sourcePath) options.push({ label: 'Use Installed Toolchain', development: 'sourcePath', clear: true });
	return options;
}

function absolute(value, setting) {
	if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('${') || /[\x00-\x1f]/.test(value)
		|| (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(value)))
		throw new Error('Set silicts.' + setting + ' to an absolute local path without variables.');
}

async function file(name) {
	return fs.stat(name).then(item => item.isFile(), () => false);
}

async function simulator(value) {
	absolute(value, 'simulatorPath');
	if ((process.platform === 'win32' && path.extname(value).toLowerCase() !== '.exe') || !await file(value))
		throw new Error('Cannot find the selected simulator executable. Use Set Up SilicTS to select it again or use the default simulator.');
	await fs.access(value, fs.constants.X_OK);
	return value;
}

async function sourceManager(source, installed) {
	absolute(source, 'sourcePath');
	for (const entry of ['Cargo.toml', 'tools/managed.mjs', 'compiler/index.mjs']) {
		if (!await file(path.join(source, entry)))
			throw new Error('Invalid SilicTS checkout. Missing ' + entry + ' in ' + source + '. Check silicts.sourcePath.');
	}
	// Prefer a launcher built alongside the checkout. A project can pin an
	// older installed release whose protocol version differs from this tree.
	const local = path.join(source, 'target', 'debug', launcher);
	if (await file(local)) return local;
	if (installed && await file(installed)) return installed;
	throw new Error('Build the launcher in the checkout with cargo build --locked -p silicts-cli.');
}

async function configure(vscode, cli, installed, { development: key, clear }) {
	const { workspace, window } = vscode;
	const source = key === 'sourcePath';
	let value;
	if (!clear) {
		const [uri] = await window.showOpenDialog({
			title: source ? 'Select the SilicTS repository root' : 'Select a SilicTS simulator executable',
			canSelectFolders: source, canSelectFiles: !source, canSelectMany: false,
			...(!source && process.platform === 'win32' ? { filters: { Executables: ['exe'] } } : {}),
		}) || [];
		if (!uri || uri.scheme !== 'file') return;
		value = uri.fsPath;
		const exe = source ? await sourceManager(value, installed) : await simulator(value);
		const action = source ? 'Use Checkout' : 'Use Simulator';
		const confirmed = await window.showInformationMessage(source
			? 'Run code from this checkout for project tasks and checks on save?'
			: 'Run this executable when you click Simulate?', {
			modal: true, detail: value + '\n\nOnly select tools you trust. This applies to all local projects in this VS Code profile.',
		}, action);
		if (confirmed !== action || !workspace.isTrusted || vscode.env.remoteName) return;
		if (source) {
			try {
				const info = await cli.run(exe, ['--from-source', value, '--version']);
				if (info.mode !== 'source') throw new Error('Expected a source launcher.');
			} catch (error) {
				throw new Error(error.message + ' Try cargo build --locked -p silicts-cli in the checkout.');
			}
		}
	}
	await workspace.getConfiguration('silicts').update(key, value, vscode.ConfigurationTarget.Global);
	void window.showInformationMessage(value ? 'SilicTS selected ' + value :
		(source ? 'SilicTS will use the installed toolchain.' : 'SilicTS will use the toolchain’s default simulator.'));
}

// Releases before --simulator still expose the verified package through check.
// Native libraries need the CLI's scoped registry for the lifetime of the GUI.
async function verifiedPackage(cli, exe, root, offline, signal) {
	const { artifacts } = await cli.run(exe, ['check', '--project', root, ...(offline ? ['--offline'] : [])], { signal });
	if (artifacts?.imports?.length)
		throw new Error('This app needs native libraries. Select a development checkout or a toolchain with --simulator support.');
	const app = artifacts?.packageFile;
	const outside = () => new Error('Expected a verified app.uvm inside this project’s out folder.');
	if (!app || !path.isAbsolute(app) || app.includes('${') || path.basename(app) !== 'app.uvm' || !await file(app)) throw outside();
	const relative = path.relative(await fs.realpath(root), await fs.realpath(app));
	if (!relative.startsWith('out' + path.sep)) throw outside();
	return app;
}

module.exports = { paths, choices, configure, simulator, sourceManager, verifiedPackage };
