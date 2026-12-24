// SilicTS async function bodies in native code. Project license not selected.
import test from 'node:test';
import { cases, caseSource } from './async-bodies-fixtures.mjs';
import { compareTyped } from './typed-executors.mjs';

// The ordinary function and every async copy must agree, on every executor and
// with the same instruction counts.
const compare = (t, name) => compareTyped(t, caseSource(name), [`${name} ${cases[name].value}`, 'done'], () => {});

test('async copies agree on a byte sum', { timeout: 360000 }, t => compare(t, 'bytes'));
test('async copies agree on typed array copies', { timeout: 360000 }, t => compare(t, 'views'));
test('async copies agree on number list loops', { timeout: 360000 }, t => compare(t, 'list'));
test('async copies agree on a sieve of Booleans', { timeout: 360000 }, t => compare(t, 'sieve'));
test('async copies agree on record field sums', { timeout: 360000 }, t => compare(t, 'records'));
test('async copies agree on record construction', { timeout: 360000 }, t => compare(t, 'build'));
test('async copies agree on class state', { timeout: 360000 }, t => compare(t, 'pid'));
test('async copies agree on Map lookups, rows and cursors', { timeout: 360000 }, t => compare(t, 'map'));
test('async copies agree on Map and Set insertion', { timeout: 360000 }, t => compare(t, 'fill'));
test('async copies agree on character reads, joins and a text switch', { timeout: 360000 }, t => compare(t, 'text'));
test('async copies agree on push and pop pairs', { timeout: 360000 }, t => compare(t, 'stack'));
test('async copies agree on integer arithmetic', { timeout: 360000 }, t => compare(t, 'integers'));
test('async copies agree on captured variables', { timeout: 360000 }, t => compare(t, 'closure'));
test('async copies agree on optional fields and elements', { timeout: 360000 }, t => compare(t, 'optional'));
test('async copies agree on nested products', { timeout: 360000 }, t => compare(t, 'matrix'));
