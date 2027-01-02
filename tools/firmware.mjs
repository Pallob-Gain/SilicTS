// uVM ESP-IDF firmware assembly.
import { selectEmitter } from './ownership-audit.mjs';
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile, appendFile, copyFile, lstat, realpath, readdir, stat, open, unlink } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve, relative, sep, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { CHIP_PROFILES } from '../hardware/catalog.mjs';
import { loadBoard, resolveBoardMemory } from '../hardware/board-packages.mjs';
import { readProject } from '../compiler/numeric-config.mjs';
import { readEspIdfSize, firmwareSizeReport, formatFirmwareSizeReport, staticInternalUsage } from './firmware-size.mjs';
import { crc32 } from '../compiler/bytecode.mjs';
import { nativeRegistryForProject, prepareNativeBuild } from './libraries.mjs';
import { directCallbackArgs, directCallbackEntries } from './firmware-native-callbacks.mjs';
import { projectLibraryIds } from '../compiler/libraries.mjs';
import { ensureLvgl } from './setup-lvgl.mjs';
import { defaultFirmwareCore, firmwareCore, firmwareCores, nativePlatform } from '../hardware/cores.mjs';
import { ensureEspTools } from './setup-esp.mjs';
import { prepareFirmwareDirectory, selectFirmwareBuild, readFirmwarePackage, validateFirmwareHardware } from './firmware-validation.mjs';
import { firmwareFlashLayout, selectFirmwareFlashLayout } from './firmware-layout.mjs';
import { firmwareMemoryOverlay, firmwareHeapCmake, validateFirmwareHeapCommands, mergeFirmwareSdkconfig, firmwareBoardSdkconfig, validateFirmwareBuildConfig, validateFirmwareMemoryConfig, validateFirmwareProtocolConfig, validateFirmwareFilesystemConfig } from './firmware-config.mjs';
import { firmwareBoard, firmwareConsole, firmwareBoardHeader, validateEspMemoryProfile } from './firmware-boards.mjs';
import { withHostLock } from './host-lock.mjs';
import { asyncMemoryArgsFor, firmwareMemoryPlan, firmwareDisplayMemoryHeader, formatFirmwareAsyncMemory } from './firmware-async-memory.mjs';
import { asyncHotDumpArgs, asyncHotFragment, asyncHotPlacement, asyncHotRecord, asyncHotRefusal, checkAsyncHotReserve, linkAsyncHot } from './firmware-async-iram.mjs';
import { CORE_DEBUG_LEVELS, resolveFirmwareOptions, resolveFirmwarePerformance } from './firmware-options.mjs';
import { ensureUsbDfu } from './setup-usb-dfu.mjs';
import { selectedDriverHeader, driverSnapshot } from '../hardware/drivers.mjs';
import { prepareFirmwareWorkspace } from './firmware-rust-workspace.mjs';
import { firmwarePathPrefixes, firmwarePathPrefixRecord, firmwareMacroPrefixCmake } from './firmware-paths.mjs';
import { validateFirmwareFontSelection } from './firmware-font-policy.mjs';
import { firmwareFeatures, firmwareCargoSelection, firmwareRustSelection, firmwareOwnerTurn, firmwareInstructionCountArgs, firmwareComponents, flashListsEnabled, firmwareDriverPackages, firmwareNetworkSelection, firmwareNetworkSdkconfigOverlays, firmwareTouchProfileSources, firmwareConsoleFeatures } from './firmware-features.mjs';
import { firmwareWidgets, firmwareWidgetHeader } from './firmware-widgets.mjs';
import { firmwareStorage, firmwareStorageHeader, firmwareStoragePartitionCsv, firmwareStorageSelection } from './firmware-storage.mjs';
import { firmwareThreadStacks, firmwareThreadStackHeader } from './firmware-thread-stacks.mjs';
import { preparePthreadCompatibility } from './firmware-pthread.mjs';
import { firmwareAudioHeader, firmwareAudioSelection, firmwareAudioDriverDefines } from './firmware-audio.mjs';
import { firmwareAudioDecoders, prepareAudioDecoders } from './firmware-audio-decoders.mjs';
import { firmwareVideoDecoder, openH264MemoryOptions } from './firmware-video.mjs';
import { prepareVideoCodec } from './video-codec.mjs';
import { prepareOpenH264Codec } from './openh264-codec.mjs';
import { prepareH264Codec } from './h264-codec.mjs';
import { readSourceMap, annotateLlvmFile, firmwareDebugMap, packageHash } from './aot-debug.mjs';
import { buildPrelude, layoutHeader } from './aot-layout.mjs';
import { compileHardwareLoops, hardwareLoopFunctions, hardwareLoopsEnabled } from './firmware-hardware-loops.mjs';
import { helperReportFile, inspectNativeAudit, nativeAuditSummary } from './firmware-native-audit.mjs';
import { expectedAotLowering, readAotLowering, requireCurrentPackage, TYPED_AOT_ABI_VERSION } from './aot-lowering.mjs';
import { formatLoopReport, integerLoopArgs, integerLoopsEnabled, integerLoopSummary, readLlvmHeader, readLoopReport } from './aot-integer-loops.mjs';
import { firmwarePackageValidation, validateFirmwareImageHash, validateFirmwareImageIntegrityConfig } from './firmware-package-policy.mjs';
import { firmwareCxxPolicy, firmwareCxxSdkconfig, validateFirmwareCxxConfig } from './firmware-cxx.mjs';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const quote=value=>JSON.stringify(String(value).replaceAll('\\','/'));
function run(command,args,{env=process.env,cwd=root,capture=false}={}) {
	const result=spawnSync(command,args,{cwd,env,windowsHide:true,encoding:'utf8',stdio:capture?'pipe':'inherit',timeout:20*60*1000,maxBuffer:16*1024*1024});
	if(result.error)throw result.error;
	if(result.status!==0)throw new Error(`${basename(command)} failed (${result.status}): ${result.stderr??''}`);
	if(/ignoring invalid debug info/.test(result.stderr??''))throw new Error(`LLVM rejected source locations:\n${result.stderr}`);
	return result.stdout;
}
export function firmwareRustEnvironment(environment,{core=defaultFirmwareCore,threading=false,performance,pathPrefixes=[],psram=true}={}) {
	const env={...environment};
	if(performance) {
		// Set this variable only for the firmware cross-build, including build-std.
		// Keep the baseline target usable when switching back from speed builds.
		env.CARGO_PROFILE_RELEASE_OPT_LEVEL=performance.rustOptLevel;
		if(performance.rustOptLevel==='2')env.CARGO_TARGET_DIR=join(env.CARGO_TARGET_DIR,'opt2');
	}
	// ESP32-S3 hardware CAS cannot synchronize PSRAM. Use ESP-IDF's address-aware
	// __atomic helpers for Rust and build-std, including ordinary Arc allocations.
	// Append last so inherited target-feature flags cannot re-enable hardware CAS.
	const targetFlags = psram ? core.build.rustFlags : core.build.internalRamRustFlags ?? core.build.rustFlags;
	const flags=[...targetFlags,...(threading?['-Zemit-stack-sizes']:[])];
	// Remap only macro expansions (panic locations, file!()); compiler
	// diagnostics keep real paths. Paths may contain spaces, so these flags
	// need the 0x1f-separated variable.
	if(pathPrefixes.length) {
		flags.push(...pathPrefixes.map(({path,virtual})=>`--remap-path-prefix=${path}=${virtual}`),'--remap-path-scope=macro');
		if(env.CARGO_ENCODED_RUSTFLAGS===undefined)env.CARGO_ENCODED_RUSTFLAGS=(env.RUSTFLAGS??'').split(/\s+/).filter(Boolean).join('\x1f');
		delete env.RUSTFLAGS;
	}
	if(env.CARGO_ENCODED_RUSTFLAGS!==undefined)
		env.CARGO_ENCODED_RUSTFLAGS=[...(env.CARGO_ENCODED_RUSTFLAGS?[env.CARGO_ENCODED_RUSTFLAGS]:[]),...flags].join('\x1f');
	else env.RUSTFLAGS=[...(env.RUSTFLAGS?[env.RUSTFLAGS]:[]),...flags].join(' ');
	return env;
}
function firmwarePanicSites({panicSites='device',mode='aot'}) {
	if(!['device','host'].includes(panicSites))throw new Error('--panic-sites must be device or host');
	if(panicSites==='host'&&mode!=='aot')throw new Error('--panic-sites host requires --mode aot');
	return panicSites;
}
// A package is often passed to the builder from a workspace or another app.
// Only the current app may supply implicit defaults. Never walk up the tree or
// discover a manifest next to a downloaded .uvm package.
function firmwareProject(input, selected) {
	const explicit = selected !== undefined;
	const location = resolve(selected ?? '.');
	const file = explicit && basename(location) === 'silicts.json' ? location : join(location, 'silicts.json');
	const root = dirname(file);
	if (!explicit) {
		const outside = part => isAbsolute(part) || part === '..' || part.startsWith('..' + sep);
		if (outside(relative(root, input)) || !existsSync(file)) return;
		if (existsSync(input) && outside(relative(realpathSync(root), realpathSync(input)))) return;
	}
	const project = readProject(file, { root, explicit: true });
	if (!explicit && project.kind !== 'app') return;
	if (project.diagnostics.length)
		throw new Error(file + ': ' + project.diagnostics.map(d => d.messageText).join('\n'));
	if (project.kind !== 'app') throw new Error('--project requires a schema version 1 app in silicts.json');
	if (!explicit && !project.build) return;
	return project;
}

