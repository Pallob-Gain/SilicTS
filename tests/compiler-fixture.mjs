// SilicTS isolated compiler fixture. MIT licensed.
import { cp } from 'node:fs/promises';
import { join } from 'node:path';

// Keep static dependencies beside the private SDK, without copying the toolchain.
export async function copyCompilerFixture(root, directory) {
	for (const name of ['compiler', 'sdk', 'hardware', 'cores', 'tools/toolchain-paths.mjs', 'tools/native-snapshot.mjs'])
		await cp(join(root, name), join(directory, name), { recursive: true });
}
