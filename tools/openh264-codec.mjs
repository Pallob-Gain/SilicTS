// SilicTS optional ESP-IDF OpenH264 decoder. Project license not selected.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { toolchainPaths } from './toolchain-paths.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
export const OPENH264_VERSION = '2.6.0-esp2';
export const OPENH264_REVISION = '4a7856e61919d2c7b580413151f3cfb1323a3585';
export const OPENH264_SHA256 = 'ccf7a274c379decd93f3feed5c8632ce6c721c59c64beff8cfcdb935cf7198c8';
const url = 'https://codeload.github.com/jonasborn/openh264-esp32/zip/' + OPENH264_REVISION;
const maxArchive = 80 * 1024 * 1024;
const includes = ['codec/api/wels', 'codec/common/inc', 'codec/decoder/core/inc', 'codec/decoder/plus/inc'];
// Covers the selected relative paths and their bytes after ESP-IDF adaptations.
export const OPENH264_TREE_SHA256 = 'bdeb1b544f897624d2d93f20f819d1873815452a4fc3fac94abd4361739ad7b4';

// Extract only decoder sources, headers and notices. The archive also carries
// large test videos, encoder sources and unrelated build scripts.
const extract = String.raw`
import pathlib, re, sys, zipfile
archive, destination, revision = sys.argv[1:]
prefix = 'openh264-esp32-' + revision + '/'
selected = re.compile(r'LICENSE|NOTICE|codec/(?:api/wels|(?:common|decoder/(?:core|plus))/inc)/[\w.-]+\.h|codec/(?:common|decoder/(?:core|plus))/src/[\w.-]+\.cpp')
with zipfile.ZipFile(archive) as source:
    for item in source.infolist():
        if not item.filename.startswith(prefix):
            continue
        name = item.filename[len(prefix):]
        if not selected.fullmatch(name):
            continue
        output = pathlib.Path(destination, name)
        output.parent.mkdir(parents=True, exist_ok=True)
        with output.open('xb') as file:
            file.write(source.read(item))
`;

