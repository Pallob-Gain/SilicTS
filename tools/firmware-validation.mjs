// uVM firmware input, ownership, and hardware validation. No license selected.
import { createHash } from 'node:crypto';
import { existsSync, constants } from 'node:fs';
import { lstat, rename, mkdir, open, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { resolveHardwareChip, validateHardwareConfig, usesOnboardDisplay } from '../hardware/catalog.mjs';
import { firmwareCore } from '../hardware/cores.mjs';
import { resolveDriver, nativeDriverPlatform } from '../hardware/drivers.mjs';
import { firmwareBoard, firmwareConsole } from './firmware-boards.mjs';

export const MAX_FIRMWARE_PACKAGE_BYTES=8*1024*1024;
const markerText='uvm-firmware-v1\n';

async function noLinkedDirectories(directory) {
	let current=resolve(directory);
	while(true){
		try{const metadata=await lstat(current);if(metadata.isSymbolicLink()||!metadata.isDirectory())throw new Error(`Firmware output path must contain only real directories: ${current}`);}
		catch(error){if(error.code!=='ENOENT')throw error;}
		const parent=dirname(current);if(parent===current)return;current=parent;
	}
}
async function inspectOutputTree(directory) {
	const pending=[{directory,depth:0}];let count=0;
	while(pending.length){
		const current=pending.pop();
		if(current.depth>64)throw new Error('Firmware output exceeds its directory depth limit');
		for(const entry of await readdir(current.directory,{withFileTypes:true})){
			if(++count>100000)throw new Error('Firmware output exceeds its file count limit');
			const file=join(current.directory,entry.name),metadata=await lstat(file);
			if(metadata.isSymbolicLink()||(!metadata.isDirectory()&&!metadata.isFile()))throw new Error(`Firmware output must not contain links or special files: ${file}`);
			if(metadata.isDirectory())pending.push({directory:file,depth:current.depth+1});
		}
	}
}

export async function assertFirmwareOutputPath(directory,file) {
	directory=resolve(directory);file=resolve(file);const child=relative(directory,file);
	if(!child||child==='..'||child.startsWith('..'+sep)||isAbsolute(child))throw new Error('Firmware output file escapes its build directory');
	await noLinkedDirectories(dirname(file));
	try{const metadata=await lstat(file);if(!metadata.isFile()||metadata.isSymbolicLink())throw new Error('Firmware output file must be regular, not a link');}
	catch(error){if(error.code!=='ENOENT')throw error;}
	return file;
}

export async function prepareFirmwareDirectory(directory) {
	directory=resolve(directory);await noLinkedDirectories(directory);await mkdir(directory,{recursive:true});await noLinkedDirectories(directory);
	const marker=join(directory,'.uvm-firmware');
	let metadata;
	try{metadata=await lstat(marker);}catch(error){if(error.code!=='ENOENT')throw error;}
	if(metadata){
		if(!metadata.isFile()||metadata.isSymbolicLink()||metadata.size!==Buffer.byteLength(markerText)||await readFile(marker,'utf8')!==markerText)throw new Error('Firmware output has an invalid ownership marker');
		await inspectOutputTree(directory);
	}else{
		if((await readdir(directory)).length)throw new Error('Firmware output directory is not empty or owned by uVM');
		await writeFile(marker,markerText,{flag:'wx'});
	}
	return directory;
}


// CMake keeps absolute paths (including the nested bootloader's compiler).
// Under the firmware output lock, park an incompatible build and restore it
// on rollback. All names are fixed or derived from digests, never raw settings.
export async function selectFirmwareBuild(directory, tools) {
	const active = join(directory, 'build');
	const marker = '.silicts-toolchain';
	const identity = createHash('sha256').update(JSON.stringify([
		tools.idf, tools.python, tools.gcc, tools.clang, tools.cmake, tools.ninja, tools.rustc,
		tools.arduino, tools.env.UVM_LVGL_SOURCE, tools.env.IDF_TOOLS_PATH,
	])).digest('hex');
	const parked = id => join(directory, '.build-' + id);
	if (existsSync(active)) {
		const file = join(active, marker);
		const old = existsSync(file) ? await readFile(file, 'utf8') : 'legacy';
		if (old === identity) return active;
		if (!/^(legacy|[0-9a-f]{64})$/.test(old) || existsSync(parked(old))) throw new Error('Invalid or duplicate firmware build cache in ' + directory);
		await rename(active, parked(old));
	}
	const saved = parked(identity);
	if (existsSync(saved)) {
		if (await readFile(join(saved, marker), 'utf8') !== identity) throw new Error('Invalid firmware build cache at ' + saved);
		await rename(saved, active);
	} else {
		await mkdir(active);
		await writeFile(join(active, marker), identity, { flag: 'wx' });
	}
	return active;
}

export async function readFirmwarePackage(input) {
	input=resolve(input);const metadata=await lstat(input);
	if(!metadata.isFile()||metadata.isSymbolicLink())throw new Error('Firmware package must be a regular file, not a link');
	if(metadata.size>MAX_FIRMWARE_PACKAGE_BYTES)throw new Error('Firmware package exceeds 8 MiB');
	const file=await open(input,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
	try{
		const opened=await file.stat();
		if(!opened.isFile()||opened.size>MAX_FIRMWARE_PACKAGE_BYTES||opened.dev!==metadata.dev||opened.ino!==metadata.ino)throw new Error('Firmware package changed while opening');
		const data=Buffer.alloc(opened.size);let offset=0;
		while(offset<data.length){const {bytesRead}=await file.read(data,offset,data.length-offset,offset);if(!bytesRead)throw new Error('Firmware package changed while reading');offset+=bytesRead;}
		if((await file.read(Buffer.alloc(1),0,1,offset)).bytesRead)throw new Error('Firmware package grew while reading');
		const after=await file.stat();
		if(after.size!==opened.size||after.mtimeMs!==opened.mtimeMs||after.ctimeMs!==opened.ctimeMs)throw new Error('Firmware package changed while reading');
		return data;
	}finally{await file.close();}
}

export function validateFirmwareHardware(description,native={},consoleMode='uart') {
	const hardware=description?.application;
	if(!hardware?.chip)throw new Error('Rebuild the application with a supported firmware --target');
	const board=firmwareBoard(hardware),console=firmwareConsole(consoleMode,board);
	const core=firmwareCore(board.chip);
	if(hardware.revision!==board.revision)throw new Error('Firmware hardware revision does not match the selected board profile');
	if(hardware.display){
		if(native.exclusiveDisplay)throw new Error('Native display library owns the display; do not also create an LVGL display');
		const frozen=hardware.boardPolicy?.drivers?.find(driver=>driver.kind==='display');
		const driver=frozen??resolveDriver('display',hardware.display.driver,{chip:board.chip});
		if((!frozen&&nativeDriverPlatform(driver,board.chip)?.interface!==core.features.displayInterface)||driver.transport!=='spi'||hardware.display.connection?.kind!=='spi')throw new Error('ESP firmware display requires a native SPI RGB565 driver package');
		if(hardware.display.connection.frequencyHz>(driver.maxFrequencyHz??40000000))throw new Error('Display SPI frequency exceeds the selected native driver limit');
	}
	// Reuse the declarative board/chip catalog; no duplicate lists of valid pins.
	const filesystem=(description.nativeImports??[]).some(binding=>binding.name.startsWith('silicts.fs.'));
	const validated=validateHardwareConfig(filesystem?{...hardware,drives:hardware.drives??[],hardwareRequirements:['drives']}:hardware),pins=new Set();
	for(const gpio of validated.gpios)pins.add(gpio.pin);
	for(const peripheral of validated.peripherals??[]){pins.add(peripheral.pin);if(peripheral.pinB!==undefined)pins.add(peripheral.pinB);}
	for(const uart of validated.uarts??[]){pins.add(uart.pins.tx);pins.add(uart.pins.rx);}
	for(const bus of validated.buses)for(const pin of Object.values(bus.pins))if(pin!==null)pins.add(pin);
	for(const drive of validated.drives??[])for(const pin of Object.values(drive.connection?.pins??{}))if(pin!==null)pins.add(pin);
	if(validated.audio){const a=validated.audio;if(!core.features.i2sPorts.includes(a.i2s.port))throw new Error(core.name+' audio requires I2S controller '+core.features.i2sPorts.join(' or '));for(const key of ['sda','scl'])pins.add(a.control[key]);for(const key of ['mclk','bclk','ws','dataOut','dataIn'])if(a.i2s[key]!=null)pins.add(a.i2s[key]);if(a.amplifier)pins.add(a.amplifier.pin);}
	if(validated.display)for(const name of ['cs','dc','reset']){const pin=validated.display.connection?.[name];if(pin!==null&&pin!==undefined)pins.add(pin);}
	if(validated.touch)for(const name of ['reset','interrupt']){const pin=validated.touch.connection?.[name];if(pin!==null&&pin!==undefined)pins.add(pin);}
	if(console.transport==='uart') {
		if((validated.uarts??[]).some(uart=>uart.port===console.port)||pins.has(console.tx)||pins.has(console.rx)) {
			const alternatives = firmwareCore(board.chip).console.transports.includes('usb') ? '--console usb or --console none' : '--console none';
			throw new Error('Application hardware conflicts with the UART0 console. Use ' + alternatives);
		}
		pins.add(console.tx);pins.add(console.rx);
	}
	const onboard=usesOnboardDisplay(board,validated.display,validated.buses);
	if(onboard) {
		if(board.defaultDisplay.backlightPin!==undefined)pins.add(board.defaultDisplay.backlightPin);
	}
	const claimed=new Set();
	if(!Array.isArray(native.claimedPins??[]))throw new Error('Native GPIO claims must be an array');
	for(const pin of native.claimedPins??[]){
		if(!Number.isInteger(pin)||!board.exposedPins.includes(pin)||Object.hasOwn(board.reservedPins,pin))throw new Error(`Native library GPIO${pin} is unavailable or reserved on the reference board`);
		if(claimed.has(pin))throw new Error(`Native libraries have a duplicate GPIO${pin} claim`);
		if(pins.has(pin))throw new Error(`Native library GPIO${pin} conflicts with application hardware`);
		claimed.add(pin);
	}
	const controllers=new Set([...validated.buses.map(bus=>`${bus.kind}:${bus.port}`),...(validated.uarts??[]).map(uart=>`uart:${uart.port}`)]);
	if(validated.audio)controllers.add(`i2c:${validated.audio.control.port}`);
	for(const drive of validated.drives??[])if(drive.connection)controllers.add(`${drive.connection.kind}:${drive.connection.port}`);
	if(console.transport==='uart')controllers.add(`uart:${console.port}`);
	const claimedControllers=new Set(),chip=resolveHardwareChip(hardware);
	if(!Array.isArray(native.claimedControllers??[]))throw new Error('Native controller claims must be an array');
	for(const controller of native.claimedControllers??[]){
		const ports={spi:chip.spiPorts,i2c:chip.i2cPorts,uart:chip.uartPorts}[controller?.kind],key=`${controller?.kind}:${controller?.port}`;
		if(!ports?.includes(controller?.port))throw new Error(`Native library controller ${key} is unavailable`);
		if(controllers.has(key)||claimedControllers.has(key))throw new Error(`Native library controller ${key} conflicts with another hardware resource`);
		claimedControllers.add(key);
	}
	return validated;
}
