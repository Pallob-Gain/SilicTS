// SilicTS source and managed toolchain locations. Project license not selected.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const checkout = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const ESP_VERSIONS = Object.freeze({
	idf: 'v5.5.1', idfCommit: 'fcae32885b0296b32044cb99ecbdc50d98dddb83',
	arduino: '3.3.0', arduinoCommit: 'dbaf6a3226317a7c5e452e7b8a15e54c86bc2b6a',
	rust: '1.97.0.0', clang: '20.1.1_20250829', gcc: '14.2.0_20241119',
});
export const ESP_ARCHIVES = Object.freeze({
	rust: '43eadbfd09c411d9a93768a2fa92063adc23f10f1b0fd28703e266ab40e98e74',
	clang: 'f40d7fa0efa399d129b675585355a7ef42a3492188d743e8e089b6038fcc0da1',
});
const hash = text => createHash('sha256').update(text).digest('hex');
export const toolchainId = hash(JSON.stringify([1, process.platform, process.arch, ESP_VERSIONS]));
const key = 's3-' + toolchainId.slice(0, 16);

export function userDirectories(env = process.env, platform = process.platform, user = homedir()) {
	if (env.SILICTS_HOME !== undefined && !isAbsolute(env.SILICTS_HOME)) throw new Error('SILICTS_HOME must be an absolute path');
	if (env.SILICTS_HOME || platform === 'win32') {
		const base = env.SILICTS_HOME ?? join(env.LOCALAPPDATA || join(user, 'AppData', 'Local'), 'SilicTS');
		if (!isAbsolute(base)) throw new Error('Invalid per-user SilicTS directory');
		return { data: join(base, 'data'), config: join(base, 'config'), cache: join(base, 'cache') };
	}
	if (platform === 'darwin') {
		const data = join(user, 'Library', 'Application Support', 'SilicTS');
		return { data, config: join(data, 'config'), cache: join(user, 'Library', 'Caches', 'SilicTS') };
	}
	const xdg = (name, fallback) => join(isAbsolute(env[name] ?? '') ? env[name] : join(user, fallback), 'silicts');
	return { data: xdg('XDG_DATA_HOME', '.local/share'), config: xdg('XDG_CONFIG_HOME', '.config'), cache: xdg('XDG_CACHE_HOME', '.cache') };
}

// Read-only. An explicit checkout always works, even if a selection file is damaged.
export function toolchainPaths({ root = checkout, environment = process.env, cacheDirectory } = {}) {
	const { data, config, cache } = userDirectories(environment);
	const legacy = resolve(root, '.cache');
	const selection = join(config, key + '.json');
	const mode = cacheDirectory !== undefined ? 'checkout' : environment.SILICTS_TOOLCHAIN;
	if (mode !== undefined && !['managed', 'checkout'].includes(mode)) throw new Error('SILICTS_TOOLCHAIN must be managed or checkout');
	let managed = mode === 'managed';
	if (mode === undefined) {
		if (existsSync(selection)) {
			const choice = JSON.parse(readFileSync(selection, 'utf8'));
			if (choice.id !== toolchainId || choice.mode !== 'managed') throw new Error('Invalid toolchain selection in ' + selection);
			managed = true;
		} else managed = !!environment.SILICTS_HOME || (process.platform === 'win32' && !existsSync(join(legacy, 'esp', 'esp-idf')) && !existsSync(join(legacy, 'vendor', 'lvgl', 'lvgl.h')));
	}
	const workspace = resolve(root);
	const workspaceId = hash(process.platform === 'win32' ? workspace.toLowerCase() : workspace).slice(0, 16);
	const local = resolve(cacheDirectory ?? join(legacy, 'esp'));
	const packages = managed ? join(data, 'packages', key) : local;
	const envRoot = managed ? join(data, 'environments', key) : local;
	const build = managed ? join(cache, 'build', key, workspaceId) : local;
	return {
		managed, key, selection, packages, envRoot, build,
		llvm: managed ? join(packages, 'llvm') : join(legacy, 'llvm', 'esp'),
		cargoHome: join(envRoot, 'cargo'), cargoTarget: join(build, 'target'), temp: join(build, 'tmp'),
		downloads: managed ? join(cache, 'downloads', key) : join(local, 'downloads'),
		pip: managed ? join(cache, 'pip', key) : join(local, 'pip'),
		vendorRoot: managed ? join(data, 'vendor', key) : legacy,
	};
}
