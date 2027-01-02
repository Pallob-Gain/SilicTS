// SilicTS build-host chip core registration. MIT licensed.
import { readFileSync } from 'node:fs';
import { hostWordBits } from './host.mjs';
import { resolvePeripherals } from '../cores/espressif/esp32s3/peripherals.mjs';
import { resolveExternalRam } from '../cores/espressif/esp32s3/memory.mjs';

import { resolvePeripherals as esp32c2Peripherals } from '../cores/espressif/esp32c2/peripherals.mjs';
import { resolvePeripherals as esp32c5Peripherals } from '../cores/espressif/esp32c5/peripherals.mjs';
import { resolvePeripherals as esp32h2Peripherals } from '../cores/espressif/esp32h2/peripherals.mjs';
import { resolvePeripherals as esp32c3Peripherals } from '../cores/espressif/esp32c3/peripherals.mjs';
import { resolvePeripherals as esp32c6Peripherals } from '../cores/espressif/esp32c6/peripherals.mjs';
import { resolvePeripherals as esp32Peripherals } from '../cores/espressif/esp32/peripherals.mjs';
import { resolvePeripherals as esp32s2Peripherals } from '../cores/espressif/esp32s2/peripherals.mjs';
import { resolvePeripherals as esp32p4Peripherals } from '../cores/espressif/esp32p4/peripherals.mjs';

import { resolvePeripherals as imxrt1062Peripherals } from '../cores/nxp/imxrt1062/peripherals.mjs';

const peripherals = { resolvePeripherals };
const identifier = /^[a-z][a-z0-9-]*$/;

function validPorts(ports) {
	return ports && ['spi', 'i2c', 'uart'].every(kind => {
		const names = ports[kind];
		return names && typeof names === 'object' && !Array.isArray(names) &&
			Object.entries(names).every(([name, port]) =>
				/^[A-Z][A-Z0-9_]*$/.test(name) && Number.isInteger(port) && port >= 0 && port <= 255);
	});
}

// Only this trusted engine registry can load code. A project, board or package
// supplies an ID, never a path, compiler flag, resolver or executable.
function freeze(value) {
	if (value && typeof value === 'object' && !Object.isFrozen(value)) {
		for (const child of Object.values(value)) freeze(child);
		Object.freeze(value);
	}
	return value;
}

function register(file, resolvers) {
	const spec = JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'));
	if (spec.format !== 'silicts-core-v1' || spec.id === 'desktop' ||
		![spec.id, spec.vendor, spec.platform, spec.toolchain, spec.driverPlatform].every(id => typeof id === 'string' && identifier.test(id)) ||
		file !== `../cores/${spec.vendor}/${spec.id}/core.json` || !/^platforms\/[a-z0-9-]+$/.test(spec.platformSources) ||
		typeof resolvers.peripherals.resolvePeripherals !== 'function' || !validPorts(spec.ports) ||
		![32, 64].includes(spec.numeric?.pointerBits) || typeof spec.numeric.softwareDouble !== 'boolean' ||
		!['esp-idf', 'esp-idf-basic', 'teensy'].includes(spec.build?.backend) ||
		(spec.build.backend !== 'teensy' && (!spec.build.rustTarget ||
			!Array.isArray(spec.build?.rustFlags) || !/^lib[a-z0-9_]+\.a$/.test(spec.build.rustLibrary))) ||
		!spec.build?.targetTriple || !Number.isInteger(spec.build.elfMachine) ||
		!spec.memory?.flashMiB?.length || !spec.console?.transports?.length)
		throw new Error('Invalid SilicTS core registration: ' + file);
	return freeze({ ...spec, ...resolvers });
}

const esp32s3 = register('../cores/espressif/esp32s3/core.json', { peripherals, resolveExternalRam });
export const firmwareCores = Object.freeze([
	esp32s3,
	register('../cores/espressif/esp32c2/core.json', { peripherals: { resolvePeripherals: esp32c2Peripherals } }),
	register('../cores/espressif/esp32c5/core.json', { peripherals: { resolvePeripherals: esp32c5Peripherals } }),
	register('../cores/espressif/esp32h2/core.json', { peripherals: { resolvePeripherals: esp32h2Peripherals } }),
	register('../cores/espressif/esp32c3/core.json', { peripherals: { resolvePeripherals: esp32c3Peripherals } }),
	register('../cores/espressif/esp32c6/core.json', { peripherals: { resolvePeripherals: esp32c6Peripherals } }),
	register('../cores/espressif/esp32/core.json', { peripherals: { resolvePeripherals: esp32Peripherals } }),
	register('../cores/espressif/esp32s2/core.json', { peripherals: { resolvePeripherals: esp32s2Peripherals } }),
	register('../cores/espressif/esp32p4/core.json', { peripherals: { resolvePeripherals: esp32p4Peripherals } }),
	register('../cores/nxp/imxrt1062/core.json', { peripherals: { resolvePeripherals: imxrt1062Peripherals } }),
]);

// Default for standalone host helpers invoked without a project.
export const defaultFirmwareCore = esp32s3;

// The desktop target emulates these peripherals without a firmware backend.
const desktop = freeze({ id: 'desktop', name: 'Desktop', driverPlatform: null,
	ports: esp32s3.ports,
	numeric: { pointerBits: hostWordBits(), softwareDouble: false },
	features: { storage: false, audio: false }, peripherals });

export function resolveCore(chipId) {
	if (chipId === desktop.id) return desktop;
	const core = firmwareCores.find(item => item.id === chipId);
	if (!core) throw new Error('No supported SilicTS core for chip ' + String(chipId));
	return core;
}

// Map a public SDK name to a controller before the compiler checks availability,
// pin capabilities and collisions. Only the numeric controller enters the package.
export function resolvePort(chipId, kind, name) {
	const core = resolveCore(chipId);
	const ports = Object.hasOwn(core.ports, kind) && core.ports[kind];
	if (typeof name !== 'string' || !ports || !Object.hasOwn(ports, name))
		throw new Error(`Invalid ${kind.toUpperCase()} port ${typeof name === 'object' ? 'object' : name}`);
	return ports[name];
}

export function firmwareCore(chipId) {
	const core = resolveCore(chipId);
	if (!core.build) throw new Error('Unsupported firmware target: ' + core.id);
	return core;
}
