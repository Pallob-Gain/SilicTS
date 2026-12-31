// SilicTS toolchain and community package commands. MIT.
'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const releases = require('./toolchain.cjs');
const catalog = require('./catalog.cjs');

function management(vscode, context, services, tools = releases, registry = catalog) {
	const { window, workspace } = vscode;
	const { selected, offline, use, project, activateBoard, activateCore } = services;
	const state = context.globalState;
	const supported = services.supported ?? (process.platform === 'win32' && process.arch === 'x64' && !!process.env.LOCALAPPDATA);
	const trusted = () => workspace.isTrusted && !vscode.env.remoteName;
	const latest = tools.latest;
	const mib = bytes => Math.ceil(bytes / 1048576) + ' MiB';
	let busy = false;

	async function progress(title, run, cancellable = true) {
		if (busy) throw new Error('Wait for the current SilicTS installation or verification to finish.');
		busy = true;
		try {
			return await window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable },
				async (reporter, token) => {
					const controller = new AbortController();
					const cancel = token.onCancellationRequested(() => controller.abort());
					if (token.isCancellationRequested) controller.abort();
					const stop = { dispose: () => controller.abort() };
					context.subscriptions.push(stop);
					try {
						controller.signal.throwIfAborted();
						const result = await run(controller.signal, message => reporter.report({ message }));
						controller.signal.throwIfAborted();
						return result;
					} catch (error) {
						if (!controller.signal.aborted) throw error;
					} finally {
						cancel.dispose();
						const index = context.subscriptions.indexOf(stop);
						if (index >= 0) context.subscriptions.splice(index, 1);
					}
				});
		} finally {
			busy = false;
		}
	}

	function activeRelease() {
		const active = state.get('silictsRelease');
		return active?.exe === selected() ? active : undefined;
	}

	async function download({ automatic = false, repair = false } = {}) {
		if (!trusted()) return;
		if (!supported) throw new Error('The SilicTS download requires Windows x64. Use Set Up SilicTS to select an existing executable.');
		if (offline()) throw new Error('Turn off silicts.offline to download a release. You can switch installed versions offline.');
		const before = selected();
		const active = activeRelease();
		const release = repair && active ? tools.releaseFor(active.version) : latest;
		if (!repair && active && tools.isNewer(active.version, release.version))
			throw new Error('Your selected tools are newer. Update the VS Code extension or use Switch Toolchain Version.');
		if (!automatic) {
			const action = repair ? 'Repair SilicTS' : 'Install SilicTS';
			const answer = await window.showInformationMessage(action + ' ' + release.version + ' for Windows x64?', {
				modal: true, detail: 'Download and run the verified installer from GitHub Releases. Includes the compiler, SDK and GTK simulator. Requires the Microsoft Visual C++ x64 runtime.\n\n' +
					mib(release.downloadBytes) + ' download · ' + mib(release.installedBytes) + ' installed\n' +
					tools.defaultRoot() + '\n\n' + release.url + '\nSHA-256 ' + release.sha256 +
					'\n\nVS Code will select the verified copy. Existing files and your PATH stay unchanged.',
			}, action);
			if (answer !== action) return;
		}
		if (selected() !== before || !trusted() || offline()) return;
		const result = await progress('SilicTS ' + release.version, (signal, onProgress) =>
			tools.install({ version: release.version, offline: offline(), signal, onProgress }), false);
		if (!result || !trusted()) return;
		if (before !== selected()) throw new Error('The selected tools changed during setup. Use Switch Toolchain Version to select the new copy.');
		return use(result.exe, { version: result.version, hold: !!(repair && active?.hold) });
	}

	async function switchVersion() {
		const before = selected();
		const versions = (await tools.listInstalled()).filter(item => item.exe !== before);
		if (!versions.length) {
			void window.showInformationMessage('No other installed release was found. Use Set Up SilicTS to locate a trusted local installation.');
			return;
		}
		const choice = await window.showQuickPick(versions.map(item => ({
			label: 'SilicTS ' + item.version, detail: item.exe, item,
		})), { title: 'Switch Toolchain Version', placeHolder: 'Keep the current installation and switch VS Code to another verified copy' });
		if (!choice) return;
		const { exe, version } = choice.item;
		const ok = await progress('Verifying SilicTS ' + version, async signal => {
			await tools.verifyInstalled(exe, version, signal);
			return true;
		});
		if (!ok || !trusted() || before !== selected()) return;
		// A deliberate rollback must survive a window reload, even in automatic mode.
		return use(exe, { version, hold: tools.isNewer(latest.version, version) });
	}

	async function updates(manual = true) {
		if (!trusted() || (!supported && !manual)) return;
		const policy = workspace.getConfiguration('silicts').get('toolchainUpdates', 'notify');
		const active = activeRelease();
		if (!manual && (!active || active.hold || offline() || policy === 'off' || busy)) return;
		if (!active) return download();
		if (!tools.isNewer(latest.version, active.version)) {
			if (manual) void window.showInformationMessage('SilicTS ' + active.version + ' is current for this extension. Update the extension to receive newer releases.');
			return;
		}
		if (!manual && policy === 'automatic') return download({ automatic: true });
		if (!manual) {
			const choice = await window.showInformationMessage('SilicTS ' + latest.version + ' is available for download.', 'Review Update');
			if (choice !== 'Review Update' || selected() !== active.exe) return;
		}
		return download();
	}

	async function recover() {
		const active = activeRelease();
		if (!active || !trusted()) return;
		const actions = offline() ? ['Switch Version'] : ['Repair', 'Switch Version'];
		const answer = await window.showWarningMessage('The selected SilicTS installation is missing or damaged.', ...actions);
		if (active.exe !== selected()) return;
		if (answer === 'Repair') return download({ repair: true });
		if (answer === 'Switch Version') return switchVersion();
	}

	async function startup() {
		const active = activeRelease();
		if (!active || !supported || !trusted()) return;
		const present = await fs.stat(active.exe).then(f => f.isFile(), () => false);
		if (active.exe !== selected()) return;
		if (!present) return recover();
		return updates(false);
	}

	// Only an explicit, verified installation can supply a toolchain. A
	// project lock selects a version, never a path, URL or command line.
	const checked = new Map();
	async function forProject(root) {
		const active = activeRelease();
		if (!root || !active || !trusted()) return selected();
		let lock;
		try {
			const file = path.join(root, 'silicts.lock.json');
			const info = await fs.lstat(file);
			if (!info.isFile() || info.size > 4 * 1024 * 1024) return selected();
			lock = JSON.parse(await fs.readFile(file, 'utf8'));
		} catch { return selected(); } // The CLI diagnoses invalid project locks.
		const version = lock?.engine?.version;
		if (!version || typeof version !== 'string' || version === active.version) return selected();
		for (const entry of await tools.listInstalled()) {
			if (entry.version !== version) continue;
			if (!checked.has(entry.exe)) checked.set(entry.exe, tools.verifyInstalled(entry.exe, version));
			try {
				const reply = await checked.get(entry.exe);
				if (reply.engine.digest === lock.engine.digest && trusted()) return entry.exe;
			} catch { checked.delete(entry.exe); }
		}
		throw new Error('This project requires SilicTS ' + version + '. Use Set Up SilicTS to select the matching installation. The lock is unchanged.');
	}

	function checkLock(current) {
		const file = path.join(current.uri.fsPath, 'silicts.registry.lock.json');
		if (workspace.textDocuments?.some(doc => doc.isDirty && doc.uri.scheme === 'file' && !path.relative(file, doc.uri.fsPath)))
			throw new Error('Save silicts.registry.lock.json before changing packages.');
	}

	async function verifyProject(current) {
		checkLock(current);
		const project = current.uri.fsPath;
		try { await fs.lstat(path.join(project, 'silicts.registry.lock.json')); }
		catch (error) { if (error.code === 'ENOENT') return; throw error; }
		await registry.verify({ project });
	}

	async function browse() {
		const entries = registry.search();
		const options = entries.map(entry => ({
			label: entry.name, description: entry.kind + ' · ' + entry.id + ' · ' + entry.version,
			detail: entry.description, entry,
		}));
		const choice = await window.showQuickPick(options, { title: 'SilicTS Community Registry',
			placeHolder: 'Search libraries, boards and chip cores', matchOnDescription: true, matchOnDetail: true });
		if (!choice) return;
		const entry = choice.entry;
		const current = await project();
		if (!current) return;
		const action = 'Add to Project';
		const yes = await window.showInformationMessage('Add ' + entry.name + ' ' + entry.version + ' to ' + current.name + '?', {
			modal: true, detail: entry.description + '\n\n' + entry.repository + ' · ' + entry.license + '\nRevision ' + entry.commit +
				'\n\nThis saves verified files and a project lock. Review community code before using it.',
		}, action);
		if (yes !== action || !trusted()) return;
		checkLock(current);
		const result = await progress('Adding ' + entry.name, signal =>
			registry.install(entry, { project: current.uri.fsPath, offline: offline(), signal }));
		if (!result) return;
		if (entry.kind === 'board') return activateBoard(current, entry.id);
		if (entry.kind === 'core') return activateCore(current, entry.id);
		void window.showInformationMessage(result.hint || 'Added ' + entry.name + ' to ' + current.name);
	}

	async function packages(restore) {
		const current = await project();
		if (!current) return;
		if (restore) {
			const yes = await window.showInformationMessage('Restore packages locked by ' + current.name + '?', {
				modal: true, detail: 'Fetch missing files at the locked revisions. Review the project lock and source before use.',
			}, 'Restore Packages');
			if (yes !== 'Restore Packages' || !trusted()) return;
		}
		checkLock(current);
		const ok = await progress(restore ? 'Restoring packages' : 'Verifying packages', async signal => {
			const options = { project: current.uri.fsPath, offline: offline(), signal };
			if (restore) await registry.restore(options);
			await registry.verify(options);
			return true;
		});
		if (ok) void window.showInformationMessage('Verified the registry packages in ' + current.name + '.');
	}

	return { supported, latest, forProject, startup, activeRelease, verifyProject, recover, download, switchVersion, updates, browse, packages };
}

module.exports = { management };
