// SilicTS Windows toolchain selection and maintenance. MIT.
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import releases from './vscode-extension/toolchain.cjs';
import feed from './vscode-extension/release-feed.cjs';
import { fail } from './managed-project.mjs';

const same = (a, b) => !path.relative(a, b);
const directory = exe => path.dirname(path.dirname(exe));
const identity = ({ version, digest }) => ({ version, digest });

function validateIdentity(item) {
	feed.version(item?.version);
	if (typeof item.digest !== 'string' || !/^[a-f0-9]{64}$/.test(item.digest)) throw new Error('Invalid SilicTS engine digest.');
	return identity(item);
}

async function readJson(file) {
	try {
		const stat = await fs.lstat(file);
		if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4 * 1024 * 1024)
			throw new Error('Expected a small regular file at ' + file);
		return JSON.parse(await fs.readFile(file, 'utf8'));
	} catch (error) {
		if (error.code === 'ENOENT') return undefined;
		throw error;
	}
}

async function writeSelection(root, file, data, previous) {
	await releases.regularDirectory(root);
	const tmp = file + '.' + randomUUID();
	try {
		await fs.writeFile(tmp, JSON.stringify(data) + '\n', { flag: 'wx', mode: 0o600 });
		if (JSON.stringify(await readJson(file)) !== JSON.stringify(previous))
			throw new Error('Toolchain selection changed. Run silicts self list and try again.');
		await fs.rename(tmp, file);
	} finally { await fs.rm(tmp, { force: true }); }
}

function parse(args) {
	const rest = args.filter(a => !['--json', '--offline'].includes(a));
	const cmd = rest.shift();
	const action = cmd === 'self' ? rest.shift() : cmd;
	const yes = rest.includes('--yes'), check = rest.includes('--check');
	if (yes) rest.splice(rest.indexOf('--yes'), 1);
	if (check) rest.splice(rest.indexOf('--check'), 1);
	if ((cmd === 'self' && !['list', 'install', 'repair', 'use', 'rollback'].includes(action)) ||
		(check && (action !== 'update' || yes)) || (yes && ['list', 'use', 'rollback'].includes(action)) ||
		(action === 'uninstall' ? rest.length > 1 : rest.length !== (['install', 'use'].includes(action) ? 1 : 0)))
		fail('SIL1005', 'Invalid toolchain arguments.', 'Run silicts --help for supported commands.');
	return { action, yes, version: rest.length ? feed.version(rest[0]) : undefined };
}

async function launch(exe, request) {
	const restoring = request.args.find(s => !s.startsWith('-')) === 'restore';
	const args = request.args.filter(s => !(s === '--yes' && restoring));
	if (request.explicit) args.push('--project', request.project);
	const child = spawn(exe, args, { cwd: request.cwd, windowsHide: true, stdio: 'inherit',
		env: { ...process.env, SILICTS_EXACT_ENGINE: '1' } });
	const code = await new Promise((resolve, reject) => {
		child.on('error', reject);
		child.on('exit', code => resolve(code ?? 130));
	});
	return { forwarded: true, code };
}

