#!/usr/bin/env node
// SilicTS offline comparisons and controlled board sessions. Project license not selected.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { analyzeSession, asyncPlacementEvidence, attributeCase, checkDrift, compareSuite,
	parseCapture, renderReport } from './board-kit-analysis.mjs';
import { allowed, buildImage, checkImage, createFolder, existing, key, output, ownershipSource, readJson, requireKit,
	pinnedInputs, root, runTool, sha256, validateSource, writeJson } from './board-kit-images.mjs';
import { analyzeControl, analyzePairCapture, captureEnd, controlJob } from './board-kit-controls.mjs';
import { analyzeReference, parseReferenceId, referenceFloors, referenceJobs } from './board-kit-references.mjs';
import { roadmapCoverage } from './board-kit-roadmap.mjs';
import { accountingJobs, analyzeCounts } from './board-kit-counts.mjs';
import { analyzeNg3, ng3Jobs } from './board-kit-ng3.mjs';
import { analyzeNg4, ng4Job } from './board-kit-ng4.mjs';
import { analyzeProfile, diagnosticJob, workloadMemory } from './board-kit-profile.mjs';
import { uploadFirmware } from './upload-firmware.mjs';
import { withHostLock } from './host-lock.mjs';
import { withDeviceLock } from './device-lock.mjs';
import { decodeOutput } from './protocol.mjs';
import { ensureEspTools } from './setup-esp.mjs';

const roles = ['control', 'candidate', 'candidate', 'control'];
const targets = { COM46: 'ES3C28P', COM8: 'uvm-esp32s3-reference' };
const defaultNames = ['main', 'extended', 'async'];
const captureTool = join(root, 'tools', 'board_capture.py');
const raw = file => readFileSync(allowed(file));

export function plan(config) {
	allowed(JSON.stringify(config));
	const { board, suites, wave } = config;
	requireKit(Number.isSafeInteger(wave) && wave > 0 && Object.hasOwn(targets, board.port) &&
		targets[board.port] === board.profile, 'Invalid board profile or wave');
	const names = new Set(), images = new Map(), batches = [];
	const target = board.profile;
	function add(name, source, commit, options = {}) {
		validateSource(source, options.reference);
		requireKit(!images.has(key(name)), 'Repeated board image');
		images.set(name, { name, source, commit, target, ...options });
		return name;
	}
	for (const suite of suites) {
		const { name, source, final, rounds, timeoutSec } = suite;
		requireKit(source !== ownershipSource && !source.startsWith('examples/benchmark/src/ng3-') &&
			source !== 'examples/benchmark/src/ng4-soak.ts', 'Use standalone controls outside paired suites');
		requireKit(!names.has(key(name)) && source.startsWith('examples/benchmark/src/') &&
			/^BENCH [0-9]+ [a-zA-Z0-9_-]+$/.test(final) && rounds?.[0] === 2 &&
			Number.isSafeInteger(rounds[1]) && rounds[1] >= 26 && Number(final.split(' ')[1]) > rounds[1] &&
			Number.isSafeInteger(timeoutSec) && timeoutSec >= 10 && timeoutSec <= 1800,
			'Expected a benchmark with 25 or more measured rounds and a later final marker');
		names.add(name);
		for (const role of ['control', 'candidate']) add(name + '-' + role, source, config.commits[role]);
		batches.push({ name, suite, images: roles.map(role => name + '-' + role) });
		if (suite.placementTrial) {
			requireKit(name === 'async' && source === 'examples/benchmark/src/async.ts' && target === 'ES3C28P',
				'Placement trials require ES3C28P async');
			for (const placement of ['flash', 'iram']) add('async-' + placement, source, config.commits.candidate, { placement });
			batches.push({ name: 'placement', suite, images: ['async-flash', 'async-iram', 'async-iram', 'async-flash'] });
		}
		for (const stage of config.stages ?? []) {
			add(name + '-' + key(stage.name), source, stage.commit);
		}
	}
	requireKit(names.size > 0 && !names.has('placement') && !names.has('constructor'), 'Invalid board suites');
	const restore = add('display-restore', 'examples/display/src/main.ts', config.commits.candidate, { testMode: true });
	const workloads = (config.workloads ?? []).map(spec => {
		const { name, source, durationSec, profileIntervalMs } = spec;
		requireKit(Number.isSafeInteger(durationSec) && durationSec > 0 && durationSec <= 1800 &&
			/^examples\/(?:(?:timers|widgets|smart-hub|buffer)\/src\/main\.ts|music\/src\/silent\.tsx)$/.test(source), 'Invalid workload');
		if (spec.tabs) requireKit(source === 'examples/widgets/src/main.ts' && profileIntervalMs > 0 &&
			!spec.script?.length, 'Tab verification needs a profiled Widgets workload');
		if (spec.pages) requireKit(source === 'examples/smart-hub/src/main.ts' && profileIntervalMs > 0 &&
			!spec.script?.length && target === 'ES3C28P', 'Page verification needs a profiled ES3C28P Smart Hub workload');
		return { name, capture: { durationSec, timeoutSec: durationSec + 60, script: spec.script ?? [], profileIntervalMs,
			...(spec.tabs ? { tabs: [1, 2, 0] } : spec.pages ? { pages: true } : {}) },
			images: ['control', 'candidate'].map(role => add('work-' + name + '-' + role, source, config.commits[role],
				{ testMode: true, profile: !!profileIntervalMs, external: !!spec.external })) };
	});
	const probes = [...(config.diagnostics ?? []).map(diagnosticJob),
		...(config.controls ?? []).flatMap(entry => entry === 'ng3' ? ng3Jobs() :
			entry === 'ng4' ? ng4Job() : entry === 'counts' ? accountingJobs() : controlJob(entry)),
		...referenceJobs(config.references ?? [])];
	for (const job of probes) {
		if (job.reference) {
			const { name } = parseReferenceId(job.reference);
			requireKit(target === 'ES3C28P' && (names.has(name) || config.controls?.includes(name)),
				'References require ES3C28P and the matching SilicTS suite or control');
			add(job.name, job.source, config.commits.candidate, { reference: job.reference });
			continue;
		}
		if (job.entry === 'ownership' || job.ng3 || job.ng4 || job.accounting) requireKit(target === 'ES3C28P', 'Control trials require ES3C28P');
		add(job.name, 'examples/benchmark/src/' + job.entry + '.ts', config.commits.candidate, { profile: !job.standalone,
			...(job.ng3 || job.ng4 ? { testMode: true } : {}), ...(job.accounting ? { testMode: true, accounting: true } : {}) });
	}
	return { images, batches, restore, workloads, probes };
}

