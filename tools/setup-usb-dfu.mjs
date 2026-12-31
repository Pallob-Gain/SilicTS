// SilicTS pinned USB DFU dependency provisioning. Project license not selected.
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, rename, stat, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { toolchainPaths } from './toolchain-paths.mjs';
import { spawnSync } from 'node:child_process';

export const USB_DFU_COMPONENT = Object.freeze({
	version: '0.17.0~2',
	url: 'https://components-file.espressif.com/components/espressif/tinyusb/0.17.0~2/download/3054b655-a407-45ca-a349-79819848c27c.zip',
	sha256: '98ea448ffbd3b4782dbb747ac9ec7830cd3b9d13ea230112f8c52bd290983bbe',
});
async function hash(file) {
	try {
		if ((await stat(file)).size > 16 * 1024 * 1024) return null;
		const digest = createHash('sha256');
		for await (const chunk of createReadStream(file)) digest.update(chunk);
		return digest.digest('hex');
	} catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
const verifyAndExtract = String.raw`
import os, pathlib, shutil, stat, sys, tempfile, zipfile
archive, destination, setup = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2]), sys.argv[3] == '1'
with zipfile.ZipFile(archive) as z:
    entries = z.infolist()
    if len(entries) > 12000 or sum(e.file_size for e in entries) > 64*1024*1024:
        raise RuntimeError('TinyUSB archive exceeds extraction limits')
    for e in entries:
        p = pathlib.PurePosixPath(e.filename)
        if p.is_absolute() or not p.parts or p.parts[0] != 'tinyusb' or '..' in p.parts or any(':' in s or '\\' in s for s in p.parts) or stat.S_ISLNK(e.external_attr >> 16):
            raise RuntimeError('Unsafe TinyUSB archive entry')
    if not destination.exists():
        if not setup: raise RuntimeError('TinyUSB source is missing; build once with --setup')
        staging = pathlib.Path(tempfile.mkdtemp(prefix='usb-extract-', dir=destination.parent))
        try:
            z.extractall(staging)
            staging.rename(destination)
        finally:
            if staging.exists():
                if staging.is_symlink() or staging.resolve().parent != destination.parent.resolve():
                    raise RuntimeError('Unsafe TinyUSB extraction cleanup path')
                shutil.rmtree(staging)
    expected_files = {pathlib.PurePosixPath(e.filename).as_posix() for e in entries if not e.is_dir()}
    for current, directories, names in os.walk(destination, followlinks=False):
        for name in directories + names:
            path = pathlib.Path(current, name)
            if path.is_symlink() or not path.resolve().is_relative_to(destination.resolve()):
                raise RuntimeError('Unsafe cached TinyUSB path')
        for name in names:
            if pathlib.Path(current, name).relative_to(destination).as_posix() not in expected_files:
                raise RuntimeError('Unexpected cached TinyUSB file: ' + name)
    for e in entries:
        file = destination.joinpath(*pathlib.PurePosixPath(e.filename).parts)
        if not file.resolve().is_relative_to(destination.resolve()) or file.is_symlink():
            raise RuntimeError('Unsafe cached TinyUSB path')
        if e.is_dir(): continue
        if not file.is_file() or file.stat().st_size != e.file_size:
            raise RuntimeError('Cached TinyUSB file changed: ' + e.filename)
        with z.open(e) as expected, file.open('rb') as actual:
            while True:
                chunk = expected.read(65536)
                if not chunk: break
                if chunk != actual.read(len(chunk)):
                    raise RuntimeError('Cached TinyUSB file changed: ' + e.filename)
`;

export async function ensureUsbDfu({ setup = false, python, environment = process.env, cacheDirectory } = {}) {
	if (!python) throw new Error('USB DFU provisioning requires the configured ESP Python interpreter');
	const paths = toolchainPaths({ environment });
	const managed = paths.managed && cacheDirectory === undefined;
	cacheDirectory ??= join(paths.vendorRoot, 'esp', 'usb-dfu');
	const archive = join(cacheDirectory, 'downloads/tinyusb-0.17.0_2.zip');
	if (await hash(archive) !== USB_DFU_COMPONENT.sha256) {
		if (!setup) throw new Error('Pinned TinyUSB dependency missing or invalid; build once with --setup to enable USB DFU');
		await mkdir(dirname(archive), { recursive: true });
		const temporary = archive + '.' + randomUUID() + '.tmp';
		const handle = await open(temporary, 'wx');
		try {
			console.log('Fetching pinned TinyUSB ' + USB_DFU_COMPONENT.version + ' for USB DFU');
			const response = await fetch(USB_DFU_COMPONENT.url, { signal: AbortSignal.timeout(120000) });
			if (!response.ok) throw new Error('TinyUSB download failed: HTTP ' + response.status);
			const digest = createHash('sha256'); let size = 0;
			for await (const chunk of response.body) {
				size += chunk.length;
				if (size > 16 * 1024 * 1024) throw new Error('TinyUSB archive exceeds 16 MiB');
				digest.update(chunk);
				await handle.writeFile(chunk);
			}
			if (digest.digest('hex') !== USB_DFU_COMPONENT.sha256) throw new Error('TinyUSB archive SHA-256 mismatch');
			await handle.close();
			await rename(temporary, archive);
		} finally {
			await handle.close().catch(() => {});
			await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
		}
	}
	const destination = join(cacheDirectory, 'core');
	const result = spawnSync(python, ['-c', verifyAndExtract, archive, destination, setup || managed ? '1' : '0'], {
		env: environment, windowsHide: true, encoding: 'utf8', timeout: 120000, maxBuffer: 1024 * 1024,
	});
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error('TinyUSB cache verification failed: ' + result.stderr.trim());
	return { componentDirectory: join(destination, 'tinyusb'), version: USB_DFU_COMPONENT.version, sha256: USB_DFU_COMPONENT.sha256 };
}
