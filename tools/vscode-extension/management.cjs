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
	let latest = tools.latest;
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

	async function refresh({ manual, version } = {}) {
		if (!tools.refresh || !supported) return;
		const check = signal => tools.refresh({ version, offline: offline(), signal });
		const available = manual ? await progress('Checking verified SilicTS releases', check) : await check();
		if (available && !version) latest = available;
		return available;
	}

	async function download({ automatic = false, repair = false, refreshed = false } = {}) {
		if (!trusted()) return;
		if (!supported) throw new Error('The SilicTS download requires Windows x64. Use Set Up SilicTS to select an existing executable.');
		if (offline()) throw new Error('Turn off silicts.offline to download a release. You can switch installed versions offline.');
		const before = selected();
		const active = activeRelease();
		if (!refreshed && tools.refresh) {
			try {
				if (!await refresh({ manual: true, version: repair && active ? active.version : undefined })) return;
			} catch (error) {
				// A signed-inventory bootstrap pin still works without a local gh installation.
				if (repair || automatic || active) throw error;
				const proceed = await window.showWarningMessage(error.message +
					' Use the version already approved by this extension?', 'Use ' + latest.version);
				if (proceed !== 'Use ' + latest.version) return;
			}
		}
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

	// Discovery reads only local receipts and filenames. Verify the complete
	// release after the user selects it, before probing or saving a launcher.
	async function installedReleases() {
		if (!supported || !trusted()) return [];
		latest = await tools.refresh?.({ offline: true }) ?? latest;
		return tools.listInstalled();
	}

	async function switchVersion() {
		const before = selected();
		if (!trusted()) return;
		const versions = (await installedReleases()).filter(item => item.exe !== before);
		if (!versions.length) {
			void window.showInformationMessage('No other installed release was found. Use Set Up SilicTS to locate a trusted local installation.');
			return;
		}
		const choice = await window.showQuickPick(versions.map(item => ({
			label: 'SilicTS ' + item.version, detail: item.exe, item,
		})), { title: 'Switch Toolchain Version', placeHolder: 'Keep the current installation and switch VS Code to another verified copy' });
		if (!choice) return;
		return useInstalled(choice.item, before);
	}

	async function useInstalled({ exe, version }, before) {
		if (!trusted() || selected() !== before) return;
		const ok = await progress('Verifying SilicTS ' + version, async signal => {
			await tools.verifyInstalled(exe, version, signal);
			return true;
		});
		if (!ok || !trusted() || before !== selected()) return;
		// A deliberate rollback must survive a window reload, even in automatic mode.
		const hold = before === exe && activeRelease() ? activeRelease().hold : tools.isNewer(latest.version, version);
		return use(exe, { version, hold: !!hold });
	}

	async function updates(manual = true) {
		if (!trusted() || (!supported && !manual)) return;
		const policy = workspace.getConfiguration('silicts').get('toolchainUpdates', 'notify');
		const active = activeRelease();
		if (!manual && (!active || active.hold || offline() || policy === 'off' || busy)) return;
		if (!active) return download();
		try {
			if (tools.refresh && !await refresh({ manual })) return;
		} catch (error) {
			if (manual) throw error;
			console.warn('SilicTS could not check for updates.', error.message);
			return;
		}
		if (!trusted() || selected() !== active.exe) return;
		if (!tools.isNewer(latest.version, active.version)) {
			if (manual) void window.showInformationMessage('SilicTS ' + active.version + ' is current among verified releases.');
			return;
		}
		if (!manual && policy === 'automatic') return download({ automatic: true, refreshed: true });
		if (!manual) {
			const choice = await window.showInformationMessage('SilicTS ' + latest.version + ' is available for download.', 'Review Update');
			if (choice !== 'Review Update' || selected() !== active.exe) return;
		}
		return download({ refreshed: true });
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
	const checked = new Map(), asked = new Set();
	async function forProject(root, { prompt = true } = {}) {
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
		await tools.refresh?.({ offline: true });
		for (const entry of await tools.listInstalled()) {
			if (entry.version !== version) continue;
			if (!checked.has(entry.exe)) checked.set(entry.exe, tools.verifyInstalled(entry.exe, version));
			try {
				const reply = await checked.get(entry.exe);
				if (reply.engine.digest === lock.engine.digest && trusted()) return entry.exe;
			} catch { checked.delete(entry.exe); }
		}
		if (prompt && tools.refresh && !offline() && /^[0-9]+\.[0-9]+\.[0-9]+$/.test(version) &&
			/^[a-f0-9]{64}$/.test(lock.engine.digest) && !asked.has(root + version + lock.engine.digest)) {
			asked.add(root + version + lock.engine.digest);
			const yes = await window.showInformationMessage('Install SilicTS ' + version + ' for this project?', {
				modal: true, detail: 'The project lock requires a different version. Verify and install it alongside your current version without changing the default or project lock.',
			}, 'Install Locked Version');
			if (yes === 'Install Locked Version' && trusted() && !offline()) {
				const pin = await refresh({ manual: true, version });
				if (!pin) throw new Error('SilicTS verification was cancelled. The project lock is unchanged.');
				if (pin.inventorySha256 !== lock.engine.digest) throw new Error('The project lock does not match the verified release.');
				if (!trusted() || offline()) return;
				const item = await progress('Installing SilicTS ' + version, (signal, onProgress) =>
					tools.install({ version, signal, onProgress }), false);
				if (item && trusted()) return item.exe;
			}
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
		if (registry.list && (await registry.list({ project: current.uri.fsPath })).some(p => p.kind === entry.kind && p.id === entry.id))
			return managePackages(current, entry);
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
		if (entry.kind === 'core' && entry.id === 'esp32s3') return activateCore(current, entry.id);
		void window.showInformationMessage(result.hint || 'Added ' + entry.name + ' to ' + current.name);
	}

	async function managePackages(current, entry) {
		if (!trusted()) return;
		current ??= await project();
		if (current) return require('./packages.cjs').packagesUi({ vscode, registry, project: current, entry,
			offline, progress, trusted, checkLock });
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

	return { supported, installedReleases, useInstalled, get latest() { return latest; }, managePackages, forProject, startup, activeRelease, verifyProject, recover, download, switchVersion, updates, browse, packages };
}

module.exports = { management };
