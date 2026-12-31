// SilicTS local preview notice inventory.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

const byName = (a, b) => a.name.localeCompare(b.name, 'en') || a.version.localeCompare(b.version, 'en');

// Use the resolved Windows graph, including build dependencies, as an
// overestimate. Cargo runs only on the packaging machine, always offline.
function rustNotices(root, copy) {
	const metadata = execFileSync('cargo.exe', [
		'metadata', '--offline', '--locked', '--format-version', '1', '--filter-platform', 'x86_64-pc-windows-msvc',
	], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true });
	return JSON.parse(metadata).packages.filter(pkg => pkg.source).map(pkg => {
		const { name, version, source, license } = pkg;
		const directory = dirname(pkg.manifest_path);
		const notices = readdirSync(directory, { withFileTypes: true })
			.filter(entry => entry.isFile() && /^(LICEN[CS]E|COPYING|NOTICE|COPYRIGHT)([-.].*)?$/i.test(entry.name))
			.map(entry => entry.name).sort();
		for (const file of notices) copy(join(directory, file), 'notices/rust/' + name + '-' + version + '/' + file);
		return { name, version, source, license, notices };
	}).sort(byName);
}

export function previewNotices({ root, gtk, version, copy, write }) {
	const include = (source, path) => copy(source, 'notices/' + path);
	copy(join(root, 'LICENSE'), 'engine/LICENSE', 'notices');
	include(join(root, 'platforms/lvgl/THIRD_PARTY_NOTICES.md'), 'LVGL-and-fonts.md');
	include(join(root, 'platforms/lvgl/vendor.json'), 'lvgl.json');
	include(join(root, 'Cargo.lock'), 'Cargo.lock');
	include(join(root, 'package-lock.json'), 'package-lock.json');
	const rust = rustNotices(root, copy);
	write('notices/rust.json', JSON.stringify(rust, null, '\t') + '\n');

	for (const name of ['cairo', 'fribidi', 'gdk-pixbuf', 'gettext', 'gtk4', 'harfbuzz', 'libepoxy', 'pango', 'pcre2', 'pixman', 'win-iconv'])
		include(join(gtk, 'share/doc', name, 'COPYING'), 'gtk/' + name + '/COPYING');
	for (const file of ['libffi/LICENSE', 'libjpeg-turbo/LICENSE.md', 'libjpeg-turbo/README.ijg', 'libpng/LICENSE',
		'librsvg/COPYING.LIB', 'tiff/manual/html/_sources/project/license.rst.txt', 'zlib/README'])
		include(join(gtk, 'share/doc', file), 'gtk/' + file);
	for (const dir of ['doc/glib', 'licenses/adwaita-icon-theme']) {
		const base = join(gtk, 'share', dir);
		for (const name of readdirSync(base)) if (/^(COPYING.*|.*\.txt)$/.test(name)) include(join(base, name), 'gtk/' + dir + '/' + name);
	}

	const nodeLicense = join(dirname(process.execPath), 'LICENSE');
	const adjacent = existsSync(nodeLicense);
	if (adjacent) include(nodeLicense, 'node-LICENSE');
	write('notices/README.txt', [
		'SilicTS is licensed under MIT. See engine/LICENSE for the copyright and permission notice.',
		'Third-party components retain their own licenses. Distribution review is pending.',
		'This development bundle is for local testing only. Do not redistribute.',
		'See engine/preview.json for the file inventory, sizes and SHA-256 digests.',
		'Node.js ' + process.version + ' (node.exe), https://github.com/nodejs/node/blob/' + process.version + '/LICENSE',
		adjacent ? 'The Node distribution license accompanies this inventory.' : 'The installed Node runtime lacks an adjacent LICENSE. Collect its full notices before release.',
		'TypeScript and pngjs retain their notices under engine/node_modules. See package-lock.json.',
		'Rust dependencies and available license texts are under rust.json and rust/. Empty notice lists require review.',
		'LVGL and built-in fonts are covered in LVGL-and-fonts.md. See also the notices under engine/hardware.',
		'GTK ' + version + ' and dependencies are from the local Windows GTK development kit. See gtk/.',
		'Review any missing texts, including FreeType, Graphene and libxml2, and corresponding source obligations.',
		'Microsoft Visual C++ runtime DLLs come from the local x64 redistributable directory. Review Visual Studio terms before release.',
		'',
	].join('\n'));
}
