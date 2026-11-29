// SilicTS bounded SSR coalescing regressions. Project license not selected.
export const coalescingChecks = `
async function checkCoalescing(): Promise<void> {
	let output = '', writes = 0, active = false;
	const text = "😀漢<&>\\"'😀漢<&>\\"'😀漢<&>\\"'😀漢<&>\\"'😀漢<&>\\"'😀漢<&>\\"'😀漢<&>\\"'😀漢<&>\\"'😀漢<&>\\"'😀漢<&>\\"'😀漢<&>\\"'😀漢<&>\\"'😀漢<&>\\"'😀漢<&>\\"'😀漢<&>\\"'😀漢<&>\\"'😀漢<&>\\"'😀漢<&>\\"'😀漢<&>\\"'😀漢<&>\\"'😀漢<&>\\"'😀漢<&>\\"'😀漢<&>\\"'😀漢<&>\\"'";
	const writer = {coalesce: true, write: async (chunk: string): Promise<void> => {
		if (active || chunk.length > 256) throw new Error('Coalesced write overlap or size');
		active = true; writes++;
		await Promise.resolve();
		output += chunk; active = false;
	}};
	await renderFragment(() => async sink => {
		for (let index = 0; index < 40; index++) await child(sink, 'small');
		await child(sink, text);
		await attribute(sink, 'title', text, false, false);
	}, {}, writer);
	if (output !== "smallsmallsmallsmallsmallsmallsmallsmallsmallsmallsmallsmallsmallsmallsmallsmallsmallsmallsmallsmallsmallsmallsmallsmallsmallsmallsmallsmallsmallsmallsmallsmallsmallsmallsmallsmallsmallsmallsmallsmall😀漢&lt;&amp;&gt;\\"'😀漢&lt;&amp;&gt;\\"'😀漢&lt;&amp;&gt;\\"'😀漢&lt;&amp;&gt;\\"'😀漢&lt;&amp;&gt;\\"'😀漢&lt;&amp;&gt;\\"'😀漢&lt;&amp;&gt;\\"'😀漢&lt;&amp;&gt;\\"'😀漢&lt;&amp;&gt;\\"'😀漢&lt;&amp;&gt;\\"'😀漢&lt;&amp;&gt;\\"'😀漢&lt;&amp;&gt;\\"'😀漢&lt;&amp;&gt;\\"'😀漢&lt;&amp;&gt;\\"'😀漢&lt;&amp;&gt;\\"'😀漢&lt;&amp;&gt;\\"'😀漢&lt;&amp;&gt;\\"'😀漢&lt;&amp;&gt;\\"'😀漢&lt;&amp;&gt;\\"'😀漢&lt;&amp;&gt;\\"'😀漢&lt;&amp;&gt;\\"'😀漢&lt;&amp;&gt;\\"'😀漢&lt;&amp;&gt;\\"'😀漢&lt;&amp;&gt;\\"' title=\\"😀漢&lt;&amp;&gt;&quot;&#39;😀漢&lt;&amp;&gt;&quot;&#39;😀漢&lt;&amp;&gt;&quot;&#39;😀漢&lt;&amp;&gt;&quot;&#39;😀漢&lt;&amp;&gt;&quot;&#39;😀漢&lt;&amp;&gt;&quot;&#39;😀漢&lt;&amp;&gt;&quot;&#39;😀漢&lt;&amp;&gt;&quot;&#39;😀漢&lt;&amp;&gt;&quot;&#39;😀漢&lt;&amp;&gt;&quot;&#39;😀漢&lt;&amp;&gt;&quot;&#39;😀漢&lt;&amp;&gt;&quot;&#39;😀漢&lt;&amp;&gt;&quot;&#39;😀漢&lt;&amp;&gt;&quot;&#39;😀漢&lt;&amp;&gt;&quot;&#39;😀漢&lt;&amp;&gt;&quot;&#39;😀漢&lt;&amp;&gt;&quot;&#39;😀漢&lt;&amp;&gt;&quot;&#39;😀漢&lt;&amp;&gt;&quot;&#39;😀漢&lt;&amp;&gt;&quot;&#39;😀漢&lt;&amp;&gt;&quot;&#39;😀漢&lt;&amp;&gt;&quot;&#39;😀漢&lt;&amp;&gt;&quot;&#39;😀漢&lt;&amp;&gt;&quot;&#39;\\"") throw new Error('Coalesced Unicode output changed');
	if (writes >= 20) throw new Error('Small SSR tokens were not coalesced');
}
async function checkCoalescingDeadline(): Promise<void> {
	const chunks: string[] = [];
	await renderFragment(() => async sink => {
		await child(sink, 'first');
		await new Promise<void>(resolve => setTimeout(resolve, 70));
		await child(sink, 'second');
	}, {}, {coalesce: true, write: async text => { chunks.push(text); }});
	if (chunks.length !== 2 || chunks[0] !== 'first' || chunks[1] !== 'second') throw new Error('Coalesced flush deadline lost');
}
async function checkCoalescingFailure(): Promise<void> {
	let writes = 0, completed = false, rejected = false;
	try {
		await renderFragment(() => async sink => {
			for (let index = 0; index < 100; index++) await child(sink, 'abcdefghij');
			completed = true;
		}, {}, {coalesce: true, write: async text => { writes++; await Promise.resolve(); throw new Error('blocked writer'); }});
	} catch (error) { rejected = error instanceof Error && error.message === 'blocked writer'; }
	if (!rejected || completed || writes !== 1) throw new Error('Coalesced backpressure did not stop rendering');
}
async function checkPlainWriter(): Promise<void> {
	const chunks: string[] = [];
	await renderFragment(() => async sink => {
		await child(sink, 'first'); await child(sink, 'second');
	}, {}, {write: async text => { chunks.push(text); }});
	if (chunks.length !== 2 || chunks[0] !== 'first' || chunks[1] !== 'second') throw new Error('Plain writer unexpectedly coalesced');
}
await checkCoalescing(); await checkCoalescingDeadline(); await checkCoalescingFailure(); await checkPlainWriter();
`;
