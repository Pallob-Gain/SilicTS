// SilicTS reproducible isolated SSR snapshot workload. Project license not selected.
import { renderFragment, type Writer } from '@silicts/ssr';
import { timer } from '@silicts/system';

interface Props {
	id: number;
	title: string;
	readings: number[];
	meta: { online: boolean; group: { label: string } };
	payload: { a: { b: { c: { d: { e: { text: string } } } } } };
}
function data(text: string): Props {
	return { id: 7, title: 'Dashboard', readings: [12, 24, 36, 48], meta: {online: true, group: {label: 'Room'}},
		payload: {a: {b: {c: {d: {e: {text}}}}}} };
}
function component(props: Props): (writer: Writer) => Promise<void> {
	// Mutation proves that source props were copied, including nested data.
	const text = props.payload.a.b.c.d.e.text;
	props.id++;
	props.meta.group.label = 'copied';
	return async (writer: Writer): Promise<void> => {
		await writer.write(props.title);
		await writer.write(text);
		await writer.write(String(props.id + props.readings[0]));
	};
}
async function measure(name: string, input: Props, perBatch: number): Promise<void> {
	let elapsed = 0, bytes = 0, checksum = 0, count = 0;
	const writer: Writer = {write: async (text: string): Promise<void> => {
		bytes += text.length; // Fixtures are ASCII: UTF-16 and UTF-8 lengths agree.
		checksum += text.length + text.charCodeAt(0) + text.charCodeAt(text.length - 1);
	}};
	// Warm generated/native code and allocation paths outside measured batches.
	await renderFragment(component, input, writer);
	bytes = 0; checksum = 0;
	for (let batch = 0; batch < 3; batch++) {
		const start = timer.getMicroseconds();
		for (let i = 0; i < perBatch; i++) { await renderFragment(component, input, writer); count++; }
		elapsed += timer.getMicroseconds() - start;
		if (input.id !== 7 || input.meta.group.label !== 'Room') throw new Error('SSR snapshot alias leak');
		await new Promise<void>(resolve => setTimeout(resolve, 0));
	}
	console.log('SSR_BENCH', name, 'us', elapsed, 'count', count, 'bytes', bytes, 'checksum', checksum);
}
await measure('dashboard', data('Small dashboard payload'), 20);
await measure('near-limit', data('x'.repeat(16000)), 5);
console.log('SSR_BENCH_DONE');
