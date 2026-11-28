// uVM firmware boundary tests without an ESP toolchain. No license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, rm, symlink, unlink, truncate } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareFirmwareDirectory, assertFirmwareOutputPath, readFirmwarePackage, validateFirmwareHardware, MAX_FIRMWARE_PACKAGE_BYTES } from '../tools/firmware-validation.mjs';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const application=()=>({target:'uvm-esp32s3-reference',chip:'esp32s3',revision:'1',buses:[],gpios:[],display:null});
const display=()=>({...application(),buses:[{kind:'spi',port:2,pins:{sck:12,mosi:11,miso:null},frequencyHz:0}],display:{driver:'st7789',width:320,height:240,connection:{kind:'spi',bus:0,cs:10,dc:9,reset:8,frequencyHz:20000000,mode:0}}});

test('firmware validates complete native pin ownership and display configuration',()=>{
	assert.doesNotThrow(()=>validateFirmwareHardware({application:application()},{claimedPins:[8,9,10,11,12],exclusiveDisplay:true}));
	assert.doesNotThrow(()=>validateFirmwareHardware({application:display()},{claimedPins:[7]}));
	for(const pin of [8,9,10,11,12])assert.throws(()=>validateFirmwareHardware({application:display()},{claimedPins:[pin]}),/conflicts/);
	assert.throws(()=>validateFirmwareHardware({application:display()},{exclusiveDisplay:true}),/owns the display/);
	assert.throws(()=>validateFirmwareHardware({application:application()},{claimedPins:[7,7]}),/duplicate/);
	assert.throws(()=>validateFirmwareHardware({application:display()},{claimedControllers:[{kind:'spi',port:2}]}),/controller.*conflicts/);
	assert.throws(()=>validateFirmwareHardware({application:application()},{claimedControllers:[{kind:'spi',port:2},{kind:'spi',port:2}]}),/controller.*conflicts/);
	assert.throws(()=>validateFirmwareHardware({application:application()},{claimedControllers:[{kind:'spi',port:0}]}),/controller.*unavailable/);
	for(const pin of [0,19,20,35,49,-1,1.5])assert.throws(()=>validateFirmwareHardware({application:application()},{claimedPins:[pin]}),/unavailable or reserved/);
	const oversized=display();oversized.display.width=321;assert.throws(()=>validateFirmwareHardware({application:oversized}),/ST7789/);
	const fast=display();fast.display.connection.frequencyHz=80000000;assert.throws(()=>validateFirmwareHardware({application:fast}),/40 MHz/);
	assert.throws(()=>validateFirmwareHardware({application:{...application(),target:'desktop'}}),/Rebuild/);
	assert.throws(()=>validateFirmwareHardware({application:{...application(),revision:'2'}}),/revision/);
});

test('firmware owns output directories and reads bounded immutable package snapshots',async t=>{
	await mkdir(join(root,'out'),{recursive:true});const directory=await mkdtemp(join(root,'out','firmware-validation-'));
	try{
		const build=join(directory,'build');assert.equal(await prepareFirmwareDirectory(build),build);
		assert.equal(await prepareFirmwareDirectory(build),build);
		assert.equal(await assertFirmwareOutputPath(build,join(build,'new.bin')),join(build,'new.bin'));
		await assert.rejects(assertFirmwareOutputPath(build,join(directory,'escaped.bin')),/escapes/);
		const input=join(directory,'input.uvm'),bytes=Buffer.from('UVM9fixture');await writeFile(input,bytes);
		const snapshot=await readFirmwarePackage(input);await writeFile(input,'changed');assert.deepEqual(snapshot,bytes);
		await truncate(input,MAX_FIRMWARE_PACKAGE_BYTES+1);await assert.rejects(readFirmwarePackage(input),/exceeds 8 MiB/);
		await assert.rejects(readFirmwarePackage(build),/regular file/);
		const unrelated=join(directory,'unrelated');await mkdir(unrelated);await writeFile(join(unrelated,'keep.txt'),'keep');
		await assert.rejects(prepareFirmwareDirectory(unrelated),/not empty or owned/);assert.equal(await readFile(join(unrelated,'keep.txt'),'utf8'),'keep');
		await writeFile(join(build,'.uvm-firmware'),'wrong');await assert.rejects(prepareFirmwareDirectory(build),/ownership marker/);
		const linked=join(directory,'linked');await symlink(unrelated,linked,process.platform==='win32'?'junction':'dir');
		await assert.rejects(prepareFirmwareDirectory(join(linked,'child')),/real directories/);await unlink(linked);
		const linkedChild=join(build,'linked-child');await writeFile(join(build,'.uvm-firmware'),'uvm-firmware-v1\n');await symlink(unrelated,linkedChild,process.platform==='win32'?'junction':'dir');
		await assert.rejects(prepareFirmwareDirectory(build),/links or special/);await assert.rejects(assertFirmwareOutputPath(build,join(linkedChild,'file.bin')),/real directories/);await unlink(linkedChild);
		await t.test('input and marker symbolic links are rejected',async t=>{
			const fileLink=join(directory,'linked.uvm');
			try{await symlink(input,fileLink,'file');}catch(error){if(['EPERM','EACCES'].includes(error.code)){t.skip('Creating file symlinks needs OS permission');return;}throw error;}
			await assert.rejects(readFirmwarePackage(fileLink),/not a link/);await unlink(fileLink);
			const owned=join(directory,'linked-marker');await mkdir(owned);await symlink(input,join(owned,'.uvm-firmware'),'file');
			await assert.rejects(prepareFirmwareDirectory(owned),/ownership marker/);await unlink(join(owned,'.uvm-firmware'));
		});
	}finally{assert.equal(dirname(directory),join(root,'out'));await rm(directory,{recursive:true,force:true});}
});
