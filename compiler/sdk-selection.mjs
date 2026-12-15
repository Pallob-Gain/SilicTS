// SilicTS internal SDK selection during the numeric migration. Project license not selected.
import path from 'node:path';
import { sdkDirectory } from './builtins.mjs';
import { SDK_MODULES, NATIVE_BINDINGS, RESOURCE_BINDINGS, STATIC_METHOD_BINDINGS,
	STATIC_CALLBACK_BINDINGS, CALLBACK_CONTRACTS } from '../sdk/catalog.mjs';

// path.relative returns an absolute path between Windows drives. Neither
// those paths nor files in a parent directory belong to this SDK.
export function inSdkDirectory(root, file) {
	const relative = path.relative(root, file);
	return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

// Only TypeScript sources come from the generated copy. Never execute a
// replacement binding catalog. Rebase nested descriptors with their owners.
export function selectSdk(numerics, directory) {
	if (numerics !== undefined && numerics !== 'machine') throw new Error('Unsupported internal numeric mode');
	if (directory !== undefined && numerics !== 'machine') throw new Error('A generated SDK requires machine numerics');
	const root = path.resolve(directory ?? sdkDirectory);
	const generated = root !== path.resolve(sdkDirectory);
	const source = file => inSdkDirectory(sdkDirectory, file) ? path.join(root, path.relative(sdkDirectory, file)) : file;
	const bindings = list => !generated ? list : list.map(item => ({
		...item, source: source(item.source),
		...(item.handles && { handles: bindings(item.handles) }),
		...(item.methods && { methods: bindings(item.methods) }),
	}));
	return {
		root, generated, source, numerics,
		sourceModules: !generated ? SDK_MODULES : Object.fromEntries(Object.entries(SDK_MODULES).map(([key, file]) => [key, source(file)])),
		natives: bindings(NATIVE_BINDINGS), resources: bindings(RESOURCE_BINDINGS),
		methods: bindings(STATIC_METHOD_BINDINGS), callbacks: bindings(STATIC_CALLBACK_BINDINGS),
		contracts: bindings(CALLBACK_CONTRACTS),
	};
}
