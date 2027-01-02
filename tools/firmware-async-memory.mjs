// SilicTS build-time async storage analysis. Project license not selected.
import { defaultFirmwareCore } from '../hardware/cores.mjs';
import { isDeepStrictEqual } from 'node:util';
import { OP, writes } from '../compiler/opcodes.mjs';
import { displayMemoryHeader, firmwareRamPlan } from './firmware-memory.mjs';

// The package verifier supplies the final register allocation, constants and
// catch-aware suspension masks. No printer or runtime instrumentation is linked.
export function asyncMemoryArgsFor(core) {
	return ['--async-memory', '--target-triple', core.build.targetTriple];
}
export const asyncMemoryArgs = asyncMemoryArgsFor(defaultFirmwareCore);

const widths = [1, 1, 1, 2, 2, 4, 4, 4, 8];
const packedWidths = [0, 1, 1, 2, 2, 4, 4, 8, 8, 4, 8];
const indirect = new Set([OP.CALL, OP.NATIVE_CALL, OP.INVOKE, OP.INVOKE_ARRAY, OP.INVOKE_METHOD,
	OP.INVOKE_METHOD_ARRAY, OP.PROMISE_NEW, OP.PROMISE_OP, OP.SET_TIMER, OP.GENERATOR_RESUME]);
const branch = new Set([OP.JUMP, OP.JUMP_FALSE, OP.THROW, OP.PANIC]);
const purePrefix = new Set([OP.CONST, OP.POLL, OP.MOVE, OP.BOX, OP.UNBOX, OP.BUFFER_OP]);

// Identity belongs to a particular backing allocation, not its views or the
// register holding it. A copy from a typed view is a fresh, unknown length.
function buffer(op, slots, base) {
	const first = slots[base], second = slots[base + 1];
	switch (op) {
		case 0: case 17: // new ArrayBuffer, Buffer.alloc
			if (Number.isInteger(first) && first >= 0) return { bytes: first, backing: op === 0 };
			break;
		case 2: case 31: { // typed, packed or DataView
			if (second?.backing) return { owner: second.owner ?? second };
			const width = (op === 31 ? packedWidths : widths)[first];
			if (width && Number.isInteger(second) && second >= 0) return { bytes: second * width };
			break;
		}
		case 6: case 10: // view.buffer, subarray
			if (first?.owner || first?.bytes !== undefined)
				return { owner: first.owner ?? first, backing: op === 6 };
	}
}

// Count each body's own slots and literal backing allocations. An exact
// immediate await closes the child's lifetime. Any unresolved overlap leaves
// the graph bound open. In particular a timer or a callback can launch work.
function frame(fn, stride, startup) {
	const slots = new Array(fn.registers), running = new Set(), schedule = [];
	let awaits = 0, live = 0, buffers = 0, required = 0, largest = 0;
	let linear = !fn.handlers, bounded = linear, necessary = linear && startup;
	for (const instruction of fn.code) {
		const [op, a, b, c] = instruction;
		if (branch.has(op)) linear = false;
		if (!linear || indirect.has(op)) bounded = false;
		let value;
		if (op === OP.AWAIT) {
			awaits++;
			const joined = slots[b];
			// Slots killed at suspension are excluded even if another pass
			// would have left an owner there for a later overwrite.
			let count = 0, bytes = 0;
			const owners = new Set();
			for (let i = 0; i < fn.registers; i++) {
				if (instruction[3 + (i >>> 5)] & (1 << (i & 31))) { slots[i] = undefined; continue; }
				count++;
				const owner = slots[i]?.owner ?? slots[i];
				if (linear && owner?.bytes !== undefined && !owners.has(owner)) {
					bytes += owner.bytes;
					owners.add(owner);
				}
			}
			live = Math.max(live, count);
			buffers = Math.max(buffers, bytes);
			if (necessary) required = Math.max(required, bytes);
			schedule.push({ live: count, buffers: bytes });
			if (running.delete(joined)) schedule.push({ retire: joined.child });
		}
		if (!purePrefix.has(op)) necessary = false;
		if (op === OP.CONST) value = b;
		if (op === OP.MOVE || op === OP.BOX || op === OP.UNBOX) value = slots[b];
		if (op === OP.BUFFER_OP) {
			value = buffer(b, slots, c & 0xffff);
			if (necessary && value?.bytes !== undefined) {
				largest = Math.max(largest, value.bytes);
				required = Math.max(required, largest);
			}
			if (!value) necessary = false;
		}
		if (op === OP.ASYNC_CALL) {
			value = { child: b };
			schedule.push(value);
			running.add(value);
		}
		for (const reg of writes(instruction)) slots[reg] = undefined;
		if (value !== undefined) slots[a] = value;
		if (op === OP.RETURN) linear = false;
	}
	return {
		details: { function: fn.id, awaits, captureSlots: fn.captures,
			denseBytes: fn.registers * stride, liveSlotBytes: live * stride, knownBackingBytes: buffers },
		required, largest, schedule: bounded && !running.size ? schedule : null,
	};
}

