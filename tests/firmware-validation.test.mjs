// uVM firmware boundary tests without an ESP toolchain. No license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, rm, symlink, unlink, truncate } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareFirmwareDirectory, assertFirmwareOutputPath, readFirmwarePackage, validateFirmwareHardware, MAX_FIRMWARE_PACKAGE_BYTES } from '../tools/firmware-validation.mjs';
import { firmwareRustEnvironment, packFirmwareAssets } from '../tools/firmware.mjs';
import { mergeFirmwareSdkconfig } from '../tools/firmware-config.mjs';
import { FIRMWARE_PATH_PREFIXES, firmwarePathPrefixes, firmwarePathPrefixRecord, firmwareMacroPrefixCmake, validateFirmwarePathPrefixes, localPathPrefixes, mapFirmwarePaths } from '../tools/firmware-paths.mjs';
import { crc32 } from '../compiler/bytecode.mjs';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const application=()=>({target:'uvm-esp32s3-reference',chip:'esp32s3',revision:'1',buses:[],gpios:[],display:null});
const display=()=>({...application(),buses:[{kind:'spi',port:2,pins:{sck:12,mosi:11,miso:null},frequencyHz:0}],display:{driver:'st7789',width:320,height:240,connection:{kind:'spi',bus:0,cs:10,dc:9,reset:8,frequencyHz:20000000,mode:0}}});

test('firmware Rust and build-std disable PSRAM-unsafe hardware atomics after inherited flags',()=>{
	const safe='-Ctarget-feature=-s32c1i';
	assert.deepEqual(firmwareRustEnvironment({}),{RUSTFLAGS:safe});
	const input={RUSTFLAGS:'-Copt-level=s -Ctarget-feature=+s32c1i',PATH:'preserved'};
	assert.deepEqual(firmwareRustEnvironment(input,{threading:true}),{
		...input,RUSTFLAGS:input.RUSTFLAGS+' '+safe+' -Zemit-stack-sizes',
	});
	assert.equal(input.RUSTFLAGS,'-Copt-level=s -Ctarget-feature=+s32c1i');
	const encoded={CARGO_ENCODED_RUSTFLAGS:'--cfg\x1fprobe="with space"\x1f-Ctarget-feature=+s32c1i',RUSTFLAGS:'ignored by Cargo'};
	assert.deepEqual(firmwareRustEnvironment(encoded),{
		...encoded,CARGO_ENCODED_RUSTFLAGS:encoded.CARGO_ENCODED_RUSTFLAGS+'\x1f'+safe,
	});
	assert.deepEqual(firmwareRustEnvironment({CARGO_ENCODED_RUSTFLAGS:'',RUSTFLAGS:'also ignored'},{threading:true}),{
		CARGO_ENCODED_RUSTFLAGS:safe+'\x1f-Zemit-stack-sizes',RUSTFLAGS:'also ignored',
	});
});

