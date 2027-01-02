// SilicTS selected audio wiring, policy and dependency conformance.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { compileSource } from '../compiler/index.mjs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { resolveTarget, validateHardwareConfig, createBoardPolicy } from '../hardware/catalog.mjs';
import { validateBoardPolicy, boardPolicyHash } from '../hardware/board-policy.mjs';
import { resolveDriver, driverSnapshot, validateDriverSnapshots } from '../hardware/drivers.mjs';
import { firmwareFeatures, firmwareComponents, validateFirmwareFeatures } from '../tools/firmware-features.mjs';
import { firmwareCxxPolicy } from '../tools/firmware-cxx.mjs';
import { firmwareAudioHeader } from '../tools/firmware-audio.mjs';
const target = 'ES3C28P';
const audio = extra => validateHardwareConfig({ target, hardwareRequirements:['audio'], ...extra });

test('ES3C28P canonical board and compatibility alias share verified physical wiring', () => {
	const board = resolveTarget(target), alias = resolveTarget('hosyond-esp32s3-2.8cap');
	assert.equal(board.id,'ES3C28P'); assert.equal(alias.id,'hosyond-esp32s3-2.8cap');
	assert.deepEqual(board.defaultAudio,alias.defaultAudio);
	assert.deepEqual({...board.defaultAudio.bus.pins},{mclk:4,bclk:5,ws:7,dataOut:8,dataIn:6});
	assert.deepEqual({...board.defaultAudio.speaker.amplifier},{enablePin:1,activeLevel:0});
	assert.equal(board.defaultAudio.control.address,0x18);
	assert.equal(board.defaultAudio.microphone.model,'LMA2718B381-OA7');
	const unused=validateHardwareConfig({target});
	assert.equal(unused.audio,undefined);
	assert.equal(createBoardPolicy(board,unused).version,3);
	assert.deepEqual(createBoardPolicy(board,unused).drivers,[]);
});

test('alias resolution preserves relative chip paths and rejects cycles', () => {
	const directory=fs.mkdtempSync(path.join(os.tmpdir(),'silicts-audio-alias-'));
	try {
		const board=structuredClone(resolveTarget(target));
		const chip=JSON.parse(fs.readFileSync(new URL('../hardware/chips/esp32s3.json',import.meta.url),'utf8'));
		board.chipDefinition='./chip.json';
		fs.mkdirSync(path.join(directory,'source'));fs.writeFileSync(path.join(directory,'source/chip.json'),JSON.stringify(chip));
		fs.mkdirSync(path.join(directory,'source/audio'));
		fs.writeFileSync(path.join(directory,'source/audio/driver.json'),JSON.stringify({format:'silicts-driver-v1',kind:'audio',id:'my-codec',version:'1.0.0',transport:'i2s',address:24,maxFrequencyHz:400000,platforms:{}}));
		board.defaultAudio.driver='./audio/driver.json';
		fs.writeFileSync(path.join(directory,'source/board.json'),JSON.stringify(board));
		const alias=path.join(directory,'alias.json');
		fs.writeFileSync(alias,JSON.stringify({format:'silicts-board-alias-v1',id:'my-alias',target:'./source/board.json'}));
		assert.equal(resolveTarget(alias).id,'my-alias');
		assert.equal(validateHardwareConfig({target:alias,hardwareRequirements:['audio']}).audio.driver,'my-codec');
		fs.writeFileSync(alias,JSON.stringify({format:'silicts-board-alias-v1',id:'my-alias',target:'./alias.json'}));
		assert.throws(()=>resolveTarget(alias),/cycl|circular/i);
	} finally { fs.rmSync(directory,{recursive:true,force:true}); }
});

