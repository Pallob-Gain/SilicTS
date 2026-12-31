// SilicTS pinned ES8311 source provisioning. Project license not selected.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { toolchainPaths } from './toolchain-paths.mjs';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
export const AUDIO_CODEC_VERSION='1.3.6';
export const AUDIO_CODEC_SHA256='9e050b97ac875444488b915474bdf79a586e82b73607c6d2050a52a0620a0f0f';
export const AUDIO_CODEC_URL='https://components.espressif.com/api/downloads/?object_id=19dc4e14-2c10-4e6b-a349-ca74be9ec86e&object_type=component';
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const sources=['device/es8311/es8311.c','esp_codec_dev_vol.c','platform/esp_codec_dev_os.c'];
const includes=['include','interface','device/include','device/priv_include'];
// Checksums are from the exact registry archive above. No cache stamp alone is trusted.
const files={
	"device/es8311/es8311.c": "61ebdb8a3c7607d70ce4b4df599b182584d0e1854b6221ca39bfa0cdf194a293",
	"esp_codec_dev_vol.c": "3ec591e1757b331832c2b68c267bc18d0c6edc8b2a6933184c16935ca9ba102c",
	"platform/esp_codec_dev_os.c": "1c7cb297b0e589357b28b418908a4240a59078e7a67a935a3fc22f868ba7a9f0",
	"device/include/es8311_codec.h": "e10f30ab57a2bb6b46d257a7ccba9726b61e1f201182eec2c71731e837db3dca",
	"device/es8311/es8311_reg.h": "a65d5cdc26413ad4cba4250f64ad92e4ab9f37e9c8829a3eb17a57711cdb87ed",
	"device/priv_include/es_common.h": "bbc2d51cbb01d2a2e8d0430252a2fad40a0d1813c0b7bca9765ea2364bc3eb46",
	"include/esp_codec_dev_types.h": "182e02a3fe868bcfdf881d4e6b64c6d6f0fbfb75c55e7892960ef722994f4088",
	"include/esp_codec_dev_vol.h": "2ee723bc80dc9cc3478eeaf6920fbce2dc707dfef33d9b4deb2d9175d702c572",
	"interface/audio_codec_if.h": "3b2a798b8e9df3a19bc327a0b7f619bdc902aa99da16519a7f7b586aadb59443",
	"interface/audio_codec_ctrl_if.h": "b985f54597b01afd2633b3df843a47d718a722784ebb9bbe76ece9fb1de7c3d4",
	"interface/audio_codec_gpio_if.h": "a4e0ccb45810ccbd3c1d7719b0c9f8bb9cf19c31c3f1cff4a8c4910d292feda9",
	"LICENSE": "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30"
};
async function verify(directory){
	async function walk(at,relative=''){
		const found=[];
		for(const item of await fs.readdir(at,{withFileTypes:true})){
			const name=relative?relative+'/'+item.name:item.name;
			if(item.isSymbolicLink())throw new Error('Audio codec cache must not contain symbolic links');
			if(item.isDirectory())found.push(...await walk(path.join(at,item.name),name));
			else if(item.isFile())found.push(name);else throw new Error('Invalid audio codec cache entry');
		}
		return found;
	}
	const stat=await fs.lstat(directory);if(!stat.isDirectory()||stat.isSymbolicLink())throw new Error('Invalid audio codec cache directory');
	const found=await walk(directory);
	if(found.length!==Object.keys(files).length||found.some(name=>!Object.hasOwn(files,name)))throw new Error('Audio codec cache contains unexpected files');
	for(const [name,hash]of Object.entries(files))if(digest(await fs.readFile(path.join(directory,name)))!==hash)throw new Error(`Audio codec cache content mismatch: ${name}`);
}
export async function prepareAudioCodec({setup=false,cacheDirectory=path.join(toolchainPaths({root}).vendorRoot,'audio-codec'),python=process.env.UVM_PYTHON??'python',archive:providedArchive}={}){
	cacheDirectory=path.resolve(cacheDirectory);
	await fs.mkdir(cacheDirectory,{recursive:true});
	const directory=path.join(cacheDirectory,'esp_codec_dev-'+AUDIO_CODEC_VERSION+'-'+AUDIO_CODEC_SHA256.slice(0,12));
	let exists=true;try{await fs.lstat(directory);}catch(error){if(error.code==='ENOENT')exists=false;else throw error;}
	if(!exists){
		const archive=path.join(cacheDirectory,'esp_codec_dev-'+AUDIO_CODEC_VERSION+'.zip');
		let bytes;
		try{bytes=await fs.readFile(providedArchive??archive);}catch(error){if(error.code!=='ENOENT'||providedArchive)throw error;}
		if(bytes&&digest(bytes)!==AUDIO_CODEC_SHA256)throw new Error('Pinned audio codec archive checksum mismatch');
		if(!bytes){
			if(!setup&&toolchainPaths({root}).managed)throw new Error('Missing pinned audio codec archive. Run firmware with --setup.');
			const response=await fetch(AUDIO_CODEC_URL,{signal:AbortSignal.timeout(60000)});
			if(!response.ok)throw new Error(`Audio codec download failed: HTTP ${response.status}`);
			const parts=[];let size=0;
			for await(const chunk of response.body){size+=chunk.length;if(size>1024*1024)throw new Error('Audio codec archive exceeds 1 MiB');parts.push(chunk);}
			bytes=Buffer.concat(parts);
			if(digest(bytes)!==AUDIO_CODEC_SHA256)throw new Error('Pinned audio codec archive checksum mismatch');
			await fs.writeFile(archive,bytes,{flag:'wx'});
		}
		const temporary=path.join(cacheDirectory,'extract-'+randomUUID()),selected=path.join(cacheDirectory,'selected-'+randomUUID());
		await fs.mkdir(temporary);await fs.mkdir(selected);
		try{
			const input=providedArchive?path.resolve(providedArchive):archive;
			const result=spawnSync(python,[path.join(root,'native/tools/extract_zip.py'),input,temporary],{encoding:'utf8',windowsHide:true,timeout:30000});
			if(result.error||result.status!==0)throw new Error(`Audio codec extraction failed: ${result.error?.message??result.stderr}`);
			for(const name of Object.keys(files)){
				const target=path.join(selected,name);await fs.mkdir(path.dirname(target),{recursive:true});
				await fs.copyFile(path.join(temporary,'esp_codec_dev',name),target);
			}
			await verify(selected);await fs.rename(selected,directory);
		}finally{
			// Only unique direct children created by this invocation are removed.
			for(const item of[temporary,selected]){if(path.dirname(item)!==cacheDirectory)throw new Error('Invalid codec temporary directory');await fs.rm(item,{recursive:true,force:true});}
		}
	}
	await verify(directory);
	return {version:AUDIO_CODEC_VERSION,sha256:AUDIO_CODEC_SHA256,directory,
		sources:sources.map(name=>path.join(directory,name)),includeDirectories:includes.map(name=>path.join(directory,name)),
		headers:Object.keys(files).filter(name=>name.endsWith('.h')).map(name=>path.join(directory,name)),license:path.join(directory,'LICENSE')};
}
