// SilicTS active Cargo native-link metadata regressions. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cargoNativeLinkArgs, cargoNativeLinkPaths } from '../tools/aot.mjs';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const messages=(paths)=>JSON.stringify({reason:'build-script-executed',linked_paths:paths})+'\n';

test('Cargo native paths come only from active build-script messages and preserve unique order',()=>{
	const output=messages(['native=C:/active/lib','native=C:/shared/lib'])
		+JSON.stringify({reason:'compiler-artifact',linked_paths:['native=C:/inactive/lib']})+'\n'
		+messages(['native=C:/shared/lib','framework=/active/frameworks'])
		+JSON.stringify({reason:'build-finished',success:true})+'\n';
	assert.deepEqual(cargoNativeLinkPaths(output),['native=C:/active/lib','native=C:/shared/lib','framework=/active/frameworks']);
});

test('AOT reuses valid metadata and refreshes missing, stale or unreadable cache from the active graph',async()=>{
	await mkdir(join(root,'out'),{recursive:true});
	const directory=await mkdtemp(join(root,'out','aot-link-cache-'));
	const release=join(directory,'release'), library=join(release,'libuvm_runtime.rlib');
	const cache=join(release,'uvm-aot-native-search.json');
	await mkdir(release); await writeFile(library,'runtime-v1');
	let builds=0, activePath='native=/active/first';
	const build=async()=>{builds++;return messages([activePath]);};
	try {
		assert.deepEqual(await cargoNativeLinkArgs(directory,{build}),['-L',activePath]);
		assert.equal(builds,1,'Missing cache must fetch the active graph');
		assert.deepEqual(await cargoNativeLinkArgs(directory,{build}),['-L',activePath]);
		assert.equal(builds,1,'Fresh cache must avoid a rebuild');
		await writeFile(library,'runtime-v2-with-different-size'); activePath='native=/active/rebuilt';
		assert.deepEqual(await cargoNativeLinkArgs(directory,{build}),['-L',activePath]);
		assert.equal(builds,2,'Runtime replacement must invalidate the old graph');
		await writeFile(cache,'{partial cache'); activePath='native=/active/recovered';
		assert.deepEqual(await cargoNativeLinkArgs(directory,{build}),['-L',activePath]);
		assert.equal(builds,3,'Unreadable cache must be regenerated');
		await rm(library);
		const recreate=async()=>{builds++;await writeFile(library,'rebuilt-runtime');return messages([activePath]);};
		assert.deepEqual(await cargoNativeLinkArgs(directory,{build:recreate}),['-L',activePath]);
		assert.equal(builds,4,'Missing runtime must be rebuilt before linking');
	} finally {
		assert.equal(dirname(resolve(directory)),join(root,'out'));
		await rm(directory,{recursive:true,force:true});
	}
});