test('audio reserves I2S GPIOs and shares the existing touch I2C bus', () => {
	const shared=audio({display:{rotation:undefined},touch:{}});
	assert.equal(shared.audio.control.port,shared.buses[shared.touch.connection.bus].port);
	assert.equal(shared.audio.control.sda,shared.buses[shared.touch.connection.bus].pins.sda);
	assert.equal(audio({buses:[{kind:'i2c',port:0,pins:{sda:16,scl:15},frequencyHz:100000}]}).audio.control.frequencyHz,400000);
	assert.throws(()=>audio({gpios:[{pin:7,direction:'output'}]}),/conflict/);
	assert.throws(()=>audio({buses:[{kind:'i2c',port:0,pins:{sda:2,scl:3},frequencyHz:400000}]}),/same pins/);
	const board=structuredClone(resolveTarget(target));board.defaultAudio.control.address=0x38;
	assert.throws(()=>audio({target:board,display:{rotation:undefined},touch:{}}),/codec connection|conflict/);
	const noClock=structuredClone(resolveTarget(target));delete noClock.defaultAudio.bus.pins.mclk;
	assert.throws(()=>audio({target:noClock}),/requires mclk/);
	const stereo=structuredClone(resolveTarget(target));stereo.defaultAudio.speaker.channels=2;
	assert.throws(()=>audio({target:stereo}),/speaker channels|compiled audio configuration/);
	const unusedPin=structuredClone(resolveTarget(target));delete unusedPin.defaultAudio.microphone;
	assert.throws(()=>audio({target:unusedPin}),/data pins must match/);
	const noAudio=structuredClone(board);delete noAudio.defaultAudio;
	assert.throws(()=>audio({target:noAudio}),/no defaultAudio/);
});

test('audio driver manifests and frozen policies enforce the I2C control frequency limit', () => {
	const directory=fs.mkdtempSync(path.join(os.tmpdir(),'silicts-audio-frequency-'));
	const manifestFile=path.join(directory,'driver.json');
	const manifest={format:'silicts-driver-v1',kind:'audio',id:'frequency-test',version:'1.0.0',transport:'i2s',address:24,platforms:{}};
	const basePolicy=createBoardPolicy(resolveTarget(target),audio());
	const policyAt=frequency=>{
		const policy=structuredClone(basePolicy);
		policy.drivers.find(driver=>driver.kind==='audio').maxFrequencyHz=frequency;
		policy.sha256=boardPolicyHash(policy);
		return policy;
	};
	try {
		for(const frequency of [0,1000001,2000000]) {
			fs.writeFileSync(manifestFile,JSON.stringify({...manifest,maxFrequencyHz:frequency}));
			assert.throws(()=>resolveDriver('audio',manifestFile),/maximum frequency/);
			assert.throws(()=>validateBoardPolicy(policyAt(frequency)),/driver policy/);
		}
		for(const frequency of [1,1000000]) {
			fs.writeFileSync(manifestFile,JSON.stringify({...manifest,maxFrequencyHz:frequency}));
			assert.equal(resolveDriver('audio',manifestFile).maxFrequencyHz,frequency);
			assert.equal(validateBoardPolicy(policyAt(frequency)).drivers.find(driver=>driver.kind==='audio').maxFrequencyHz,frequency);
		}
	} finally { fs.rmSync(manifestFile,{force:true});fs.rmdirSync(directory); }
});

test('audio memory policy survives source-independent validation and pins exact selected driver', () => {
	const hardware=audio();hardware.boardPolicy=createBoardPolicy(resolveTarget(target),hardware);
	assert.equal(hardware.boardPolicy.version,3);
	assert.deepEqual(hardware.boardPolicy.i2sPorts,[0,1]);
	assert.deepEqual(validateHardwareConfig(hardware),hardware);
	const driver=resolveDriver('audio','es8311');
	const snapshot=driverSnapshot(driver);
	assert.equal(validateDriverSnapshots([snapshot],hardware.boardPolicy.drivers)[0].id,'es8311');
	assert.equal(snapshot.manifest.vendor, undefined);
	assert.ok(snapshot.files.some(([name]) => name === 'es8311.c'));
	const hal = snapshot.files.find(([name]) => name.endsWith('/hal/i2s/silicts_codec.h'));
	assert.ok(hal, 'the selected I2S HAL must be frozen with the driver');
	hal[1] = '0'.repeat(64);
	assert.throws(()=>validateDriverSnapshots([snapshot],hardware.boardPolicy.drivers),/fingerprints changed/);
	const forged=structuredClone(hardware.boardPolicy);forged.version=1;forged.sha256=boardPolicyHash(forged);
	assert.throws(()=>validateBoardPolicy(forged),/driver policy|PSRAM requires/);
});

