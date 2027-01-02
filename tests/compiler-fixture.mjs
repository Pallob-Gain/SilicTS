// SilicTS isolated compiler fixture. MIT licensed.
import { cp } from 'node:fs/promises';
import { join } from 'node:path';
import { firmwareCores, nativePlatform } from '../hardware/cores.mjs';

// Keep static dependencies beside the private SDK, without copying the toolchain.
export async function copyCompilerFixture(root, directory) {
	const files = ['compiler', 'sdk', 'hardware', 'cores', 'native/include', 'tools/toolchain-paths.mjs', 'tools/native-snapshot.mjs'];
	for (const platform of new Set(firmwareCores.map(nativePlatform))) {
		files.push(join(platform.platformSources, 'platform.json'));
		if (platform.hal?.length) files.push(join(platform.platformSources, 'hal'));
		if (platform.storage) files.push(join(platform.platformSources, 'storage'));
	}
	for (const name of files) await cp(join(root, name), join(directory, name), { recursive: true });
}
