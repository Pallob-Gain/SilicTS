// SilicTS project registry adapter. MIT, see LICENSE.
import { join } from 'node:path';
import catalog from './vscode-extension/catalog.cjs';
import { boardOrigin, loadBoard, loadChip } from '../hardware/board-packages.mjs';

export async function registryCommand(args, options) {
	const [action, kind, id, version] = args;
	if (action === 'search') return catalog.search(args.slice(1).join(' '));
	if (action === 'verify' && args.length === 1) return catalog.verify(options);
	if (action === 'restore' && args.length === 1) return catalog.restore(options);
	if (action === 'install' && id && args.length <= 4) {
		const matches = catalog.search('', kind).filter(p => p.id === id && (version === undefined || p.version === version));
		if (matches.length !== 1) throw new Error('Select one reviewed package and version with silicts registry search.');
		return [await catalog.install(matches[0], options)];
	}
	throw new Error('Use silicts registry search [query], install <kind> <id> [version], verify or restore.');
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
