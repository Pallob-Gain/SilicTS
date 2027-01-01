// SilicTS project registry adapter. MIT, see LICENSE.
import { join } from 'node:path';
import catalog from './vscode-extension/catalog.cjs';
import { boardOrigin, loadBoard, loadChip } from '../hardware/board-packages.mjs';

export async function registryCommand(args, options) {
	const [action, kind, id, version] = args;
	if (action === 'search') return catalog.search(args.slice(1).join(' '));
	if (action === 'verify' && args.length === 1) return catalog.verify(options);
	if (action === 'restore' && args.length === 1) return catalog.restore(options);
	if (action === 'list' && args.length === 1) return catalog.list(options);
	if (id && ['install', 'update'].includes(action) && args.length <= 4) {
		const releases = catalog.versions(kind, id);
		const selected = version ? releases.find(p => p.version === version)
			: action === 'update' || releases.length === 1 ? releases[0] : null;
		if (!selected) throw new Error('Select one reviewed package and version with silicts registry search.');
		return [await catalog[action](selected, options)];
	}
	if (id && ['repair', 'remove'].includes(action) && args.length === 3) {
		const pin = catalog.list(options).find(p => p.id === id && p.kind === kind);
		if (!pin) throw new Error('Not pinned in this project: ' + kind + '/' + id);
		return [await catalog[action](pin, options)];
	}
	throw new Error('Use silicts registry search [query], list, install|update <kind> <id> [version], repair|remove <kind> <id>, verify or restore.');
}

export function projectBoards(project) {
	const boards = Object.create(null);
	for (const p of catalog.verify({ project })) {
		if (p.kind === 'core') {
			const chip = loadChip(p.id, { project });
			if (boardOrigin(chip).file !== join(p.directory, 'chip.json'))
				throw new Error('Another chip definition shadows the pinned profile ' + p.id);
		}
		if (p.kind !== 'board') continue;
		const file = join(p.directory, 'board.json');
		boards[p.id] = { board: loadBoard(file, { project }), file };
	}
	return boards;
}