// Compute a conservative dense-register bound for the closed direct call
// graph. Shared backing stores passed as arguments are already charged to
// the allocating frame. Never infer a heap bound from a slot bound.
function overlap(frames, startup, stride) {
	const peaks = new Map(), visiting = new Set(), stack = [{ id: startup, next: 0 }];
	while (stack.length) {
		const cursor = stack.at(-1), id = cursor.id, fn = frames.get(id);
		if (!fn?.schedule) return null;
		visiting.add(id);
		if (cursor.next < fn.schedule.length) {
			const { child } = fn.schedule[cursor.next++];
			if (child === undefined || peaks.has(child)) continue;
			if (visiting.has(child)) return null; // recursion
			stack.push({ id: child, next: 0 });
			continue;
		}
		let dense = 0, live = 0, buffers = 0;
		const peak = { denseBytes: 0, liveSlotBytes: 0, knownBackingBytes: 0 };
		for (const item of fn.schedule) {
			const callee = peaks.get(item.child ?? item.retire);
			if (callee) {
				const sign = item.child === undefined ? -1 : 1;
				dense += sign * callee.denseBytes;
				live += sign * callee.liveSlotBytes;
				buffers += sign * callee.knownBackingBytes;
			}
			peak.denseBytes = Math.max(peak.denseBytes, dense + (callee ? 0 : fn.details.denseBytes));
			peak.liveSlotBytes = Math.max(peak.liveSlotBytes, live + (callee ? 0 : item.live * stride));
			peak.knownBackingBytes = Math.max(peak.knownBackingBytes, buffers + (callee ? 0 : item.buffers));
		}
		if (!Object.values(peak).every(Number.isSafeInteger)) return null;
		peaks.set(id, peak);
		stack.pop();
		visiting.delete(id);
	}
	return peaks.get(startup);
}

export function firmwareDisplayMemoryHeader({ application, asyncInputs, startup }, memory, core = defaultFirmwareCore) {
	if (!application?.display) return '';
	const entry = asyncInputs.functions.find(fn => fn.id === startup);
	const bytes = entry ? frame(entry, asyncInputs.stride, true).required : 0;
	return displayMemoryHeader(application.display, memory, core, bytes);
}

export function firmwareMemoryPlan(description, memory, internal, config, core = defaultFirmwareCore) {
	const { asyncInputs: inputs, startup, ownerTurn } = description;
	if (!inputs || !Number.isSafeInteger(inputs.stride) || inputs.stride <= 0)
		throw new Error('Missing verified target input for async memory planning');
	const frames = new Map(inputs.functions.map(fn => [fn.id, frame(fn, inputs.stride, fn.id === startup)]));
	const functions = [...frames.values()].map(f => f.details).filter(f => f.awaits);
	const { required = 0, largest = 0 } = frames.get(startup) ?? {};
	const ramPlan = firmwareRamPlan(description, memory, internal, config, core, required);
	const { internalCeilingBytes: internalCeiling, ownerStackBytes: stack, generalCeilingBytes: generalCeiling } = ramPlan;
	// The async report names PSRAM explicitly. Other banks contribute to
	// the general ceiling without being mislabeled as PSRAM.
	const external = config.SPIRAM_USE_MALLOC && config.SPIRAM !== false ? (memory.psram?.sizeMiB ?? 0) * 1048576 : 0;
	if (largest > inputs.bufferLimit)
		throw new Error(`Startup requires a ${largest}-byte buffer, exceeding the ${inputs.bufferLimit}-byte buffer limit`);
	const ceiling = Math.min(inputs.payloadLimit, generalCeiling);
	if (required > ceiling)
		throw new Error(`Firmware startup requires at least ${required} simultaneous buffer bytes, exceeding the target ceiling of ${ceiling}`);
	// A single typed buffer cannot span the internal/PSRAM boundary.
	if (largest > ramPlan.largestRegionBytes)
		throw new Error('Startup requires a contiguous ' + largest + '-byte buffer, larger than any available RAM region');
	if (!functions.length) return { ramPlan };
	const asyncMemory = {
		version: 1, slotBytes: inputs.stride, functions,
		internalCeilingBytes: internalCeiling, ownerStackBytes: stack,
		psramEligibleBytes: external, generalCeilingBytes: generalCeiling,
		internalReserveBytes: external ? config.SPIRAM_MALLOC_RESERVE_INTERNAL ?? 0 : 0,
		payloadLimitBytes: inputs.payloadLimit, startupBufferFloorBytes: required,
		directSuspensions: ownerTurn?.events ? null : overlap(frames, startup, inputs.stride),
		heapPeakBytes: null,
	};
	return { ramPlan, asyncMemory };
}

export function firmwareAsyncMemory(...args) {
	return firmwareMemoryPlan(...args).asyncMemory;
}

export function validateFirmwareAsyncMemory(manifest, description, internal, config, core = defaultFirmwareCore) {
	const { ramPlan, asyncMemory } = firmwareMemoryPlan(description, manifest.memory, internal, config, core);
	if (!isDeepStrictEqual(manifest.ramPlan, ramPlan))
		throw new Error('Firmware RAM plan disagrees with the verified package or linked memory regions');
	if (!isDeepStrictEqual(manifest.asyncMemory, asyncMemory))
		throw new Error('Firmware async memory plan disagrees with the verified package or target');
}

export function formatFirmwareAsyncMemory(plan) {
	const dense = plan.directSuspensions?.denseBytes;
	return `Async memory: ${plan.startupBufferFloorBytes} B proven startup buffer minimum, ` +
		`suspended register storage ${dense === undefined ? 'dynamic' : 'up to ' + dense + ' B (dense)'}, heap peak dynamic`;
}
