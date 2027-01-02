// SilicTS portable desktop hosts. Project license not selected.
import { spawn } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { decodeOutput, MAX_PAYLOAD } from './protocol.mjs';

// The source checkout uses its development GTK. A Windows preview supplies
// its private GTK even when the user selects a different simulator executable.
function hostEnvironment({ engineRoot, outputDir, mode, simulator }, executable) {
	if (process.platform === 'win32' && mode === 'preview' && executable === simulator) {
		const windows = process.env.SystemRoot;
		const share = join(engineRoot, 'share');
		return {
			SystemRoot: windows, WINDIR: windows,
			PATH: [join(engineRoot, 'bin'), join(windows, 'System32'), windows].join(';'),
			// Let GTK resolve the Windows home. Treating a build folder as HOME
			// can stall startup before GTK's first frame. Keep writable data local.
			TEMP: outputDir, TMP: outputDir,
			XDG_CACHE_HOME: outputDir, XDG_CONFIG_HOME: outputDir, XDG_DATA_HOME: outputDir,
			XDG_DATA_DIRS: share, GTK_DATA_PREFIX: engineRoot,
			GSETTINGS_SCHEMA_DIR: join(share, 'glib-2.0', 'schemas'), GSETTINGS_BACKEND: 'memory',
			GDK_PIXBUF_MODULE_FILE: join(engineRoot, 'lib', 'gdk-pixbuf-2.0', '2.10.0', 'loaders.cache'),
		};
	}
	return Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^UVM_SIMULATOR_/i.test(name)));
}

// The VM locates assets and storage beside the package. GTK also saves its
// preview settings there. Keep all three in the selected project output.
async function runHost(request, executable, args, { input, timeout } = {}) {
	const { projectRoot, packageFile, outputDir, signal } = request;
	if (![executable, projectRoot, packageFile, outputDir].every(value => value && isAbsolute(value)))
		throw new Error('Desktop host, project, package and output paths must be absolute');
	const output = await realpath(outputDir);
	const within = relative(await realpath(projectRoot), output);
	if (!within || isAbsolute(within) || within === '..' || within.startsWith('..' + sep) ||
		relative(output, dirname(await realpath(packageFile))) || relative(outputDir, dirname(packageFile)))
		throw new Error('The simulator package must be in the project output directory');
	signal?.throwIfAborted();
	return new Promise((resolve, reject) => {
		const host = basename(executable);
		const child = spawn(executable, [packageFile, ...args], {
			cwd: outputDir, env: hostEnvironment(request, executable), windowsHide: true,
			stdio: [input ? 'pipe' : 'ignore', timeout ? 'pipe' : 'ignore', 'pipe'],
			signal, killSignal: 'SIGKILL',
		});
		const chunks = [];
		let size = 0, error, stderr = '';
		function stop(reason) {
			error ??= reason;
			child.kill('SIGKILL');
		}
		const timer = timeout && setTimeout(() => stop(new Error(`${host} timed out after ${timeout / 1000} seconds`)), timeout);
		child.on('error', reason => { error ??= reason; });
		child.stderr.setEncoding('utf8').on('data', text => { stderr = (stderr + text).slice(-8192); });
		child.stdout?.on('data', bytes => {
			size += bytes.length;
			if (size > MAX_PAYLOAD) stop(new Error(`${host} exceeded the output limit`));
			else chunks.push(bytes);
		});
		// Abort can report an error before the process actually exits. Wait for
		// close before returning so the next run can replace the same package.
		child.on('close', (code, killedBy) => {
			clearTimeout(timer);
			if (error) return reject(error);
			if (code !== 0 && (!input || !size)) {
				const failure = stderr.trim() || `${host} exited with ${code ?? killedBy}. Check the installed host and its libraries.`;
				return reject(new Error(failure));
			}
			resolve({ output: Buffer.concat(chunks), code });
		});
		if (input) {
			child.stdin.on('error', reason => { if (reason.code !== 'EPIPE') stop(reason); });
			child.stdin.end(input);
		}
	});
}

/** Verify the package using signatures only. Inspection never loads a shared library. */
export async function verifyPackage(request) {
	const args = ['--inspect'];
	if (request.signatures) args.push('--native-registry', request.signatures);
	const { output } = await runHost(request, request.runtime, args, { timeout: 10000 });
	const { type, application, nativeImports = [] } = JSON.parse(output);
	if (type !== 'package') throw new Error('Runtime returned an invalid package description');
	const imports = nativeImports.map(binding => binding.name).filter(name => name.startsWith('native.'));
	const { target = null, chip = null, display } = application ?? {};
	return { target, chip, ...(imports.length ? { imports } : {}), display: display ? { width: display.width, height: display.height } : null };
}

/** Run only the explicitly selected prebuilt host. The caller owns all CLI output. */
export async function runSimulation(request) {
	const { headless, smoke, click, runtime, simulator } = request;
	const registry = request.registry ? ['--native-registry', request.registry] : [];
	if (headless && smoke) throw new Error('Choose either the headless runtime or the GTK smoke test');
	if (click !== undefined && (!headless || !Number.isInteger(click) || click < 0 || click > 4095))
		throw new Error('A click requires headless mode and a widget ID from 0 to 4095');
	if (headless) {
		// EOF drains timers indefinitely. An ordered quit still lets startup and
		// the requested event run, even if the application installs an interval.
		const input = click === undefined ? 'quit\n' : `click ${click}\nquit\n`;
		const { output, code } = await runHost(request, runtime, registry, { input, timeout: 30000 });
		const frames = decodeOutput(output);
		const failure = frames.find(frame => frame.type === 'error' || frame.faulted);
		if (failure) throw new Error(failure.message ?? failure.failure?.message ?? 'Application faulted');
		if (code !== 0 || frames.length < (click === undefined ? 1 : 2) || frames.some(frame => frame.type !== 'snapshot'))
			throw new Error('Runtime did not return the expected snapshots');
		const snapshots = frames.map(({ widgets, states, logs }) => ({
			widgets: widgets.map(({ id, kind, text }) => ({ id, kind, text })), states, logs,
		}));
		return { mode: 'headless', snapshots };
	}
	if (smoke) {
		const { output } = await runHost(request, simulator, ['--gui', '--smoke-test', ...registry], { timeout: 30000 });
		const report = JSON.parse(output);
		if (!report.ok || !report.gtkSignalsVerified || !report.resetVerified)
			throw new Error('The GTK simulator did not verify interaction and reset');
		return { mode: 'smoke', ...report };
	}
	await runHost(request, simulator, ['--gui', ...registry]);
	return { mode: 'interactive' };
}
