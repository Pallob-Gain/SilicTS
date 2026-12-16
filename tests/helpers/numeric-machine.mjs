// SilicTS machine numeric expression and storage checks. Project license not selected.
import { after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import assert from 'node:assert/strict';
import path from 'node:path';
import ts from 'typescript';
import { previewSdk } from '../../tools/numeric-codemod.mjs';
import { createBuiltinRegistry } from '../../compiler/builtins.mjs';
import { installMachineDeclarations } from '../../compiler/numeric-representation.mjs';
import { previewMachineTypes } from '../../compiler/sound.mjs';

const sdk = fs.mkdtempSync(path.join(os.tmpdir(), 'silicts-n1-types-'));
after(() => fs.rmSync(sdk, { recursive: true, force: true }));
fs.mkdirSync(path.join(sdk, 'lib'));
export const { files } = previewSdk();
const standard = ['primitives.d.ts', 'lib/silicts.d.ts', 'ui.d.ts'].map(file => path.join(sdk, file));
for (const file of standard) fs.writeFileSync(file, files.get(path.relative(sdk, file).replaceAll('\\', '/')));
export function check(text, settings = {}) {
	const entry = path.resolve('out/n1/expression-check.ts');
	const inputs = new Map([...files].map(([file, source]) => [path.join(sdk, file), source]));
	inputs.set(entry, text);
	const opts = { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, noLib: true,
		moduleResolution: ts.ModuleResolutionKind.Bundler, strict: true, noEmit: true, types: [] };
	const host = ts.createCompilerHost(opts);
	host.getSourceFile = (file, version) => {
		const source = inputs.get(path.resolve(file));
		return source === undefined ? undefined : ts.createSourceFile(file, source, version, true);
	};
	installMachineDeclarations(host, sdk);
	const program = ts.createProgram([entry, ...standard], opts, host);
	const source = program.getSourceFile(entry);
	assert.deepEqual(program.getSyntacticDiagnostics(source), []);
	const builtins = createBuiltinRegistry(program, { sdk, numerics: 'machine' });
	const report = previewMachineTypes(program, { builtins, primitiveFile: standard[0], sourceFiles: [source], ...settings });
	const codes = report.diagnostics.filter(d => d.category === ts.DiagnosticCategory.Error).map(d => d.code);
	const bindings = Object.fromEntries([...report.bindings].filter(([d]) => d.getSourceFile() === source).map(([d, t]) => [d.name.text, t]));
	const kinds = Object.fromEntries([...report.kinds].map(([node, t]) => [node.getText(), t]));
	return { ...report, bindings, kinds, codes };
}