function checkNavigation(bytes, capture) {
	if (capture?.pages) {
		const pages = decodeOutput(bytes).map(frame => frame.faulted || frame.disposed ? null :
			frame.states?.find(state => state.name === 'page')?.value);
		requireKit(isDeepStrictEqual(pages, [1, 0, 2, 0]), 'Unexpected Smart Hub page selection');
	}
	if (!capture?.tabs) return;
	const expected = capture.tabs;
	const frames = decodeOutput(bytes);
	requireKit(isDeepStrictEqual(frames.map(frame => frame.faulted || frame.disposed ? null :
		frame.widgets?.find(widget => widget.id === 1 && widget.kind === 'TabView')?.value), expected),
		'Unexpected Widgets tab selection');
}

export function confirmDisplay(bytes) {
	const frames = decodeOutput(bytes);
	const snapshot = frames.filter(f => f.type === 'snapshot').at(-1);
	requireKit(!frames.some(f => f.type === 'error') && snapshot && !snapshot.disposed && !snapshot.faulted &&
		displayLabels.every(label => JSON.stringify(snapshot.widgets).includes(label)), 'Display restoration was not confirmed');
}
const displayLabels = ['Tap here', 'Reset count', 'Brightness'];

export async function guardedSession(check, run, restore) {
	let touched = false;
	const touch = async action => { await check(); touched = true; return action(); };
	try {
		return await run(touch);
	} finally {
		if (touched) {
			await check();
			await restore();
		}
	}
}

export function reanalyze(folder, format) {
	requireKit(['ng1', 'native-gap'].includes(format), 'Choose ng1 or native-gap');
	const load = file => raw(existing(folder, file));
	return Object.fromEntries(defaultNames.map(name => {
		if (format === 'ng1') {
			const runs = ['ctrl', 'cand'].map(role => load('runs/' + name + '-' + role + '/' + name + '-' + role + '-console.bin'));
			return [name, compareSuite({ name }, runs)];
		}
		const runs = { silicTS: parseCapture(load('silicts-' + name + '/silicts-' + name + '-console.bin'), { name }) };
		for (const mode of ['c', 'cpp', 'cpp-int']) {
			const file = 'raw/' + (name === 'main' ? 'adaptive' : name) + '-' + mode + '.log';
			runs[mode] = parseCapture(load(file), { name });
		}
		return [name, runs];
	}));
}

