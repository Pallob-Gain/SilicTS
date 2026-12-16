#!/usr/bin/env node
// SilicTS strict project type checker. Project license not selected.
import ts from 'typescript';
import { checkProject, formatSourceDiagnostic } from '../compiler/source-check.mjs';

let project = 'tsconfig.json', sdkOnly = false;
for (let index = 2; index < process.argv.length; index++) {
	const argument = process.argv[index];
	if ((argument === '--project' || argument === '-p') && process.argv[index + 1]) project = process.argv[++index];
	else if (argument === '--sdk-only') sdkOnly = true;
	else throw new Error('Usage: node tools/typecheck.mjs [--project tsconfig.json] [--sdk-only]');
}
try {
	const diagnostics = checkProject(project, { sdkOnly });
	for (const diagnostic of diagnostics) console.error(formatSourceDiagnostic(diagnostic));
	if (diagnostics.some(d => d.category === ts.DiagnosticCategory.Error)) process.exitCode = 1;
	else console.log('SilicTS strict type check passed.');
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}
