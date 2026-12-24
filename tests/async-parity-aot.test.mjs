// SilicTS equal results of ordinary and async functions. Project license not selected.
import test from 'node:test';
import { cases, paritySource } from './async-parity-fixtures.mjs';
import { compareTyped } from './typed-executors.mjs';

// The expected values come from Node.
const values = { mapParameter: 25728, textParameter: 1031, recordParameter: 860, callback: 58, defaultParameter: 900, forwarded: 78,
	classParameter: 910, derivedLocal: 480, method: 286, textResult: 7008, recordResult: 128, scalarResult: 2573, listResult: 590,
	objectResult: 110, jsonResult: 30, capturedHelper: 476, passedCallback: 2281, namedCallback: 680, localArrow: 210, temporary: 360 };
const expected = [...Object.keys(cases).map(name => `${name} ${values[name]}`), 'done'];

test('ordinary functions give the values of Node', { timeout: 420000 }, t => compareTyped(t, paritySource('plain'), expected, () => {}));
test('async functions that never wait give the same values', { timeout: 420000 }, t => compareTyped(t, paritySource('async'), expected, () => {}));
test('async functions that wait first give the same values', { timeout: 420000 }, t => compareTyped(t, paritySource('waits'), expected, () => {}));
