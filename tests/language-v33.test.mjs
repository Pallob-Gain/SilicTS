// SilicTS language dependency and AOT identity checks. No project license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {compileSource} from '../compiler/index.mjs';
import {root} from './thread-fixtures.mjs';
import {firmwareComponents,firmwareFeatures,firmwareCycleCollector,firmwareCollectorLeaves,validateFirmwareCycleCollector} from '../tools/firmware-features.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
const debug = resolve(root, process.env.CARGO_TARGET_DIR ?? 'target', 'debug');
const emitter=join(debug,process.platform==='win32'?'uvm-aot.exe':'uvm-aot');
mkdirSync(join(root,'out'),{recursive:true});
const directory=mkdtempSync(join(root,'out','language-v33-'));
let sequence=0;
function inspect(source, options = {}){
	const id=sequence++,input=join(directory,`${id}.uvm`);
	const binary=compileSource(source,{fileName:join(directory,`${id}.ts`),target:'desktop',...options});writeFileSync(input,binary);
	const result=spawnSync(emitter,[input,'--describe'],{cwd:root,windowsHide:true,encoding:'latin1',timeout:10000});
	assert.equal(result.status,0,result.stderr);return JSON.parse(result.stdout);
}
test('verified constant dependencies select BigInt and RegExp without unrelated firmware features',()=>{
	for(const [source,expected] of [
		['console.log(17);',[]],['console.log(18446744073709551616n);',['bigint']],
		['console.log(/a/.test("a"));',['regexp']],['console.log(1n,/a/.test("a"));',['bigint','regexp']]]){
		const description=inspect(source);assert.deepEqual(description.languageFeatures,expected);
		const headless=firmwareFeatures({application:{display:null,touch:null}});
		assert.deepEqual(firmwareComponents(headless,{languageFeatures:description.languageFeatures,valueOperations:description.valueOperations}).cargoFeatures,expected);
	}
});


test('captured inputs can omit graph collection but repeated self-capturing cells cannot', () => {
	const describe = source => inspect(source, { packageVersion: 40, target: 'ES3C28P' });
	const safe = describe(`
		function scale(factor:int) { return (x:int) => x * factor; }
		const twice = scale(2);
		console.log(twice(3), twice(5));
	`);
	const cycle = describe(`
		function loop() {
			let again: () => int = () => 0;
			again = () => again();
			return again;
		}
		for (let turn = 0; turn < 3; turn++) console.log(typeof loop());
	`);
	const lowering = {aotAbiVersion: 10, legacyLowering: false};
	assert.equal(safe.collectorProof?.kind, 'points-to-v1');
	assert.equal(firmwareCycleCollector(lowering, safe, []), 'omitted-acyclic-v1');
	assert.equal(cycle.collectorProof, undefined);
	assert.equal(firmwareCycleCollector(lowering, cycle, []), 'retained');
});

test('mixed programs filter only verified scalar cells and scalar collection entries', () => {
	const lowering = {aotAbiVersion: 10, legacyLowering: false};
	const describe = source => inspect(source, { target: 'ES3C28P' });
	const cycle = describe(`
		const counts = new Map<string,int>();
		function loop() {
			let again: () => int = () => 0;
			again = () => again();
			counts.set('a', 2);
			return again;
		}
		for (let turn = 0; turn < 3; turn++) console.log(typeof loop(), counts.size);
	`);
	const keys = describe(`
		interface Entry { owner: Map<string, Entry> }
		function run() {
			let count: int = 0;
			const inc = () => ++count;
			const owner = new Map<string, Entry>();
			owner.set('self', { owner });
			console.log(owner.size, inc());
		}
		for (let turn = 0; turn < 3; turn++) run();
	`);
	assert.deepEqual(firmwareCollectorLeaves(lowering, cycle, []), ['tables']);
	assert.deepEqual(firmwareCollectorLeaves(lowering, keys, []), ['cells']);
	const manifest = {...lowering, mode:'aot', nativeLibraries:[], cycleCollector:'retained', collectorLeaves:['tables']};
	validateFirmwareCycleCollector(manifest, cycle, '');
	const { cycleCollector, ...withoutPolicy } = manifest;
	const { collectorLeaves, ...withoutLeaves } = manifest;
	assert.throws(() => validateFirmwareCycleCollector(withoutPolicy, cycle, ''), /policy disagrees/);
	assert.throws(() => validateFirmwareCycleCollector(withoutLeaves, cycle, ''), /leaf types/);
	assert.throws(() => validateFirmwareCycleCollector(manifest, keys, ''), /leaf types/);
	assert.deepEqual(firmwareCollectorLeaves(lowering, cycle, [{}]), []);
	assert.deepEqual(firmwareCollectorLeaves(lowering, {...cycle,nativeImports:[{name:'silicts.thread.spawn'}]}, []), []);
	assert.deepEqual(firmwareCollectorLeaves(undefined, cycle, []), []);
	assert.deepEqual(firmwareCollectorLeaves(lowering, {...cycle,collectorLeaves:{version:1,cells:true}}, []), []);
});

