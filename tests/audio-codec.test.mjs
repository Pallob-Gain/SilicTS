// SilicTS portable codec packaging and reference cache checks. MIT licensed.
import { toolchainPaths } from '../tools/toolchain-paths.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { stageDriverNotices } from '../tools/firmware.mjs';
import { firmwareDriverPackages } from '../tools/firmware-features.mjs';
import { platformBundleFiles } from '../tools/managed-core.mjs';
import { dirname, join, resolve } from 'node:path';
import { prepareAudioCodec, AUDIO_CODEC_SHA256 } from '../tools/audio-codec.mjs';
const root=resolve('.'),archive=join(toolchainPaths().vendorRoot, 'audio-codec/esp_codec_dev-1.3.6.zip');
const fallback=join(root,'out/es3c28p-audio-research/esp_codec_dev-1.3.6.zip');
const input=existsSync(archive)?archive:fallback;

test('portable ES8311 ships with the core and supplies notices only when selected', async t => {
	const destination = mkdtempSync(join(tmpdir(), 'silicts-driver-licenses-'));
	t.after(() => rmSync(destination, { recursive: true, force: true }));
	const selection = audio => firmwareDriverPackages({ audio, audioDriver: 'es8311' }, { chip: 'esp32s3' });
	await stageDriverNotices(destination, selection(false));
	assert.deepEqual(await readdir(destination), []);
	const selected = selection(true);
	assert.equal(selected[0].driver.vendor, undefined);
	assert.deepEqual(selected[0].native.sources, ['es8311.c']);
	assert.deepEqual(selected[0].native.headers, []);
	assert.ok(selected[0].driver.halDefines.includes('SILICTS_DETAIL_DRIVER_HEADER="i2s/silicts_codec.h"'));
	const files = platformBundleFiles();
	assert.ok(files.has('platforms/esp-idf/hal/i2s/silicts_codec.h'));
	assert.ok(![...files.keys()].some(name => name.startsWith('platforms/esp-idf/drivers/audio/es8311/')));
	for (const name of ['es8311.c', 'es8311.h', 'LICENSE', 'NOTICE.md'])
		assert.match(files.get('hardware/drivers/audio/es8311/' + name), /^[a-f0-9]{64}$/);
	await stageDriverNotices(destination, selected);
	assert.deepEqual(await readdir(destination), ['audio-es8311']);
	for (const name of ['LICENSE', 'NOTICE.md'])
		assert.deepEqual(await readFile(join(destination, 'audio-es8311', name)),
			await readFile(join(selected[0].driver.baseDirectory, name)));
});

test('the upstream ES8311 test reference is checksum-verified and can run offline',{skip:!existsSync(input)?'Pinned codec archive is not cached':false,timeout:30000},async()=>{
	const out=join(root,'out');mkdirSync(out,{recursive:true});const cache=mkdtempSync(join(out,'audio-codec-test-'));
	const fetch=globalThis.fetch;
	try{
		globalThis.fetch=()=>{throw new Error('Unexpected network request');};
		const first=await prepareAudioCodec({cacheDirectory:cache,archive:input});
		assert.equal(first.sha256,AUDIO_CODEC_SHA256);assert.equal(first.sources.length,3);
		assert.match(await readFile(first.license,'utf8'),/Apache License/);
		const second=await prepareAudioCodec({cacheDirectory:cache});assert.deepEqual(second,first);
		await writeFile(first.sources[0],'modified codec source');
		await assert.rejects(prepareAudioCodec({cacheDirectory:cache}),/cache content mismatch/);
	}finally{globalThis.fetch=fetch;assert.equal(dirname(cache),out);rmSync(cache,{recursive:true,force:true});}
});
