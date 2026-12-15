// SilicTS N1 step 2. Project license not selected.
// Run in the candidate checkout with the pre-change checkout path as argument.
// Compile only. Both compilers see identical candidate sources and bindings.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { bindLibrary } from './libraries.mjs';

if (!process.argv[2]) throw new Error('Expected the baseline compiler checkout directory');
// Run the untouched compiler modules beside this compiler. Driver hashes
// include native header bytes, which can differ between LF/CRLF checkouts.
const before = path.resolve(process.argv[2], 'compiler');
if (before === path.resolve('compiler')) throw new Error('Use a separate baseline checkout');
const root = fs.realpathSync(process.cwd());
const isolated = fs.mkdtempSync(path.join(root, '.n1-compiler-'));
process.on('exit', () => {
	if (path.dirname(isolated) !== root || fs.realpathSync(isolated) !== isolated) throw new Error('Unexpected parity workspace');
	fs.rmSync(isolated, { recursive: true, force: true });
});
for (const file of fs.readdirSync(before).filter(file => file.endsWith('.mjs'))) {
	const destination = path.join(isolated, file);
	fs.copyFileSync(path.join(before, file), destination, fs.constants.COPYFILE_EXCL);
}
const baseline = await import(pathToFileURL(path.join(isolated, 'index.mjs')));
// Only tracked public inputs go into the isolated project. The original
// examples directories are never searched when resolving relative imports.
const tracked = [];
const configs = new Map();
const inputs = execFileSync('git', ['ls-files', '-z', '--', 'examples', 'tests/fixtures'], { encoding: 'utf8' });
for (const file of inputs.split('\0')) {
	if (!/\.(?:tsx?|jsx?|png|ttf|wav|mjpeg|svg|css|aac|mp3|cpp|h)$/i.test(file) || /(?:^|\/)config\.ts$/i.test(file)) continue;
	if (!fs.lstatSync(file).isFile()) throw new Error('Expected a regular tracked file: ' + file);
	const dest = path.join(isolated, file);
	fs.mkdirSync(path.dirname(dest), { recursive: true });
	fs.copyFileSync(file, dest);
	if (!/\.[tj]sx?$/.test(file)) continue;
	const text = fs.readFileSync(dest, 'utf8');
	for (const { fileName } of ts.preProcessFile(text, true, true).importedFiles) {
		const resolved = path.resolve(path.dirname(dest), fileName);
		if (!resolved.startsWith(isolated + path.sep)) throw new Error('Import outside parity project: ' + file);
	}
	if (file.endsWith('/config.example.ts')) configs.set(path.join(path.dirname(dest), 'config.ts'), text);
	if (/\.tsx?$/.test(file)) tracked.push(file);
}
const scripts = Object.values(JSON.parse(fs.readFileSync('package.json', 'utf8')).scripts);
const native = new Map([
	['tests/fixtures/native-aot-benchmark', 'aot-benchmark'],
	['tests/fixtures/native-aot-integer-benchmark', 'aot-integer-benchmark'],
	['tests/fixtures/typed-json-benchmark/psram', 'json-probe'],
]);
const rejected = new Set([
	'tests/fixtures/language-v34-mcu/main.ts',
	'tests/fixtures/native-record-v34-paired/main.ts',
]);

// Rename only type syntax. A string, property named "number" or typeof
// comparison is program data, not an annotation.
function rename(file, text) {
	const source = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext);
	const edits = [];
	function visit(node) {
		if (node.kind === ts.SyntaxKind.NumberKeyword) edits.push(node.getStart(source));
		ts.forEachChild(node, visit);
	}
	visit(source);
	for (const start of edits.reverse()) text = text.slice(0, start) + 'f64' + text.slice(start + 6);
	return text;
}

async function compare(entry) {
	const dir = path.posix.dirname(entry), name = path.posix.basename(entry);
	const example = dir.startsWith('examples/');
	const command = scripts.find(script => script.includes(' ' + entry + ' ')) ?? '';
	const target = command.match(/--target (\S+)/)?.[1] ?? (example || entry.endsWith('firmware-io.ts') ? 'uvm-esp32s3-reference' : 'ES3C28P');
	const publicDir = command.match(/--public-dir (\S+)/)?.[1] ??
		(!example && fs.existsSync(path.join(isolated, dir, 'public')) ? dir + '/public' : undefined);
	const assets = publicDir || command.includes('--assets external') ? 'external' : 'embedded';
	const files = Object.fromEntries(configs);
	const copy = Object.fromEntries([...configs].map(([file, text]) => [file, rename(file, text)]));
	for (const file of tracked) {
		if (file !== entry && !(file.startsWith(dir + '/') && (example || native.has(dir)))) continue;
		const relative = file.slice(dir.length + 1);
		const text = fs.readFileSync(path.join(isolated, file), 'utf8');
		files[relative] = text;
		copy[relative] = rename(file, text);
	}
	if (native.has(dir)) {
		const project = path.join(isolated, dir);
		const stem = native.get(dir) === 'json-probe' ? 'probe' : 'library';
		// These historic probes declare Number bindings, before exact-width ABI2.
		await bindLibrary(project, { name: native.get(dir), header: stem + '.h', sources: [stem + '.cpp'], targets: ['esp32s3'], abiVersion: 1 });
	}
	const options = { packageVersion: 38, fileName: path.join(isolated, entry), target, assets, publicDir: publicDir && path.join(isolated, publicDir), files };
	let original, failure;
	try {
		original = baseline.compileSourceArtifact(files[name], options).binary;
	} catch (error) {
		failure = error;
	}
	if (failure) {
		if (!rejected.has(entry) || !failure.message.includes('any is not supported')) throw failure;
		try {
			compileSourceArtifact(files[name], options);
		} catch (error) {
			if (error.message === failure.message) return false;
			throw error;
		}
		throw new Error('Unexpectedly accepted a rejected fixture');
	}
	const current = compileSourceArtifact(files[name], options).binary;
	if (!original.equals(current)) throw new Error('UVM38 binary changed');
	const renamed = compileSourceArtifact(copy[name], { ...options, files: copy, numerics: 'machine' }).binary;
	// Existing native f64 deliberately keeps its old representation in the
	// default build. Compare the rename against the same mode in this case.
	const expected = compileSourceArtifact(files[name], { ...options, numerics: 'machine' }).binary;
	if (!expected.equals(renamed)) throw new Error('UVM38 binary changed when renaming number to f64');
	return true;
}

const entries = tracked.filter(file => file.startsWith('examples/') ? /\/main\.tsx?$/.test(file) : !file.endsWith('/kernel.ts'));
let passed = 0, unchangedErrors = 0;
for (const entry of entries) {
	try {
		if (await compare(entry)) passed++;
		else unchangedErrors++;
	} catch (error) {
		console.error(entry, error.message.split('\n')[0]);
		process.exitCode = 1;
	}
}
console.log(`N1 representation parity: ${passed} UVM38 packages, ${unchangedErrors} unchanged prior rejections, ${entries.length} programs`);
