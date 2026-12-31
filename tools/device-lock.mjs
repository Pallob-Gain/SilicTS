// SilicTS port ownership shared by installed and source tools. Project license not selected.
import { createHash } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { withHostLock } from './host-lock.mjs';
import { userDirectories } from './toolchain-paths.mjs';

export async function withDeviceLock({ python, port, waitSec = 0 }, action) {
	// Choosing another engine, checkout or SILICTS_HOME must not create
	// another owner for the same physical port on this user's machine.
	const { cache } = userDirectories({ LOCALAPPDATA: process.env.LOCALAPPDATA });
	const locks = join(cache, 'ports');
	const identity = /^COM[0-9]+$/i.test(port) ? port.toUpperCase() : await realpath(port);
	const path = join(locks, createHash('sha256').update(identity).digest('hex') + '.lock');
	await mkdir(locks, { recursive: true, mode: 0o700 });
	return withHostLock({ python, path, label: 'Serial port ' + port, waitSec }, action);
}
