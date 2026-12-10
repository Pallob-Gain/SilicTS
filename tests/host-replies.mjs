// SilicTS test helper: decoded runtime replies plus static package metadata.
// Project license not yet selected.
//
// Binary snapshots (docs/spec/host-protocol-v1.md) carry no static package
// metadata. Tests written against the original JSON snapshots read application
// wiring and asset metadata from the package description instead, attached to
// each decoded snapshot under the same names. The runtime itself never emits it.
import { spawnSync } from 'node:child_process';
import { decodeOutput } from '../tools/protocol.mjs';

const descriptions = new Map();

/** `{ application, assets }` from `uvm-runtime PACKAGE --inspect`, or undefined. */
export function packageMetadata(runtime, file) {
	if (descriptions.has(file)) return descriptions.get(file);
	const result = spawnSync(runtime, [file, '--inspect'], { encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 16 * 1024 * 1024 });
	let metadata;
	if (result.status === 0) {
		const description = JSON.parse(result.stdout);
		// Snapshots never exposed the frozen board policy.
		const { boardPolicy, ...application } = description.application ?? {};
		metadata = { application: description.application ? application : null, assets: description.assets };
	}
	descriptions.set(file, metadata);
	return metadata;
}

/**
 * Decode a runtime's output and attach the package's static metadata to
 * snapshots. `--inspect` prints the package description as JSON text, which is
 * returned parsed.
 */
export function decodeReplies(runtime, file, output) {
	const replies = decodeOutput(output);
	if (!replies.length) return replies.text.filter(line => line.trim()).map(line => JSON.parse(line));
	const metadata = packageMetadata(runtime, file);
	if (metadata) for (const reply of replies) if (reply.type === 'snapshot') Object.assign(reply, metadata);
	return replies;
}