test('UVM40 collector proof distinguishes plain telemetry from cyclic collection entries', () => {
	const inspectTyped = source => inspect(source, { packageVersion: 40, target: 'ES3C28P' });
	const telemetry = inspectTyped(`
		interface Packet { event:{ reading:int; id:string }; label:string }
		function read(input:string) { return JSON.parse<Packet>(input).event.reading; }
		const counts = new Map<string,int>();
		counts.set('ok', 2);
		const samples = ['hot', 'cool'];
		console.log(read('{"event":{"reading":2.5,"id":"a"},"label":"b"}'), counts.get('ok'), samples[1]);
	`);
	const cyclic = inspectTyped(`
		interface Box { m:Map<string, Box> }
		for (let turn = 0; turn < 3; turn++) {
			const m = new Map<string, Box>();
			const box = {m};
			m.set('test', box);
			console.log(m.has('test'));
		}
	`);
	const lowering = { aotAbiVersion: 10, legacyLowering: false };
	assert.equal(telemetry.collectorProof.kind, 'points-to-v1');
	assert.ok(telemetry.languageFeatures.includes('json-projection'));
	assert.equal(firmwareCycleCollector(lowering, telemetry, []), 'omitted-acyclic-v1');
	assert.equal(cyclic.collectorProof, undefined);
	assert.equal(firmwareCycleCollector(lowering, cyclic, []), 'retained');
});

test('typed open keys select ordered dictionary support without charging fixed schemas', () => {
	const describe = source => inspect(source, { packageVersion: 40, target: 'ES3C28P' });
	const typed = describe(`
		function read(text:string) {
			const values = JSON.parse<Record<string, int>>(text);
			console.log(values['x'], Object.keys(values).length);
		}
		read('{"x":7}');
	`);
	assert.ok(typed.languageFeatures.includes('json-decode'));
	assert.ok(typed.languageFeatures.includes('json-record'));
	const closed = describe(`function read(text:string) { return JSON.parse<{x:int}>(text).x; } console.log(read('{"x":7}'));`);
	assert.equal(closed.languageFeatures.includes('json-record'), false);
});

