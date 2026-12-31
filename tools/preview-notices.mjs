// SilicTS Windows distribution notice inventory. MIT.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const byName = (a, b) => a.name.localeCompare(b.name, 'en') || a.version.localeCompare(b.version, 'en');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// Pin both files from the Windows x64 Node distribution used by windows-release.yml.
// The standard MSI can install node.exe without its adjacent LICENSE.
function nodeNotices(copy, release) {
	const file = (release && process.env.SILICTS_NODE_LICENSE) || join(dirname(process.execPath), 'LICENSE');
	if (release) {
		if (process.version !== 'v24.16.0' ||
			sha256(readFileSync(process.execPath)) !== 'b3094d0b49f9ad602262a9921551737bb97637c05dd357a06ae98188d7290aa3' ||
			!existsSync(file) ||
			sha256(readFileSync(file, 'utf8').replaceAll('\r\n', '\n')) !== '4573185d56580da2b890ba34a85a409257640f1c5632eade4300137266194d18')
			throw new Error('Public builds require the pinned Windows x64 Node.js distribution and its complete LICENSE.');
	}
	if (!existsSync(file)) return false;
	copy(file, 'notices/node-LICENSE');
	return true;
}

// Include build dependencies too. Cargo resolves the two independent workspaces
// offline from the locked Windows graph on the packaging machine.
function rustNotices(root, copy, write, release) {
	const packages = new Map();
	const locks = [];
	for (const cwd of release ? [root, join(root, 'tools/installer')] : [root]) {
		if (release) locks.push(readFileSync(join(cwd, 'Cargo.lock'), 'utf8').replaceAll('\r\n', '\n'));
		const metadata = execFileSync('cargo.exe', [
			'metadata', '--offline', '--locked', '--format-version', '1', '--filter-platform', 'x86_64-pc-windows-msvc',
		], { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true });
		for (const pkg of JSON.parse(metadata).packages) if (pkg.source) packages.set(pkg.id, pkg);
	}
	const crates = [...packages.values()].sort(byName);
	const apache = crates.find(pkg => pkg.name === 'serde');
	const rust = crates.map(pkg => {
		const { name, version, source, license } = pkg;
		const directory = dirname(pkg.manifest_path);
		const prefix = 'notices/rust/' + name + '-' + version + '/';
		const notices = readdirSync(directory, { withFileTypes: true })
			.filter(entry => entry.isFile() && /^(LICEN[CS]E|COPYING|NOTICE|COPYRIGHT)([-.].*)?$/i.test(entry.name))
			.map(entry => entry.name).sort();
		for (const file of notices) copy(join(directory, file), prefix + file);
		const entry = { name, version, source, license, notices };
		if (!release) return entry;
		if (!license || source !== 'registry+https://github.com/rust-lang/crates.io-index')
			throw new Error('Review the source and license for ' + pkg.id);
		entry.sourceUrl = 'https://static.crates.io/crates/' + name + '/' + name + '-' + version + '.crate';
		// The Symphonia crates omit the license text. serialport ships a short
		// notice only. Include the MPL and the original published source archives.
		if (license === 'MPL-2.0') {
			copy(join(root, 'tools/notices/MPL-2.0.txt'), prefix + 'MPL-2.0.txt');
			notices.push('MPL-2.0.txt');
			const registry = dirname(directory);
			const archive = join(registry, '../../cache', basename(registry), name + '-' + version + '.crate');
			const bytes = readFileSync(archive);
			entry.sourceArchive = 'rust/' + name + '-' + version + '/source.crate';
			entry.sourceSha256 = sha256(bytes);
			const identity = Object.entries({ name, version, source, checksum: entry.sourceSha256 })
				.map(([key, value]) => key + ' = ' + JSON.stringify(value)).join('\n');
			if (!locks.some(lock => lock.includes(identity))) throw new Error('Unpinned crate archive for ' + pkg.id);
			write('notices/' + entry.sourceArchive, bytes);
		}
		// dasp_sample 0.11 declares the Apache option without bundling the text.
		if (name === 'dasp_sample' && version === '0.11.0' && license === 'MIT OR Apache-2.0' && !notices.length) {
			copy(join(dirname(apache.manifest_path), 'LICENSE-APACHE'), prefix + 'LICENSE-APACHE');
			notices.push('LICENSE-APACHE');
		}
		if (!notices.length) throw new Error('Missing Rust license text for ' + pkg.id);
		return entry;
	});
	write('notices/rust.json', JSON.stringify(rust, null, '\t') + '\n');
}