function selectedImages(batch, spec) {
	return batch.images.map((name, index) => ({ name, id: batch.name + '-' + index, capture: spec ?? {
		final: captureEnd(batch.suite), timeoutSec: batch.suite.timeoutSec, rounds: batch.suite.rounds, cases: batch.suite.cases,
	} }));
}

export function inspectPair(a, b, placement = false) {
	requireKit(a.cacheKiB === b.cacheKiB && a.spec.target === b.spec.target &&
		a.spec.source === b.spec.source, 'Mismatched pair');
	if (placement) {
		requireKit(a.package === b.package && a.spec.commit === b.spec.commit && a.trial?.placement === 'flash' &&
			b.trial?.placement === 'iram' && a.trial.fingerprint && a.trial.fingerprint === b.trial.fingerprint &&
			Number.isSafeInteger(b.trial.bytes) && b.trial.bytes > 0 && b.trial.bytes <= 4096, 'Unmatched placement trial');
	}
}

function verifiedRun(dir, id, spec) {
	const record = readJson(existing(dir, key(id) + '.json'));
	requireKit(record.name === spec.name && record.commit === spec.commit, 'Capture belongs to another image');
	const bytes = raw(existing(dir, record.file));
	requireKit(record.sha256 === sha256(bytes), 'Capture changed after recording');
	return { bytes, record };
}

// Captures taken outside the kit, named like main-cpp-int.bin or .log.
export function readReferences(folder) {
	const captures = {};
	for (const file of readdirSync(allowed(folder)).sort()) {
		const [, id] = /^([a-z][a-z0-9-]*)\.(?:bin|log)$/.exec(file) ?? [];
		if (!id) continue;
		requireKit(!Object.hasOwn(captures, id), 'Repeated reference capture ' + id);
		captures[id] = analyzeReference(raw(existing(folder, file)), id);
	}
	requireKit(Object.keys(captures).length, 'No reference captures');
	return captures;
}