test('fixed UVM40 pools link BigInts through 4096 bits without changing feature pruning', () => {
	const headless = firmwareFeatures({ application: { display: null, touch: null } });
	for (const [args, wide, expected] of [
		['17', false, []],
		['0n, 9223372036854775807n', false, ['bigint']],
		['0n, 9223372036854775808n', true, ['bigint']],
		['1n, /a/.test("a")', false, ['bigint', 'regexp']],
		['9223372036854775808n, /a/.test("a")', true, ['bigint', 'regexp']],
		[`0x${'f'.repeat(1024)}n, 3n, 18446744073709551616n`, true, ['bigint']],
	]) {
		const name = join(directory, String(sequence++));
		const binary = compileSource(`console.log(${args});`, {
			fileName: name + '.ts', packageVersion: 40, target: 'desktop',
		});
		writeFileSync(name + '.uvm', binary);
		const result = spawnSync(emitter, [name + '.uvm', '--describe', '--fixed-firmware',
			'--emit-llvm', name + '.ll', '--emit-registration', name + '.rs'],
			{ cwd: root, windowsHide: true, encoding: 'utf8', timeout: 10000 });
		assert.equal(result.status, 0, result.stderr);
		const { languageFeatures, valueOperations } = JSON.parse(result.stdout);
		assert.deepEqual(firmwareComponents(headless, { languageFeatures, valueOperations }).cargoFeatures, expected, args);
		const registration = readFileSync(name + '.rs', 'utf8');
		assert.equal(registration.includes('FixedRegExp::new('), args.includes('/a/'), args);
		assert.equal(registration.includes('static FIXED_BIGINTS:'), wide, args);
		assert.match(registration, /static FIXED_CONSTANTS:/, args);
		assert.match(registration, /Package::from_fixed_aot_with_constants\(/, args);
		assert.doesNotMatch(registration, /Package::from_fixed_aot_execution_with_registries\(/, args);
		if (wide) checkRegistration(name);
	}
});

test('dynamic numeric updates honor ECMAScript whitespace without selecting BigInt',()=>{
	// A union exercises ToNumeric without introducing a BigInt constant.
	const source=`function increment(value:int|bigint){const previous=value++;console.log(previous,value);}
	increment(Number('\\uFEFF4\\uFEFF'));`;
	assert.throws(()=>compileSource("let value:any='4';value++;",{fileName:join(directory,'invalid.ts')}),/any is not supported/);
	const id=sequence++,input=join(directory,`${id}.uvm`);
	writeFileSync(input,compileSource(source,{fileName:join(directory,`${id}.ts`),target:'desktop'}));
	const executable=join(debug,process.platform==='win32'?'uvm-runtime.exe':'uvm-runtime');
	const result=spawnSync(executable,[input],{cwd:root,windowsHide:true,encoding:'latin1',input:'quit\n',timeout:10000});
	assert.equal(result.status,0,result.stderr);
	const replies=decodeOutput(result.stdout);
	assert.ok(replies.every(reply=>!reply.faulted));
	assert.deepEqual(replies.flatMap(reply=>reply.logs??[]),['4 5']);
	const description=inspect(source);
	assert.deepEqual(description.languageFeatures,[]);
	assert.ok(description.valueOperations.includes(139));
	const selected=firmwareComponents(firmwareFeatures({application:{display:null,touch:null}}),{languageFeatures:description.languageFeatures,valueOperations:description.valueOperations});
	assert.ok(!selected.cargoFeatures.includes('bigint'));
});

test('fixed typed JSON registrations link field plans for both projection and complete objects', () => {
	const name = join(directory, String(sequence++));
	const source = `
		interface Sensor { uniqueKey: int; ok: boolean; }
		interface Header { id: int; name: string; }
		interface Reading { label?: string; id: u8; ok?: boolean; }
		function optional(text:string) { return JSON.parse<Reading>(text); }
		function projected(text:string) { return JSON.parse<Reading>(text).id; }
		console.log(JSON.stringify(optional('{"id":7}')), projected('{"label":"air","id":8}'));
		function decode(text:string) { return JSON.parse<Sensor>(text); }
		function read(text:string) { return JSON.parse<Header>(text).id; }
		console.log(JSON.stringify(decode('{"uniqueKey":8,"ok":true}')), read('{"id":4,"name":"Io"}'));
	`;
	writeFileSync(name + '.uvm', compileSource(source, { packageVersion: 40, target: 'desktop' }));
	const result = spawnSync(emitter, [name + '.uvm', '--fixed-firmware',
		'--emit-llvm', name + '.ll', '--emit-registration', name + '.rs'],
		{cwd:root,windowsHide:true,encoding:'utf8',timeout:10000});
	assert.equal(result.status, 0, result.stderr);
	const registration = readFileSync(name + '.rs', 'utf8');
	assert.match(registration, /FixedConstants::from_plans\(.+FIXED_JSON\)/);
	assert.match(registration, /Package::from_fixed_aot_with_constants\(/);
	assert.doesNotMatch(registration, /from_fixed_aot_with_schemas/);
	assert.ok((registration.match(/S::new\(FIXED_IMAGE/g) ?? []).length >= 2);
	assert.match(registration, /S::field\(S::text\(FIXED_IMAGE/);
	assert.match(registration, /FixedLayout::new\(FIELDS\)/);
	assert.doesNotMatch(registration, /uniqueKey/);
	assert.match(registration, /\.optional\(Some\(3\)/);
	assert.match(registration, /\.optional\(None/);
	assert.match(registration, /reader\.field::<13, 5, false, true>\(\)\?;/);
	checkRegistration(name);
});

// Compile the actual borrowed slices and nested layouts. Source inspection
// alone cannot detect const evaluation or Drop errors.
function checkRegistration(name) {
	const compiled = spawnSync(process.env.RUSTC ?? 'rustc', [
		'--edition=2021', '--crate-type=lib', '--crate-name', 'silicts_fixed_registration', '--emit=metadata',
		'--extern', 'uvm_runtime=' + join(debug, 'libuvm_runtime.rlib'), '-L', 'dependency=' + join(debug, 'deps'),
		name + '.rs', '-o', name + '.rmeta',
	], {cwd:root, windowsHide:true, encoding:'utf8', timeout:60000});
	assert.ifError(compiled.error);
	assert.equal(compiled.status, 0, compiled.stderr);
}