test('audio native dependencies are selected independently from GUI and network', () => {
	const application=audio();application.boardPolicy=createBoardPolicy(resolveTarget(target),application);
	const description={application,nativeImports:[{name:'silicts.audio.open',version:1}]};
	const features=firmwareFeatures(description);
	assert.equal(features.audio,true);assert.equal(features.gui,false);assert.equal(features.network,false);
	assert.equal(features.audioDriver,'es8311');
	assert.deepEqual(validateFirmwareFeatures(features,description),features);
	const component=firmwareComponents(features,{policies:application.boardPolicy.drivers});
	assert.ok(component.sources.includes('uvm_audio.c'));
	assert.ok(!component.defines.includes('UVM_AUDIO_STREAM=1'));
	const stream=firmwareComponents(features,{policies:application.boardPolicy.drivers,nativeImports:[{name:'silicts.audio.stream.open',version:1}]});
	assert.ok(stream.defines.includes('UVM_AUDIO_STREAM=1'));
	assert.deepEqual(stream.requires,component.requires);
	assert.ok(component.sources.includes(path.resolve('hardware/drivers/audio/es8311/es8311.c')));
	assert.ok(component.requires.includes('esp_driver_i2s'));
	assert.ok(!component.requires.includes('esp_wifi'));
	const plain=firmwareFeatures({application:validateHardwareConfig({target}),nativeImports:[]});
	const noAudio=firmwareComponents(plain);
	assert.ok(!noAudio.sources.some(file=>file.includes('audio')));
	assert.ok(!noAudio.requires.includes('esp_driver_i2s'));
	const {audio:discardAudio,audioDriver:discardDriver,...oldFeatures}=plain;
	assert.throws(()=>validateFirmwareFeatures(oldFeatures,{application:validateHardwareConfig({target}),nativeImports:[]}),/disagree/);
	const driver=resolveDriver('audio','es8311');
	assert.deepEqual(firmwareCxxPolicy({driverPackages:[{driver,native:driver.platforms.esp32s3}]}),{version:1,exceptions:false,rtti:false});
	const header=firmwareAudioHeader(application.audio,{driver,native:driver.platforms.esp32s3});
	assert.match(header,/const uvm_audio_driver \*uvm_audio_es8311_driver\(void\);/);
	assert.match(header,/UVM_AUDIO_SELECTED_DRIVER uvm_audio_es8311_driver/);
	assert.doesNotMatch(header,/uvm_audio_es8311\.h|esp_codec_dev/);
	assert.match(header,/data_out = 8/);assert.match(header,/data_in = 6/);assert.match(header,/amplifier_active_low = true/);
});


test('UVM40 GUI audio retains fonts and all three selected native drivers', () => {
	const root=fileURLToPath(new URL('../',import.meta.url));
	const output=fs.mkdtempSync(path.join(root,'out','audio-gui-test-'));
	try {
		const input=path.join(output,'app.uvm');
		const source=`import {createDisplay} from '@silicts/display';
			import {createTouch} from '@silicts/touch';
			import {render, View, Text} from '@silicts/ui';
			import {open} from '@silicts/audio';
			const touch=createTouch();const display=createDisplay({touch});
			function App(){return <View><Text>Audio and touch</Text></View>;}
			render(App,{display});const audio=await open();await audio.close();`;
		const binary=compileSource(source,{fileName:path.join(output,'main.tsx'),target});
		assert.equal(binary.subarray(0,4).toString(),'UVMe');fs.writeFileSync(input,binary);
		const executable=path.join(process.env.CARGO_TARGET_DIR?path.resolve(root,process.env.CARGO_TARGET_DIR):path.join(root,'target'),'debug',process.platform==='win32'?'uvm-aot.exe':'uvm-aot');
		const result=spawnSync(executable,[input,'--describe'],{encoding:'utf8',windowsHide:true});
		assert.equal(result.status,0,result.stderr);
		const description=JSON.parse(result.stdout);
		assert.ok(description.fonts.length>0);
		assert.deepEqual(description.application.boardPolicy.drivers.map(driver=>driver.kind),['display','touch','audio']);
		assert.equal(description.application.audio.control.port,description.application.buses[description.application.touch.connection.bus].port);
	} finally { fs.rmSync(output,{recursive:true,force:true}); }
});