function localGtkNotices(gtk, include) {
	for (const name of ['cairo', 'fribidi', 'gdk-pixbuf', 'gettext', 'gtk4', 'harfbuzz', 'libepoxy', 'pango', 'pcre2', 'pixman', 'win-iconv'])
		include(join(gtk, 'share/doc', name, 'COPYING'), 'gtk/' + name + '/COPYING');
	for (const file of ['libffi/LICENSE', 'libjpeg-turbo/LICENSE.md', 'libjpeg-turbo/README.ijg', 'libpng/LICENSE',
		'librsvg/COPYING.LIB', 'tiff/manual/html/_sources/project/license.rst.txt', 'zlib/README'])
		include(join(gtk, 'share/doc', file), 'gtk/' + file);
	for (const dir of ['doc/glib', 'licenses/adwaita-icon-theme']) {
		const base = join(gtk, 'share', dir);
		for (const name of readdirSync(base)) if (/^(COPYING.*|.*\.txt)$/.test(name)) include(join(base, name), 'gtk/' + dir + '/' + name);
	}
}

export function previewNotices({ root, gtk, version, copy, write }) {
	const release = process.env.SILICTS_PUBLIC_RELEASE === '1';
	const include = (source, path) => copy(source, 'notices/' + path);
	copy(join(root, 'LICENSE'), 'engine/LICENSE', 'notices');
	include(join(root, 'platforms/lvgl/THIRD_PARTY_NOTICES.md'), 'LVGL-and-fonts.md');
	include(join(root, 'platforms/lvgl/vendor.json'), 'lvgl.json');
	include(join(root, 'Cargo.lock'), 'Cargo.lock');
	if (release) include(join(root, 'tools/installer/Cargo.lock'), 'installer-Cargo.lock');
	include(join(root, 'package-lock.json'), 'package-lock.json');
	const nodeLicense = nodeNotices(copy, release);
	rustNotices(root, copy, write, release);
	if (!release) localGtkNotices(gtk, include);

	write('notices/README.txt', [
		'SilicTS is licensed under MIT. See engine/LICENSE for the copyright and permission notice.',
		'Third-party components retain their own licenses.',
		...(release ? [] : ['This development bundle is for local testing only. Do not redistribute.']),
		'See engine/preview.json for the file inventory, sizes and SHA-256 digests.',
		'Node.js ' + process.version + ' (node.exe), https://github.com/nodejs/node/blob/' + process.version + '/LICENSE',
		nodeLicense ? 'The complete Node.js distribution notices are in node-LICENSE.' : 'The installed Node runtime lacks an adjacent LICENSE. Collect its full notices before release.',
		'TypeScript and pngjs retain their notices under engine/node_modules. See package-lock.json.',
		'LVGL and built-in fonts are covered in LVGL-and-fonts.md. See also the notices under engine/hardware.',
		...(release ? [
			'Rust dependencies of SilicTS and silicts-init.exe are listed in rust.json with their original source download URLs.',
			'See rust/ for license texts and Cargo.lock and installer-Cargo.lock for the pinned versions and source checksums.',
			'Unmodified Symphonia and serialport sources are included under rust/<crate>-<version>/source.crate (gzip tar).',
			'These sources are available under the Mozilla Public License 2.0. See the accompanying MPL-2.0.txt files.',
			'dasp_sample 0.11.0 is distributed under the Apache License 2.0 option.',
			'GTK and its dependencies come separately from Gvsbuild. Microsoft supplies the Visual C++ runtime separately.',
		] : [
			'Rust dependencies and available license texts are under rust.json and rust/. Empty notice lists require review.',
			'GTK ' + version + ' and dependencies are from the local Windows GTK development kit. See gtk/.',
			'Review any missing texts, including FreeType, Graphene and libxml2, and corresponding source obligations.',
			'Microsoft Visual C++ runtime DLLs come from the local x64 redistributable directory. Review Visual Studio terms before release.',
		]),
		'',
	].join('\n'));
}