export function analyze(config, dir, separate) {
	const { images, batches, probes, workloads } = plan(config);
	const data = Object.create(null), records = new Map();
	const seal = readJson(existing(dir, 'session.json'));
	requireKit(seal.drift?.historical?.passed === true && seal.drift?.repeat?.passed === true, 'Missing control checks');
	requireKit(seal.config === sha256(JSON.stringify(config)) && seal.restored, 'Unconfirmed or different session');
	function samples(batch) {
		return selectedImages(batch).map(({ name, id }) => {
			const { bytes, record } = verifiedRun(dir, id, images.get(name));
			requireKit(seal.images[name].binary === record.binary, 'Image digest changed between runs');
			records.set(name, seal.images[name]);
			return analyzePairCapture(bytes, batch.suite);
		});
	}
	for (const batch of batches) data[batch.name] = samples(batch);
	const own = Object.fromEntries(probes.filter(job => job.reference).map(({ name, id, reference }) => {
		const { bytes, record } = verifiedRun(dir, id, images.get(name));
		requireKit(seal.images[name].binary === record.binary && isDeepStrictEqual(seal.images[name].spec, images.get(name)),
			'Wrong reference image');
		return [reference, analyzeReference(bytes, reference)];
	}));
	requireKit(!separate || !Object.keys(own).length, 'This session already has its own references');
	const captures = separate ?? own;
	const references = referenceFloors(captures, Object.fromEntries(config.suites.map(({ name }) => [name, data[name]])));
	// A column holds either these captures or configured values, never both.
	const { forced, controls, reportOnly, hoisted, unhoisted, hoistedAt } = references;
	const report = analyzeSession({ ...config, floors: { ...config.floors, ...references.floors }, reportOnly, hoisted }, data);
	const configured = Object.keys(config.floors ?? {}).filter(column => Object.keys(config.floors[column]).length);
	const replaced = configured.filter(column => Object.hasOwn(references.floors, column));
	report.configuredFloors = { used: configured.filter(column => !replaced.includes(column)), replaced };
	if (Object.keys(captures).length) report.references = { ids: Object.keys(captures), sameSession: !separate,
		commits: config.commits, forced, controls, reportOnly, unhoisted, hoistedAt };
	report.attribution = {};
	for (const suite of config.suites) {
		const flags = report.flags.filter(id => id.startsWith(suite.name + ':'));
		if (!flags.length) continue;
		const stages = stagePairs(config, suite).map(batch => ({
			stage: batch.stage, report: compareSuite(suite, samples(batch), config),
		}));
		for (const flag of flags) report.attribution[flag] = attributeCase(flag, stages);
	}
	report.drift = seal.drift;
	report.diagnostics = {};
	report.workloadMemory = Object.create(null);
	report.workloads = Object.create(null);
	for (const work of workloads) {
		const pair = selectedImages(work, work.capture).map(({ name, id }) => {
			const { bytes, record } = verifiedRun(dir, id, images.get(name));
			requireKit(seal.images[name].binary === record.binary, 'Workload capture belongs to another image');
			checkNavigation(bytes, work.capture);
			return { memory: work.capture.profileIntervalMs ? workloadMemory(bytes) : undefined,
				applicationBytes: seal.images[name].applicationBytes };
		});
		const [control, candidate] = pair;
		if (work.capture.profileIntervalMs)
			report.workloadMemory[work.name] = { control: control.memory, candidate: candidate.memory };
		report.workloads[work.name] = { applicationBytes: { control: control.applicationBytes, candidate: candidate.applicationBytes } };
	}
	report.controls = {};
	for (const { name, id, entry, standalone, ng3, ng4, accounting, reference } of probes) {
		if (reference) continue;
		const { bytes, record } = verifiedRun(dir, id, images.get(name));
		const image = seal.images[name];
		requireKit(image.binary === record.binary && image.spec.profile === !standalone && image.spec.source === images.get(name).source,
			'Wrong probe image');
		if (accounting) {
			requireKit(isDeepStrictEqual(image.spec, images.get(name)), 'Wrong counted image');
			(report.accounting ??= {})[entry] = analyzeCounts(bytes, entry);
		} else if (ng3) {
			requireKit(isDeepStrictEqual(image.spec, images.get(name)), 'Wrong NG3 test image');
			(report.ng3 ??= {})[ng3] = analyzeNg3(bytes, ng3);
		} else if (ng4) {
			requireKit(isDeepStrictEqual(image.spec, images.get(name)), 'Wrong NG4 test image');
			report.ng4 = analyzeNg4(bytes);
		} else if (standalone) report.controls[entry] = analyzeControl(bytes, entry);
		else report.diagnostics[entry] = analyzeProfile(bytes, entry);
	}
	report.roadmap = roadmapCoverage(report.suites, report.controls, report.references?.controls);
	if (data.placement) {
		const suite = config.suites.find(s => s.name === 'async');
		report.placement = compareSuite(suite, data.placement);
		inspectPair(records.get('async-flash'), records.get('async-iram'), true);
	}
	return report;
}

function ownershipRecord(dir, image) {
	const job = controlJob('ownership');
	const { bytes, record } = verifiedRun(dir, job.id, image.spec);
	const session = raw(existing(dir, 'session.json'));
	const seal = JSON.parse(session);
	const audit = image.ownershipAudit;
	requireKit(image.spec.name === job.name && image.spec.source === ownershipSource && image.spec.target === 'ES3C28P' &&
		audit?.trial === true && audit.packageSha256 === image.package && /^[0-9a-f]{64}$/.test(image.binary) &&
		record.binary === image.binary && seal.restored === true && isDeepStrictEqual(seal.images[job.name], image),
		'Ownership trial does not match the live capture or sealed image');
	return { bytes, sessionSha256: sha256(session) };
}

// Only a live session supplies both the frozen image record and the original
// serial bytes. Offline re-analysis must never publish promotion evidence.
export function ownershipParity(config, dir, image, capture) {
	const report = analyze(config, dir);
	requireKit(report.passed && report.controls.ownership, 'Missing successful ownership control session');
	const { bytes, sessionSha256 } = ownershipRecord(dir, image);
	requireKit(bytes.equals(capture), 'Ownership trial does not match the live capture');
	const audit = image.ownershipAudit;
	return { proof: audit.proof, emitterSha256: audit.emitterSha256, packageSha256: image.package, binarySha256: image.binary,
		freeze: key(config.freeze), session: key(basename(dir)), sessionSha256,
		capture: bytes.toString('utf8'), captureSha256: sha256(bytes), restored: true };
}