export function firmwareBoardForPackage(application, options) {
	const board = firmwareBoard(application);
	if (options.target !== undefined && options.target !== board.id)
		throw new Error('Firmware --target must match the compiled package target; rebuild the .uvm package for that board');
	if (options.projectTarget !== undefined && options.projectTarget !== board.id)
		throw new Error('silicts.json target ' + options.projectTarget + ' does not match the compiled package target ' +
			board.id + '. Rebuild the .uvm package for the project board.');
	return board;
}

export function parseFirmware(args) {
	const options={command:'firmware',mode:'aot',opt:'2',console:'uart',coreDebugLevel:'info',cpuFrequency:'highest',usbDfuOnBoot:false,setup:false,testMode:false,panicSites:'device'};
	const names={'--project':'project','-o':'output','--output':'output','--target':'target','--mode':'mode','--opt':'opt','--console':'console','--core-debug-level':'coreDebugLevel','--cpu-frequency':'cpuFrequency','--performance-profile':'performanceProfile','--icache':'icache','--usb-dfu-on-boot':'usbDfuOnBoot','--panic-sites':'panicSites','--integer-loops':'integerLoops','--async-hot-path':'asyncHotPath','--hardware-loops':'hardwareLoops','--flash-lists':'flashLists','--h264-decoder':'h264Decoder'};
	const switches={'--setup':'setup','--profile':'profile','--test-mode':'testMode'};
	const seen=new Set();
	for(let index=0;index<args.length;index++) {
		const argument=args[index];
		if(Object.hasOwn(switches,argument)){const key=switches[argument];if(seen.has(key))throw new Error(`Repeated ${argument}`);seen.add(key);options[key]=true;}
		else if(Object.hasOwn(names,argument)){const key=names[argument];if(seen.has(key))throw new Error(`Repeated ${argument}`);seen.add(key);const value=args[++index];if(!value||value.startsWith('-'))throw new Error(`Missing value for ${argument}`);options[key]=value;}
		else if(argument.startsWith('-'))throw new Error(`Unknown firmware option: ${argument}`);
		else if(options.input)throw new Error(`Unexpected argument: ${argument}`);else options.input=resolve(argument);
	}
	if(!options.input)throw new Error('firmware requires a compiled .uvm package');
	const project = firmwareProject(options.input, options.project);
	if (project) {
		options.projectRoot = project.root;
		// Only a path needs resolving to an ID. Never substitute a board's
		// current wiring or chip settings for the verified package's snapshot.
		options.projectTarget = /[\\/]|[.](json|ts)$/.test(project.target)
			? loadBoard(project.target, { project: project.root }).id : project.target;
		if (options.target !== undefined && options.target !== options.projectTarget)
			throw new Error('Firmware --target must match the silicts.json target ' + options.projectTarget);
		for (const [key, value] of Object.entries(project.build ?? {})) {
			if (!seen.has(key)) options[key] = typeof value === 'number' ? String(value) : value;
		}
	}
	if(options.target!==undefined)firmwareBoard(options.target);
	if (!seen.has('console') && project?.build?.console === undefined) options.defaultConsole = true;
	if(!['aot','vm'].includes(options.mode))throw new Error('--mode must be aot or vm');
	firmwarePanicSites(options);
	if(options.integerLoops!==undefined) {
		if(!['on','off'].includes(options.integerLoops))throw new Error('--integer-loops must be on or off');
		if(options.mode!=='aot')throw new Error('--integer-loops requires --mode aot');
	}
	if(options.asyncHotPath!==undefined) {
		if(!['flash','iram'].includes(options.asyncHotPath))throw new Error('--async-hot-path must be flash or iram');
		if(options.mode!=='aot')throw new Error('--async-hot-path requires --mode aot');
	}
	hardwareLoopsEnabled(options.hardwareLoops,options.mode);
	flashListsEnabled(options.flashLists,options.mode);
	if(!['0','1','2','3','s','z'].includes(options.opt))throw new Error('--opt must be 0, 1, 2, 3, s, or z');
	if(!['uart','usb','none'].includes(options.console))throw new Error('--console must be uart, usb, or none');
	if(!CORE_DEBUG_LEVELS.includes(options.coreDebugLevel))throw new Error('--core-debug-level must be none, error, warn, info, debug, or verbose');
	if(options.cpuFrequency!=='highest'&&!Object.values(CHIP_PROFILES).some(chip=>chip.cpuFrequenciesMHz?.some(mhz=>String(mhz)===options.cpuFrequency)))
		throw new Error('--cpu-frequency must be highest or a supported chip frequency in MHz');
	resolveFirmwarePerformance(options);
	if(options.h264Decoder!==undefined)firmwareVideoDecoder({},options.h264Decoder);
	if(typeof options.usbDfuOnBoot!=='boolean') {
		if(!['enable','disable'].includes(options.usbDfuOnBoot))throw new Error('--usb-dfu-on-boot must be enable or disable');
		options.usbDfuOnBoot=options.usbDfuOnBoot==='enable';
	}
	if(options.testMode&&options.console==='none')throw new Error('--test-mode needs a console; select --console uart or --console usb');
	if(options.usbDfuOnBoot&&options.console==='usb')throw new Error('USB DFU cannot share the internal USB PHY with --console usb; select --console uart or --console none');
	return options;
}
export async function packFirmwareAssets(input,assets,directory,flashLayout='reference-3m') {
	const layout=firmwareFlashLayout(flashLayout);
	const chunks=[],entries=[];let size=0;
	const source=await realpath(dirname(input));
	for(const asset of assets.filter(asset=>asset.storage==='external')) {
		if(!/^assets\/[a-f0-9]{64}\.(?:rgba8|rgb565|rgb565a8|bin|ttf)$/.test(asset.path))throw new Error('Invalid external asset path');
		const file=join(source,asset.path),info=await lstat(file),actual=await realpath(file);
		if(!info.isFile()||info.isSymbolicLink()||!actual.startsWith(source+sep)||info.size!==asset.byteLength||info.size>4*1024*1024)throw new Error(`Invalid firmware asset ${asset.path}`);
		const bytes=await readFile(file);if(crc32(bytes)!==(asset.crc32??asset.checksum))throw new Error(`Asset checksum mismatch: ${asset.path}`);
		if(entries.some(([path])=>path===asset.path))continue;
		if(asset.path.endsWith('.ttf')) {
			// Validate exactly the bytes going into assets.bin, not a second read
			// of an application file that could change between pack and AOT.
			const snapshot=join(directory,'font-validation',asset.path);
			await mkdir(dirname(snapshot),{recursive:true});await writeFile(snapshot,bytes);
		}
		const pad=(4-size%4)%4;if(pad){chunks.push(Buffer.alloc(pad,0xff));size+=pad;}
		if(size+bytes.length>layout.assetsBytes)throw new Error(`External assets exceed the ${layout.name} flash asset partition (${size+bytes.length} required, ${layout.assetsBytes} available); persistent filesystem partitions will not be moved`);
		entries.push([asset.path,size,bytes.length]);chunks.push(bytes);size+=bytes.length;
	}
	await writeFile(join(directory,'assets.bin'),Buffer.concat(chunks));
	await writeFile(join(directory,'assets.rs'),'// uVM generated flash resource table.\npub static ASSETS: &[(&str,u32,usize)] = &[\n'+entries.map(([path,offset,length])=>`\t(${JSON.stringify(path)},${offset},${length}),`).join('\n')+'\n];\n');
	return {entries,bytes:size};
}
async function files(directory, extension = '.c') {
	const result=[];for(const entry of await readdir(directory,{withFileTypes:true})) {
		const file=join(directory,entry.name);if(entry.isDirectory())result.push(...await files(file,extension));else if(entry.name.endsWith(extension))result.push(file);
	}return result;
}
async function generateProject(directory,tools,native,rustLibrary,object,features,board,console,buildOptions,usbDfu,storage,storageSelection,guiWidgets,threadStacks,projectRoot,driverPolicies,audio,audioSelection,audioDecoders,decoderDependency,videoDecoder,videoDependency,h264Dependency,touchProfileSources,consoleInput,diagnosticFeatures,nativeImports,pathPrefixes=[],asyncHot,memoryHeader) {
	const {gui,network}=features;
	const core=firmwareCore(board.chip),platform=join(root,core.platformSources);
	const component=firmwareComponents(features,{chip:board.chip,psram:Boolean(resolveBoardMemory(board).psram),arduino:native.needsArduino,usbDfu:Boolean(usbDfu),nativeLibraries:projectLibraryIds(native.libraries),nativeImports,project:projectRoot,policies:driverPolicies,audioDecoders,videoDecoder});
	component.defines.push('SILICTS_TARGET_NAME="'+core.name+'"');
	if(consoleInput)component.defines.push('UVM_CONSOLE_INPUT');
	if(features.audio)component.defines.push(...firmwareAudioDriverDefines(audio,audioSelection));
	if(diagnosticFeatures.includes('test-control'))component.sources.push('uvm_test_control.c');
	const project=join(directory,'project'),main=join(project,'main');await mkdir(main,{recursive:true});
	// This is a generated project. Re-derive configuration when a package changes
	// libraries or execution mode instead of retaining stale Arduino settings.
	await unlink(join(project,'sdkconfig')).catch(error=>{if(error.code!=='ENOENT')throw error;});
	let defaults=await readFile(join(platform,!resolveBoardMemory(board).psram?'sdkconfig.basic.defaults':'sdkconfig.defaults'),'utf8');
	const cxx=firmwareCxxPolicy({chip:board.chip,nativeLibraries:projectLibraryIds(native.libraries),driverPackages:firmwareDriverPackages(features,{chip:board.chip,project:projectRoot,policies:driverPolicies}),arduino:native.needsArduino,canvas2d:guiWidgets?.canvas2d===true});
	defaults=mergeFirmwareSdkconfig(defaults,firmwareCxxSdkconfig(cxx));
	if(network)defaults=mergeFirmwareSdkconfig(defaults,await readFile(join(platform,firmwareMemoryOverlay('sdkconfig.network.defaults',board)),'utf8'));
	if(features.filesystem)defaults=mergeFirmwareSdkconfig(defaults,await readFile(join(platform,'sdkconfig.filesystem.defaults'),'utf8'));
	if(features.threading)defaults=mergeFirmwareSdkconfig(defaults,await readFile(join(platform,firmwareMemoryOverlay('sdkconfig.threading.defaults',board)),'utf8'));
	for(const overlay of firmwareNetworkSdkconfigOverlays(features,nativeImports,native.platformNeeds))defaults=mergeFirmwareSdkconfig(defaults,await readFile(join(platform,firmwareMemoryOverlay(overlay,board)),'utf8'));
	defaults=mergeFirmwareSdkconfig(defaults,firmwareBoardSdkconfig(board,console,buildOptions));
	if(native.needsArduino) {
		defaults=mergeFirmwareSdkconfig(defaults,CORE_DEBUG_LEVELS.map(level=>`CONFIG_ARDUHAL_LOG_DEFAULT_LEVEL_${level.toUpperCase()}=${level===buildOptions.coreDebugLevel?'y':'n'}`).join('\n')+'\nCONFIG_ARDUHAL_ESP_LOG=n\n');
		const kconfig=await readFile(join(tools.arduino,'Kconfig.projbuild'),'utf8');
		const available=[...kconfig.matchAll(/^config ARDUINO_SELECTIVE_(\w+)$/gm)].map(match=>match[1]).filter(name=>name!=='COMPILATION');
		const selected=new Set(native.arduinoLibraries??[]);
		for(const name of selected)if(!available.includes(name))throw new Error(`Arduino core has no built-in library ${name}`);
		defaults+='\nCONFIG_ARDUINO_SELECTIVE_COMPILATION=y\n'+available.map(name=>`CONFIG_ARDUINO_SELECTIVE_${name}=${selected.has(name)?'y':'n'}`).join('\n')+'\n';
	}
	await writeFile(join(project,'sdkconfig.defaults'),defaults);
	await writeFile(join(main,'uvm_board_config.h'),firmwareBoardHeader(board)+memoryHeader);
	const selectedDrivers=firmwareDriverPackages(features,{chip:board.chip,project:projectRoot,policies:driverPolicies});
	if(gui)await writeFile(join(main,'uvm_selected_driver.h'),selectedDriverHeader(selectedDrivers.find(item=>item.driver.kind==='display'),board));
	if(gui)await writeFile(join(main,'uvm_lvgl_widgets.h'),firmwareWidgetHeader(guiWidgets));
	if(features.audio)await writeFile(join(main,'uvm_audio_config.h'),firmwareAudioHeader(audio,selectedDrivers.find(item=>item.driver.kind==='audio'),audioSelection,{nativeLibraries:native.libraries,nativeLibraryNeeds:native.platformNeeds,arduino:native.needsArduino}));
	if(features.filesystem)await writeFile(join(main,'uvm_fs_config.h'),firmwareStorageHeader(storage,storageSelection));
	if(features.threading)await writeFile(join(main,'uvm_thread_config.h'),firmwareThreadStackHeader(threadStacks));
	// Preserve stack records in the analysis objects/archive, not in the final
	// firmware ELF. The IDF linker otherwise warns for every metadata section.
	if(features.threading)await writeFile(join(main,'uvm_thread_stacks.ld'),'/* SilicTS build-only stack metadata. */\nSECTIONS { /DISCARD/ : { *(.stack_sizes) } }\nINSERT AFTER .flash.text;\n');
	await copyFile(join(platform,'main/Kconfig.projbuild'),join(main,'Kconfig.projbuild'));
	const layout=selectFirmwareFlashLayout(features,{audioDecoders,videoDecoder,flashSizeMiB:board.firmware.flashSizeMiB});
	const partitionFile = {
		'compact-1536k': 'partitions-small.csv',
		'compact-3m': 'partitions-compact.csv',
		'media-6m': 'partitions-media.csv',
		'network-4m': 'partitions-network.csv',
		'reference-3m': 'partitions.csv',
	}[layout.name];
	await writeFile(join(project,'partitions.csv'),firmwareStoragePartitionCsv(await readFile(join(platform,partitionFile),'utf8'),storage));
	const components=[...(native.needsArduino?[tools.arduino]:[]),...(usbDfu?[usbDfu.componentDirectory]:[])];
	const extra=components.length?`set(EXTRA_COMPONENT_DIRS ${components.map(quote).join(' ')})\n`:'';
	const pthreadCompatibility=await preparePthreadCompatibility(tools.env.IDF_PATH,project);
	await writeFile(join(project,'CMakeLists.txt'),`# uVM generated ESP-IDF project.\ncmake_minimum_required(VERSION 3.16)\n${extra}set(COMPONENTS main)\ninclude($ENV{IDF_PATH}/tools/cmake/project.cmake)\n${firmwareMacroPrefixCmake(pathPrefixes,tools.paths,{directory,projectRoot,platform:core.platform})}project(uvm_firmware)\n${pthreadCompatibility}${firmwareHeapCmake(buildOptions.performance)}`);
	const lvgl=tools.env.UVM_LVGL_SOURCE??join(tools.paths.vendorRoot,'vendor','lvgl');
	const sources=[...component.sources.map(file=>isAbsolute(file)?file:join(platform,'main',file)),...native.sources];
	if(gui) {
		const cacheBytes=Number(process.env.UVM_TTF_CACHE_BYTES??8192);
		if(!Number.isInteger(cacheBytes)||cacheBytes<0||cacheBytes>65536)throw new Error('UVM_TTF_CACHE_BYTES must be an integer within 0..65536');
		component.defines.push(`UVM_TTF_CACHE_BYTES=${cacheBytes}`);
		const tinyTtf=join(main,'tiny-ttf');
		run(tools.python,[join(root,'platforms/lvgl/prepare_tiny_ttf.py'),lvgl,tinyTtf],{env:tools.env});
		sources.push(join(root,'platforms/lvgl/native/uvm_lvgl.c'),
			...(await files(join(lvgl,'src'))).filter(file=>file!==join(lvgl,'src/libs/tiny_ttf/lv_tiny_ttf.c')),
			join(tinyTtf,'lv_tiny_ttf.c'));
		if(guiWidgets?.canvas2d)sources.push(...await files(join(lvgl,'src/libs/thorvg'),'.cpp'));
	}
	if(h264Dependency)sources.push(...h264Dependency.sources);
	const includes=[main,...selectedDrivers.flatMap(({driver})=>driver.halDirectories),join(platform,'main'),...(nativePlatform(core).hal??[]).map(bus=>join(platform,'hal',bus)),...(gui?[join(root,'platforms/lvgl/native'),lvgl]:[]),...native.includeDirectories,...(decoderDependency?.includeDirectories??[]),...(videoDependency?.includeDirectories??[]),...(h264Dependency?.includeDirectories??[]),...selectedDrivers.flatMap(({driver,native})=>native.includeDirectories.map(file=>resolve(driver.baseDirectory,file)))];
	if(usbDfu)includes.push(join(platform,'main/usb-dfu'));
	// Pinned IDF 5.5.1 header enumeration adapter; the C file guards this version.
	if(component.defines.includes('UVM_WITH_HTTP_SERVER'))includes.push(join(tools.env.IDF_PATH,'components/esp_http_server/src'),join(tools.env.IDF_PATH,'components/esp_http_server/src/port/esp32'));
	if(asyncHot)await writeFile(join(main,'uvm_async_hot.lf'),asyncHotFragment(asyncHot,core));
	await writeFile(join(main,'CMakeLists.txt'),`# uVM generated firmware component.\nidf_component_register(SRCS\n${sources.map(quote).join('\n')}\nINCLUDE_DIRS ${[...new Set(includes)].map(quote).join(' ')}\nREQUIRES ${component.requires.join(' ')}${asyncHot?'\nLDFRAGMENTS "uvm_async_hot.lf"':''})\ntarget_compile_definitions(\${COMPONENT_LIB} PRIVATE ${[...component.defines,...native.defines].map(quote).join(' ')})\ntarget_compile_options(\${COMPONENT_LIB} PRIVATE -Wno-error)\nadd_prebuilt_library(uvm_rust ${quote(rustLibrary)} REQUIRES main newlib pthread vfs)\ntarget_link_libraries(\${COMPONENT_LIB} INTERFACE uvm_rust ${object?quote(object):''})\n`);
	// Keep the selected HAL local to each driver, even in a combined GUI build.
	for(const {driver,native:binding} of selectedDrivers)if(driver.halDefines.length){
		const files=binding.sources.map(file=>quote(resolve(driver.baseDirectory,file)));
		await appendFile(join(main,'CMakeLists.txt'),`set_property(SOURCE ${files.join(' ')} APPEND PROPERTY COMPILE_DEFINITIONS ${driver.halDefines.map(quote).join(' ')})\n`);
	}
	if(touchProfileSources.length)await appendFile(join(main,'CMakeLists.txt'),`# Touch counters only: preserve selected source fingerprints and omit function instrumentation.\nset_property(SOURCE ${touchProfileSources.map(quote).join(' ')} APPEND PROPERTY COMPILE_DEFINITIONS UVM_PROFILE)\n`);
	if(decoderDependency)await appendFile(join(main,'CMakeLists.txt'),`# Selected native MP3/AAC only; no registry, simple decoder or whole-archive linkage.\nadd_prebuilt_library(silicts_audio_decoders ${quote(decoderDependency.library)} REQUIRES main)\ntarget_link_libraries(\${COMPONENT_LIB} INTERFACE silicts_audio_decoders)\n`);
	if(videoDependency)await appendFile(join(main,'CMakeLists.txt'),`# Native JPEG decoder only; section garbage collection omits the encoder.\nadd_prebuilt_library(silicts_video_decoder ${quote(videoDependency.library)} REQUIRES main)\ntarget_link_libraries(\${COMPONENT_LIB} INTERFACE silicts_video_decoder)\n`);
	if(videoDecoder.openh264)await appendFile(join(main,'CMakeLists.txt'),`# Private options for pinned OpenH264 decoder sources only.\nset_property(SOURCE ${h264Dependency.sources.map(quote).join(' ')} APPEND PROPERTY COMPILE_OPTIONS ${h264Dependency.flags.join(' ')} -fstack-usage)\n`);
	if(h264Dependency?.library)await appendFile(join(main,'CMakeLists.txt'),`# H.264 software decoder only.\nadd_prebuilt_library(silicts_h264_decoder ${quote(h264Dependency.library)} REQUIRES main)\ntarget_link_libraries(\${COMPONENT_LIB} INTERFACE silicts_h264_decoder)\n`);
	if(guiWidgets?.canvas2d)await appendFile(join(main,'CMakeLists.txt'),`# Pinned path rasterizer only; no SVG/Lottie loaders.\nset_source_files_properties(${sources.filter(file=>file.endsWith('.cpp')&&file.includes('thorvg')).map(quote).join(' ')} PROPERTIES COMPILE_OPTIONS "-include;${join(root,'platforms/lvgl/native/thorvg_config.h').replaceAll('\\','/')};-DTVG_STATIC;-fno-exceptions;-fno-rtti")\n`);
	if(native.sources.length)await appendFile(join(main,'CMakeLists.txt'),`# Upstream TFT busy-wait macros are intentionally followed by another statement.\nset_source_files_properties(${native.sources.map(quote).join(' ')} PROPERTIES COMPILE_OPTIONS "-Wno-error=misleading-indentation")\n`);
	if(videoDecoder.openh264 && !resolveBoardMemory(board).psram)await appendFile(join(main,'CMakeLists.txt'),openH264MemoryOptions(h264Dependency,quote));
	if(features.threading)await appendFile(join(main,'CMakeLists.txt'),`target_link_options(\${COMPONENT_LIB} INTERFACE "LINKER:-T,${join(main,'uvm_thread_stacks.ld').replaceAll('\\','/')}")\n`);
	if(usbDfu)await appendFile(join(main,'CMakeLists.txt'),`idf_component_get_property(silicts_tinyusb_lib tinyusb COMPONENT_LIB)\ntarget_include_directories(\${silicts_tinyusb_lib} PRIVATE ${quote(join(platform,'main/usb-dfu'))})\n`);
	if(native.needsArduino)await appendFile(join(main,'CMakeLists.txt'),`# Keep Arduino and native-library log macros on the selected ESP-IDF console.\nidf_component_get_property(silicts_arduino_lib arduino-esp32 COMPONENT_LIB)\ntarget_compile_definitions(\${silicts_arduino_lib} PUBLIC CORE_DEBUG_LEVEL=${CORE_DEBUG_LEVELS.indexOf(buildOptions.coreDebugLevel)} USE_ESP_IDF_LOG)\n`);
	return project;
}

