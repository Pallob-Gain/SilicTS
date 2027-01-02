// SilicTS firmware build-path remapping. Project license not yet selected.
// Panic locations and C __FILE__ strings would otherwise embed the absolute
// paths of the repository, cargo registry and Rust sources in firmware.bin.
// Each such prefix becomes a fixed virtual root that keeps the relative tail.
// The manifest records only the virtual roots and their kinds, and
// tools/debug-firmware.mjs maps them back to local paths.
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Later entries are more specific and take precedence: rustc and GCC both
// apply the last matching map.
export const FIRMWARE_PATH_PREFIXES = Object.freeze([
	['silicts', 'repository'], ['cargo-home', 'cargo-home'], ['cargo', 'cargo-registry'], ['rust', 'rust-src'],
]);

function kindPaths({ repository = root, cargoHome, sysroot } = {}) {
	return {
		repository,
		'cargo-home': cargoHome,
		'cargo-registry': cargoHome && path.join(cargoHome, 'registry', 'src'),
		'rust-src': sysroot && path.join(sysroot, 'lib', 'rustlib', 'src', 'rust'),
	};
}

/** The build's prefixes, for the Rust and C compiler flags. */
export function firmwarePathPrefixes(locations = {}) {
	const paths = kindPaths(locations);
	return FIRMWARE_PATH_PREFIXES.filter(([, kind]) => paths[kind])
		.map(([virtual, kind]) => ({ virtual, kind, path: path.resolve(paths[kind]) }));
}

export function firmwarePathPrefixRecord(prefixes) {
	return { version: 1, prefixes: prefixes.map(({ virtual, kind }) => ({ virtual, kind })) };
}

// Diagnostic namespaces used by already released images. Keep __FILE__, DWARF
// and the app descriptor's ELF checksum stable as native files move. These
// virtual strings never select a chip or provide a physical backend path.
const espIdfLocations = [
	['platforms/esp32s3/main', 'platforms/esp-idf/main'],
	['hardware/drivers/display', 'platforms/esp-idf/drivers/display'],
	['hardware/drivers/touch', 'platforms/esp-idf/drivers/touch'],
];

// IDF's own project (`.`) and IDF (`/IDF`) maps come later and win.
export function firmwareMacroPrefixCmake(prefixes, managed, { directory, projectRoot, platform } = {}) {
	const repository = prefixes.find(prefix => prefix.kind === 'repository');
	if (!repository) return '';
	const maps = [repository];
	if (platform === 'esp-idf') for (const [logical, physical] of espIdfLocations)
		maps.push({ path: path.join(repository.path, physical), virtual: repository.virtual + '/' + logical });
	// Give shared SDK sources the same virtual paths they used in the checkout.
	if (managed?.managed) {
		maps.push({ path: managed.vendorRoot, virtual: repository.virtual + '/.cache' });
		maps.push({ path: path.join(managed.packages, 'arduino-esp32'), virtual: repository.virtual + '/.cache/esp/arduino-esp32' });
	}
	// The app descriptor hashes the entire ELF, including debug paths.
	if (projectRoot && path.resolve(projectRoot) !== repository.path) maps.push({ path: projectRoot, virtual: 'silicts-app' });
	if (directory) maps.push({ path: directory, virtual: 'silicts-build' });
	return maps.map(({ path: directory, virtual }) => {
		const option = JSON.stringify(`-ffile-prefix-map=${directory.replaceAll('\\', '/')}=${virtual}`);
		return `idf_build_set_property(COMPILE_OPTIONS ${option} APPEND)\n`;
	}).join('');
}

// Any spelling of an absolute prefix: either separator, any case.
function prefixPattern(prefix) {
	const parts = path.resolve(prefix).split(/[\\/]+/).filter(Boolean)
		.map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
	return new RegExp(parts.join('[\\\\/]+'), 'i');
}

/**
 * Check the recorded virtual roots and that the application image names none
 * of the absolute prefixes (`absolute`: the repository, cargo home, Rust
 * sources and toolchain directories). The remapped repository root, which
 * every runtime panic location uses, is the positive control.
 */
export function validateFirmwarePathPrefixes(record, image, absolute) {
	const expected = firmwarePathPrefixRecord(FIRMWARE_PATH_PREFIXES.map(([virtual, kind]) => ({ virtual, kind })));
	if (JSON.stringify(record) !== JSON.stringify(expected))
		throw new Error('Firmware path prefix record is not the current remapping');
	const text = Buffer.from(image).toString('latin1');
	for (const prefix of absolute.filter(Boolean)) {
		const match = prefixPattern(prefix).exec(text);
		if (match) throw new Error(`Firmware embeds an absolute build path: ${match[0]}`);
	}
	if (!/\bsilicts[\\/]runtime[\\/]src[\\/]/.test(text))
		throw new Error('Firmware has no remapped runtime source locations');
	return expected;
}

/** Local directories for a manifest's virtual roots, most specific first. */
export function localPathPrefixes(record, locations) {
	if (record?.version !== 1 || !Array.isArray(record.prefixes)) return [];
	const paths = kindPaths(locations);
	return record.prefixes.filter(({ virtual, kind }) => FIRMWARE_PATH_PREFIXES.some(([v, k]) => v === virtual && k === kind) && paths[kind])
		.map(({ virtual, kind }) => ({ virtual, path: path.resolve(paths[kind]) }))
		.sort((a, b) => b.virtual.length - a.virtual.length);
}

/** Replace virtual roots at the start of a path token with local paths. */
export function mapFirmwarePaths(text, local) {
	if (!local.length) return text;
	const names = local.map(({ virtual }) => virtual.replace(/-/g, '\\-')).join('|');
	// Reverse only native source locations. Other paths under hardware/drivers
	// (in particular driver.json) continue to refer to device descriptors.
	if (local.some(item => item.virtual === 'silicts')) for (const [logical, physical] of espIdfLocations)
		text = text.replace(new RegExp('(^|[\\s(\'"=])silicts/' + logical + '/(?=[^\\s:]+\\.(?:c|cpp|h)\\b)', 'gm'),
			'$1silicts/' + physical + '/');
	return text.replace(new RegExp(`(^|[\\s('"=])(${names})([\\\\/])`, 'gm'), (all, before, virtual, separator) =>
		before + local.find(prefix => prefix.virtual === virtual).path + separator);
}

/** The locations the builder used, from the local ESP tools (best effort). */
export async function firmwarePathLocations() {
	try {
		const { ensureEspTools } = await import('./setup-esp.mjs');
		const tools = await ensureEspTools({ setup: false });
		const sysroot = spawnSync(tools.rustc, ['--print', 'sysroot'], { env: tools.env, encoding: 'utf8', windowsHide: true, timeout: 30000 });
		return { cargoHome: tools.env.CARGO_HOME, sysroot: sysroot.status === 0 ? sysroot.stdout.trim() : undefined };
	} catch { return {}; }
}