test('firmware build paths become virtual roots in Rust and C strings and are rejected in the image',()=>{
	const cargoHome=join(root,'.cache','esp','cargo'),sysroot=join(root,'.cache','esp','rust','esp');
	const prefixes=firmwarePathPrefixes({cargoHome,sysroot});
	// General first: rustc and GCC apply the last matching map.
	assert.deepEqual(prefixes.map(({virtual,kind,path})=>[virtual,kind,path]),[
		['silicts','repository',root],['cargo-home','cargo-home',cargoHome],
		['cargo','cargo-registry',join(cargoHome,'registry','src')],['rust','rust-src',join(sysroot,'lib','rustlib','src','rust')],
	]);
	assert.deepEqual(firmwarePathPrefixRecord(prefixes),{version:1,prefixes:FIRMWARE_PATH_PREFIXES.map(([virtual,kind])=>({virtual,kind}))});
	assert.doesNotMatch(JSON.stringify(firmwarePathPrefixRecord(prefixes)),/[\\/]/);
	assert.equal(firmwareMacroPrefixCmake(prefixes),`idf_build_set_property(COMPILE_OPTIONS "-ffile-prefix-map=${root.replaceAll('\\','/')}=silicts" APPEND)\n`);
	const managed=firmwareMacroPrefixCmake(prefixes,{managed:true,vendorRoot:'shared vendor',packages:'shared packages'});
	assert.ok(managed.includes('shared vendor=silicts/.cache"'));
	assert.ok(managed.includes('shared packages/arduino-esp32=silicts/.cache/esp/arduino-esp32"'));
	// Space-containing paths need the encoded variable; RUSTFLAGS moves into it.
	const env=firmwareRustEnvironment({RUSTFLAGS:'-Copt-level=s  -Cdebuginfo=0',PATH:'kept'},{pathPrefixes:prefixes});
	assert.equal(env.RUSTFLAGS,undefined);
	assert.equal(env.PATH,'kept');
	assert.deepEqual(env.CARGO_ENCODED_RUSTFLAGS.split('\x1f'),['-Copt-level=s','-Cdebuginfo=0','-Ctarget-feature=-s32c1i',
		...prefixes.map(({path,virtual})=>`--remap-path-prefix=${path}=${virtual}`),'--remap-path-scope=macro']);
	assert.deepEqual(firmwareRustEnvironment({CARGO_ENCODED_RUSTFLAGS:'--cfg\x1fx'},{pathPrefixes:prefixes.slice(0,1)}).CARGO_ENCODED_RUSTFLAGS.split('\x1f'),
		['--cfg','x','-Ctarget-feature=-s32c1i',`--remap-path-prefix=${root}=silicts`,'--remap-path-scope=macro']);
	// The image: any spelling of an absolute prefix is rejected; the remapped
	// runtime location is the positive control.
	const record=firmwarePathPrefixRecord(prefixes),absolute=[root,cargoHome,sysroot];
	const image=text=>Buffer.from(`\xe9header\0${text}\0`,'latin1');
	const remapped='silicts\\runtime\\src\\lib.rs\0rust\\library\\core\\src\\fmt.rs';
	assert.deepEqual(validateFirmwarePathPrefixes(record,image(remapped),absolute),record);
	for(const leaked of [join(root,'runtime','src','lib.rs'),root.replaceAll('\\','/')+'/platforms/esp-idf/main/uvm_owner.c','/'+root.replaceAll('\\','/').toUpperCase()+'/x.c',join(cargoHome,'registry','src','x.rs')])
		assert.throws(()=>validateFirmwarePathPrefixes(record,image(remapped+'\0'+leaked),absolute),/absolute build path/,leaked);
	assert.throws(()=>validateFirmwarePathPrefixes(record,image('rust/library/core/src/fmt.rs'),absolute),/no remapped runtime/);
	assert.throws(()=>validateFirmwarePathPrefixes({version:1,prefixes:[]},image(remapped),absolute),/path prefix record/);
	// The debugger maps each virtual root back, most specific name first.
	const local=localPathPrefixes(record,{cargoHome,sysroot});
	const platformCmake=firmwareMacroPrefixCmake(prefixes,undefined,{platform:'esp-idf'});
	assert.ok(platformCmake.includes('/platforms/esp-idf/main=silicts/platforms/esp32s3/main'));
	assert.equal(mapFirmwarePaths('silicts/platforms/esp32s3/main/uvm_owner.c:9',local),root+'/platforms/esp-idf/main/uvm_owner.c:9');
	assert.equal(mapFirmwarePaths('silicts/hardware/drivers/touch/cst816s/uvm_touch_cst816s.c:9',local),root+'/platforms/esp-idf/drivers/touch/cst816s/uvm_touch_cst816s.c:9');
	assert.equal(mapFirmwarePaths('silicts/hardware/drivers/touch/cst816s/driver.json',local),root+'/hardware/drivers/touch/cst816s/driver.json');
	assert.equal(mapFirmwarePaths('panicked at silicts\\runtime\\src\\lib.rs:12:5:',local),`panicked at ${root}\\runtime\\src\\lib.rs:12:5:`);
	assert.equal(mapFirmwarePaths('(cargo/index.crates.io-1/foo-1.0/src/lib.rs) cargo-home/git/x.rs rust/library/core/src/x.rs @silicts/ui',local),
		`(${join(cargoHome,'registry','src')}/index.crates.io-1/foo-1.0/src/lib.rs) ${cargoHome}/git/x.rs ${join(sysroot,'lib','rustlib','src','rust')}/library/core/src/x.rs @silicts/ui`);
	assert.deepEqual(localPathPrefixes(undefined,{cargoHome,sysroot}),[]);
});

