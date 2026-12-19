// SilicTS board counter fixtures. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { diagnosticJob, analyzeProfile } from '../tools/board-kit-profile.mjs';
import { renderReport } from '../tools/board-kit-analysis.mjs';

function capture(entry) {
	const { capture } = diagnosticJob(entry);
	const marker = capture.script[0].at.split(' ')[2];
	const rows = ['SilicTS USB console ready (reboot, profile, profile reset)'];
	for (let i = 1; i <= 26; i++) {
		if (entry === 'async-controls') rows.push('BENCH ' + i + ' async-alternating-us 2');
		if (entry === 'main') rows.push('BENCH ' + i + ' empty-loop 0.1');
		rows.push('BENCH ' + i + ' ' + marker + (entry === 'async-controls' ? ' n/a' : ' 200'));
	}
	rows.push('Physical memory bytes: internal_free=256 largest=192 minimum=128 psram_free=4096 main_stack_min_free=120');
	for (const path of ['index', 'data-view', 'register', 'general'])
		rows.push('Buffer path=' + path + ' calls=129 samples=3 guard_cycles=123 read_cycles=9 publish_cycles=27');
	for (const outcome of ['repeat-fast', 'repeat-general', 'new-site', 'turn', 'completion', 'suspended',
		'capacity', 'budget', 'ready-job', 'pending', 'rejected', 'string', 'unsupported'])
		rows.push('Await outcome=' + outcome + ' count=5');
	for (const phase of ['consume', 'prune', 'release', 'between-jobs', 'collector', 'storage', 'pick',
		'handoff-pick', 'handoff-active']) {
		const cycles = phase === 'handoff-pick' ? 12 : phase === 'handoff-active' ? 100 : 900000;
		rows.push('Await phase=' + phase + ' count=35 cycles=' + cycles);
	}
	return rows.map(r => 'console.info: ' + r + '\r\n').join('');
}

test('diagnostics use adjacent active cycles only and keep the timing verdict independent', () => {
	const diagnostics = {};
	for (const entry of ['async-handoff', 'async-controls', 'main', 'extended', 'async']) {
		const bytes = capture(entry);
		diagnostics[entry] = analyzeProfile(bytes, entry);
		assert.ok(bytes.includes(diagnosticJob(entry).capture.final));
	}
	assert.equal(diagnostics['async-handoff'].pickShare, 0.12);
	assert.equal(diagnostics['async-controls'].pickShare, undefined);
	assert.equal(diagnostics.main.memory.stackFree, 120);
	assert.equal(diagnosticJob('extended').capture.script[0].at, 'BENCH 26 round-ms ');
	assert.equal(diagnosticJob('async').capture.script[0].at, 'BENCH 26 async-steady-us ');
	assert.equal(diagnostics.extended.pickShare, undefined);
	assert.equal(diagnostics.async.pickShare, undefined);
	const md = renderReport({ diagnostics, board: 'COM46', passed: false, gates: [], suites: [] });
	assert.match(md, /Timing gates need review/);
	assert.match(md, /12% of active handoff cycles/);
	assert.match(md, /averaged 41 cycles in the guard/);
	const noHandoff = capture('async-handoff').replace(/(handoff-\w+) count=35 cycles=\d+/g, '$1 count=0 cycles=0');
	assert.equal(analyzeProfile(noHandoff, 'async-handoff').pickShare, null);
});

test('incomplete, stale, repeated and contradictory profile rows fail closed', () => {
	const raw = capture('async-handoff');
	for (const bad of [
		raw.split('Await phase=handoff-active')[0],
		raw.replace('BENCH 26', 'BENCH 29'),
		raw.replace('BENCH 16', 'rst:0x1\nBENCH 16'),
		raw.replace('samples=3', 'samples=4'),
		raw.replace('repeat-fast', 'repeat-general'),
		raw.replace(' cycles=12', ' cycles=101'),
		raw.replace('active count=35', 'active count=1'),
		raw.replace('minimum=128', 'minimum=300'),
		raw.replace(' cycles=12', ' cycles=9007199254740993'),
		raw + raw.slice(raw.indexOf('Physical memory bytes:')),
		raw + 'console.error: failed\n',
	]) assert.throws(() => analyzeProfile(bad, 'async-handoff'));
});