// A lock can select only an exact, verified release. Never launch a path,
// URL, version range or download command from the project itself.
export async function manageRelease(request, engine, { signal, tools = releases, root = tools.defaultRoot(),
	forward = launch, onProgress = () => {} } = {}) {
	const { args, manager, project } = request;
	const cmd = args.find(arg => !arg.startsWith('-')) ?? 'version';
	const maintenance = ['self', 'update', 'uninstall'].includes(cmd);
	const offline = args.includes('--offline');
	const here = identity(engine);
	const home = directory(manager);
	const managed = same(path.dirname(home), root) &&
		(path.basename(home) === engine.version ||
			(path.basename(home).startsWith(engine.version + '-repair-') && /^[a-f0-9-]{36}$/.test(path.basename(home).slice(engine.version.length + 8))));
	if (!managed && !maintenance) return;
	if (!maintenance && process.env.SILICTS_EXACT_ENGINE === '1') return;
	if (maintenance && !managed && !['list', 'install', 'update'].includes(parse(args).action))
		fail('SIL1601', 'A portable or development copy cannot change the managed terminal selection.');
	const file = path.join(root, '.selection-' + engine.digest + '.json');
	if (managed) await releases.regularDirectory(root);
	const state = managed ? await readJson(file) : undefined;
	const active = state ? validateIdentity(state.active) : here;
	const isHere = item => item.version === here.version && item.digest === here.digest;
	const previous = state?.previous && validateIdentity(state.previous);
	const exact = (a, b) => a.version === b.version && a.digest === b.digest;

	async function find(item) {
		if (isHere(item) && !state?.repaired) return { exe: manager, version: here.version };
		for (const entry of await tools.listInstalled(root)) {
			if (entry.version !== item.version) continue;
			try {
				const info = await tools.verifyInstalled(entry.exe, entry.version, signal);
				if (exact(info.engine, item)) return entry;
			} catch { signal?.throwIfAborted(); }
		}
	}

	if (!maintenance) {
		let target = active;
		if (project && !['new', 'init', 'core', 'cache', 'version', 'targets'].includes(cmd) &&
			!args.includes('--global') && !args.includes('-g')) {
			const lock = await readJson(path.join(path.dirname(project), 'silicts.lock.json'));
			if (lock?.engine) target = validateIdentity(lock.engine);
		}
		if (isHere(target) && !state?.repaired) return;
		await tools.refresh({ root, offline: true, signal });
		let item = await find(target);
		if (!item && cmd === 'restore' && args.includes('--yes') && !offline) {
			const pin = await tools.refresh({ root, version: target.version, signal });
			if (pin.inventorySha256 !== target.digest) throw new Error('The locked engine differs from the verified release.');
			item = await tools.install({ root, version: target.version, signal, onProgress });
		}
		if (!item) fail('SIL1602', 'No verified SilicTS ' + target.version + ' installation matches the selected digest.',
			'Run silicts self install ' + target.version + ' --yes, or silicts self repair --yes. Project files were left unchanged.');
		if (same(item.exe, manager)) return;
		return forward(item.exe, request);
	}

	const { action, version, yes } = parse(args);
	let release = await tools.refresh({ root, offline: true, signal });
	const report = { action, active, previous, dryRun: false };
	if (action === 'list') {
		const installed = await tools.listInstalled(root);
		if (!installed.some(row => same(row.exe, manager))) installed.push({ version: engine.version, exe: manager });
		return { ...report, installed, message: 'Terminal default: ' + active.version };
	}

	if (action === 'uninstall') {
		if (!version || version === here.version || version === active.version) {
			const target = version ?? here.version;
			const message = target === here.version ? 'To remove the running manager, close SilicTS and run the matching ' +
				target + ' installer outside the installation with silicts-init.exe --uninstall. Review the preview before adding --yes.' :
				'Select a different active release with silicts self use before removing ' + target + '.';
			if (yes) fail('SIL1603', message);
			return { ...report, version: target, message };
		}
		const matches = (await tools.listInstalled(root)).filter(item => item.version === version);
		if (matches.length !== 1) throw new Error('Expected one installed copy. Review silicts self list.');
		const entry = matches[0], dir = directory(entry.exe);
		if (!same(path.dirname(dir), root) || !same(entry.exe, path.join(dir, 'bin', 'silicts.exe')))
			throw new Error('Expected a release in the managed installation directory.');
		await tools.removalInventory(dir, version, signal);
		if (yes) {
			const temp = path.join(root, '.uninstall-' + randomUUID());
			await fs.rename(dir, temp);
			let inventory;
			try {
				inventory = await tools.removalInventory(temp, version, signal);
				for (const [file, before] of inventory.files) {
					const now = await fs.lstat(file);
					if (!now.isFile() || now.nlink !== 1 || before.ino !== now.ino || before.size !== now.size || before.mtimeMs !== now.mtimeMs)
						throw new Error('Installation changed during removal. Close SilicTS and try again.');
				}
				signal?.throwIfAborted();
			} catch (error) { await fs.rename(temp, dir); throw error; }
			// No recursive deletion. A file added after verification must survive.
			for (const file of inventory.files.keys()) await fs.unlink(file);
			for (const folder of inventory.folders) await fs.rmdir(folder);
		}
		return { ...report, version, directory: dir, dryRun: !yes, message: (yes ? 'Removed ' : 'Would remove ') + dir +
			'. Older projects may need it. Projects and shared tools stay in place.' };
	}

	if (action === 'rollback' && !previous) throw new Error('There is no previous terminal selection to restore.');
	let selected = action === 'rollback' ? previous : undefined;
	let entry;
	if (action === 'use' || action === 'rollback') {
		if (!selected) selected = version === here.version ? here : { version, digest: tools.releaseFor(version).inventorySha256 };
		entry = await find(selected);
		if (!entry) throw new Error('Install the exact release first with silicts self install ' + selected.version + ' --yes.');
	} else {
		const pin = action === 'repair' ? active.version : version;
		release = await tools.refresh({ root, version: pin, offline, signal });
		selected = { version: release.version, digest: release.inventorySha256 };
		if (action === 'repair' && !exact(active, selected))
			throw new Error('Cannot substitute another build for the selected release.');
		if (action === 'update' && !tools.isNewer(selected.version, active.version))
			return { ...report, message: offline ? 'No newer verified release is cached.' : 'No newer verified stable release is available.' };
		const summary = { ...report, version: release.version, url: release.url,
			downloadBytes: release.downloadBytes, installedBytes: release.installedBytes,
			notes: 'https://github.com/Pallob-Gain/SilicTS/releases/tag/v' + release.version };
		if (!yes) return { ...summary, dryRun: true, message: 'SilicTS ' + release.version + ' for Windows x64. ' +
			Math.ceil(release.downloadBytes / 1048576) + ' MiB download, ' +
			Math.ceil(release.installedBytes / 1048576) + ' MiB installed in ' + root + '.\n' + summary.notes };
		if (action === 'update' && !managed)
			throw new Error('Run the managed launcher to change the default or use silicts self install ' + release.version + ' --yes.');
		entry = await tools.install({ version: release.version, root, offline, signal, onProgress });
		if (action === 'install') return { ...summary, ...entry, message: 'Verified SilicTS ' + release.version + ' at ' + entry.exe };
	}
	signal?.throwIfAborted();
	const fallback = exact(active, selected) ? previous : active;
	const next = { active: selected, previous: fallback,
		repaired: isHere(selected) ? !same(entry.exe, manager) : state?.repaired ?? false };
	await writeSelection(root, file, next, state);
	return { ...report, ...next, exe: entry.exe, message: 'Terminal default: SilicTS ' + selected.version +
		'. Existing project locks are unchanged.' };
}
