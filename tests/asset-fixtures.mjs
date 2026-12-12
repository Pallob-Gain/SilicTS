// SilicTS asset compilation checks. Project license not selected.
import assert from 'node:assert/strict';

// A fresh analysis has its own TypeScript nodes and query closures. Compare
// its stable counts and every emitted field, including raw sidecar bytes.
export function assertSameArtifact({ typeFlow: actualFlow, ...actual }, { typeFlow: expectedFlow, ...expected }) {
	assert.deepEqual(actual, expected);
	assert.deepEqual(actualFlow.stats, expectedFlow.stats);
}