// Re-open the frozen flash segments and the sealed run. Evidence may select
// board-kit keys only, never a file path or an executable.
export async function verifyOwnershipParity(evidence, waves = existing(root, 'out/waves')) {
	const base = existing(waves, key(evidence.freeze));
	const dir = existing(base, key(evidence.session));
	const device = existing(base, join(controlJob('ownership').name, 'device'));
	const { spec, entry } = readJson(existing(device, 'image.json'));
	const image = await checkImage(device, spec, entry);
	const { bytes, sessionSha256 } = ownershipRecord(dir, image);
	requireKit(sessionSha256 === evidence.sessionSha256 && image.binary === evidence.binarySha256 &&
		image.package === evidence.packageSha256 && image.ownershipAudit.proof === evidence.proof &&
		image.ownershipAudit.emitterSha256 === evidence.emitterSha256 &&
		sha256(bytes) === evidence.captureSha256 && bytes.toString('utf8') === evidence.capture,
		'Stale or mismatched ownership session, firmware or capture');
	analyzeControl(bytes, 'ownership');
}

function commonLock(port) {
	const git = runTool('git', ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
	const parent = resolve(git, '..');
	return join(createFolder(parent, 'out'), port.toLowerCase() + '.lock');
}

// Keep the checkout lock for sessions in older worktrees. Installed
// monitors and uploaders share the user-wide lock across checkouts.
function withBoardLock(python, port, wave, waitSec, action) {
	const start = performance.now();
	return withHostLock({ python, path: commonLock(port), label: 'SilicTS wave ' + wave + ' ' + port, waitSec },
		checkTree => withDeviceLock({ python, port, waitSec: Math.max(0, waitSec - (performance.now() - start) / 1000) },
			checkPort => action(() => { checkTree(); checkPort(); })));
}

// Attribute each flagged suite to the first stage that regresses against
// its predecessor. A later stage can erase a prior regression.
export function stagePairs(config, suite) {
	if (!config.stages?.length) return [];
	const chain = [...config.stages.map(s => key(s.name)), 'candidate'];
	return chain.map((stage, i) => {
		const before = suite.name + '-' + (chain[i - 1] ?? 'control');
		const after = suite.name + '-' + stage;
		return { stage, suite, name: key('stage-' + suite.name + '-' + i), images: [before, after, after, before] };
	});
}

function requireFreeze(images) {
	for (const spec of images.values()) requireKit(/^[0-9a-f]{40}$/.test(spec.commit), 'Pin each build to a full commit first');
}

function serial(python, action, data) {
	try {
		const result = runTool(python, ['-B', captureTool, action], { input: JSON.stringify(data),
			timeout: ((data.timeoutSec ?? 10) + 40) * 1000, stdio: ['pipe', 'pipe', 'pipe'] });
		requireKit(JSON.parse(result).ok, 'Missing capture confirmation');
	} catch {
		throw new Error('Serial ' + action + ' failed. Check the pinned USB identity or inspect the local capture.');
	}
}

async function runSession(config, base, session, referenceOnly = false) {
	const { board } = config;
	const { batches, images, restore, workloads, probes } = plan(config);
	const ownership = probes.find(job => job.standalone && job.entry === 'ownership');
	let ownershipCapture;
	requireFreeze(images);
	const { python } = await ensureEspTools();
	const { port } = board;
	const [identityPath, id] = board.identity.split('#');
	requireKit(identityPath.endsWith('boards.local.json') && id, 'Use a private boards.local.json identity');
	const identity = readJson(output(identityPath))[key(id)];
	requireKit(identity && identity.serial && Number(identity.vid) === 0x303a && Number(identity.pid) === 0x1001,
		'Missing expected ESP32-S3 USB identity');
	const request = { port, identity };
	const dirs = new Map(), records = Object.create(null);
	// Refuse a partial or incompatible freeze before checking the serial port.
	for (const [name, spec] of images) {
		const { entry } = pinnedInputs(spec);
		const dir = existing(base, join(name, 'device'));
		dirs.set(name, dir);
		records[name] = await checkImage(dir, spec, entry);
	}
	for (const batch of batches) inspectPair(...batch.images.slice(0, 2).map(n => records[n]), batch.name === 'placement');
	const primary = batches[0];
	// A lost historical capture can only be replaced by measuring the
	// pinned control in a separate session. It produces no release evidence.
	const stored = referenceOnly ? null : analyzePairCapture(raw(output(config.driftCapture)), primary.suite);
	const folder = join(base, key(session));
	mkdirSync(folder);
	await withBoardLock(python, port, config.wave, (board.maxWaitMin ?? 15) * 60, async check => {
		const identify = async () => {
			check();
			serial(python, 'check', { ...request, waitSec: 30 });
		};
		async function flash(name) {
			const directory = dirs.get(name), spec = images.get(name);
			const verify = async () => {
				requireKit(JSON.stringify(await checkImage(directory, spec, records[name].entry)) === JSON.stringify(records[name]),
					'Frozen image changed before upload');
				await identify();
			};
			await verify();
			// The uploader calls verify under its output lock before probing
			// and again after probing, immediately before writing segments.
			let result;
			try {
				result = await uploadFirmware({ directory, port, baud: 460800 }, { record: records[name], check: verify });
			} catch {
				throw new Error('Upload or verification failed for ' + name);
			}
			requireKit(result.uploaded && result.verification.target === board.profile, 'Upload was not confirmed');
		}
		function record({ name, id, capture }, attempt) {
			check();
			const file = key(id) + '-' + attempt + '.bin';
			serial(python, 'capture', { ...capture, output: join(folder, file), ...request });
			return { bytes: raw(join(folder, file)), file };
		}
		async function take(touch, job, suite) {
			for (let attempt = 1; attempt <= 2; attempt++) {
				await touch(() => flash(job.name));
				try {
					const { bytes, file } = record(job, attempt);
					checkNavigation(bytes, job.capture);
					const result = job.reference ? analyzeReference(bytes, job.reference) :
						job.accounting ? analyzeCounts(bytes, job.entry) :
						job.ng3 ? analyzeNg3(bytes, job.ng3) :
						job.ng4 ? analyzeNg4(bytes) :
						job.standalone ? analyzeControl(bytes, job.entry) :
						job.entry ? analyzeProfile(bytes, job.entry) : suite && analyzePairCapture(bytes, suite);
					writeJson(join(folder, job.id + '.json'), { name: job.name, commit: images.get(job.name).commit,
						binary: records[job.name].binary, sha256: sha256(bytes), file });
					if (job === ownership) ownershipCapture = bytes;
					return result;
				} catch (error) {
					// A watchdog failure must never be hidden by repeating the soak.
					if (job.ng4 || attempt === 2) throw error;
					await delay(1000);
				}
			}
		}
		const drift = await guardedSession(identify, async touch => {
			const first = selectedImages(primary)[0];
			const today = await take(touch, { ...first, id: 'drift' }, primary.suite);
			const status = referenceOnly ? null : checkDrift(primary.suite, stored, today);
			requireKit(referenceOnly || status.passed, 'Control drift exceeds one percent');
			const aa = checkDrift(primary.suite, today, await take(touch, { ...first, id: 'repeat' }, primary.suite), { aa: true });
			requireKit(aa.passed, 'Control repeat exceeds half a percent');
			if (referenceOnly) return { repeat: aa };
			const flagged = [];
			for (const batch of batches) {
				const samples = [];
				for (const job of selectedImages(batch)) samples.push(await take(touch, job, batch.suite));
				if (batch.name !== 'placement' && compareSuite(batch.suite, samples, config).flags.length)
					flagged.push(batch.suite);
			}
			for (const job of probes) await take(touch, job);
			for (const work of workloads) for (const job of selectedImages(work, work.capture)) await take(touch, job);
			for (const suite of flagged) for (const batch of stagePairs(config, suite)) {
				inspectPair(records[batch.images[0]], records[batch.images[1]]);
				for (const job of selectedImages(batch)) await take(touch, job, suite);
			}
			return { historical: status, repeat: aa };
		}, async () => {
			await flash(restore);
			const { bytes } = record({ id: 'restore', capture: { confirm: displayLabels, timeoutSec: 45 } }, 1);
			confirmDisplay(bytes);
		});
		writeJson(join(folder, referenceOnly ? 'reference.json' : 'session.json'), {
			config: sha256(JSON.stringify(config)), images: records, drift, restored: true,
		});
	});
	if (ownership && !referenceOnly) {
		const evidence = ownershipParity(config, folder, records[ownership.name], ownershipCapture);
		const target = resolve(root, process.env.CARGO_TARGET_DIR ?? 'target');
		writeJson(join(existing(target, 'ownership-audit/trial'), 'parity.json'), evidence);
	}
}


async function main() {
	const { positionals: [command], values } = parseArgs({ allowPositionals: true, options: {
		config: { type: 'string' }, session: { type: 'string' }, only: { type: 'string' }, legacy: { type: 'string' },
		format: { type: 'string' }, case: { type: 'string' }, offline: { type: 'boolean' }, evidence: { type: 'string' },
		references: { type: 'string' },
	} });
	if (command === 'reanalyze') {
		const results = reanalyze(allowed(values.legacy), values.format);
		for (const [name, report] of Object.entries(results)) console.log(name, report.geomean ?? Object.keys(report.silicTS.cases).length);
		return;
	}
	requireKit(values.config && ['plan', 'build', 'reference', 'run', 'analyze', 'attribute'].includes(command), 'Expected plan/build/reference/run/analyze/attribute --config FILE');
	requireKit(!values.offline || command === 'analyze', '--offline applies to analysis only');
	requireKit(!(values.only && command !== 'build'), 'Only build accepts a partial image selection');
	const config = readJson(values.config);
	requireKit(!values.evidence || command === 'analyze', 'Evidence needs a finished session');
	requireKit(!values.references || command === 'analyze', '--references adds separate captures to an analysis');
	const { images, batches, workloads, probes } = plan(config);
	const baseName = key(config.freeze);
	if (command === 'plan') {
		const runs = 3 + 4 * batches.length + 2 * workloads.length + probes.length;
		const expected = batches.reduce((sum, b) => sum + 4 * b.suite.timeoutSec, 2 * batches[0].suite.timeoutSec + 45)
			+ probes.reduce((sum, job) => sum + job.capture.timeoutSec, 0)
			+ workloads.reduce((sum, w) => sum + 2 * w.capture.timeoutSec, 0);
		console.log('Planned captures', runs, 'maximum minutes before uploads and retries', Math.ceil(expected / 60));
		for (const [name, spec] of images) console.log(name, spec.commit, existsSync(join(root, 'out', 'waves', baseName, name, 'device', 'image.json')) ? 'prepared' : 'missing');
		return;
	}
	requireFreeze(images);
	const base = createFolder(createFolder(existing(root, 'out'), 'waves'), baseName);
	if (command === 'build') {
		const selected = values.only?.split(',') ?? Array.from(images.keys());
		requireKit(selected.length && selected.every(name => images.has(name)), 'No matching image selection');
		for (const name of selected) await buildImage(base, images.get(name));
		return;
	}
	const session = key(values.session);
	if (command === 'reference') return runSession(config, base, session, true);
	if (command === 'run') return runSession(config, base, session);
	const dir = existing(base, session);
	if (command === 'attribute') {
		const { attribution } = analyze(config, dir);
		requireKit(Object.hasOwn(attribution, values.case), 'Expected a flagged suite:case');
		console.log(attribution[values.case] ?? 'No confirmed stage');
		return;
	}
	const report = analyze(config, dir, values.references && readReferences(output(values.references)));
	if (values.evidence) {
		const meta = readJson(output(values.evidence));
		const { images: built } = readJson(existing(dir, 'session.json'));
		const info = built['async-iram'];
		requireKit(report.placement && info && meta.session === session && meta.config === sha256(JSON.stringify(config)),
			'Missing matching placement evidence');
		const evidence = asyncPlacementEvidence({ board: config.board.profile, cpuMhz: 240, cacheKiB: info.cacheKiB,
			fingerprint: info.trial.fingerprint.replace(/^sha256:/, ''), iramBytes: info.trial.bytes,
			workloads: meta.workloads, applications: meta.applications }, report.placement);
		// Review workload provenance and the memory reserve before promotion.
		writeJson(join(dir, 'async-hot-path-evidence.json'), evidence);
	}
	const markdown = renderReport(report);
	writeFileSync(join(dir, 'report.json'), JSON.stringify(report, null, '\t') + '\n');
	writeFileSync(join(dir, 'report.md'), markdown);
	console.log(markdown);
	if (!report.passed) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main().catch(error => {
		// Process errors can include captured device output or USB identifiers.
		console.error(error.status !== undefined || error.stdout || error.stderr ? 'Board subprocess failed' : error.message);
		process.exitCode = 1;
	});
}
