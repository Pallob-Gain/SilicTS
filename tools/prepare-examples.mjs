// Prepare only ignored editor metadata for the source workspace. Project license not selected.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listWorkspaceMembers, readProject } from '../compiler/numeric-config.mjs';
import { prepareEditor } from './starter.mjs';

const engineRoot = fileURLToPath(new URL('../', import.meta.url));
const workspace = readProject(engineRoot, { explicit: true });
const files = listWorkspaceMembers(workspace);
let count = 0;
for (const file of files) {
	const project = readProject(file);
	if (project.diagnostics.length) throw new Error('Invalid project ' + file + ' — ' + project.diagnostics[0].messageText);
	if (project.kind !== 'app') continue;
	// An installed preview already manages this project's paths. Leave them alone.
	if (fs.existsSync(path.join(project.root, 'silicts.lock.json'))) continue;
	await prepareEditor(project.root, { engineRoot, tasks: false, checkout: true, entries: project.entries });
	count++;
}
console.log('Prepared local SDK and schema paths for ' + count + ' SilicTS example projects.');