// Restrict the pinned port to the ESP32-S3 worker's memory and image bounds.
// All edits are covered by OPENH264_TREE_SHA256, including their exact input paths.
async function adapt(directory) {
	async function edit(name, transform) {
		const file = path.join(directory, 'codec', name);
		await fs.writeFile(file, transform(await fs.readFile(file, 'utf8')));
	}
	// Fail allocation rather than moving multi-megabyte frame buffers to internal RAM.
	await edit('common/src/memory_align.cpp', source => source.replace(
		'  if (NULL == pBuf)\n    pBuf = (uint8_t*) malloc (kiActualRequestedSize);\n', ''));
	// Apply the 640x480 bound to each SPS before allocating reference pictures.
	await edit('decoder/core/src/au_parser.cpp', source => source
		.replace('iMbWidth > MAX_MB_SIZE', 'iMbWidth > 40')
		.replace('iMbHeight > MAX_MB_SIZE', 'iMbHeight > 30'));
	// Start with three 64 KiB input slots. The decoder already expands these
	// for larger access units up to the wrapper's 256 KiB limit.
	await edit('decoder/core/src/decoder_core.cpp', source => source
		.replace('MIN_ACCESS_UNIT_CAPACITY * MAX_BUFFERED_NUM', '65536 * MAX_BUFFERED_NUM'));
	// Check the coded size and reference queue against current PSRAM on
	// creation or growth. Never discard references requested by the SPS.
	await edit('decoder/core/src/decoder.cpp', source => source
		.replace('namespace WelsDec {', 'extern "C" bool uvm_openh264_fits(int, int, int, bool);\nnamespace WelsDec {')
		.replace('    iErr = CreatePicBuff (pCtx, &pCtx->pPicBuff,',
			'    if (!uvm_openh264_fits(kiMbWidth, kiMbHeight, iPicQueueSize, true)) return ERR_INFO_OUT_OF_MEMORY;\n    iErr = CreatePicBuff (pCtx, &pCtx->pPicBuff,')
		.replace('      iErr = IncreasePicBuff (pCtx,',
			'      if (!uvm_openh264_fits(kiMbWidth, kiMbHeight, iPicQueueSize - pCtx->pPicBuff->iCapacity, false)) return ERR_INFO_OUT_OF_MEMORY;\n      iErr = IncreasePicBuff (pCtx,')
		.replace('pCtx->pTempDec->iHeightInPixel != kiPicHeight', 'pCtx->pTempDec->iHeightInPixel != 16')
		.replace('pCtx->pTempDec = AllocPicture (pCtx, pCtx->pSps->iMbWidth << 4, pCtx->pSps->iMbHeight << 4);',
			'pCtx->pTempDec = NULL;'));
	// If any per-picture motion data allocation fails, let the normal cleanup
	// path release the partial picture instead of returning a missing plane.
	await edit('decoder/core/src/pic_queue.cpp', source => source
		.replace('  if (pCtx->pThreadCtx != NULL) {',
			'  if (!pPic->pMbCorrectlyDecodedFlag || !pPic->pMbType || !pPic->pMv[0] || !pPic->pMv[1] || !pPic->pRefIndex[0] || !pPic->pRefIndex[1]) { FreePicture(pPic, pMa); return NULL; }\n  if (pCtx->pThreadCtx != NULL) {'));
	// B prediction consumes one temporary macroblock immediately. Retain the
	// original plane strides but reuse a single 16-line row across the frame.
	await edit('decoder/core/src/decode_slice.cpp', source => source
		.replaceAll('pCtx->pTempDec = AllocPicture (pCtx, pCtx->pSps->iMbWidth << 4, pCtx->pSps->iMbHeight << 4);',
			'pCtx->pTempDec = AllocPicture (pCtx, pCtx->pSps->iMbWidth << 4, 16);\n    if (!pCtx->pTempDec) { pCtx->iErrorCode |= dsOutOfMemory; return ERR_INFO_OUT_OF_MEMORY; }')
		.replace(/(pCtx->pTempDec->pData\[\d\] \+ \(\()iMbY \* i(?:Luma|Chroma)Stride \+ iMbX/g, '$1iMbX'));
	// This worker never starts decoder threads. Propagate initial context failure
	// and avoid exception-based new on the single-threaded initialization path.
	await edit('decoder/plus/src/welsDecoderExt.cpp', source => source
		.replace('#include <time.h>', '#include <time.h>\n#include <new>')
		.replace('new CWelsDecoder()', 'new (std::nothrow) CWelsDecoder()')
		.replace('new welsCodecTrace()', 'new (std::nothrow) welsCodecTrace()')
		.replace('new SWelsDecoderThreadCTX[m_iCtxCount];',
			'new (std::nothrow) SWelsDecoderThreadCTX[m_iCtxCount];\n  if (!m_pDecThrCtx) { m_iCtxCount = 0; return; }')
		.replace('new CMemoryAlign (iCacheLineSize);',
			'new (std::nothrow) CMemoryAlign (iCacheLineSize);\n  if (!pCtx->pMemAlign) { WelsFree (pCtx, "m_pDecContext"); pCtx = NULL; return cmMallocMemeError; }')
		.replace('if (m_pWelsTrace == NULL) {', 'if (m_pWelsTrace == NULL || m_pDecThrCtx == NULL) {')
		.replace('    InitDecoderCtx (m_pDecThrCtx[i].pCtx, pParam);',
			'    if (InitDecoderCtx (m_pDecThrCtx[i].pCtx, pParam) != cmResultSuccess) return cmMallocMemeError;'));
}

async function verify(directory) {
	if (!(await fs.lstat(directory)).isDirectory()) throw new Error('Invalid OpenH264 cache directory');
	const names = [];
	async function walk(relative) {
		for (const entry of await fs.readdir(path.join(directory, relative), { withFileTypes: true })) {
			const name = relative ? relative + '/' + entry.name : entry.name;
			if (entry.isFile()) names.push(name);
			else if (entry.isDirectory()) await walk(name);
			else throw new Error('Unexpected OpenH264 cache entry: ' + name);
		}
	}
	await walk('');
	const hash = createHash('sha256');
	for (const name of names.sort()) {
		const bytes = await fs.readFile(path.join(directory, name));
		hash.update(name + '\0').update(createHash('sha256').update(bytes).digest());
	}
	if (hash.digest('hex') !== OPENH264_TREE_SHA256) throw new Error('OpenH264 codec cache checksum mismatch');
	return names;
}

async function prepareArchive(filename, provided, input, setup) {
	try {
		if ((await fs.stat(filename)).size > maxArchive) throw new Error('OpenH264 archive exceeds size bound');
		await fs.copyFile(filename, input, fs.constants.COPYFILE_EXCL);
	} catch (error) {
		if (provided || error.code !== 'ENOENT') throw error;
		if (!setup && toolchainPaths({ root }).managed) throw new Error('Missing pinned OpenH264 archive. Run firmware with --setup.');
		const response = await fetch(url, { signal: AbortSignal.timeout(120000) });
		if (!response.ok) throw new Error('OpenH264 download failed: HTTP ' + response.status);
		const output = await fs.open(input, 'wx');
		try {
			let size = 0;
			for await (const chunk of response.body) {
				size += chunk.length;
				if (size > maxArchive) throw new Error('OpenH264 archive exceeds size bound');
				await output.writeFile(chunk);
			}
		} finally {
			await output.close();
		}
	}
	const hash = createHash('sha256');
	const archive = await fs.open(input, 'r');
	for await (const chunk of archive.createReadStream()) hash.update(chunk);
	if (hash.digest('hex') !== OPENH264_SHA256) throw new Error('Pinned OpenH264 archive checksum mismatch');
}

export async function prepareOpenH264Codec({
	setup = false, cacheDirectory = path.join(toolchainPaths({ root }).vendorRoot, 'video-codec'),
	python = process.env.UVM_PYTHON ?? 'python', archive,
} = {}) {
	cacheDirectory = path.resolve(cacheDirectory);
	await fs.mkdir(cacheDirectory, { recursive: true });
	const directory = path.join(cacheDirectory, 'openh264-' + OPENH264_VERSION + '-' + OPENH264_TREE_SHA256.slice(0, 12));
	const exists = await fs.lstat(directory).catch(error => {
		if (error.code !== 'ENOENT') throw error;
		return null;
	});
	if (!exists) {
		const filename = path.join(cacheDirectory, 'openh264-esp32-' + OPENH264_REVISION + '.zip');
		const temporary = await fs.mkdtemp(path.join(cacheDirectory, 'extract-openh264-'));
		try {
			const input = path.join(temporary, 'component.zip');
			const selected = path.join(temporary, 'selected');
			await prepareArchive(archive ?? filename, archive != null, input, setup);
			const result = spawnSync(python, ['-c', extract, input, selected, OPENH264_REVISION],
				{ encoding: 'utf8', windowsHide: true, timeout: 30000 });
			if (result.error || result.status !== 0)
				throw new Error('OpenH264 extraction failed: ' + (result.error?.message ?? result.stderr));
			await adapt(selected);
			await verify(selected);
			try { await fs.copyFile(input, filename, fs.constants.COPYFILE_EXCL); }
			catch (error) { if (error.code !== 'EEXIST') throw error; }
			try { await fs.rename(selected, directory); }
			catch (error) { if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error; }
		} finally {
			await fs.rm(temporary, { recursive: true, force: true });
		}
	}
	const names = await verify(directory);
	const local = name => path.join(directory, name);
	return {
		directory, version: OPENH264_VERSION, sha256: OPENH264_SHA256, treeSha256: OPENH264_TREE_SHA256,
		includeDirectories: includes.map(local),
		headers: names.filter(name => name.endsWith('.h')).map(local),
		sources: names.filter(name => name.endsWith('.cpp')).map(local),
		licenses: ['LICENSE', 'NOTICE'].map(local),
		// Favor speed for the software decoder's inner loops only. Keep
		// the rest of the firmware on its existing optimization profile.
		flags: ['-O3', '-w', '-fno-strict-aliasing', '-fno-rtti', '-std=gnu++17'],
	};
}
