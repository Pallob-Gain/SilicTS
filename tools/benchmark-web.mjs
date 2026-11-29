#!/usr/bin/env node
// SilicTS HTTP/SSR timing probe. Project license not yet selected.
import http from 'node:http';
import https from 'node:https';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

const options = { samples: 5, timeout: 30000, output: 'out/web-benchmark.json' };
const names = { '--url': 'url', '--samples': 'samples', '--timeout': 'timeout', '--output': 'output', '--ca': 'ca', '--server-name': 'serverName' };
try {
	for (let i = 2; i < process.argv.length; i++) {
		const key = names[process.argv[i]], value = process.argv[++i];
		if (!key || !value) throw new Error('Usage: node tools/benchmark-web.mjs --url http://DEVICE/ [--samples 5] [--output out/web-benchmark.json] [--ca CA.pem] [--server-name localhost]');
		options[key] = value;
	}
	const base = new URL(options.url);
	if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) throw new Error('Use an HTTP(S) server URL without credentials');
	const count = Number(options.samples), timeout = Number(options.timeout);
	if (!Number.isInteger(count) || count < 1 || count > 100 || !Number.isInteger(timeout) || timeout < 100 || timeout > 60000) throw new Error('Samples must be 1..100 and timeout 100..60000 milliseconds');
	const secure = base.protocol === 'https:';
	const agent = secure ? new https.Agent({ keepAlive: true, maxSockets: 1, rejectUnauthorized: true,
		...(options.ca ? { ca: await readFile(options.ca) } : {}), ...(options.serverName ? { servername: options.serverName } : {}) })
		: new http.Agent({ keepAlive: true, maxSockets: 1 });
	const report = { startedAt: new Date().toISOString(), url: base.origin, sequential: true, samples: [], summary: {} };
	async function probe(path) {
		const begin = performance.now();
		return await new Promise((resolveSample, reject) => {
			let settled = false, ttfbMs = null, bytes = 0;
			const request = (secure ? https : http).get(new URL(path, base), { agent }, response => {
				ttfbMs = performance.now() - begin;
				response.on('data', chunk => {
					bytes += chunk.length;
					if (bytes > 1024 * 1024) request.destroy(new Error('Probe response exceeds 1 MiB'));
				});
				response.on('error', fail);
				response.on('end', () => {
					if (settled) return;
					settled = true; clearTimeout(deadline);
					resolveSample({ path, status: response.statusCode, bytes, reusedSocket: request.reusedSocket,
						ttfbMs, totalMs: performance.now() - begin });
				});
			});
			const deadline = setTimeout(() => request.destroy(new Error(`Probe timed out after ${timeout} ms`)), timeout);
			function fail(error) { if (!settled) { settled = true; clearTimeout(deadline); reject(error); } }
			request.on('error', fail);
		});
	}
	try {
		for (const path of ['/api/status', '/', '/styles.css']) {
			for (let index = 0; index < count; index++) {
				const sample = await probe(path);
				report.samples.push(sample);
				console.log(`${path} ${sample.status} TTFB=${sample.ttfbMs.toFixed(1)} ms total=${sample.totalMs.toFixed(1)} ms bytes=${sample.bytes}`);
				if (sample.status !== 200) throw new Error(`${path} returned HTTP ${sample.status}`);
			}
			const samples = report.samples.filter(sample => sample.path === path);
			const percentile = (field, fraction) => [...samples].map(sample => sample[field]).sort((a, b) => a - b)[Math.ceil(samples.length * fraction) - 1];
			report.summary[path] = { ttfbMedianMs: percentile('ttfbMs', 0.5), totalMedianMs: percentile('totalMs', 0.5), totalP95Ms: percentile('totalMs', 0.95) };
		}
	} catch (error) { report.error = error.message; process.exitCode = 1; }
	finally {
		agent.destroy();
		report.finishedAt = new Date().toISOString();
		const destination = resolve(options.output);
		await mkdir(dirname(destination), { recursive: true });
		await writeFile(destination, JSON.stringify(report, null, 2) + '\n');
		console.log(JSON.stringify(report.summary, null, 2));
		console.log(`Saved ${destination}`);
		if (report.error) console.error(report.error);
	}
} catch (error) { console.error(error.message); process.exitCode = 1; }
