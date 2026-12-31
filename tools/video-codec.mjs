// SilicTS pinned JPEG decoder archive provisioning. Project license not selected.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { toolchainPaths } from './toolchain-paths.mjs';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
export const VIDEO_CODEC_VERSION='1.0.2';
export const VIDEO_CODEC_SHA256='7d80c5f055fc327b588c7b30e4c081f5be42c06e890f705d52657c65c9679f50';
export const VIDEO_CODEC_URL='https://components.espressif.com/api/downloads/?object_id=f346478b-a1a6-4eed-b903-b8658e031d87&object_type=component';
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const includes=['include'];
const files={
	"LICENSE": "0bf7f2018fffa1caff5ecbf10d79707b218eea4e26b8c705d744de4556552815",
	"include/esp_jpeg_dec.h": "136aa1cb155444fb460292b86c6e6ee1c6cc644681c647d268a56bec6aa67d47",
	"include/esp_jpeg_common.h": "c0852f3a5322af939c8f59fe7ba1ab231a143b6397def11847a7d955bfdb39c6",
	"lib/esp32s3/libesp_new_jpeg.a": "2d08f7ed9e0e265173e2a651bf889190db8cc172fa2dff6ef63ffa8c73d24cd8"
};
async function verify(directory){
	async function walk(at,relative=''){
		const found=[];
		for(const item of await fs.readdir(at,{withFileTypes:true})){
			const name=relative?relative+'/'+item.name:item.name;
			if(item.isSymbolicLink())throw new Error('Video codec cache must not contain symbolic links');
			if(item.isDirectory())found.push(...await walk(path.join(at,item.name),name));
			else if(item.isFile())found.push(name);else throw new Error('Invalid video codec cache entry');
		}
		return found;
	}
	const stat=await fs.lstat(directory);if(!stat.isDirectory()||stat.isSymbolicLink())throw new Error('Invalid video codec cache directory');
	const found=await walk(directory);
	if(found.length!==Object.keys(files).length||found.some(name=>!Object.hasOwn(files,name)))throw new Error('Video codec cache contains unexpected files');
	for(const [name,hash]of Object.entries(files))if(digest(await fs.readFile(path.join(directory,name)))!==hash)throw new Error(`Video codec cache content mismatch: ${name}`);
}
export async function prepareVideoCodec({setup=false,cacheDirectory=path.join(toolchainPaths({root}).vendorRoot,'video-codec'),python=process.env.UVM_PYTHON??'python',archive:providedArchive}={}){
	cacheDirectory=path.resolve(cacheDirectory);
	await fs.mkdir(cacheDirectory,{recursive:true});
	const directory=path.join(cacheDirectory,'esp_new_jpeg-'+VIDEO_CODEC_VERSION+'-'+VIDEO_CODEC_SHA256.slice(0,12));
	let exists=true;try{await fs.lstat(directory);}catch(error){if(error.code==='ENOENT')exists=false;else throw error;}
	if(!exists){
		const archive=path.join(cacheDirectory,'esp_new_jpeg-'+VIDEO_CODEC_VERSION+'.zip');
		let bytes;
		try{bytes=await fs.readFile(providedArchive??archive);}catch(error){if(error.code!=='ENOENT'||providedArchive)throw error;}
		if(bytes&&digest(bytes)!==VIDEO_CODEC_SHA256)throw new Error('Pinned video codec archive checksum mismatch');
		if(!bytes){
			if(!setup&&toolchainPaths({root}).managed)throw new Error('Missing pinned JPEG codec archive. Run firmware with --setup.');
			const response=await fetch(VIDEO_CODEC_URL,{signal:AbortSignal.timeout(60000)});
			if(!response.ok)throw new Error(`Video codec download failed: HTTP ${response.status}`);
			const parts=[];let size=0;
			for await(const chunk of response.body){size+=chunk.length;if(size>12*1024*1024)throw new Error('Video codec archive exceeds 12 MiB');parts.push(chunk);}
			bytes=Buffer.concat(parts);
			if(digest(bytes)!==VIDEO_CODEC_SHA256)throw new Error('Pinned video codec archive checksum mismatch');
			await fs.writeFile(archive,bytes,{flag:'wx'});
		}
		const temporary=path.join(cacheDirectory,'extract-'+randomUUID()),selected=path.join(cacheDirectory,'selected-'+randomUUID());
		await fs.mkdir(temporary);await fs.mkdir(selected);
		try{
			const input=providedArchive?path.resolve(providedArchive):archive;
			const result=spawnSync(python,[path.join(root,'native/tools/extract_zip.py'),input,temporary],{encoding:'utf8',windowsHide:true,timeout:30000});
			if(result.error||result.status!==0)throw new Error(`Video codec extraction failed: ${result.error?.message??result.stderr}`);
			for(const name of Object.keys(files)){
				const target=path.join(selected,name);await fs.mkdir(path.dirname(target),{recursive:true});
				await fs.copyFile(path.join(temporary,'esp_new_jpeg',name),target);
			}
			await verify(selected);await fs.rename(selected,directory);
		}finally{
			// Only unique direct children created by this invocation are removed.
			for(const item of[temporary,selected]){if(path.dirname(item)!==cacheDirectory)throw new Error('Invalid codec temporary directory');await fs.rm(item,{recursive:true,force:true});}
		}
	}
	await verify(directory);
	return {version:VIDEO_CODEC_VERSION,sha256:VIDEO_CODEC_SHA256,directory,
		library:path.join(directory,'lib/esp32s3/libesp_new_jpeg.a'),includeDirectories:includes.map(name=>path.join(directory,name)),
		headers:Object.keys(files).filter(name=>name.endsWith('.h')).map(name=>path.join(directory,name)),license:path.join(directory,'LICENSE')};
}
