#!/usr/bin/env node
// uVM linked-firmware artifact verification. Project license not selected.
// Inspects files only; this tool never connects to or flashes hardware.
import { asyncMemoryArgsFor, firmwareDisplayMemoryHeader, validateFirmwareAsyncMemory } from './firmware-async-memory.mjs';
import { directCallbackArgs, directCallbackEntries, validateFirmwareNativeCallbacks } from './firmware-native-callbacks.mjs';
import { selectEmitter } from './ownership-audit.mjs';
import { emittedFunction, requireCurrentPackage, TYPED_AOT_ABI_VERSION } from './aot-lowering.mjs';
import { verifyPrelude, layoutHeader } from './aot-layout.mjs';
import { helperReportFile, inspectNativeAudit, validateNativeAudit } from './firmware-native-audit.mjs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, dirname, join, basename } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { ensureEspTools } from './setup-esp.mjs';
import { crc32 } from '../compiler/bytecode.mjs';
import { firmwareFlashLayout, validateFirmwarePartitionLayout, validateFirmwareFlashSelection } from './firmware-layout.mjs';
import { assertFirmwareOutputPath, validateFirmwareHardware } from './firmware-validation.mjs';
import { firmwareBoard, firmwareConsole, firmwareBoardHeader, validateEspMemoryProfile } from './firmware-boards.mjs';
import { validateFirmwareHeapCommands, validateFirmwareBuildConfig, validateFirmwareMemoryConfig, validateFirmwareProtocolConfig } from './firmware-config.mjs';
import { validateFirmwareOptions } from './firmware-options.mjs';
import { USB_DFU_COMPONENT } from './setup-usb-dfu.mjs';
import { validateFirmwareNetworkSelection } from './firmware-network-policy.mjs';
import { validateFirmwareFeatures, validateFirmwareOwnerJobs, validateFirmwareEntryScratch, validateFirmwareOwnerTurn, firmwareManifestOwnerTurn, firmwareInstructionCountArgs, validateFirmwareInstructionCount, validateFirmwareCycleCollector, validateFirmwareNativeData, validateFirmwareFixedValueSymbols, validateFirmwareMachineLibm, validateFirmwareFixedSections, validateFirmwareNativeLibraryNeeds, validateFirmwareBaseRecords, validateFirmwareManifestRecords } from './firmware-features.mjs';
import { validateAudioDecoderManifest, validateAudioDecoderSymbols } from './firmware-audio-decoders.mjs';
import { validateVideoDecoderManifest, validateVideoDecoderSymbols } from './firmware-video.mjs';
import { validateFirmwareWidgets, validateFirmwareWidgetSymbols } from './firmware-widgets.mjs';
import { readEspIdfSize, staticInternalUsage, validateFirmwareInternalBytes, validateFirmwareMapEnd, validateFirmwareMapSections, validateFirmwareStaticInternal } from './firmware-size.mjs';
import { asyncHotDumpArgs, asyncHotPlacement, asyncHotRecord, checkAsyncHotReserve } from './firmware-async-iram.mjs';
import { validateFirmwareDriverSymbols, validateFirmwarePeripheralSymbols, validateFirmwareIoSymbols } from './firmware-symbols.mjs';
import { firmwareStorage, validateFirmwareStorageSelection } from './firmware-storage.mjs';
import { validateFirmwareAudioSelection, validateFirmwareAudioDriverDefines } from './firmware-audio.mjs';
import { validateFirmwareFilesystemConfig } from './firmware-config.mjs';
import { firmwareThreadStacks, firmwareThreadStackHeader } from './firmware-thread-stacks.mjs';
import { defaultFirmwareCore, firmwareCore } from '../hardware/cores.mjs';
import { validateDriverSnapshots, nativeDriverPlatform } from '../hardware/drivers.mjs';
import { firmwareAotHelpers, validateFirmwarePackageValidation, validateFirmwareHardwareValidatorSymbols, validateFirmwareExecutionValidatorSymbols, validateFirmwareRuntimeExecution, validateFirmwareNativeDispatch, validateFirmwareImageHash, validateFirmwareImageIntegrityConfig, validateFixedImageLink } from './firmware-package-policy.mjs';
import { validateFirmwareCxxConfig, validateFirmwareCxxSymbols } from './firmware-cxx.mjs';
import { validateFirmwareFontValidation, validateFirmwareFontValidatorSymbols, validateFirmwareFontCacheBytes, validateFirmwareFontSelection } from './firmware-font-policy.mjs';
import { resolveBoardMemory } from '../hardware/board-packages.mjs';
import { projectLibraryIds } from '../compiler/libraries.mjs';
import { validateFirmwarePathPrefixes } from './firmware-paths.mjs';
import { integerLoopArgs, validateFirmwareIntegerLoops } from './aot-integer-loops.mjs';
import { annotateLlvm, firmwareDebugMap, readSourceMap } from './aot-debug.mjs';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');

