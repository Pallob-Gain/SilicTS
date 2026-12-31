// SilicTS pinned native codec cache trust tests. Project license not selected.
import { toolchainPaths } from '../tools/toolchain-paths.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { prepareAudioCodec, AUDIO_CODEC_SHA256 } from '../tools/audio-codec.mjs';
const root=resolve('.'),archive=join(toolchainPaths().vendorRoot, 'audio-codec/esp_codec_dev-1.3.6.zip');
const fallback=join(root,'out/es3c28p-audio-research/esp_codec_dev-1.3.6.zip');
const input=existsSync(archive)?archive:fallback;
test('selected ES8311 sources are checksum-verified and cached builds require no network',{skip:!existsSync(input)?'Pinned codec archive is not cached':false,timeout:30000},async()=>{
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
