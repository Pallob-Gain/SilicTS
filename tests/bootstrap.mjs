// SilicTS test helper: compile an App component through a main.ts bootstrap.
// Project license not selected. Direct App.tsx entries are no longer compiled.
import { compileSource, compileSourceArtifact } from '../compiler/index.mjs';

export const BOOTSTRAP = `import { createDisplay } from '@silicts/display'; import { render } from '@silicts/ui'; import { App } from './App';
render(App, { display: createDisplay({ driver: 'virtual', width: 320, height: 240 }) });`;

function options(appSource, { fileName = 'main.ts', files = {}, ...rest } = {}) {
	const directory = fileName.replace(/[^/\\]*$/, '');
	return { ...rest, fileName: directory + 'main.ts', files: { 'App.tsx': appSource, ...files } };
}

/** Compile an App.tsx source as the component of a 320x240 virtual-display bootstrap. */
export function compileApp(appSource, compileOptions) {
	return compileSource(BOOTSTRAP, options(appSource, compileOptions));
}

export function compileAppArtifact(appSource, compileOptions) {
	return compileSourceArtifact(BOOTSTRAP, options(appSource, compileOptions));
}