function run(file,args,env) {
	const result=spawnSync(file,args,{env,encoding:'utf8',windowsHide:true,timeout:120000,maxBuffer:16*1024*1024});
	if(result.error||result.status!==0)throw new Error(result.error?.message??result.stderr);
	return result.stdout;
}
function check(value,message){if(!value)throw new Error(message);}
// Disassemble one defined function by its demangled name, or return undefined
// when the linker kept no such symbol (for example because it was inlined).
export function firmwareDisassembler(nm,objdump,elf,env) {
	const sized=run(nm,['-C','-S','--defined-only',elf],env);
	const ranges=new Map();
	for(const line of sized.split(/\r?\n/)) {
		const match=/^([0-9a-fA-F]+) ([0-9a-fA-F]+) [TtWw] (.+)$/.exec(line);
		if(match&&!ranges.has(match[3]))ranges.set(match[3],[parseInt(match[1],16),parseInt(match[2],16)]);
	}
	return name=>{
		const range=ranges.get(name);
		if(!range)return undefined;
		const [start,size]=range;
		return run(objdump,['-d','--no-show-raw-insn',`--start-address=0x${start.toString(16)}`,`--stop-address=0x${(start+size).toString(16)}`,elf],env);
	};
}
// The fixed table is the root set, including every indirect event entry.
// A direct-only placeholder does not keep its IR body alive. Calling that
// body from a discarded chain or a recursive cycle is insufficient too.
// This check supplements the existing ABI and registration validation.
export function validateLinkedAotReachability(llvm, registration, symbols) {
	const roots = new Set();
	for (const [, name] of registration.matchAll(/^ {8}(uvm_aot_fn_\d+),[ \t]*\r?$/gm)) roots.add(name);
	const registeredBodies = roots.size;
	for (const [, name] of registration.matchAll(/\binvoke:[ \t]*(uvm_aot_scalar_adapter_\d+)\b/g)) roots.add(name);

	// Follow symbol references, including address-taken callbacks. Generated
	// declarations, debug metadata, quoted data and comments are not uses.
	// Conservatively root global initializers outside function bodies.
	const definitions = new Map();
	let owner;
	for (const line of llvm.split('\n')) {
		if (/^\}/.test(line)) { owner = undefined; continue; }
		if (!line.includes('@') || /^[ \t]*(?:;|!|declare\b)/.test(line)) continue;
		const code = line.replace(/"[^"]*"|;.*/g, '');
		const header = /^define\b[^@]*@([\w.$-]+)\(/.exec(code);
		if (header) {
			owner = new Set();
			definitions.set(header[1], owner);
		}
		for (const [, name] of code.matchAll(/@([\w.$-]+)/g)) {
			if (name !== header?.[1]) (owner ?? roots).add(name);
		}
	}
	const reachable = new Set(roots);
	for (const name of reachable)
		for (const callee of definitions.get(name) ?? []) reachable.add(callee);

	// Check only the emitted application and entry points exclusively used
	// by its class and record lowering. Other runtime helpers can have their
	// own Rust callers. Inlining and elimination can remove a demanded symbol.
	const body = /^uvm_aot_fn_\d+$/;
	// The private forms for a direct call, or the entry of a function value.
	const inner = /^uvm_aot_fn_\d+_(?:body|bare|closure)$/;
	const scalar = /^uvm_aot_scalar_(?:kernel|adapter)_\d+$/;
	const record = /^uvm_aot_(?:class_id|class_tag|alloc_scalar|place_scalar|place_record|place_fields|try_emplace_scalar|try_emplace_run|struct_new|json_literal|json_record|field_get|field_set|field_get_scalar|field_get_open|scalar_field_slot|try_scalar_field|record_view|cell_view|try_property_call|try_property_scalar|property_get|property_get_scalar|property_set)$/;
	const liveAddresses = new Set(), extra = [];
	let linkedBodies = 0;
	for (const [, address, name] of symbols.matchAll(/^[ \t]*([\da-fA-F]+)[ \t]+[TtWw][ \t]+(uvm_aot_[\w.]+)[ \t]*\r?$/gm)) {
		const at = Number.parseInt(address, 16);
		const source = emittedFunction(name);
		const generated = body.test(source) || inner.test(source) || scalar.test(source);
		if (body.test(name)) linkedBodies++;
		if (reachable.has(source) && (!generated || definitions.has(source))) liveAddresses.add(at);
		else if (generated || record.test(name)) extra.push({ name, at });
	}
	for (const { name, at } of extra) {
		// A folded symbol at a live entry address occupies no extra body.
		if (at && liveAddresses.has(at)) continue;
		throw new Error('Fixed AOT retained an unreachable linked symbol ' + name);
	}
	const reachableBodies = [...definitions.keys()].filter(name => body.test(name) && reachable.has(name)).length;
	return { registeredBodies, reachableBodies, linkedBodies, foldedAliases: extra.length };
}

