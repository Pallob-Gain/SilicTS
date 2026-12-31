#!/usr/bin/env node
// SilicTS host Cargo commands that include the LVGL renderer. Project license not selected.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { ensureLvgl } from './setup-lvgl.mjs';
import { toolchainPaths } from './toolchain-paths.mjs';

export function rendererEnvironment() {
	if (process.env.UVM_LVGL_SOURCE || !toolchainPaths().managed) return process.env;
	return { ...process.env, UVM_LVGL_SOURCE: ensureLvgl() };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const result = spawnSync('cargo', process.argv.slice(2), { env: rendererEnvironment(), stdio: 'inherit', windowsHide: true });
	if (result.error) throw result.error;
	process.exitCode = result.status ?? 1;
}
