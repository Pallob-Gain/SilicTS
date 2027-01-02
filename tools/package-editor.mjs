// Package the SilicTS extension without checkout-only dependencies.
import { initWasm, Resvg } from '@resvg/resvg-wasm';
import { editorReference } from './editor-reference.mjs';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('./vscode-extension/', import.meta.url));
const out = fileURLToPath(new URL('../out/', import.meta.url));
const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
// The checkout-only language server plugin imports the compiler by relative
// path. Installed apps already have the SDK declarations and CLI checker.
manifest.files = ['extension.cjs', 'build-settings.cjs', 'host.cjs', 'development.cjs', 'preview.cjs', 'management.cjs',
	'toolchain.cjs', 'release-feed.cjs', 'insights.cjs', 'live.cjs', 'catalog.cjs', 'packages.cjs', 'first-app.md', 'CHANGELOG.md'];
delete manifest.private;
delete manifest.dependencies;
delete manifest.contributes.typescriptServerPlugins;
if (!process.env.npm_execpath) throw new Error('Use npm run build:editor to package the local extension.');
// VS Code requires a PNG for the Marketplace. Render the same artwork as the
// project README for both local and Marketplace packages.
await initWasm(readFileSync(new URL(import.meta.resolve('@resvg/resvg-wasm/index_bg.wasm'))));
const logo = new Resvg(readFileSync(new URL('../docs/assets/silicts.svg', import.meta.url)), {
	fitTo: { mode: 'width', value: 256 },
});
const icon = logo.render().asPng();
if (process.argv.includes('--update-icon')) writeFileSync(join(source, 'icon.png'), icon);

mkdirSync(out, { recursive: true });
const temp = mkdtempSync(join(out, 'vsix-'));
try {
	for (const name of [...manifest.files, 'README.md'])
		copyFileSync(join(source, name), join(temp, name));
	copyFileSync(new URL('../LICENSE', import.meta.url), join(temp, 'LICENSE'));
	writeFileSync(join(temp, 'icon.png'), icon);
	copyFileSync(new URL('../registry/catalog.json', import.meta.url), join(temp, 'catalog.json'));
	writeFileSync(join(temp, 'sdk-reference.json'), JSON.stringify(editorReference()));
	const ts = new URL('../node_modules/typescript/', import.meta.url);
	copyFileSync(new URL('lib/typescript.js', ts), join(temp, 'typescript.cjs'));
	for (const name of ['LICENSE.txt', 'ThirdPartyNoticeText.txt']) copyFileSync(new URL(name, ts), join(temp, 'typescript-' + name));
	manifest.files.push('typescript.cjs', 'typescript-LICENSE.txt', 'typescript-ThirdPartyNoticeText.txt', 'LICENSE', 'icon.png', 'catalog.json', 'sdk-reference.json');
	writeFileSync(join(temp, 'package.json'), JSON.stringify(manifest, null, '\t'));
	const prefix = process.argv.includes('--marketplace') ? manifest.name + '-' : 'silicts-local-';
	const output = join(out, prefix + manifest.version + '.vsix');
	const result = spawnSync(process.execPath, [process.env.npm_execpath, 'exec', '--yes', '--ignore-scripts',
		'--package=@vscode/vsce@4.1.1', '--', 'vsce', 'package', '--no-dependencies',
		'--out', output], { cwd: temp, stdio: 'inherit', windowsHide: true });
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error('Could not package the SilicTS extension.');
	console.log('Packaged ' + manifest.publisher + '.' + manifest.name + ' at ' + output);
} finally {
	rmSync(temp, { recursive: true, force: true });
}
