// SilicTS community package management. MIT, see LICENSE.
'use strict';

const path = require('node:path');

function checkEditors(workspace, pin) {
	for (const doc of workspace.textDocuments ?? []) {
		if (!doc.isDirty || doc.uri.scheme !== 'file') continue;
		const file = path.relative(pin.directory, doc.uri.fsPath);
		if (!path.isAbsolute(file) && file !== '..' && !file.startsWith('..' + path.sep))
			throw new Error('Save or discard pending changes in ' + pin.id + ' before changing packages.');
	}
}

async function packagesUi({ vscode, registry, project, offline, progress, trusted, checkLock, entry }) {
	const { window, workspace } = vscode;
	if (!trusted()) return;
	checkLock(project);
	const root = project.uri.fsPath;
	const pins = registry.list({ project: root });
	if (!pins.length) return window.showInformationMessage('No community packages pinned. Use Browse Community Registry to add one.');
	let pin;
	if (entry) {
		pin = pins.find(p => p.kind === entry.kind && p.id === entry.id);
		if (!pin) throw new Error('The package list changed. Browse the registry again.');
	} else {
		const choice = await window.showQuickPick(pins.map(p => ({
			label: p.id, description: p.kind + ' · ' + p.version, detail: p.hint, pin: p,
		})), { title: 'Community packages in ' + project.name, placeHolder: 'Select a package to change version, repair or remove' });
		if (!choice) return;
		pin = choice.pin;
	}

	const releases = registry.versions(pin.kind, pin.id);
	const current = releases.find(p => p.version === pin.version);
	const actions = [{ label: 'View Package Details', detail: current.description, action: 'details', release: current }];
	if (pin.state === 'installed') {
		for (const release of releases) {
			if (release.version === pin.version) continue;
			const latest = release.version === pin.latest;
			actions.push({ label: latest ? 'Update to ' + release.version : 'Switch to ' + release.version,
				detail: release.description, action: 'update', release });
		}
		actions.push({ label: 'Remove from Project', action: 'remove', release: current,
			detail: 'Remove verified files and the project pin. Remove imports separately.' });
	} else {
		actions.push({ label: 'Repair Package', action: 'repair', release: current,
			detail: 'Download the pinned files again. Existing files will be kept in a separate backup.' });
	}
	const requested = entry && actions.find(item => item.action === 'update' && item.release.version === entry.version);
	const choice = requested || await window.showQuickPick(actions, {
		title: pin.id + ' ' + pin.version + ' · ' + pin.state, placeHolder: pin.problem ?? 'Choose a package action',
		matchOnDetail: true,
	});
	if (!choice || !trusted()) return;
	const { release, action, label } = choice;
	if (action === 'details') {
		const detail = [release.description, release.repository + ' · ' + release.license,
			'Revision ' + release.commit, pin.directory, ...release.files.map(f => f.path + ' · ' + f.bytes + ' bytes')];
		return window.showInformationMessage(pin.id + ' ' + pin.version, { modal: true, detail: detail.join('\n') });
	}
	const yes = await window.showInformationMessage(label + ' for ' + pin.id + ' in ' + project.name + '?', {
		modal: true, detail: (choice.detail || release.description) + '\n\n' +
			release.repository + ' · ' + release.license + '\nVersion ' + release.version + '\nRevision ' + release.commit +
			'\n\n' + pin.directory,
	}, label);
	if (yes !== label || !trusted()) return;
	const beforeChange = () => {
		if (!trusted()) throw new Error('The workspace is no longer trusted.');
		checkLock(project);
		checkEditors(workspace, pin);
	};
	beforeChange();
	const result = await progress(label + ' · ' + pin.id, async signal => {
		const options = { project: root, signal, offline: offline(), fromVersion: pin.version, beforeChange };
		const changed = await registry[action](release, options);
		try { registry.verify(options); }
		catch (error) {
			throw new Error('Changed ' + pin.id + (changed.backup ? '. Previous files saved in ' + changed.backup : '') +
				'. Project verification failed. ' + error.message);
		}
		return changed;
	});
	if (result) void window.showInformationMessage(pin.id + ' ' + result.version + ' · ' + result.hint);
}

module.exports = { packagesUi };