// The fixed loader skips serialized binding and event rows when the registration
// installs flash tables. A different in-range handler can pass all count and
// reachability checks. Compare the complete registration from the fixed image
// header onwards, including table construction, installation and function order.
// The preceding include_bytes! and module paths vary with the output directory.
function verifyWidgetRegistration(actual, emitted) {
	const links = /^static FIXED_WIDGET_LINKS:|\.with_widget_links\(/m;
	if (!links.test(actual) && !links.test(emitted)) return;
	const suffix = source => {
		const start = source.search(/^const FIXED_IMAGE: &\[u8\] = &uvm_fixed_image\.0;\r?$/m);
		check(start >= 0 && !links.test(source.slice(0, start)), 'Invalid fixed widget registration');
		return source.slice(start).replaceAll('\r\n', '\n');
	};
	check(suffix(actual) === suffix(emitted), 'Fixed widget registration differs from the verified package');
}

// Integer loop versions: every fast-only typed firmware records them. Re-emit
// the verified package with the host emitter and the builder's exact options
// (the recorded switch, font root, native registry and source map); the linked
// IR and report must equal that build byte for byte. A --no-integer-loops
// control build also re-checks the policy (no ticks, dispatch or strict copies).
export async function verifyIntegerLoops(directory,manifest,description,symbols) {
	const summary=manifest.integerLoops;
	if(summary===undefined)return validateFirmwareIntegerLoops(undefined,{required:true});
	check(typeof summary?.enabled==='boolean','Invalid firmware integer loop manifest');
	check([undefined,true].includes(manifest.flashLists),'Invalid firmware constant list record');
	const sourceMap=manifest.debug?.sourceMap??null;
	check(sourceMap===null||sourceMap==='application.uvm.map.json','Invalid firmware source map name');
	const hostTarget=process.env.CARGO_TARGET_DIR?resolve(root,process.env.CARGO_TARGET_DIR):join(root,'target');
	const {emitter,ownershipAudit}=await selectEmitter(hostTarget,true,manifest);
	const packaged=join(directory,'application.uvm');
	const scratch=await mkdtemp(join(tmpdir(),'silicts-loops-'));
	const countArgs=firmwareInstructionCountArgs(firmwareManifestOwnerTurn(manifest,description));
	const emit=(name,enabled)=>run(emitter,[packaged,'--emit-llvm',join(scratch,name+'.ll'),'--emit-layout',join(scratch,name+'.h'),'--emit-registration',join(scratch,name+'.rs'),
		...(ownershipAudit?['--ownership-proof',ownershipAudit.proof]:[]),
		'--fixed-firmware','--emit-fixed-image',join(scratch,name+'.fixed'),...countArgs,...directCallbackArgs(manifest.directNativeCallbacks),...(manifest.flashLists?['--flash-lists']:[]),...(description?.fonts?.length?['--asset-root',join(directory,'font-validation')]:[]),
		...integerLoopArgs({report:join(scratch,name+'.json'),enabled,fixed:true}),'--target-triple',firmwareCore(manifest.hardware?.chip??defaultFirmwareCore.id).build.targetTriple,
		'--native-registry',join(directory,'native/native-registry.tsv'),'--native-module',join(directory,'native/native-registry.rs')],process.env);
	try {
		emit('control',false);
		emit('build',summary.enabled);
		verifyWidgetRegistration(
			await readFile(await assertFirmwareOutputPath(directory,join(directory,'application.rs')),'utf8'),
			await readFile(join(scratch,'build.rs'),'utf8'));
		await verifyPrelude(manifest.nativeLayout,
			await readFile(await assertFirmwareOutputPath(directory,join(directory,layoutHeader)),'utf8'),
			await readFile(join(scratch,'build.h'),'utf8'),symbols);
		const map=sourceMap?await readSourceMap(packaged,await readFile(packaged)):null;
		check(!sourceMap||map,'Firmware source map is missing');
		const emitted=await readFile(join(scratch,'build.ll'),'utf8');
		const indices=manifest.directNativeCallbacks??[];
		check(directCallbackEntries(emitted,indices,description?.nativeImports??[]).size===indices.length,
			'Direct callback selection disagrees with the verified package');
		return validateFirmwareIntegerLoops(summary,{
			report:await readFile(await assertFirmwareOutputPath(directory,join(directory,'application.loops.json')),'utf8'),
			llvm:await readFile(await assertFirmwareOutputPath(directory,join(directory,'application.ll')),'utf8'),
			control:await readFile(join(scratch,'control.ll'),'utf8'),
			emitted:{llvm:map?annotateLlvm(emitted,firmwareDebugMap(map)):emitted,report:await readFile(join(scratch,'build.json'),'utf8')},
		});
	} finally {await rm(scratch,{recursive:true,force:true});}
}
// Fixture code must never reach production or profiling-only images.
export function validateTestControlSymbols(manifest, symbols) {
	const linked = /\buvm_test_control\w*\b|::test_expire\b/.test(symbols);
	check(linked === (manifest.testMode === true), manifest.testMode
		? 'Test-mode firmware is missing its execution control fixture'
		: 'Firmware without test mode must not link the execution control fixture');
}

export async function verifyFirmware(directory,tools) {
	directory=resolve(directory);
	const manifest=JSON.parse(await readFile(join(directory,'firmware.json'),'utf8'));
	check(manifest.format==='uvm-firmware-v1','Unknown firmware manifest');
	if (manifest.backend === 'teensy') {
		const { verifyTeensy } = await import('./firmware-teensy.mjs');
		return verifyTeensy(directory, manifest, tools);
	}
	validateFirmwareBaseRecords(manifest);
	check(Array.isArray(manifest.nativeLibraries)&&manifest.nativeLibraries.every(id=>typeof id==='string'),'Invalid firmware native library list');
	// Only project libraries relax component selection and unused-symbol checks.
	const projectLibraries=projectLibraryIds(manifest.nativeLibraries);
	// Per-library platform needs (lwIP IPv6, LVGL grid and blend formats); SDK
	// entries are re-read from the repository catalog.
	const libraryNeeds=validateFirmwareNativeLibraryNeeds(manifest.nativeLibraryNeeds,manifest.nativeLibraries,{arduino:manifest.arduino!==null&&manifest.arduino!==undefined});
	const board=firmwareBoard(manifest.hardware), core=firmwareCore(board.chip);
	tools??=await ensureEspTools({core});
	check(tools.coreId===undefined || tools.coreId===core.id,'Firmware and toolchain chip mismatch');
	check(board.id===manifest.target,'Frozen board identity disagrees with firmware target');
	check(manifest.flashSizeMiB===board.firmware.flashSizeMiB,'Firmware flash size disagrees with board profile');
	check(JSON.stringify(manifest.memory)===JSON.stringify(resolveBoardMemory(board)),'Firmware memory disagrees with the frozen board profile');
	check(Array.isArray(manifest.platformComponents)&&manifest.platformComponents.includes('esp_psram')===Boolean(manifest.memory.psram),'Firmware PSRAM component disagrees with the board memory');
	const buildOptions=validateFirmwareOptions(manifest.buildOptions,board,manifest.console);
	const expectedConsole=firmwareConsole(manifest.console?.transport,board);
	check(Object.keys(manifest.console).length===Object.keys(expectedConsole).length&&Object.entries(expectedConsole).every(([key,value])=>manifest.console[key]===value),'Invalid firmware console descriptor');
	const configFile=await assertFirmwareOutputPath(directory,join(directory,'build/config/sdkconfig.json'));
	const resolvedConfig=JSON.parse(await readFile(configFile,'utf8'));
	validateFirmwareMemoryConfig(resolvedConfig,board);
	validateFirmwareBuildConfig(resolvedConfig,board,expectedConsole,buildOptions);
	const commands=await assertFirmwareOutputPath(directory,join(directory,'build/compile_commands.json'));
	validateFirmwareHeapCommands(JSON.parse(await readFile(commands,'utf8')),buildOptions.performance);
	const layout=firmwareFlashLayout(manifest.flashLayout);
	const [elf,image,merged,packageBytes]=await Promise.all(['firmware.elf','firmware.bin','firmware-merged.bin','application.uvm'].map(name=>readFile(join(directory,name))));
	check(elf.subarray(0,4).equals(Buffer.from([127,69,76,70]))&&elf[4]===1&&elf[5]===1&&elf.readUInt16LE(18)===core.build.elfMachine,`Expected a little-endian 32-bit ${core.architecture} ELF`);
	check(image[0]===0xe9,'Expected an ESP firmware image');
	check(image.length>=24&&image.readUInt16LE(12)===core.build.imageChipId,'ESP image chip ID disagrees with board');
	check(image.length<=layout.applicationBytes,'Application exceeds selected reference flash layout');
	const partitions=manifest.flashFiles.find(entry=>Number(entry.offset)===0x8000);
	check(partitions,'Missing firmware partition table');
	const partitionFile=await assertFirmwareOutputPath(directory,resolve(directory,partitions.file));
	validateFirmwarePartitionLayout(await readFile(partitionFile),layout.name,manifest.storage,board.firmware.flashSizeMiB*1024*1024,board.chip);
	check(image.length===manifest.applicationBytes&&elf.length===manifest.elfBytes&&merged.length===manifest.mergedBytes,'Artifact sizes disagree with manifest');
	check(createHash('sha256').update(packageBytes).digest('hex')===manifest.packageSha256,'Compiled package identity changed');
	const packageVersion=requireCurrentPackage(packageBytes);
	// Fixed AOT firmware links a stripped image instead of the package. The device
	// parses it without checksums, so it must be exactly the image derived from
	// the verified package, inside an application the bootloader hashes on boot.
	const fixedImage=manifest.packageValidation.imageIntegrity===undefined?undefined:await readFile(await assertFirmwareOutputPath(directory,join(directory,'application.fixed')));
	const packageValidation=validateFirmwarePackageValidation(manifest.packageValidation,manifest.mode,packageBytes,fixedImage);
	if(packageValidation.imageIntegrity) {
		validateFirmwareImageHash(image,packageValidation);
		validateFirmwareImageIntegrityConfig(resolvedConfig,packageValidation);
	}
	check(merged.subarray(0x10000,0x10000+image.length).equals(image),'Merged flash application differs from firmware.bin');
	// Panic locations and C __FILE__ strings name build paths only by virtual
	// root: no repository, cargo, Rust source or toolchain prefix remains.
	const pathPrefixes=validateFirmwarePathPrefixes(manifest.debug.pathPrefixes,image,[
		root,tools.paths?.vendorRoot,tools.paths?.packages,tools.paths?.envRoot,tools.env?.CARGO_HOME,tools.rustc&&run(tools.rustc,['--print','sysroot'],tools.env).trim(),tools.env?.IDF_PATH,
		...[tools.gcc,tools.clang].filter(Boolean).map(file=>resolve(dirname(file),'..','..')),
	]);
	const nativeRegistry=await assertFirmwareOutputPath(directory,join(directory,'native/native-registry.tsv'));
	let description,asyncInputs,features,guiWidgets,driverSnapshots,fontValidation,audioDecoders,videoDecoder,derivedImage;
	// Firmware is always checked against its verified package description.
	{
		const hostTarget=process.env.CARGO_TARGET_DIR?resolve(root,process.env.CARGO_TARGET_DIR):join(root,'target');
		const {emitter}=await selectEmitter(hostTarget,manifest.mode==='aot'&&manifest.nativeDispatch==='fast-only',manifest);
		const scratch=fixedImage?await mkdtemp(join(tmpdir(),'silicts-fixed-')):undefined;
		try {
			const derived=scratch?['--emit-fixed-image',join(scratch,'application.fixed')]:[];
			({asyncInputs,...description}=JSON.parse(run(emitter,[join(directory,'application.uvm'),'--describe',...asyncMemoryArgsFor(core),...derived,'--native-registry',nativeRegistry],process.env)));
			if(scratch)derivedImage=await readFile(join(scratch,'application.fixed'));
		} finally {if(scratch)await rm(scratch,{recursive:true,force:true});}
		validateFirmwareManifestRecords(manifest,description);
		check(JSON.stringify(manifest.hardware)===JSON.stringify(description.application),'Frozen hardware configuration disagrees with the verified package');
		check(JSON.stringify(manifest.fonts)===JSON.stringify(description.fonts??[]),'Firmware font manifest disagrees with the verified package');
		fontValidation=validateFirmwareFontValidation(manifest,description);
		// The package carries exactly the faces a style can select.
		if(manifest.fontSelection!==undefined)check(JSON.stringify(manifest.fontSelection)===JSON.stringify(validateFirmwareFontSelection(description)),'Firmware font selection disagrees with the verified package');
		audioDecoders=validateAudioDecoderManifest(manifest.audioDecoders,description);
		videoDecoder=validateVideoDecoderManifest(manifest.videoDecoder,description);
		driverSnapshots=validateDriverSnapshots(manifest.driverPackages,description.application.boardPolicy.drivers,board.chip);
		features=validateFirmwareFeatures(manifest.features,description);
		validateEspMemoryProfile(board, features, { mode: manifest.mode, usbDfuOnBoot: buildOptions.usbDfuOnBoot });
		validateFirmwareAudioSelection(manifest.audioSelection??null,description,{mode:manifest.mode,nativeLibraries:manifest.nativeLibraries,nativeLibraryNeeds:libraryNeeds,arduino:manifest.arduino!=null},
			features.audio?await readFile(await assertFirmwareOutputPath(directory,join(directory,'project/main/uvm_audio_config.h')),'utf8'):undefined,driverSnapshots);
		if(features.audio)validateFirmwareAudioDriverDefines(description.application.audio,manifest.audioSelection,
			await readFile(await assertFirmwareOutputPath(directory,join(directory,'project/main/CMakeLists.txt')),'utf8'));
		guiWidgets=validateFirmwareWidgets(manifest.guiWidgets,description,{nativeLibraries:projectLibraries,libraryNeeds});
		if(features.filesystem)validateFirmwareHardware(description,{},manifest.console.transport);
		check(JSON.stringify(manifest.storage)===JSON.stringify(firmwareStorage(description,board.firmware.flashSizeMiB*1024*1024,board.chip)),'Firmware storage disagrees with the verified package');
		validateFirmwareStorageSelection(manifest,description,features.filesystem?await readFile(await assertFirmwareOutputPath(directory,join(directory,'project/main/uvm_fs_config.h')),'utf8'):undefined);
	}
	if(fixedImage)validateFixedImageLink({application:image,fixedImage,packageBytes,derived:derivedImage,registration:await readFile(await assertFirmwareOutputPath(directory,join(directory,'application.rs')),'utf8')});
	validateFirmwareCxxConfig(resolvedConfig,manifest.cxxRuntime,{chip:board.chip,nativeLibraries:projectLibraries,driverPackages:manifest.driverPackages,arduino:manifest.arduino!==null&&manifest.arduino!==undefined,canvas2d:guiWidgets?.canvas2d===true});
	const fontCacheBytesPerInstance=validateFirmwareFontCacheBytes(manifest.fontCacheBytesPerInstance,features);
	let externalBytes=0;const externalAssets=[];
	validateFirmwareProtocolConfig(resolvedConfig,features,manifest.networkSelection,board);
	validateFirmwareFilesystemConfig(resolvedConfig,features);
	if(manifest.externalAssetBytes) {
		const assets=await readFile(join(directory,'assets.bin'));externalBytes=assets.length;
		check(externalBytes===manifest.externalAssetBytes,'External flash asset length changed');
		check(assets.length<=layout.assetsBytes,'Resources exceed selected reference flash layout');
		check(merged.subarray(layout.assetsOffset,layout.assetsOffset+assets.length).equals(assets),'Merged resource partition differs from assets.bin');
		let offset=0;
		const paths=new Set();
		for(const asset of [...(description.assets??[]),...(description.resources??[]),...(description.fonts??[])].filter(asset=>asset.storage==='external')) {
			if(paths.has(asset.path))continue;paths.add(asset.path);
			offset+=(4-offset%4)%4;
			const bytes=assets.subarray(offset,offset+asset.byteLength);
			const checksum=asset.crc32??asset.checksum;
			check(bytes.length===asset.byteLength&&crc32(bytes)===checksum,`Flash asset checksum mismatch: ${asset.path}`);
			externalAssets.push({path:asset.path,flashOffset:layout.assetsOffset+offset,byteLength:bytes.length,crc32:checksum});offset+=bytes.length;
		}
		check(offset===assets.length,'Resource partition has unexpected trailing bytes');
	}
	const nm=join(dirname(tools.gcc),basename(tools.gcc).replace(/gcc(\.exe)?$/,'nm$1'));
	const symbols=run(nm,['-C','--defined-only',join(directory,'firmware.elf')],tools.env);
	const objdump=join(dirname(tools.gcc),basename(tools.gcc).replace(/gcc(\.exe)?$/,'objdump$1'));
	// Measure the static internal RAM again. Do not trust the recorded figures.
	const mapFile=await assertFirmwareOutputPath(directory,join(directory,'build/uvm_firmware.map'));
	const linkerMap=await readFile(mapFile,'utf8');
	validateFirmwareMapEnd(linkerMap,symbols,core);
	const sections=run(objdump,['-h',join(directory,'firmware.elf')],tools.env);
	validateFirmwareMapSections(linkerMap,sections,core);
	const staticInternal=staticInternalUsage(readEspIdfSize({core,python:tools.python,env:tools.env,mapFile}));
	validateFirmwareInternalBytes(staticInternal,sections,core);
	validateFirmwareStaticInternal(manifest.sizeReport,staticInternal);
	const memoryInput={asyncInputs,startup:description.startup,ownerTurn:description.ownerTurn,application:description.application,audioDecoders,videoDecoder};
	validateFirmwareAsyncMemory(manifest,memoryInput,staticInternal,resolvedConfig,core);
	const memoryHeader=firmwareDisplayMemoryHeader(memoryInput,manifest.memory,core);
	if(memoryHeader)check(await readFile(await assertFirmwareOutputPath(directory,join(directory,'project/main/uvm_board_config.h')),'utf8')
		===firmwareBoardHeader(board)+memoryHeader,'Internal display memory configuration disagrees with verified package');
	const hot=manifest.asyncHotPath;
	check((hot!==undefined)===/\b_uvm_async_hot_(?:start|end)\b/.test(symbols),'Await group metadata disagrees with linked sections');
	if(hot!==undefined) {
		check(hot?.placement && resolvedConfig && manifest.mode==='aot','Invalid await group inputs');
		const llvm=await readFile(await assertFirmwareOutputPath(directory,join(directory,'application.ll')),'utf8');
		const placement=asyncHotPlacement({asyncHotPath:hot.placement},{fastOnly:manifest.nativeDispatch==='fast-only',llvm,core});
		checkAsyncHotReserve(placement,resolvedConfig,staticInternal);
		const library=await assertFirmwareOutputPath(directory,join(directory,core.build.rustLibrary));
		const measured=asyncHotRecord(placement,run(nm,['-S','--defined-only',join(directory,'firmware.elf')],tools.env),
			run(objdump,[...asyncHotDumpArgs,library],tools.env));
		check(Object.keys(measured).length===Object.keys(hot).length && Object.entries(measured).every(([k,v])=>hot[k]===v),
			'Await group placement, size or fingerprint changed');
	}
	validateFirmwareRuntimeExecution(manifest.runtimeExecution,manifest.mode,symbols);
	const cxxSymbols=validateFirmwareCxxSymbols(symbols,manifest.cxxRuntime);
	const {nativeDispatch,aotAbiVersion}=manifest;
	let aotHelpers,aotReachability,nativeAudit;
	if(manifest.mode==='aot'||nativeDispatch!==undefined||aotAbiVersion!==undefined) {
		check(manifest.mode==='aot'&&nativeDispatch==='fast-only','Invalid firmware AOT dispatch metadata');
		const llvm=await readFile(await assertFirmwareOutputPath(directory,join(directory,'application.ll')),'utf8');
		const registration=await readFile(await assertFirmwareOutputPath(directory,join(directory,'application.rs')),'utf8');
		aotHelpers=firmwareAotHelpers(llvm,symbols);
		validateFirmwareNativeDispatch(nativeDispatch,manifest.mode,{
			symbols,packageVersion,aotAbiVersion,llvm,
			directCallsOnly:description.directCallsOnly,registration,
		});
		if(aotAbiVersion===TYPED_AOT_ABI_VERSION) {
			validateFirmwareInstructionCount(firmwareManifestOwnerTurn(manifest,description),llvm,registration);
			aotReachability=validateLinkedAotReachability(llvm,registration,symbols);
			const inspect=(tool,args)=>run(join(dirname(tools.gcc),basename(tools.gcc).replace(/gcc(\.exe)?$/,tool+'$1')),args,tools.env);
			const loops=manifest.hardwareLoops;
			const report=inspectNativeAudit(llvm,join(directory,'firmware.elf'),inspect,loops&&Object.keys(loops.functions??{}));
			check(isDeepStrictEqual(loops,report.hardwareLoops),'Hardware loop record differs from the linked firmware');
			const saved=await readFile(await assertFirmwareOutputPath(directory,join(directory,helperReportFile)),'utf8');
			nativeAudit=validateNativeAudit(manifest.nativeAudit,report,saved);
		}
	}
	if(!nativeAudit)check(manifest.nativeAudit===undefined&&manifest.hardwareLoops===undefined&&manifest.flashLists===undefined,'Unexpected native helper audit for firmware without typed AOT');
	let integerLoops;
	if(manifest.mode==='aot'&&nativeDispatch==='fast-only'&&aotAbiVersion===TYPED_AOT_ABI_VERSION)integerLoops=await verifyIntegerLoops(directory,manifest,description,symbols);
	else {
		check(manifest.nativeLayout===undefined,'Unexpected native layout for untyped firmware');
		check(manifest.integerLoops===undefined,`Integer loop versions require fast-only ABI v${TYPED_AOT_ABI_VERSION} firmware`);
		const llvm=await readFile(join(directory,'application.ll'),'utf8').catch(error=>{if(error.code==='ENOENT')return undefined;throw error;});
		validateFirmwareIntegerLoops(undefined,{llvm});
	}
	validateFirmwareCycleCollector(manifest,description,symbols);
	if(manifest.ownerJobs!==undefined)validateFirmwareOwnerJobs(manifest,description,symbols);
	validateFirmwareEntryScratch(manifest,description,symbols);
	validateFirmwareNativeData(manifest,description,symbols);
	const linkedRegistry=await readFile(nativeRegistry,'utf8');
	validateFirmwareNativeCallbacks(manifest,description,linkedRegistry,symbols);
	const imports=new Map((description.nativeImports??[]).map(binding=>[binding.name,binding.version]));
	for(const row of linkedRegistry.split(/\r?\n/)){
		if(!row)continue;
		const [name,version]=row.split('\t');
		check(imports.get(name)===Number(version),`Unused native binding in firmware registry: ${name}`);
	}
	validateFirmwareOwnerTurn(manifest,description,symbols,firmwareDisassembler(nm,objdump,join(directory,'firmware.elf'),tools.env));
	validateFirmwareFixedValueSymbols(manifest,description,symbols);
	validateFirmwareMachineLibm(manifest,description,symbols);
	// Absent-section readers replace the full parsers the verified image omits.
	const fixedSections=validateFirmwareFixedSections(manifest,description,symbols,
		()=>run(objdump,['-t','-C','-j','.flash.rodata',join(directory,'firmware.elf')],tools.env));
	const hardwareValidators=validateFirmwareHardwareValidatorSymbols(symbols,packageValidation);
	const executionValidators=validateFirmwareExecutionValidatorSymbols(symbols,packageValidation);
	const fontValidators=validateFirmwareFontValidatorSymbols(symbols,fontValidation);
	const threadingLinked=symbols.includes(' T uvm_thread_prepare');
	check(threadingLinked===features.threading,'Linked application threading disagrees with package features');
	if(features.threading) {
		const stackPlan=firmwareThreadStacks({llvm:await readFile(join(directory,'application.ll'),'utf8'),object:await readFile(join(directory,'application.o')),runtimeArchive:await readFile(join(directory,core.build.rustLibrary)),startup:description.startup,mode:manifest.mode});
		check(JSON.stringify(stackPlan)===JSON.stringify(manifest.threadStacks),'Automatic thread stack plan disagrees with target metadata');
		check((await readFile(join(directory,'project/main/uvm_thread_config.h'),'utf8'))===firmwareThreadStackHeader(stackPlan),'Generated thread stack allocations changed');
		check(resolvedConfig.FREERTOS_CHECK_STACKOVERFLOW_CANARY&&resolvedConfig.FREERTOS_WATCHPOINT_END_OF_STACK,'Thread firmware must retain stack-overflow protection');
	} else check(manifest.threadStacks===undefined,'Unused application threads must not declare stack allocations');
	const usbDfuLinked=symbols.includes(' T tud_dfu_runtime_reboot_to_dfu_cb');
	check(usbDfuLinked===buildOptions.usbDfuOnBoot,'Linked USB DFU implementation disagrees with firmware build options');
	if(buildOptions.usbDfuOnBoot)check(manifest.usbDfu?.version===USB_DFU_COMPONENT.version&&manifest.usbDfu?.sha256===USB_DFU_COMPONENT.sha256,'USB DFU dependency identity disagrees with the pinned component');
	else check(manifest.usbDfu===undefined,'Disabled USB DFU must not declare a dependency');
	const aotFunctions=(symbols.match(/\bT uvm_aot_fn_\d+/g)??[]).length;
	check(manifest.mode==='aot'?aotFunctions>0:aotFunctions===0,'Native application symbols disagree with execution mode');
	check(symbols.includes(' T uvm_firmware_main'),'Missing firmware host');
	const linkedIo=validateFirmwareIoSymbols(symbols,manifest,description);
	const lvglLinked=symbols.includes(' T lv_obj_create');
	const guiLinked=symbols.includes(' T uvm_lvgl_create')&&lvglLinked;
	check(guiLinked===features.gui,'Linked GUI renderer disagrees with package features');
	const driverSymbols=validateFirmwareDriverSymbols(symbols,features,{chip:board.chip,nativeLibraries:projectLibraries,driverSnapshots});
	const peripheralSymbols=validateFirmwarePeripheralSymbols(symbols,features,{nativeLibraries:projectLibraries});
	const widgetSymbols=validateFirmwareWidgetSymbols(symbols,guiWidgets,{nativeLibraries:projectLibraries,libraryNeeds});
	validateVideoDecoderSymbols(symbols,videoDecoder,{nativeLibraries:projectLibraries,internalOnly:!manifest.memory.psram});
	validateAudioDecoderSymbols(symbols,audioDecoders,{nativeLibraries:projectLibraries});
	const nativeFunctions=(symbols.match(/\bT uvm_library_[A-Za-z0-9_]+/g)??[]).length;
	const networkingLinked=['uvm_network_submit','uvm_network_acknowledge','esp_wifi_start'].every(name=>symbols.includes(` T ${name}`));
	// The selection covers the HTTP server and also bounds the Wi-Fi event queue's data size.
	if(features.network)validateFirmwareNetworkSelection(manifest.networkSelection,features,symbols,{nativeImports:description.nativeImports??[],nativeLibraries:projectLibraries,libraryNeeds,
		sizedSymbols:run(nm,['-C','-S','--defined-only',join(directory,'firmware.elf')],tools.env)});
	else check(manifest.networkSelection===undefined,'Unexpected network selection for firmware without networking');
	check(symbols.includes(' T uvm_network_submit')===features.network,'Linked networking adapter disagrees with package features');
	check(symbols.includes(' T uvm_filesystem_submit')===features.filesystem,'Linked filesystem adapter disagrees with package features');
	check(symbols.includes(' T uvm_audio_submit')===features.audio,'Linked audio adapter disagrees with package features');
	const audioDriver=driverSnapshots?.find(item=>item.kind==='audio');
	if(features.audio)check(audioDriver&&symbols.includes(` T ${nativeDriverPlatform(audioDriver.manifest,board.chip).factory}`),'Missing selected audio driver factory');
	else check(!/\b[ Tt] (?:uvm_audio_|silicts_codec_)/.test(symbols),'Unused native audio implementation was linked');
	validateFirmwareFlashSelection(layout.name,features,{audioDecoders,videoDecoder,flashSizeMiB:board.firmware.flashSizeMiB});
	if(features.network)check(networkingLinked,'Missing linked ESP networking backend');
	// Firmware reads compiled widget records and typed native results, so
	// neither JSON parser may be linked.
	check(!/\bserde_json::/.test(symbols),'Firmware must not link serde_json');
	if(!projectLibraries.length)check(!/\b[Tt] cJSON_/.test(symbols),'Firmware must not link cJSON');
	// The text command parser and host-protocol frames serve only the
	// --test-mode tester; ordinary firmware uses typed lifecycle calls.
	// Match functions, not generic Vec helpers that identical-code folding
	// may name after a protocol type.
	const tester=/ (?:uvm_runtime::protocol::(?:error_)?frame|<uvm_runtime::protocol::Snapshot>::encode|<uvm_runtime::Runtime>::(?:command_without_snapshot|snapshot)|uvm_console_write)\r?$/m.test(symbols);
	check(tester===Boolean(manifest.testMode),manifest.testMode?'Test-mode firmware is missing its host-protocol commands':'Ordinary firmware must not link test-mode commands or host-protocol frames');
	// Neither build links the runtime's `simulation` inputs (injected pins,
	// encoder edges, simulated generators, loopback wires).
	check(!/ <?uvm_runtime::[^\r\n]*\b(?:rmt_loopback|advance_generators|generator_edges|encoder_edges|encoder_input|peripheral_command|simulate|set_input)\b/.test(symbols),'Firmware must not link simulator peripheral inputs');
	validateTestControlSymbols(manifest, symbols);
	// Only test and profiling builds read console commands; production
	// firmware links no console reader, command list or console reboot.
	const reader=/ [Tt] uvm_console_(?:read|commands)\r?$/m.test(symbols);
	check(reader===manifest.consoleInput,manifest.consoleInput?'Test or profiling firmware is missing its console command reader':'Production firmware must not read console input');
	if(manifest.nativeLibraries.length)check(nativeFunctions>0,'Missing imported native library wrappers');
	const tftImplementationLinked=symbols.includes(' T TFT_eSPI::fillRect(')&&symbols.includes(' T TFT_eSPI::init(');
	if(manifest.nativeLibraries.includes('tft-espi'))check(tftImplementationLinked,'Missing actual upstream TFT_eSPI methods');
	const info=run(tools.python,['-m','esptool','--chip',core.id,'image_info',join(directory,'firmware.bin')],tools.env);
	check(/Checksum:.*\(valid\)/.test(info)&&/Validation Hash:.*\(valid\)/.test(info),'ESP image checksum/hash validation failed');
	return {directory,audioSelection:manifest.audioSelection,storageSelection:manifest.storageSelection,audioDecoders,videoDecoder,integerLoops,runtimeExecution:manifest.runtimeExecution,cycleCollector:manifest.cycleCollector,entryScratch:manifest.entryScratch,ownerJobs:manifest.ownerJobs,ownerTurn:manifest.ownerTurn,fixedSections,pathPrefixes,nativeLibraryNeeds:libraryNeeds,nativeData:manifest.nativeData,nativeDispatch,aotAbiVersion,networkSelection:manifest.networkSelection,cxxRuntime:manifest.cxxRuntime,cxxSymbols,packageValidation,fixedImageBytes:fixedImage?.length,imageIntegrity:packageValidation?.imageIntegrity,hardwareValidators,executionValidators,fontValidation,fontValidators,fontCacheBytesPerInstance,target:board.id,hardware:manifest.hardware,console:manifest.console,buildOptions,features,guiWidgets,driverSymbols,peripheralSymbols,widgetSymbols,usbDfuLinked,threadingLinked,threadStacks:manifest.threadStacks,flashSizeMiB:board.firmware.flashSizeMiB,mode:manifest.mode,architecture:core.architecture,flashLayout:layout.name,networkingLinked,packageSha256:manifest.packageSha256,applicationBytes:image.length,elfBytes:elf.length,mergedBytes:merged.length,externalAssetBytes:externalBytes,externalAssets,aotFunctions,aotHelpers,aotReachability,nativeAudit,nativeFunctions,nativeLibraries:manifest.nativeLibraries,tftImplementationLinked,lvglLinked,guiLinked,linkedIo,physicalGpioLinked:linkedIo.gpio,imageChecksumValid:true,imageHashValid:true,physicalExecutionTested:false};
}
// Optional audit of pinned inputs. Do not choose a budget by filename:
// application paths are arbitrary and benchmarks change over time.
export function verifyHelperLimits(build, limits) {
	const match = limits.images.filter(image => image.packageSha256 === build.packageSha256);
	check(match.length === 1 && build.target === limits.target && build.aotAbiVersion === limits.abi
		&& build.buildOptions.performance?.profile === limits.profile && build.integerLoops?.enabled === true,
		'No matching helper limits for this package and firmware profile');
	const [image] = match;
	const entries = Object.values(build.aotHelpers);
	check(entries.length > 0, 'Missing AOT helper inventory');
	function ceiling(metric, actual, maximum) {
		check(Number.isSafeInteger(maximum) && maximum >= 0 && actual <= maximum,
			image.name + ' ' + metric + ' exceeds helper limit (' + actual + ' > ' + maximum + ')');
	}
	ceiling('linked helpers', entries.filter(e => e.linked).length, image.linked);
	ceiling('IR call sites', entries.reduce((total, e) => total + e.irCallSites, 0), image.sites);
	for (const name of limits.absent)
		check(!Object.hasOwn(build.aotHelpers, name), image.name + ' unexpectedly retained ' + name);
	for (const [name, maximum] of Object.entries(image.calls))
		ceiling(name, build.aotHelpers[name]?.irCallSites ?? 0, maximum);
	return image.name;
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
	try {
		const args=process.argv.slice(2),outputIndex=args.indexOf('--output');let output;
		if(outputIndex>=0){output=args[outputIndex+1];check(output,'Missing --output value');args.splice(outputIndex,2);}
		const limitsIndex=args.indexOf('--helper-limits');
		let limits;
		if(limitsIndex>=0){
			const path=args[limitsIndex+1];
			check(path,'Missing --helper-limits value');
			limits=JSON.parse(await readFile(resolve(path),'utf8'));
			check(Array.isArray(limits?.images) && Array.isArray(limits.absent), 'Invalid helper limits');
			args.splice(limitsIndex,2);
		}
		check(args.length,'Usage: node tools/verify-firmware.mjs DIRECTORY... [--output REPORT.json] [--helper-limits LIMITS.json]');
		const builds=[];
		for(const directory of args){
			const build=await verifyFirmware(directory);
			if(limits)build.helperLimits=verifyHelperLimits(build,limits);
			builds.push(build);
		}
		const report={format:'uvm-firmware-verification-v1',builds};
		if(output)await writeFile(resolve(output),JSON.stringify(report,null,'\t')+'\n');
		console.log(JSON.stringify(report,null,'\t'));
	} catch(error){console.error(error.message);process.exitCode=1;}
}