test('network firmware replaces conflicting memory settings while preserving the board and main stack',async()=>{
	const base=await readFile(join(root,'platforms/esp-idf/sdkconfig.defaults'),'utf8');
	const network=await readFile(join(root,'platforms/esp-idf/sdkconfig.network.defaults'),'utf8');
	assert.equal(mergeFirmwareSdkconfig(base,''),base);
	const merged=mergeFirmwareSdkconfig(base+'\r\n# CONFIG_SPIRAM_TRY_ALLOCATE_WIFI_LWIP is not set\r\n',network);
	const assignments=[...merged.matchAll(/^(CONFIG_[A-Z0-9_]+)=(.*)$/gm)];
	const settings=new Map(assignments.map(([,key,value])=>[key,value]));
	assert.equal(settings.size,assignments.length,'Kconfig must not receive duplicate assignments');
	assert.equal(settings.get('CONFIG_SPIRAM_MALLOC_ALWAYSINTERNAL'),'256');
	assert.equal(settings.get('CONFIG_SPIRAM_MALLOC_RESERVE_INTERNAL'),'131072');
	assert.equal(settings.get('CONFIG_SPIRAM_TRY_ALLOCATE_WIFI_LWIP'),'y');
	// Streaming windows: a full window of 1440-byte segments fits the receive
	// mailbox, and one slow reader's window cannot take every Wi-Fi RX buffer.
	assert.equal(settings.get('CONFIG_LWIP_TCP_WND_DEFAULT'),'32768');
	assert.equal(settings.get('CONFIG_LWIP_TCP_SND_BUF_DEFAULT'),'32768');
	assert.equal(settings.get('CONFIG_LWIP_TCP_RECVMBOX_SIZE'),String(Math.ceil(32768/1440)+2));
	assert.ok(Number(settings.get('CONFIG_ESP_WIFI_DYNAMIC_RX_BUFFER_NUM'))>=2*Math.ceil(32768/1440));
	assert.equal(settings.get('CONFIG_ESP_MAIN_TASK_STACK_SIZE'),'65536');
	assert.equal(settings.get('CONFIG_SPIRAM_MODE_OCT'),'y');
	assert.equal(settings.get('CONFIG_ESPTOOLPY_FLASHSIZE_8MB'),'y');
	assert.doesNotMatch(merged,/# CONFIG_SPIRAM_TRY_ALLOCATE_WIFI_LWIP is not set/);
	assert.equal(mergeFirmwareSdkconfig('CONFIG_FEATURE=y\nCONFIG_OTHER=7\n','# CONFIG_FEATURE is not set\n'),
		'CONFIG_OTHER=7\n\n# CONFIG_FEATURE is not set\n');
});

test('thread firmware prefers PSRAM and reserves a stack-sized internal pool without changing non-thread defaults',async()=>{
	const base=await readFile(join(root,'platforms/esp-idf/sdkconfig.defaults'),'utf8');
	const network=await readFile(join(root,'platforms/esp-idf/sdkconfig.network.defaults'),'utf8');
	const threading=await readFile(join(root,'platforms/esp-idf/sdkconfig.threading.defaults'),'utf8');
	const settings=text=>new Map([...text.matchAll(/^(CONFIG_[A-Z0-9_]+)=(.*)$/gm)].map(([,key,value])=>[key,value.trim()]));
	assert.equal(settings(base).get('CONFIG_SPIRAM_MALLOC_ALWAYSINTERNAL'),'16384');
	assert.equal(settings(base).get('CONFIG_SPIRAM_MALLOC_RESERVE_INTERNAL'),'65536');
	for(const previous of [base,mergeFirmwareSdkconfig(base,network)]) {
		const merged=mergeFirmwareSdkconfig(previous,threading), values=settings(merged);
		assert.equal(values.get('CONFIG_SPIRAM_MALLOC_ALWAYSINTERNAL'),'0');
		assert.equal(values.get('CONFIG_SPIRAM_MALLOC_RESERVE_INTERNAL'),'131072');
		assert.equal(values.get('CONFIG_ESP_MAIN_TASK_STACK_SIZE'),'65536');
		assert.equal(values.get('CONFIG_FREERTOS_CHECK_STACKOVERFLOW_CANARY'),'y');
		assert.equal(values.get('CONFIG_FREERTOS_WATCHPOINT_END_OF_STACK'),'y');
		assert.equal([...merged.matchAll(/^CONFIG_SPIRAM_MALLOC_ALWAYSINTERNAL=/gm)].length,1);
		assert.equal([...merged.matchAll(/^CONFIG_SPIRAM_MALLOC_RESERVE_INTERNAL=/gm)].length,1);
	}
	assert.doesNotMatch(threading,/^CONFIG_(?:ESP_WIFI|HTTPD|LWIP|MBEDTLS|FATFS|SPIRAM_TRY_ALLOCATE_WIFI_LWIP)/m);
});

test('WebSocket overlay admits HTTP upgrades without enabling TLS or affecting plain HTTP defaults',async()=>{
	const base=await readFile(join(root,'platforms/esp-idf/sdkconfig.network.defaults'),'utf8');
	const websocket=await readFile(join(root,'platforms/esp-idf/sdkconfig.websocket.defaults'),'utf8');
	assert.doesNotMatch(base,/^CONFIG_HTTPD_WS_SUPPORT=y$/m);
	const merged=mergeFirmwareSdkconfig(base+'\n# CONFIG_HTTPD_WS_SUPPORT is not set\n',websocket);
	assert.match(merged,/^CONFIG_HTTPD_WS_SUPPORT=y$/m);
	assert.doesNotMatch(merged,/# CONFIG_HTTPD_WS_SUPPORT is not set/);
	assert.doesNotMatch(websocket,/^CONFIG_(?:MBEDTLS|ESP_HTTPS)/m);
});

test('firmware packs image, web and font resources into one verified aligned flash manifest',async()=>{
	await mkdir(join(root,'out'),{recursive:true});const directory=await mkdtemp(join(root,'out','firmware-resources-'));
	try {
		const assets=join(directory,'assets'),output=join(directory,'device');await mkdir(assets);await mkdir(output);
		const image=Buffer.from([1,2,3]),web=Buffer.from('body { color: red; }'),font=Buffer.from([0,1,0,0]);
		const imagePath=`assets/${'a'.repeat(64)}.rgba8`,webPath=`assets/${'b'.repeat(64)}.bin`,fontPath=`assets/${'c'.repeat(64)}.ttf`;
		await writeFile(join(directory,imagePath),image);await writeFile(join(directory,webPath),web);await writeFile(join(directory,fontPath),font);
		const descriptors=[{storage:'external',path:imagePath,byteLength:image.length,crc32:crc32(image)},
			{storage:'external',path:webPath,byteLength:web.length,checksum:crc32(web)},
			{storage:'external',path:fontPath,byteLength:font.length,checksum:crc32(font)}];
		const packed=await packFirmwareAssets(join(directory,'app.uvm'),[...descriptors,descriptors[1]],output);
		assert.deepEqual(packed.entries,[[imagePath,0,image.length],[webPath,4,web.length],[fontPath,24,font.length]]);
		assert.deepEqual(await readFile(join(output,'assets.bin')),Buffer.concat([image,Buffer.from([255]),web,font]));
		assert.match(await readFile(join(output,'assets.rs'),'utf8'),/\.bin",4,20/);
		await writeFile(join(directory,webPath),Buffer.alloc(web.length));
		await assert.rejects(packFirmwareAssets(join(directory,'app.uvm'),descriptors,output),/checksum/);
		await assert.rejects(packFirmwareAssets(join(directory,'app.uvm'),[{...descriptors[1],path:'assets/../outside.bin'}],output),/Invalid external asset path/);
		const oversized=Buffer.alloc(0x3f0001);await writeFile(join(directory,webPath),oversized);
		await assert.rejects(packFirmwareAssets(join(directory,'app.uvm'),[{...descriptors[1],byteLength:oversized.length,checksum:crc32(oversized)}],output,'network-4m'),/network-4m flash asset partition/);
		await assert.rejects(packFirmwareAssets(join(directory,'app.uvm'),[{...descriptors[1],byteLength:oversized.length,checksum:crc32(oversized)}],output,'media-6m'),/media-6m flash asset partition.*2031616 available.*filesystem partitions will not be moved/);
	}finally{assert.equal(dirname(directory),join(root,'out'));await rm(directory,{recursive:true,force:true});}
});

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
	const fast=display();fast.display.connection.frequencyHz=80000000;assert.throws(()=>validateFirmwareHardware({application:fast}),/Display SPI frequency exceeds the selected native driver limit/);
	assert.throws(()=>validateFirmwareHardware({application:{...application(),target:'desktop'}}),/Unsupported firmware target/);
	assert.throws(()=>validateFirmwareHardware({application:{...application(),revision:'2'}}),/revision/);
});

test('firmware distinguishes explicit touch, display-only and omitted touch pin ownership',()=>{
	const hosyond=()=>({...application(),target:'hosyond-esp32s3-2.8cap',touch:null,
		buses:[{kind:'spi',port:2,pins:{sck:12,mosi:11,miso:13},frequencyHz:0}],
		display:{driver:'ili9341',width:240,height:320,rotation:0,connection:{kind:'spi',bus:0,cs:10,dc:46,reset:null,frequencyHz:20000000,mode:0}}});
	const pins=[15,16,17,18],controllers=[{kind:'i2c',port:0}];
	assert.doesNotThrow(()=>validateFirmwareHardware({application:hosyond()},{claimedPins:pins,claimedControllers:controllers}));
	assert.throws(()=>validateFirmwareHardware({application:hosyond()},{claimedPins:[45]}),/conflicts/,'backlight remains display-owned');
	const omitted=hosyond();delete omitted.touch;
	assert.doesNotThrow(()=>validateFirmwareHardware({application:omitted},{claimedPins:pins,claimedControllers:controllers}));
	const explicit=hosyond();
	explicit.buses.push({kind:'i2c',port:0,pins:{sda:16,scl:15},frequencyHz:400000});
	explicit.touch={driver:'ft6336g',connection:{kind:'i2c',bus:1,address:0x38,reset:18,interrupt:17}};
	assert.equal(validateFirmwareHardware({application:explicit}).touch.driver,'ft6336g');
	for(const pin of pins)assert.throws(()=>validateFirmwareHardware({application:explicit},{claimedPins:[pin]}),/conflicts/);
	assert.throws(()=>validateFirmwareHardware({application:explicit},{claimedControllers:controllers}),/controller.*conflicts/);
	explicit.touch.connection.reset=43;
	assert.throws(()=>validateFirmwareHardware({application:explicit}),/UART0 console/);
	assert.doesNotThrow(()=>validateFirmwareHardware({application:explicit},{},'none'));
	explicit.touch.connection.reset=null;explicit.touch.connection.interrupt=null;
	assert.doesNotThrow(()=>validateFirmwareHardware({application:explicit},{claimedPins:[17,18]}));
	const virtual=hosyond();virtual.touch={driver:'virtual',connection:null};
	assert.throws(()=>validateFirmwareHardware({application:virtual}),/Virtual touch/);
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
