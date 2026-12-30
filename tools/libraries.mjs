// uVM native library installation and linking. Project license not yet selected.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { checkPlatformNeeds, libraryPlatformNeeds, nativeLibraries, SDK_LIBRARY_PREFIX } from '../compiler/libraries.mjs';
import { declarations, discoverBindings, disposeSymbol, nativeType, wrappers } from './bindgen.mjs';
import { callbackResult, hostWordBits, nativeWordType } from '../compiler/native-signatures.mjs';
import { callbackSignature, primitiveKind } from './native-numerics.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const digest=data=>createHash('sha256').update(data).digest('hex');
const relative=(base,file)=>path.relative(base,file).replaceAll('\\','/');
const json=file=>JSON.parse(fs.readFileSync(file,'utf8'));
const identifier=value=>String(value).toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'');
function run(command,args,options={}) {
	const result=spawnSync(command,args,{encoding:'utf8',windowsHide:true,timeout:180000,maxBuffer:8*1024*1024,...options});
	if(result.error||result.status!==0)throw new Error(`${path.basename(command)} failed: ${result.error?.message??result.stderr??result.stdout}`);
	return result.stdout;
}
function write(file,data) { fs.mkdirSync(path.dirname(file),{recursive:true});const temporary=`${file}.${randomUUID()}.tmp`;fs.writeFileSync(temporary,data);fs.renameSync(temporary,file); }
function writeJson(file,value) {write(file,JSON.stringify(value,null,'\t')+'\n');}
function confined(base,child) {
	const file=path.resolve(base,child),rel=path.relative(base,file);
	if(rel.startsWith('..'+path.sep)||rel==='..'||path.isAbsolute(rel))throw new Error('Native library path escapes its source directory');
	return file;
}
async function download(url,file,maximum,checksum) {
	if(fs.existsSync(file)) {const data=fs.readFileSync(file);if(data.length<=maximum&&(!checksum||digest(data)===checksum))return data;}
	const address=new URL(url);
	if(address.protocol!=='https:'||address.hostname!=='downloads.arduino.cc')throw new Error('Arduino downloads must use the official HTTPS registry');
	const response=await fetch(address,{signal:AbortSignal.timeout(120000)});
	if(!response.ok)throw new Error(`Arduino download failed: HTTP ${response.status}`);
	let total=0;const chunks=[];
	for await(const chunk of response.body){total+=chunk.length;if(total>maximum)throw new Error('Arduino download exceeds its size limit');chunks.push(chunk);}
	const data=Buffer.concat(chunks);
	if(checksum&&digest(data)!==checksum)throw new Error('Arduino archive SHA-256 does not match the registry');
	write(file,data);return data;
}
function compareVersion(a,b) {
	const parse=value=>/^(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?$/.exec(value);
	const aa=parse(a),bb=parse(b);if(!aa||!bb)throw new Error(`Unsupported Arduino version: ${!aa?a:b}`);
	for(let i=1;i<=3;i++){const d=Number(aa[i])-Number(bb[i]);if(d)return Math.sign(d);}
	if(aa[4]===bb[4])return 0;if(!aa[4])return 1;if(!bb[4])return -1;return aa[4].localeCompare(bb[4],undefined,{numeric:true});
}
export function versionMatches(version,constraint) {
	if(!constraint||constraint==='*')return true;
	const tokens=constraint.match(/>=|<=|!=|==|&&|\|\||[()=<>]|\d+\.\d+\.\d+(?:-[\w.-]+)?/g)??[];
	if(tokens.join('')!==constraint.replace(/\s+/g,''))throw new Error(`Unsupported Arduino dependency constraint: ${constraint}`);
	let at=0;
	function term(){if(tokens[at]==='('){at++;const value=or();if(tokens[at++]!==')')throw new Error('Unclosed dependency constraint');return value;}let op='=';if(/^(>=|<=|!=|==|=|>|<)$/.test(tokens[at]))op=tokens[at++];const expected=tokens[at++];if(!expected||!/^\d/.test(expected))throw new Error('Missing dependency version');const order=compareVersion(version,expected);return {'=':order===0,'==':order===0,'!=':order!==0,'>':order>0,'<':order<0,'>=':order>=0,'<=':order<=0}[op];}
	function and(){let value=term();while(tokens[at]==='&&'){at++;const next=term();value=value&&next;}return value;}
	function or(){let value=and();while(tokens[at]==='||'){at++;const next=and();value=value||next;}return value;}
	const result=or();if(at!==tokens.length)throw new Error(`Unsupported Arduino dependency constraint: ${constraint}`);return result;
}
async function arduinoSources(project,name,version,recipe) {
	const cache=path.join(project,'.cache','libraries');
	const lockPath=path.join(project,'uvm.lock.json'),locked=fs.existsSync(lockPath)?json(lockPath).libraries?.find(entry=>entry.provider==='arduino'&&entry.name===name):null;
	const pins=new Map((locked?.dependencies??[]).map(entry=>[entry.name,entry.version]));
	const compressed=await download('https://downloads.arduino.cc/libraries/library_index.json.gz',path.join(cache,'library_index.json.gz'),16*1024*1024);
	const index=JSON.parse(gunzipSync(compressed,{maxOutputLength:128*1024*1024}));
	if(!Array.isArray(index.libraries))throw new Error('Invalid Arduino library index');
	const selected=new Map(),visiting=new Set();
	async function install(libraryName,constraint) {
		const existing=selected.get(libraryName);if(existing){if(!versionMatches(existing.version,constraint))throw new Error(`Conflicting versions required for ${libraryName}`);return existing;}
		if(visiting.has(libraryName)||selected.size+visiting.size>=64)throw new Error('Arduino dependency cycle or dependency limit');
		const pinned=pins.get(libraryName),selection=pinned&&versionMatches(pinned,constraint)?pinned:constraint;
		const candidates=index.libraries.filter(item=>item.name===libraryName&&versionMatches(item.version,selection)).sort((a,b)=>compareVersion(b.version,a.version));
		const item=candidates[0];if(!item)throw new Error(`Arduino library ${libraryName} ${constraint??''} was not found`);
		if(!Number.isInteger(item.size)||item.size<1||item.size>128*1024*1024||!/^SHA-256:[a-f0-9]{64}$/i.test(item.checksum))throw new Error('Invalid Arduino archive metadata');
		visiting.add(libraryName);
		const dependencies=[];for(const dependency of item.dependencies??[])dependencies.push(await install(dependency.name,dependency.version));
		const id=identifier(libraryName),location=path.join(cache,'arduino',id,item.version),archive=path.join(location,'source.zip');
		const checksum=item.checksum.slice(8).toLowerCase();await download(item.url,archive,item.size,checksum);
		const extracted=path.join(location,'source'),stamp=path.join(location,'extracted.json');
		if(!fs.existsSync(stamp)||json(stamp).sha256!==checksum) {
			if(fs.existsSync(extracted))throw new Error(`Incomplete library extraction at ${extracted}; remove that cache directory and retry`);
			fs.mkdirSync(extracted,{recursive:true});run(process.env.UVM_PYTHON??'python',[path.join(root,'native','tools','extract_zip.py'),archive,extracted]);
			writeJson(stamp,{sha256:checksum});
		}
		const children=fs.readdirSync(extracted,{withFileTypes:true}).filter(entry=>entry.isDirectory());
		const source=fs.existsSync(path.join(extracted,'library.properties'))?extracted:children.length===1?path.join(extracted,children[0].name):null;
		if(!source||!fs.existsSync(path.join(source,'library.properties')))throw new Error(`Arduino library ${libraryName} lacks library.properties`);
		const record={name:libraryName,id,version:item.version,sha256:checksum,url:item.url,source:relative(project,source),dependencies:dependencies.map(d=>d.name)};
		selected.set(libraryName,record);visiting.delete(libraryName);return record;
	}
	const primary=await install(name,version??recipe?.version??locked?.version);return {primary,dependencies:[...selected.values()].filter(item=>item!==primary)};
}
function sourceFiles(directory) {
	const output=[];
	function walk(base){for(const entry of fs.readdirSync(base,{withFileTypes:true})){if(entry.isSymbolicLink())throw new Error('Native source links are not supported');const file=path.join(base,entry.name);if(entry.isDirectory())walk(file);else if(/\.(?:c|cc|cpp|cxx)$/.test(entry.name))output.push(file);if(output.length>1024)throw new Error('Native source file limit exceeded');}}
	walk(directory);return output;
}
function arduinoSourceFiles(directory) {
	const modern=path.join(directory,'src');if(fs.existsSync(modern))return sourceFiles(modern);
	const files=fs.readdirSync(directory,{withFileTypes:true}).filter(entry=>entry.isFile()&&/\.(?:c|cc|cpp|cxx)$/.test(entry.name)).map(entry=>path.join(directory,entry.name));
	const utility=path.join(directory,'utility');if(fs.existsSync(utility))files.push(...sourceFiles(utility));return files;
}
function normalizedManifest(id,settings,symbols,{sdk=false}={}) {
	if(!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id))throw new Error('Library name must contain lowercase letters, digits, and hyphens');
	if(sdk&&(!id.startsWith(SDK_LIBRARY_PREFIX)||id===SDK_LIBRARY_PREFIX))throw new Error(`SDK native library names must start with ${SDK_LIBRARY_PREFIX}`);
	if(!sdk&&id.startsWith(SDK_LIBRARY_PREFIX))throw new Error(`Library names starting with ${SDK_LIBRARY_PREFIX} are reserved for SDK native libraries; choose another --name`);
	if(!symbols.length||symbols.length>64)throw new Error('A binding requires between 1 and 64 supported exports');
	const identity=sdk?{format:'uvm-native-binding-v1',provider:'sdk',id,language:'c++',targets:['host']}:{format:'uvm-native-binding-v1',id,module:`@silicts-libs/${id}`,language:'c++',targets:['host']};
	// Platform needs are a declaration about linked code, not a binding
	// identity, so they stay outside the revision and export ids.
	const needs=checkPlatformNeeds(settings.platformNeeds,`Native library ${id}`);
	settings={...settings};if(needs===undefined)delete settings.platformNeeds;else settings.platformNeeds=needs;
	return {...identity,...settings,exports:symbols.map(symbol=>{
		const signature=digest(JSON.stringify({symbol,revision:settings.revision,abi:settings.abiVersion??1})).slice(0,16);
		return {...symbol,id:`native.${id}.${symbol.name.slice(0,32)}.${signature}`,version:1};
	})};
}
function saveLibrary(project,manifest,lockEntry) {
	const directory=path.join(project,'.uvm','libraries',manifest.id);
	const generated=wrappers(manifest);write(path.join(directory,'wrapper.cpp'),generated.source);write(path.join(directory,'index.d.ts'),declarations(manifest));writeJson(path.join(directory,'binding.json'),manifest);
	// Ordinary package declarations make editors use the same exact source file as the compiler.
	for(const scope of ['@silicts-libs','@uvm-libs']) {
		const packageDirectory=path.join(project,'node_modules',scope,manifest.id);
		writeJson(path.join(packageDirectory,'package.json'),{name:`${scope}/${manifest.id}`,version:'0.0.0',private:true,types:relative(packageDirectory,path.join(directory,'index.d.ts'))});
	}
	const lockPath=path.join(project,'uvm.lock.json'),lock=fs.existsSync(lockPath)?json(lockPath):{format:'uvm-libraries-v1',libraries:[]};
	if(lock.format!=='uvm-libraries-v1'||!Array.isArray(lock.libraries))throw new Error('Invalid uVM library lockfile');
	lock.libraries=lock.libraries.filter(entry=>entry.id!==manifest.id);
	lock.libraries.push({id:manifest.id,manifest:`.uvm/libraries/${manifest.id}/binding.json`,...lockEntry});lock.libraries.sort((a,b)=>a.id.localeCompare(b.id));writeJson(lockPath,lock);
	return {...manifest,directory};
}
async function clangPath(explicit){return (await import('./aot.mjs')).findClang(explicit);}
function bindingTargets(targets,abiVersion) {
	if(!Array.isArray(targets)||!targets.length)throw new Error('Native library targets must be a nonempty array of host or esp32s3');
	for(const target of targets)if(!['host','esp32s3'].includes(target))throw new Error(`Unsupported native library target ${String(target)}; expected host or esp32s3`);
	if(![1,2].includes(abiVersion))throw new Error('Native library ABI must be 1 or 2');
	return [...new Set(targets)];
}
async function discoverForTargets(header,{clang,className,language,includeDirectories,defines,targets,abiVersion,syncCallbacks}) {
	const wordBits=targets.includes('esp32s3') ? 32 : hostWordBits();
	const numeric={abiVersion,wordBits,longBits:process.platform==='win32'?32:wordBits};
	const discovered=discoverBindings(header,{clang:await clangPath(clang),className,language,includeDirectories,defines,numeric,syncCallbacks});
	if(abiVersion===2&&targets.length>1&&discovered.exports.some(binding=>[...binding.parameters,binding.result].some(p=>nativeWordType(p.cType)||(process.platform!=='win32'&&/\blong\b/.test(p.cType)&&!/long long/.test(p.cType)))))throw new Error('Target-sized native signatures require separate host and ESP32-S3 bindings');
	return discovered;
}
export async function bindLibrary(project,{header,name,sources=[],className,language='c++',clang,includeDirectories=[],defines=[],targets=['host'],abiVersion=2,syncCallbacks=[],platformNeeds}) {
	targets=bindingTargets(targets,abiVersion);
	project=path.resolve(project);header=path.resolve(project,header);
	includeDirectories=includeDirectories.map(file=>path.resolve(project,file));
	const id=identifier(name??path.basename(header,path.extname(header)));
	if(id.startsWith(SDK_LIBRARY_PREFIX))throw new Error(`Library names starting with ${SDK_LIBRARY_PREFIX} are reserved for SDK native libraries; choose another --name`);
	const discovered=await discoverForTargets(header,{clang,className,language,includeDirectories,defines,targets,abiVersion,syncCallbacks});
	const files=[header,...sources.map(file=>path.resolve(project,file))];
	const revision=digest(JSON.stringify({language,className,defines,files:files.map(file=>[relative(project,file),digest(fs.readFileSync(file))])}));
	const manifest=normalizedManifest(id,{header,language,className,abiVersion,sources:files.slice(1),includeDirectories:[path.dirname(header),...includeDirectories.map(file=>path.resolve(project,file))],defines,targets,revision,rejected:discovered.rejected,platformNeeds},discovered.exports);
	return saveLibrary(project,manifest,{provider:'local',header:relative(project,header),sources:files.slice(1).map(file=>relative(project,file)),targets,revision});
}
// SDK revisions hash text with LF line endings so every checkout derives the same binding identities.
const textDigest=file=>digest(Buffer.from(fs.readFileSync(file).toString('latin1').replaceAll('\r\n','\n'),'latin1'));
function inside(base,file,what) {
	let real;try{real=fs.realpathSync(file);}catch{throw new Error(`${what} does not exist: ${file}`);}
	const rel=path.relative(fs.realpathSync(base),real);
	if(rel.startsWith('..'+path.sep)||rel==='..'||path.isAbsolute(rel))throw new Error(`${what} must be inside ${base}: ${file}`);
	return rel;
}
/**
 * Bind a std module's native library in place: binding.json, wrapper.cpp and
 * index.d.ts are written beside the header, with every path relative to that
 * directory. Nothing is written to the project lockfile or node_modules.
 */