// Preserve links between the notices pinned alongside the selected driver's sources.
export async function stageDriverNotices(destination, packages) {
	for (const { driver, native } of packages) {
		const notices = ['LICENSE', 'NOTICE.md'].filter(file => native.files.includes(file));
		if (!notices.length) continue;
		const folder = join(destination, driver.kind + '-' + driver.id);
		await mkdir(folder, { recursive: true });
		for (const file of notices) await copyFile(join(driver.baseDirectory, file), join(folder, file));
	}
}

export async function buildFirmware(options, { bundledEmitter = false, tools: installedTools } = {}) {
	const input=resolve(options.input),mode=options.mode??'aot';
	let consoleMode=options.console??'uart';
	const opt=options.opt??'2';
	if(!['0','1','2','3','s','z'].includes(opt))throw new Error('--opt must be 0, 1, 2, 3, s, or z');
	if(extname(input).toLowerCase()!=='.uvm'||!['aot','vm'].includes(mode))throw new Error('Invalid firmware input or mode');
	// Fast-only typed bodies carry integer loop versions. The builder always
	// records the coverage report; --integer-loops off or UVM_AOT_INTEGER_LOOPS=0
	// keeps the binary64 loops for the board A/B comparison.
	const fastOnly=mode==='aot';
	if(!fastOnly&&options.integerLoops!==undefined)throw new Error('--integer-loops requires --mode aot');
	const integerLoops=fastOnly?integerLoopsEnabled(options.integerLoops):undefined;
	const flashLists=flashListsEnabled(options.flashLists,mode);
	const panicSites=firmwarePanicSites(options);
	if(options.target!==undefined)firmwareBoard(options.target);
	if(!['uart','usb','none'].includes(consoleMode))throw new Error('--console must be uart, usb, or none');
	const directory=resolve(options.output??join(dirname(input),`${basename(input,'.uvm')}-firmware`));
	if(directory===dirname(input))throw new Error('Firmware output must be a dedicated build directory');
	const binary=await readFirmwarePackage(input);
	const packageVersion=requireCurrentPackage(binary);
	const expectedLowering=mode==='aot'?expectedAotLowering(packageVersion):undefined;
	const sourceMap=await readSourceMap(input,binary);
	await prepareFirmwareDirectory(directory);
	const buildLock=join(directory,'.build.lock');
	const lock=await open(buildLock,'wx').catch(error=>{if(error.code==='EEXIST')throw new Error(`Firmware output is locked: ${directory}. Check for another build before removing .build.lock.`);throw error;});
	try {
	await lock.writeFile(String(process.pid));
	const packaged=join(directory,'application.uvm');await writeFile(packaged,binary);
	if(sourceMap)await writeFile(`${packaged}.map.json`,JSON.stringify(sourceMap)+'\n');
	else await unlink(`${packaged}.map.json`).catch(error=>{if(error.code!=='ENOENT')throw error;});
	const hostTarget=process.env.CARGO_TARGET_DIR?resolve(root,process.env.CARGO_TARGET_DIR):join(root,'target');
	const {emitter,ownershipAudit}=await selectEmitter(hostTarget,fastOnly);
	if(!ownershipAudit && !bundledEmitter)run('cargo',['build','--release','-p','uvm-aot']);
	const projectRoot=resolve(options.projectRoot??process.cwd());
	const registry=await nativeRegistryForProject(projectRoot,{directory:join(directory,'all-native')});
	// Async storage depends on the target ABI. With multiple ABIs, discover
	// the frozen chip through the verifier before asking for layout details.
	const describe=(args)=>JSON.parse(run(emitter,[packaged,'--describe',...args,'--native-registry',registry.registryTsv],{capture:true}));
	const abi=firmwareCores.length===1?firmwareCores[0]:firmwareCore(describe([]).application.chip);
	if (abi.build.backend === 'teensy') {
		const description = describe(['--target-triple', abi.build.targetTriple]);
		const board = firmwareBoardForPackage(description.application, options);
		const { buildTeensy } = await import('./firmware-teensy.mjs');
		return await buildTeensy({ directory, binary, description, board, options, tools: installedTools });
	}
	const {asyncInputs,...description}=describe(asyncMemoryArgsFor(abi));
	const board=firmwareBoardForPackage(description.application,options);
	if (!board.firmware.consoleUart && (options.defaultConsole || options.console === undefined)) consoleMode='none';
	if (options.testMode && consoleMode==='none') throw new Error('--test-mode needs an available console');
	const consoleConfig=firmwareConsole(consoleMode,board);
	const core=firmwareCore(board.chip),{rustTarget}=core.build;
	if(core!==abi)throw new Error('Firmware chip differs from the verified package ABI');
	const tools=installedTools ?? await ensureEspTools({setup:options.setup,core});
	if(tools.coreId!==undefined&&tools.coreId!==core.id)throw new Error('Toolchain does not match the compiled package chip');
	const hardwareLoops=core.build.hardwareLoops && hardwareLoopsEnabled(options.hardwareLoops,mode);
	const buildOptions=resolveFirmwareOptions({...options,console:consoleMode},board);
	const features=firmwareFeatures(description),{gui,network}=features;
	validateEspMemoryProfile(board, features, options);
	if(options.hardwareLoops==='on'&&!core.build.hardwareLoops)throw new Error('Hardware loops unavailable on '+core.name);
	// Link exactly the font faces a style can select (a bold face only for bold styles).
	const fontSelection=validateFirmwareFontSelection(description);
	const audioDecoders=firmwareAudioDecoders(description);
	const videoDecoder=firmwareVideoDecoder(description,options.h264Decoder);
	const storage=firmwareStorage(description,board.firmware.flashSizeMiB*1024*1024,board.chip);
	const driverPolicies=description.application?.boardPolicy?.drivers??[];
	const selectedDrivers=firmwareDriverPackages(features,{chip:board.chip,project:projectRoot,policies:driverPolicies});
	if(selectedDrivers.some(({driver})=>driver.kind==='audio'&&driver.vendor))throw new Error('Unsupported selected audio vendor dependency');
	const selectedTouch=selectedDrivers.find(item=>item.driver.kind==='touch');
	const touchProfileSources=firmwareTouchProfileSources(selectedTouch);
	// Keep notices beside the firmware, outside the flashed image.
	await mkdir(join(directory,'licenses'),{recursive:true});
	await copyFile(join(root,'LICENSE'),join(directory,'licenses','SilicTS-LICENSE'));
	await stageDriverNotices(join(directory,'licenses'),selectedDrivers);
	let decoderDependency;
	if(audioDecoders.codecs.length){
		decoderDependency=await prepareAudioDecoders({python:tools.python,setup:options.setup});
		await copyFile(decoderDependency.license,join(directory,'licenses','esp_audio_codec-LICENSE'));
		await copyFile(decoderDependency.readme,join(directory,'licenses','esp_audio_codec-README.md'));
	}
	let h264Dependency;
	if(videoDecoder.h264){
		if(!gui)throw new Error('Native H.264 presentation requires a display');
		h264Dependency=await (videoDecoder.openh264?prepareOpenH264Codec:prepareH264Codec)({python:tools.python,setup:options.setup});
		if(videoDecoder.openh264){
			for(const file of h264Dependency.licenses)await copyFile(file,join(directory,'licenses','openh264-'+basename(file)));
		}else await copyFile(h264Dependency.license,join(directory,'licenses','esp_h264-LICENSE'));
	}
	let videoDependency;
	if(videoDecoder.backend==='esp_new_jpeg-software'){
		if(!gui)throw new Error('Native JPEG presentation requires a display');
		videoDependency=await prepareVideoCodec({python:tools.python,setup:options.setup});
		await copyFile(videoDependency.license,join(directory,'licenses','esp_new_jpeg-LICENSE'));
	}
	await writeFile(join(directory,'drivers.json'),JSON.stringify(selectedDrivers.map(({driver})=>driverSnapshot(driver)),null,'\t')+'\n');
	// Diagnostic features, and whether the build reads console commands (the
	// Cargo console-input feature and the UVM_CONSOLE_INPUT C define together).
	const {features:diagnosticFeatures,consoleInput}=firmwareConsoleFeatures(options,touchProfileSources);
	// Headless firmware does not depend on LVGL sources or its embedded fonts.
	if(gui&&!process.env.UVM_LVGL_SOURCE)await ensureLvgl({python:tools.python,setup:options.setup});
	const layout=selectFirmwareFlashLayout(features,{audioDecoders,videoDecoder,flashSizeMiB:board.firmware.flashSizeMiB});
	const native=await prepareNativeBuild(projectRoot,{target:core.id,directory:join(directory,'native'),usedImports:(description.nativeImports??[]).map(binding=>binding.name)});
	const bridgeOptions={mode,nativeLibraries:native.libraries,nativeLibraryNeeds:native.platformNeeds,arduino:native.needsArduino};
	const audioSelection=firmwareAudioSelection(description,bridgeOptions);
	const storageSelection=firmwareStorageSelection({...bridgeOptions,nativeImports:description.nativeImports});
	// Selected native transports, including whether the HTTP server is linked
	// and whether a linked native library keeps lwIP's IPv6.
	const networkSelection=network?firmwareNetworkSelection(features,description.nativeImports??[],native.platformNeeds):undefined;
	if(options.profile)native.defines.push('UVM_PROFILE');
	if(mode==='aot'&&description.asyncCheckpoints===true)native.defines.push('UVM_ASYNC_IDLE_ACK');
	const guiWidgets=firmwareWidgets(description,{nativeLibraries:projectLibraryIds(native.libraries),libraryNeeds:native.platformNeeds});
	if(buildOptions.usbDfuOnBoot&&native.needsArduino)throw new Error('USB DFU on boot cannot currently be combined with Arduino native libraries; use --usb-dfu-on-boot disable');
	if(native.needsArduino)Object.assign(tools,await ensureEspTools({setup:options.setup,arduino:true,core}));
	validateFirmwareHardware(description,native,consoleMode);
	const usbDfu=buildOptions.usbDfuOnBoot?await ensureUsbDfu({setup:options.setup,python:tools.python,environment:tools.env}):null;
	const assetData=await packFirmwareAssets(input,[...(description.assets??[]),...(description.resources??[]),...(description.fonts??[])],directory,layout.name);
	// Check font structure with the same native-parser profile used by the
	// simulator. CRC alone is only integrity, not a font safety check.
	const fontRoot=join(directory,'font-validation');
	if(description.fonts?.length) {
		await mkdir(fontRoot,{recursive:true});
		run(emitter,[packaged,'--describe','--validate-fonts','--asset-root',fontRoot,'--native-registry',native.registryTsv],{capture:true});
	}
	const app=join(directory,'application.rs'),ir=join(directory,'application.ll'),object=join(directory,'application.o');
	// Fixed AOT firmware links the stripped image the emitter derives from the
	// fully verified package: no instruction bytes or exception records.
	const fixedImage=join(directory,'application.fixed');
	if(mode!=='aot')await unlink(fixedImage).catch(error=>{if(error.code!=='ENOENT')throw error;});
	const nativeArgs=['--native-registry',native.registryTsv,'--native-module',native.registryRust];
	const loopsFile=join(directory,'application.loops.json');
	if(!fastOnly)await unlink(loopsFile).catch(error=>{if(error.code!=='ENOENT')throw error;});
	// Pick one counter policy for LLVM and Cargo. readAotLowering verifies
	// the emitter selected this exact ABI before any firmware is linked.
	const ownerTurn=firmwareOwnerTurn(expectedLowering,description,native.libraries,consoleInput);
	const callbackCandidates=fastOnly&&!ownerTurn.instructionCount&&!features.threading&&!options.profile&&description.ownerTurn?.asyncImports===0&&native.plainCallbacks?.size
		? description.nativeImports.flatMap(({name},id)=>native.plainCallbacks.has(name)?[id]:[]) : [];
	const inspect=(tool,args)=>run(join(dirname(tools.gcc),basename(tools.gcc).replace(/gcc(\.exe)?$/,tool+'$1')),args,{env:tools.env,capture:true});
	let lowering,loopReport,prelude,hardwareLoopNames;
	const typed=expectedLowering?.aotAbiVersion===TYPED_AOT_ABI_VERSION;
	if(mode==='aot'||features.threading) {
		run(emitter,[packaged,'--emit-llvm',ir,
			...(ownershipAudit?['--ownership-proof',ownershipAudit.proof]:[]),
			...(typed?['--emit-layout',join(directory,layoutHeader)]:[]),...(mode==='aot'?['--emit-registration',app,'--fixed-firmware','--emit-fixed-image',fixedImage,...firmwareInstructionCountArgs(ownerTurn),...directCallbackArgs(callbackCandidates),...(flashLists?['--flash-lists']:[]),...(description.fonts?.length?['--asset-root',fontRoot]:[])]:[]),...(fastOnly?integerLoopArgs({report:loopsFile,enabled:integerLoops,fixed:true}):[]),'--target-triple',core.build.targetTriple,...nativeArgs]);
		if(mode==='aot')lowering=await readAotLowering(ir,binary);
		if(fastOnly)loopReport=readLoopReport(await readFile(loopsFile,'utf8'),{llvm:await readLlvmHeader(ir),enabled:integerLoops});
		await annotateLlvmFile(ir,firmwareDebugMap(sourceMap));
		// Xtensa L32R literals have a bounded reach. Per-function sections keep
		// each AOT function and its literal pool together in larger SDK programs.
		const targetFlags=['--target='+core.build.targetTriple,...(core.build.clangFlags??['-mcpu='+core.cpu])];
		if(typed)prelude=await buildPrelude(directory,args=>run(tools.clang,[...targetFlags,...args],{env:tools.env,capture:true}));
		const codeFlags=[...(prelude?.link??[]),'-Wno-override-module','-ffunction-sections','-fdata-sections',...(features.threading?['-fstack-size-section']:[]),`-O${opt}`];
		const compile=args=>run(tools.clang,[...targetFlags,...args],{env:tools.env,capture:true});
		if(hardwareLoops) {
			const assembly=join(directory,'application.s'),disassemble=file=>inspect('objdump',['-d','--no-show-raw-insn',file]);
			const {joined,skipped,ordinary}=await compileHardwareLoops({flags:codeFlags,ir,assembly,object,compile,disassemble});
			if(joined||skipped)console.log(`Hardware loop layout: ${joined} joined, ${skipped} skipped.`);
			if(ordinary.length)console.log(`Functions kept with ordinary loops: ${ordinary.join(', ')}.`);
			await unlink(assembly);
			hardwareLoopNames=hardwareLoopFunctions(disassemble(object));
		} else compile([...codeFlags,'-x','ir','-c',ir,'-o',object]);
	}
	const llvm=fastOnly?await readFile(ir,'utf8'):'';
	const directCallbacks=callbackCandidates.length?directCallbackEntries(llvm,callbackCandidates,description.nativeImports):new Map();
	if(directCallbacks.size)native.specializeCallbacks(directCallbacks);
	let asyncHot=asyncHotPlacement(options,{fastOnly,llvm,features,core});
	const nativeRegistry=await readFile(native.registryTsv,'utf8');
	const {cargoFeatures,nativeCallbacks,keepsLists,machineLibm,cycleCollector,collectorLeaves,fixedSections,ioSelection,ownerJobs,entryScratch}=firmwareCargoSelection({mode,profile:buildOptions.performance.profile,panicSites,diagnosticFeatures,description,features,guiWidgets,lowering,llvm,ownerTurn,asyncHot,nativeRegistry,nativeLibraries:native.libraries,nativeLibraryNeeds:native.platformNeeds,arduino:native.needsArduino,project:projectRoot,policies:driverPolicies,audioDecoders,videoDecoder});
	const packageValidation=firmwarePackageValidation(mode,binary,mode==='aot'?await readFile(fixedImage):undefined);
	if(mode==='vm') {
		await writeFile(app,`// uVM generated interpreter package.\n#[path=${quote(native.registryRust)}] mod native_bindings;\npub fn package()->Result<uvm_runtime::Package,String>{let bytes:&'static[u8]=include_bytes!(${quote(packaged)});uvm_runtime::Package::from_reader_with_registry(std::io::Cursor::new(bytes),native_bindings::BINDINGS)}\n`);
	}
	const cargoTarget=process.env.UVM_FIRMWARE_CARGO_TARGET_DIR?resolve(root,process.env.UVM_FIRMWARE_CARGO_TARGET_DIR):tools.paths.cargoTarget;
	// Panic locations and C __FILE__ strings name build prefixes only by
	// virtual root. Stable flags keep the shared cargo cache valid.
	const pathPrefixes=firmwarePathPrefixes({cargoHome:tools.env.CARGO_HOME,sysroot:run(tools.rustc,['--print','sysroot'],{env:tools.env,capture:true}).trim()});
	const rustPrefixes=[...pathPrefixes,
		{path:join(cargoTarget,'silicts-rust'),virtual:'silicts'},
		{path:'runtime',virtual:'silicts/runtime'},{path:'platforms/lvgl',virtual:'silicts/platforms/lvgl'}];
	const env=firmwareRustEnvironment({...tools.env,UVM_FIRMWARE_CHIP:core.id,UVM_LVGL_SOURCE:tools.env.UVM_LVGL_SOURCE??join(tools.paths.vendorRoot,'vendor','lvgl'),RUSTC:tools.rustc,CARGO_TARGET_DIR:cargoTarget,UVM_FIRMWARE_APP:app,UVM_FIRMWARE_ASSETS:join(directory,'assets.rs'),...firmwareRustSelection({mode,features,videoDecoder,selectedDrivers,ioSelection})},{core,threading:features.threading,performance:buildOptions.performance,pathPrefixes:rustPrefixes,psram:Boolean(resolveBoardMemory(board).psram)});
	if(ioSelection) {
		for(const kind of ['spi','i2c'])if(ioSelection[kind]===false&&!ioSelection.shared)native.defines.push(`UVM_OMIT_${kind.toUpperCase()}_REGISTRY`);
		if(!ioSelection.peripherals.includes('gpio-interrupt'))native.defines.push('UVM_OMIT_GPIO_INTERRUPT_BRIDGE');
		if(!ioSelection.peripherals.includes('encoder-generator'))native.defines.push('UVM_OMIT_RMT_ENCODER');
		if(!ioSelection.peripherals.includes('rmt'))native.defines.push('UVM_OMIT_RMT_TX');
	}
	// Cargo serializes compilation; freeze its output before another application's
	// cross-build can replace the shared cache artifact during the IDF link.
	const rustLibrary=join(directory,core.build.rustLibrary);
	if(process.env.UVM_FIRMWARE_CARGO_TARGET_DIR)await mkdir(cargoTarget,{recursive:true});
	await withHostLock({python:tools.python,path:process.env.UVM_FIRMWARE_CARGO_TARGET_DIR?join(cargoTarget,'firmware-cargo.lock'):join(tools.paths.build,'firmware-cargo.lock'),label:'Firmware Cargo'},async()=> {
		// Preserve panic messages and raw stack addresses; resolve symbols on the
		// host against firmware.elf instead of linking DWARF readers into the MCU.
		const workspace=await prepareFirmwareWorkspace(root,cargoTarget,core);
		run(tools.cargo,['build','--locked','--manifest-path',workspace,'--release','--target',rustTarget,'-Z','build-std=std,panic_abort','-Z','build-std-features=backtrace,panic-unwind,backtrace-trace-only',...(cargoFeatures.length?['--features',cargoFeatures.join(',')]:[]),...(options.setup?[]:['--offline'])],{env});
		await copyFile(join(env.CARGO_TARGET_DIR,rustTarget,'release',core.build.rustLibrary),rustLibrary);
	});
	let threadStacks;
	if(features.threading) {
		threadStacks=firmwareThreadStacks({llvm:await readFile(ir,'utf8'),object:await readFile(object),runtimeArchive:await readFile(rustLibrary),startup:description.startup,mode});
		await writeFile(join(directory,'thread-stacks.json'),JSON.stringify(threadStacks,null,'\t')+'\n');
	}
	const memoryInput={asyncInputs,startup:description.startup,ownerTurn:description.ownerTurn,application:description.application,audioDecoders,videoDecoder};
	const memoryHeader=firmwareDisplayMemoryHeader(memoryInput,resolveBoardMemory(board),core);
	const project=await generateProject(directory,tools,native,rustLibrary,mode==='aot'?object:null,features,board,consoleConfig,buildOptions,usbDfu,storage,storageSelection,guiWidgets,threadStacks,projectRoot,driverPolicies,description.application?.audio,audioSelection,audioDecoders,decoderDependency,videoDecoder,videoDependency,h264Dependency,touchProfileSources,consoleInput,diagnosticFeatures,description.nativeImports??[],pathPrefixes,asyncHot,memoryHeader);
	const build=await selectFirmwareBuild(directory,tools);
	// Native source dependencies are pinned by uvm.lock.json. Avoid Arduino's
	// unrelated optional RainMaker/Zigbee/speech component downloads.
	// Pin third-party __DATE__/__TIME__ as well as IDF's own build metadata.
	const buildEnv={...tools.env,IDF_COMPONENT_MANAGER:'0',SOURCE_DATE_EPOCH:process.env.SOURCE_DATE_EPOCH??'0'};
	run(tools.cmake,['-S',project,'-B',build,'-G','Ninja','-DIDF_TARGET='+core.id,'-DCMAKE_EXPORT_COMPILE_COMMANDS=ON',`-DPYTHON=${tools.python}`,`-DCMAKE_MAKE_PROGRAM=${tools.ninja}`],{env:buildEnv});
	const resolvedConfig=JSON.parse(await readFile(join(build,'config/sdkconfig.json'),'utf8'));
	validateFirmwareMemoryConfig(resolvedConfig,board);
	const cxxDependencies={chip:board.chip,nativeLibraries:projectLibraryIds(native.libraries),driverPackages:selectedDrivers,arduino:native.needsArduino,canvas2d:guiWidgets?.canvas2d===true};
	const cxxRuntime=firmwareCxxPolicy(cxxDependencies);
	validateFirmwareCxxConfig(resolvedConfig,cxxRuntime,cxxDependencies);
	validateFirmwareProtocolConfig(resolvedConfig,features,networkSelection,board);
	validateFirmwareFilesystemConfig(resolvedConfig,features);
	validateFirmwareBuildConfig(resolvedConfig,board,consoleConfig,buildOptions);
	validateFirmwareHeapCommands(JSON.parse(await readFile(join(build,'compile_commands.json'),'utf8')),buildOptions.performance);
	validateFirmwareImageIntegrityConfig(resolvedConfig,packageValidation);
	const linkArgs=['--build',build,'--parallel','8'];
	const readSize=()=>readEspIdfSize({core,python:tools.python,env:tools.env,mapFile:join(build,'uvm_firmware.map')});
	const groupSymbols=()=>inspect('nm',['-S','--defined-only',join(build,'uvm_firmware.elf')]);
	asyncHot=await linkAsyncHot(asyncHot,{
		chosen:options.asyncHotPath!==undefined,
		link:()=>run(tools.cmake,linkArgs,{env:buildEnv}),
		// Ninja repeats only the step that failed.
		messages:()=>{
			const {stdout,stderr}=spawnSync(tools.cmake,linkArgs,{cwd:root,env:buildEnv,windowsHide:true,encoding:'utf8',timeout:20*60*1000,maxBuffer:16*1024*1024});
			return `${stdout}${stderr}`;
		},
		refusal:()=>asyncHotRefusal(groupSymbols(),resolvedConfig,staticInternalUsage(readSize())),
		moveToFlash:()=>writeFile(join(project,'main','uvm_async_hot.lf'),asyncHotFragment('flash',core)),
	});
	// Check the linked group before exporting or merging the image.
	const asyncHotPath=asyncHot&&asyncHotRecord(asyncHot,groupSymbols(),inspect('objdump',[...asyncHotDumpArgs,rustLibrary]));
	const elf=join(directory,'firmware.elf'),appBin=join(directory,'firmware.bin'),mergedBin=join(directory,'firmware-merged.bin');
	await copyFile(join(build,'uvm_firmware.elf'),elf);await copyFile(join(build,'uvm_firmware.bin'),appBin);
	validateFirmwareImageHash(await readFile(appBin),packageValidation);
	const flash=JSON.parse(await readFile(join(build,'flasher_args.json'),'utf8'));
	const imageArgs=Object.entries(flash.flash_files).flatMap(([address,file])=>[address,resolve(build,file)]);
	const assetsOffset=`0x${layout.assetsOffset.toString(16)}`;
	if(assetData.bytes)imageArgs.push(assetsOffset,join(directory,'assets.bin'));
	// Preserve ESP-IDF's boot header: QIO builds intentionally start the ROM
	// loader in DIO and enable quad transfers later. Every merged segment must
	// remain byte-identical to the corresponding individual flash artifact.
	run(tools.python,['-m','esptool','--chip',core.id,'merge_bin','-o',mergedBin,'--flash_mode','keep','--flash_freq','keep','--flash_size','keep',...imageArgs],{env:tools.env});
	const manifest={format:'uvm-firmware-v1',target:board.id,mode,flashLayout:layout.name,backend:mode==='aot'?'llvm':'bytecode',idf:'5.5.1',arduino:native.needsArduino?'3.3.0':null,board:board.name,memory:resolveBoardMemory(board),flashSizeMiB:board.firmware.flashSizeMiB,console:consoleConfig,packageSha256:createHash('sha256').update(binary).digest('hex'),packageBytes:binary.length,elfBytes:(await stat(elf)).size,applicationBytes:(await stat(appBin)).size,mergedBytes:(await stat(mergedBin)).size,externalAssetBytes:assetData.bytes,nativeLibraries:native.libraries,flashFiles:[...Object.entries(flash.flash_files).map(([offset,file])=>({offset,file:relative(directory,resolve(build,file)).replaceAll('\\','/')})),...(assetData.bytes?[{offset:assetsOffset,file:'assets.bin'}]:[])],physicalValidation:false};
	manifest.hardware=description.application;
	manifest.driverPackages=selectedDrivers.map(({driver})=>driverSnapshot(driver));
	manifest.packageValidation=packageValidation;
	manifest.cxxRuntime=cxxRuntime;
	manifest.runtimeExecution=mode==='aot'?'native-only':'interpreter';
	// `--fixed-firmware` emits fast-only native code; explicit budgets are rejected at mount.
	if(mode==='aot')Object.assign(manifest,{nativeDispatch:'fast-only',nativeLayout:prelude?.nativeLayout},lowering);
	// verify-firmware re-derives the --no-integer-loops control from application.uvm.
	if(ownershipAudit)manifest.ownershipAudit=ownershipAudit;
	if(flashLists)manifest.flashLists=true;
	if(loopReport)manifest.integerLoops=integerLoopSummary(loopReport);
	const auditPath=join(directory,helperReportFile);
	if(typed&&fastOnly) {
		const audit=inspectNativeAudit(await readFile(ir,'utf8'),elf,inspect,hardwareLoopNames);
		manifest.nativeAudit=nativeAuditSummary(audit);
		if(audit.hardwareLoops)manifest.hardwareLoops=audit.hardwareLoops;
		await writeFile(auditPath,JSON.stringify(audit)+'\n');
	} else await unlink(auditPath).catch(error=>{if(error.code!=='ENOENT')throw error;});
	manifest.buildOptions=buildOptions;
	if(asyncHotPath)manifest.asyncHotPath=asyncHotPath;
	manifest.debug={sourceMap:sourceMap?'application.uvm.map.json':null,elfSha256:packageHash(await readFile(elf)),pathPrefixes:firmwarePathPrefixRecord(pathPrefixes)};
	if(panicSites==='host')manifest.debug.panicSites='host-v1';
	manifest.profiling=Boolean(options.profile);
	manifest.testMode=Boolean(options.testMode);
	manifest.consoleInput=consoleInput;
	manifest.touchProfiling=Boolean(selectedTouch?.native.profiling&&(options.profile||touchProfileSources.length));
	manifest.ownerLoopProfiling=Boolean(touchProfileSources.length);
	if(mode==='aot')manifest.optimization=opt;
	manifest.features=features;
	manifest.cycleCollector=cycleCollector;
	if(collectorLeaves.length)manifest.collectorLeaves=collectorLeaves;
	if(ownerJobs)manifest.ownerJobs=ownerJobs;
	manifest.entryScratch=entryScratch;
	manifest.ownerTurn=ownerTurn;
	manifest.fixedSections=fixedSections;
	if(machineLibm)manifest.machineLibm=machineLibm;
	// Each linked library's platform needs (IPv6, LVGL grid and blend formats);
	// networkSelection and guiWidgets name the libraries that kept each one.
	manifest.nativeLibraryNeeds=native.platformNeeds;
	if(ioSelection)manifest.ioSelection=ioSelection;
	manifest.nativeData=cargoFeatures.includes('native-data');
	if(nativeCallbacks)manifest.nativeCallbacks=nativeCallbacks;
	if(directCallbacks.size)manifest.directNativeCallbacks=[...directCallbacks.values()];
	if(audioSelection)manifest.audioSelection=audioSelection;
	manifest.audioDecoders={...audioDecoders,...(decoderDependency?{vendorVersion:decoderDependency.version,vendorSha256:decoderDependency.sha256}:{} )};
	manifest.videoDecoder={...videoDecoder,...(videoDependency?{vendorVersion:videoDependency.version,vendorSha256:videoDependency.sha256}:{}),...(h264Dependency?{h264Version:h264Dependency.version,h264Sha256:h264Dependency.sha256,...(videoDecoder.openh264?{h264TreeSha256:h264Dependency.treeSha256}:{})}:{})};
	if(networkSelection)manifest.networkSelection=networkSelection;
	manifest.guiWidgets=guiWidgets;
	manifest.fonts=description.fonts??[];
	if(fontSelection)manifest.fontSelection=fontSelection;
	manifest.fontValidation=mode==='aot'?'build-time':'load-time';
	manifest.fontCacheBytesPerInstance=features.gui?Number(process.env.UVM_TTF_CACHE_BYTES??8192):0;
	manifest.storage=storage;
	if(storageSelection)manifest.storageSelection=storageSelection;
	if(threadStacks)manifest.threadStacks=threadStacks;
	manifest.platformComponents=firmwareComponents(features,{chip:board.chip,psram:Boolean(resolveBoardMemory(board).psram),arduino:native.needsArduino,usbDfu:Boolean(usbDfu),nativeLibraries:projectLibraryIds(native.libraries),nativeImports:description.nativeImports??[],project:projectRoot,policies:driverPolicies,audioDecoders,videoDecoder}).requires;
	if(usbDfu)manifest.usbDfu={version:usbDfu.version,sha256:usbDfu.sha256};
	manifest.sizeReport=firmwareSizeReport({
		idfSize:readSize(),
		memory:manifest.memory,layout,applicationBytes:manifest.applicationBytes,externalAssetBytes:manifest.externalAssetBytes,
		flashSegments:await Promise.all(manifest.flashFiles.map(async item=>({offset:Number(item.offset),bytes:(await stat(resolve(directory,item.file))).size}))),
	});
	checkAsyncHotReserve(asyncHot,resolvedConfig,manifest.sizeReport.ram.staticInternal);
	const {asyncMemory,ramPlan}=firmwareMemoryPlan(memoryInput,manifest.memory,manifest.sizeReport.ram.staticInternal,resolvedConfig,core);
	manifest.ramPlan=ramPlan;
	if(asyncMemory)manifest.asyncMemory=asyncMemory;
	await writeFile(join(directory,'firmware.json'),JSON.stringify(manifest,null,'\t')+'\n');
	console.log(`Built ${core.name} ${mode} firmware: ${appBin} (${manifest.applicationBytes} bytes). No device was flashed.`);
	if(manifest.nativeAudit) {
		const {irGapSites,unexplainedIrSites,linkedGapSites,unexplainedGapSites,unresolvedTransfers}=manifest.nativeAudit;
		console.log(`Native audit lists ${irGapSites} IR sites to review (${unexplainedIrSites} without a reason), ${linkedGapSites} linked direct sites (${unexplainedGapSites} without a reason) and ${unresolvedTransfers} unresolved transfers in ${helperReportFile}.`);
	}
	if(loopReport)console.log(formatLoopReport(loopReport));
	if(flashLists)console.log(keepsLists?'Constant numeric lists stay in flash.':'No constant numeric lists are worth keeping in flash.');
	if(manifest.hardwareLoops)console.log(`Hardware loops: ${manifest.hardwareLoops.loops} in ${Object.keys(manifest.hardwareLoops.functions).length} linked functions.`);
	console.log(`Board: ${board.id}; console: ${consoleMode}${consoleMode==='uart'?` (UART${consoleConfig.port}, TX${consoleConfig.tx}/RX${consoleConfig.rx}, ${consoleConfig.baudRate} baud)`:''}`);
	const performance=buildOptions.performance;
	console.log(`Performance profile: ${performance.profile}; I-cache: ${performance.instructionCacheKiB} KiB; heap -O${performance.heapOptLevel}; Rust opt-level ${performance.rustOptLevel}`);
	console.log(`Core debug: ${buildOptions.coreDebugLevel}; CPU: ${buildOptions.cpuFrequencyMHz} MHz; USB DFU on boot: ${buildOptions.usbDfuOnBoot?'enabled':'disabled'}`);
	console.log(`Firmware features: GUI ${gui?'enabled':'omitted'}; networking ${network?`enabled (${features.networkApis.join(', ')}; HTTP server ${networkSelection.httpServer?'linked':'omitted'})`:'omitted'}; filesystem ${features.filesystem?`enabled (${features.filesystemDrivers.join(', ')})`:'omitted'}; audio ${features.audio?`enabled (${features.audioDriver})`:'omitted'}; peripheral drivers: ${features.peripheralDrivers.join(', ')||'omitted'}; native libraries: ${native.libraries.length}`);
	if(audioDecoders.codecs.length)console.log(`Native audio decoding: ${audioDecoders.codecs.join(', ')}; pinned esp_audio_codec ${decoderDependency.version}; software decoder on ${core.name}`);
	if(videoDecoder.h264)console.log('Native H.264 decoding: pinned '+(videoDecoder.openh264?'OpenH264 ':'esp_h264 ')+h264Dependency.version+' software decoder');
	if(videoDecoder.jpeg&&!videoDependency)console.log(`Native JPEG decoding: ${videoDecoder.backend} on ${core.name}`);
	if(videoDependency)console.log(`Native JPEG decoding: pinned esp_new_jpeg ${videoDependency.version}; software decoder on ${core.name}`);
	if(threadStacks)console.log(`Application threads: automatic ${threadStacks.allocationBytes}-byte internal stacks; bounded ${threadStacks.maxCallDepth}-frame analysis with runtime reserve (thread-stacks.json)`);
	if(ramPlan.display?.stageRegion==='internal')console.log(`Internal display RAM: ${ramPlan.display.dmaBytes} B DMA, ${ramPlan.display.drawBytes} B LVGL, ${ramPlan.display.minimumStageBytes}–${ramPlan.display.stageBytes} B staging`);
	if(asyncMemory)console.log(formatFirmwareAsyncMemory(asyncMemory));
	console.log(formatFirmwareSizeReport(manifest.sizeReport));
	return {directory,elf,appBin,mergedBin,manifest};
	} finally {await lock.close();await unlink(buildLock);}
}
