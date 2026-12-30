// SilicTS trusted filesystem catalog. Project license not selected.
import { fileURLToPath } from 'node:url';
const source = name => fileURLToPath(new URL(name, import.meta.url));
const native = source('./native.d.ts');
const handles = [{ source: source('./types.ts'), type: 'NativeFileHandle', kind: 'filesystemHandle' }];
export const SDK_MODULES = Object.freeze({
	'@uvm/fs': source('./index.ts'), '@uvm/fs/promises': source('./index.ts'),
});
const definitions = [
	['fsMount', 'mount', ['string'], 'void'],
	['fsUnmount', 'unmount', ['string'], 'void'],
	['fsFormat', 'format', ['string'], 'void'],
	['fsOpen', 'open', ['string', 'string'], 'filesystemHandle'],
	['fsRead', 'read', ['filesystemHandle', 'number', 'number'], 'buffer'],
	['fsWrite', 'write', ['filesystemHandle', 'buffer', 'number'], 'number'],
	['fsSync', 'sync', ['filesystemHandle'], 'void'],
	['fsClose', 'close', ['filesystemHandle'], 'void'],
	['fsStat', 'stat', ['string'], 'value'],
	['fsReaddir', 'readdir', ['string'], 'value'],
	['fsMkdir', 'mkdir', ['string'], 'void'],
	['fsUnlink', 'unlink', ['string'], 'void'],
	['fsRmdir', 'rmdir', ['string'], 'void'],
	['fsRename', 'rename', ['string', 'string'], 'void'],
	['fsOpendir', 'opendir', ['string'], 'filesystemHandle'],
	['fsDirRead', 'dirread', ['filesystemHandle', 'number'], 'value'],
	['fsClosedir', 'closedir', ['filesystemHandle'], 'void'],
];
export const NATIVE_BINDINGS = Object.freeze(definitions.map(([name, id, parameters, result]) => ({
	source: native, export: name, id: 'silicts.fs.' + id, version: result === 'value' ? 2 : 1,
	parameters, result, asynchronous: true, effect: 'filesystem', handles, hardware: ['drives'],
})));