export async function bindSdkLibrary(project,{header,name,sources=[],className,language='c++',clang,includeDirectories=[],defines=[],targets=['host'],abiVersion=2,syncCallbacks=[],platformNeeds,sdkRoot=path.join(root,'sdk')}) {
	targets=bindingTargets(targets,abiVersion);
	project=path.resolve(project);sdkRoot=path.resolve(sdkRoot);header=path.resolve(project,header);
	if(!fs.existsSync(header)||!fs.statSync(header).isFile())throw new Error(`SDK native header does not exist: ${header}`);
	inside(sdkRoot,header,'SDK native header');
	const directory=path.dirname(header),id=identifier(name??path.basename(header,path.extname(header)));
	if(!id.startsWith(SDK_LIBRARY_PREFIX)||id===SDK_LIBRARY_PREFIX)throw new Error(`SDK native library names must start with ${SDK_LIBRARY_PREFIX}`);
	if(!['c','c++'].includes(language))throw new Error('Native library language must be c or c++');
	for(const value of defines)if(!/^[A-Za-z_][A-Za-z0-9_]*(?:=[^\s"'\\]*)?$/.test(value))throw new Error(`Unsupported SDK native definition: ${value}`);
	// Every SDK library is self-contained in its manifest directory.
	const local=(file,what)=>{const resolved=path.resolve(project,file);inside(directory,resolved,what);return resolved;};
	sources=sources.map(file=>local(file,'SDK native source'));
	for(const file of sources)if(!fs.statSync(file).isFile())throw new Error(`SDK native source must be a file: ${file}`);
	includeDirectories=includeDirectories.map(file=>local(file,'SDK native include directory'));
	const discovered=await discoverForTargets(header,{clang,className,language,includeDirectories,defines,targets,abiVersion,syncCallbacks});
	const files=[header,...sources];
	const revision=digest(JSON.stringify({language,className,defines,files:files.map(file=>[relative(sdkRoot,file),textDigest(file)])}));
	const own=file=>relative(directory,file)||'.';
	const manifest=normalizedManifest(id,{header:own(header),language,className,abiVersion,sources:sources.map(own),includeDirectories:[...new Set(['.',...includeDirectories.map(own)])],defines,targets,revision,rejected:discovered.rejected,platformNeeds},discovered.exports,{sdk:true});
	// The wrapper includes the header by its relative name; the manifest directory is an include directory.
	write(path.join(directory,'wrapper.cpp'),wrappers(manifest).source);write(path.join(directory,'index.d.ts'),declarations(manifest));writeJson(path.join(directory,'binding.json'),manifest);
	return {...manifest,directory,sdk:true};
}
export async function addArduino(project,name,{version,recipe:recipePath,clang}={}) {
	project=path.resolve(project);const id=identifier(name);
	if(id.startsWith(SDK_LIBRARY_PREFIX))throw new Error(`Library names starting with ${SDK_LIBRARY_PREFIX} are reserved for SDK native libraries`);
	const known=path.join(root,'native','recipes',`${id}.json`),recipe=recipePath?json(path.resolve(project,recipePath)):fs.existsSync(known)?json(known):null;
	if(recipe&&(recipe.format!=='uvm-library-recipe-v1'||recipe.name!==name))throw new Error('Recipe does not describe the requested Arduino library');
	if(recipe&&version&&version!==recipe.version)throw new Error(`This recipe is verified for ${recipe.version}; provide a matching recipe for another version`);
	const installed=await arduinoSources(project,name,version,recipe),base=path.resolve(project,installed.primary.source),sourceRoot=fs.existsSync(path.join(base,'src'))?path.join(base,'src'):base;
	const includeDirectories=[sourceRoot,...installed.dependencies.map(dependency=>{const folder=path.resolve(project,dependency.source);return fs.existsSync(path.join(folder,'src'))?path.join(folder,'src'):folder;})];
	let symbols,header,rejected=[];
	if(recipe){header=recipe.adapterHeader?confined(path.dirname(recipePath?path.resolve(project,recipePath):known),recipe.adapterHeader):confined(sourceRoot,recipe.header);symbols=recipe.exports.map(symbol=>({name:symbol.name,cName:symbol.cName??symbol.name,method:!!recipe.className,parameters:symbol.parameters.map(([name,type])=>({name,...nativeType(type)})),result:nativeType(symbol.result,symbol.result,true)}));}
	else {
		const headers=fs.readdirSync(sourceRoot).filter(file=>file.endsWith('.h'));
		if(headers.length!==1)throw new Error(`Downloaded ${name}; automatic binding needs a single public header or an explicit --recipe`);
		header=path.join(sourceRoot,headers[0]);const found=discoverBindings(header,{clang:await clangPath(clang),includeDirectories});symbols=found.exports;rejected=found.rejected;
	}
	const sources=recipe?.sources?recipe.sources.map(file=>confined(sourceRoot,file)):arduinoSourceFiles(base);
	for(const dependency of installed.dependencies)sources.push(...arduinoSourceFiles(path.resolve(project,dependency.source)));
	const revision=digest(JSON.stringify({primary:installed.primary.sha256,dependencies:installed.dependencies.map(item=>item.sha256),recipe,header:digest(fs.readFileSync(header))}));
	const manifest=normalizedManifest(id,{header:relative(project,header),className:recipe?.className,sources:sources.map(file=>relative(project,file)),includeDirectories:includeDirectories.map(file=>relative(project,file)),defines:recipe?.defines??[],targets:recipe?.targets??['esp32s3'],needsArduino:true,arduinoLibraries:recipe?.arduinoLibraries??[],exclusiveDisplay:recipe?.exclusiveDisplay??false,claimedPins:recipe?.claimedPins??[],claimedControllers:recipe?.claimedControllers??[],revision,arduino:installed,rejected,platformNeeds:recipe?.platformNeeds},symbols);
	// Wrapper include paths are absolute so build directories can be anywhere.
	manifest.header=path.resolve(project,manifest.header);
	return saveLibrary(project,manifest,{provider:'arduino',name,version:installed.primary.version,sha256:installed.primary.sha256,dependencies:installed.dependencies});
}
function registries(libraries,directory,imported) {
	// Keep the complete manifest for class cleanup naming. A public method
	// called dispose can change the destructor symbol even when it is unused.
	const selected=library=>imported?library.exports.filter(symbol=>imported.has(symbol.id)):library.exports;
	fs.mkdirSync(directory,{recursive:true});const type={void:'Void',number:'Number',boolean:'Boolean',string:'String',buffer:'Buffer',callback_i32_i32:'CallbackI32I32',callback_i32_void:'CallbackI32Void'};
	const rustType=name=>primitiveKind(name)?`Primitive(${primitiveKind(name)})`:type[name];
	const bindings=libraries.flatMap(library=>selected(library).map(symbol=>({library,symbol})));
	if(bindings.length>256)throw new Error('Native registry exceeds 256 bindings');
	const tsv=bindings.map(({library,symbol})=>[symbol.id,symbol.version,library.id,symbol.parameters.map(p=>p.type).join(','),symbol.result.type,library.abiVersion??1].join('\t')).join('\n');
	let rust='// SilicTS generated trusted native registry. Project license not yet selected.\n#[allow(unused_imports)]\nuse uvm_runtime::native::{Binding, Call, CallV2, Invoke, Type};\nunsafe extern "C" {\n';
	for(const library of libraries){const prefix=`uvm_library_${library.id.replaceAll('-','_')}`;for(const symbol of selected(library))rust+=` fn ${prefix}_${symbol.name}(call: *mut ${library.abiVersion===2?'CallV2':'Call'}) -> i32;\n`;if(library.className)rust+=` fn ${disposeSymbol(library)}(state: *mut std::ffi::c_void);\n`;}
	rust+='}\npub static BINDINGS: &[Binding] = &[\n';
	for(const {library,symbol} of bindings){const prefix=`uvm_library_${library.id.replaceAll('-','_')}`;rust+=` Binding { name: ${JSON.stringify(symbol.id)}, version: ${symbol.version}, library: ${JSON.stringify(library.id)}, parameters: &[${symbol.parameters.map(p=>`Type::${rustType(p.type)}`).join(',')}], result: Type::${rustType(symbol.result.type)}, invoke: Invoke::V${library.abiVersion??1}(${prefix}_${symbol.name}), dispose: ${library.className?`Some(${disposeSymbol(library)})`:'None'} },\n`;}
	rust+='];\n';const registryTsv=path.join(directory,'native-registry.tsv'),registryRust=path.join(directory,'native-registry.rs');write(registryTsv,tsv+(tsv?'\n':''));write(registryRust,rust);return {registryTsv,registryRust,bindings:bindings.map(({symbol})=>symbol.id)};
}
export async function nativeRegistryForProject(project,{directory}) {return registries(nativeLibraries(path.resolve(project)),path.resolve(directory));}
/** Libraries providing any imported binding, checked for one build target and for conflicting claims. */
export function selectNativeLibraries(libraries,{target='host',usedImports=[]}={}) {
	const imported=new Set(usedImports);libraries=libraries.filter(library=>library.exports.some(symbol=>imported.has(symbol.id)));
	for(const library of libraries)if(!library.targets.includes(target))throw new Error(`${library.module} has no ${target} native implementation; supported targets: ${library.targets.join(', ')}`);
	if(libraries.filter(library=>library.exclusiveDisplay).length>1)throw new Error('Multiple native libraries claim exclusive display ownership');
	const claims=new Map(),controllers=new Set(),versions=new Map();
	for(const library of libraries){
		for(const pin of library.claimedPins??[]){if(!Number.isInteger(pin)||pin<0||pin>255||claims.has(pin))throw new Error(`Native libraries have an invalid or conflicting GPIO claim: ${pin}`);claims.set(pin,library.id);}
		for(const controller of library.claimedControllers??[]){const key=`${controller.kind}:${controller.port}`;if(!['spi','i2c','uart'].includes(controller.kind)||!Number.isInteger(controller.port)||controllers.has(key))throw new Error(`Native libraries have an invalid or conflicting controller claim: ${key}`);controllers.add(key);}
		for(const dependency of library.arduino?[library.arduino.primary,...library.arduino.dependencies]:[]){const previous=versions.get(dependency.name);if(previous&&previous!==dependency.version)throw new Error(`Conflicting Arduino source versions for ${dependency.name}`);versions.set(dependency.name,dependency.version);}
	}
	return libraries;
}
/** Wrapper and implementation sources, include directories, definitions and claims of selected libraries. */
export function nativeBuildInputs(project,libraries,wrapper=library=>path.join(library.directory,'wrapper.cpp')) {
	const result={sources:[],includeDirectories:[path.join(root,'native','include')],defines:[],needsArduino:false,arduinoLibraries:[],exclusiveDisplay:false,claimedPins:[],claimedControllers:[]};
	for(const library of libraries){result.sources.push(wrapper(library),...library.sources.map(file=>path.resolve(project,file)));result.includeDirectories.push(...library.includeDirectories.map(file=>path.resolve(project,file)));result.defines.push(...library.defines);result.needsArduino||=!!library.needsArduino;result.arduinoLibraries.push(...(library.arduinoLibraries??[]));result.exclusiveDisplay||=!!library.exclusiveDisplay;result.claimedPins.push(...(library.claimedPins??[]));result.claimedControllers.push(...(library.claimedControllers??[]));}
	result.arduinoLibraries=[...new Set(result.arduinoLibraries)];
	result.sources=[...new Set(result.sources)];
	result.includeDirectories=[...new Set(result.includeDirectories)];result.defines=[...new Set(result.defines)];
	return result;
}
/** Clang arguments compiling one native source for the desktop host. */
export function hostCompileArguments(source,object,{includeDirectories,defines},extra=[]) {
	return ['-c',source,'-o',object,'-O2',path.extname(source)==='.c'?'-std=c11':'-std=c++17',...(process.platform==='win32'?['-fms-runtime-lib=dll']:['-fPIC']),...includeDirectories.flatMap(file=>['-I',file]),...defines.map(value=>`-D${value}`),...extra];
}
export async function prepareNativeBuild(project,{target='host',directory,clang,usedImports=[]}) {
	project=path.resolve(project);directory=path.resolve(directory);
	const libraries=selectNativeLibraries(nativeLibraries(project),{target,usedImports});
	// Bind-time discovery sees the whole header. For a mixed ABI2 library
	// compile only the adapters selected by this image. Keep installed
	// wrappers intact, including hand-written non-callback adapters.
	const imported=new Set(usedImports);
	const generated=new Map();
	const linked=libraries.map(library=>{
		if(!library.exports.some(symbol=>symbol.parameters.some(p=>callbackResult(p.type))))return library;
		const selected={...library,exports:library.exports.filter(symbol=>imported.has(symbol.id))};
		const file=path.join(directory,`wrapper-${library.id}.cpp`);
		write(file,wrappers(selected).source);
		generated.set(library.id,file);
		return selected;
	});
	const inputs=nativeBuildInputs(project,linked,library=>generated.get(library.id)??path.join(library.directory,'wrapper.cpp'));
	const result={...registries(libraries,directory,imported),objects:[],sources:inputs.sources,includeDirectories:inputs.includeDirectories,defines:inputs.defines,linkLibraries:target==='host'&&libraries.length&&process.platform!=='win32'?[process.platform==='darwin'?'c++':'stdc++']:[],linkArgs:[],needsArduino:inputs.needsArduino,arduinoLibraries:inputs.arduinoLibraries,exclusiveDisplay:inputs.exclusiveDisplay,claimedPins:inputs.claimedPins,claimedControllers:inputs.claimedControllers,libraries:libraries.map(library=>library.id),platformNeeds:libraries.map(libraryPlatformNeeds).sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0)};
	// Only fixed linked images can replace an adapter with a verified C entry.
	// Keep the host wrapper and the installed bindings application-independent.
	if(target==='esp32s3'&&generated.size) {
		const candidates=new Set();
		for(const library of linked)for(const symbol of library.exports) {
			const last=symbol.parameters.at(-1);
			if(last?.type==='callback_i32_i32'&&callbackSignature(last.cType)?.context===false)
				candidates.add(symbol.id);
		}
		result.plainCallbacks=candidates;
		result.specializeCallbacks=direct=>{
			for(const id of direct.keys())if(!candidates.has(id))throw new Error('Invalid direct native callback');
			for(const library of linked)if(library.exports.some(symbol=>direct.has(symbol.id)))
				write(generated.get(library.id),wrappers(library,direct).source);
		};
	}
	if(target==='host'&&result.sources.length){const compiler=await clangPath(clang);for(let index=0;index<result.sources.length;index++){const source=result.sources[index],object=path.join(directory,`native-${index}${process.platform==='win32'?'.obj':'.o'}`);run(compiler,hostCompileArguments(source,object,result));result.objects.push(object);}}
	return result;
}
export async function libraryCommand(args,project=process.cwd()) {
	const [command,...rest]=args;
	const options={sources:[],includeDirectories:[],defines:[],syncCallbacks:[]},positional=[];
	const flags={'--version':'version','--recipe':'recipe','--name':'name','--class':'className','--language':'language','--clang':'clang','--source':'sources','--include':'includeDirectories','--define':'defines','--target':'targets','--abi':'abiVersion','--sync-callback':'syncCallbacks','--platform-needs':'platformNeeds'};
	for(let i=0;i<rest.length;i++){const flag=flags[rest[i]];if(rest[i]==='--sdk'){if(options.sdk)throw new Error('Duplicate library option --sdk');options.sdk=true;}else if(flag){const value=rest[++i];if(!value||value.startsWith('--'))throw new Error('Missing library option value');if(flag==='targets')(options.targets??=[]).push(value);else if(Array.isArray(options[flag]))options[flag].push(value);else options[flag]=value;}else if(rest[i].startsWith('-'))throw new Error(`Unknown library option ${rest[i]}`);else positional.push(rest[i]);}
	if(command==='add'&&options.targets)throw new Error('--target is supported by bind; Arduino target support is defined by its recipe');
	if(command!=='bind'&&options.syncCallbacks.length)throw new Error('--sync-callback is supported only by bind');
	if(command!=='bind'&&options.sdk)throw new Error('--sdk is supported only by bind');
	if(options.abiVersion!==undefined){if(command!=='bind'||!['1','2'].includes(options.abiVersion))throw new Error('bind --abi must be 1 or 2');options.abiVersion=Number(options.abiVersion);}
	// --platform-needs none, or a comma-separated list such as lwip-ipv6,lvgl-grid.
	if(options.platformNeeds!==undefined){if(command!=='bind')throw new Error('--platform-needs is supported by bind; Arduino recipes declare platformNeeds');options.platformNeeds=options.platformNeeds==='none'?[]:options.platformNeeds.split(',');}
	const {sdk,...settings}=options;
	let result;if(command==='add'&&positional.length===2&&positional[0]==='arduino')result=await addArduino(project,positional[1],settings);else if(command==='bind'&&positional.length===1)result=await (sdk?bindSdkLibrary:bindLibrary)(project,{...settings,header:positional[0]});else throw new Error('Usage: silicts add arduino LIBRARY [--version VERSION] [--recipe JSON], or silicts bind HEADER --name NAME --source SOURCE [--class CLASS] [--sync-callback NAME ...] [--target host|esp32s3 ...] [--platform-needs none|LIST] [--sdk]');
	console.log(result.sdk?`Bound ${result.exports.length} functions as SDK native library ${result.id} in ${result.directory}`:`Bound ${result.exports.length} functions as ${result.module}`);for(const rejected of result.rejected??[])console.log(`Not bound: ${rejected.name}: ${rejected.reason}`);return result;
}
