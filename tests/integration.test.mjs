// uVM compiler-to-runtime integration tests. Project license not yet selected.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { resolve, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { compileFile, compileSource } from "../compiler/index.mjs";
import { fixture } from "./package-fixtures.mjs";
import { compileApp } from "./bootstrap.mjs";
import { instructionOffset, packageSections, patchInstruction, withChecksum } from "./package-sections.mjs";
import { decodeOutput } from '../tools/protocol.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const target = process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, "target");
const runtime = join(target, "debug", process.platform === "win32" ? "uvm-runtime.exe" : "uvm-runtime");
let temporary;
let sequence = 0;

before(() => {
	if (!existsSync(runtime)) {
		const result = spawnSync("cargo", ["build", "-p", "uvm-runtime"], { cwd: root, encoding: "latin1", timeout: 120000 });
		assert.equal(result.status, 0, result.stderr || result.error?.message);
	}
	mkdirSync(join(root, "out"), { recursive: true });
	temporary = mkdtempSync(join(root, "out", "integration-"));
});
after(() => { if (temporary) rmSync(temporary, { recursive: true, force: true }); });

function run(binary, commands = [], budget) {
	const path = join(temporary, `fixture-${sequence++}.uvm`);
	writeFileSync(path, binary);
	const result = spawnSync(runtime, [path, ...(budget ? ["--budget", String(budget)] : [])], {
		cwd: root, encoding: "latin1", input: Buffer.from([...commands, "quit", ""].join("\n")), timeout: 10000, maxBuffer: 8 * 1024 * 1024,
	});
	assert.equal(result.error, undefined, result.error?.message);
	return { ...result, replies: decodeOutput(result.stdout) };
}

test("real TSX counter executes compiled binary with retained widgets and two targeted updates", () => {
	const result = run(compileFile(join(root, "examples/counter/main.ts"), { target: "uvm-esp32s3-reference" }), ["click 3", "click 3", "click 4", "click 5"]);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.replies.length, 5);
	assert.deepEqual(result.replies.map(reply => reply.states[0].value), [0, 1, 2, 1, 0]);
	const ids = result.replies[0].widgets.map(widget => widget.id);
	for (const reply of result.replies) {
		assert.deepEqual(reply.widgets.map(widget => widget.id), ids);
		assert.equal(reply.metrics.bindingsEvaluated, 2);
		assert.equal(reply.metrics.subscriptions, 2);
		assert.deepEqual(reply.updates.map(update => update.id).sort(), [1, 2]);
		assert.equal(reply.widgets[1].text, `Counter: ${reply.states[0].value}`);
		assert.equal(reply.widgets[2].text, `Double: ${reply.states[0].value * 2}`);
	}
});

test("reset, disposal, and remount do not accumulate subscriptions", () => {
	const result = run(compileFile(join(root, "examples/counter/main.ts"), { target: "uvm-esp32s3-reference" }), ["click 3", "reset", "dispose", "snapshot", "click 3", "reset", "click 3"]);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.replies[2].states[0].value, 0);
	assert.equal(result.replies[3].disposed, true);
	assert.deepEqual(result.replies[3].widgets, []);
	assert.equal(result.replies[3].metrics.subscriptions, 0);
	assert.equal(result.replies[4].disposed, true);
	assert.equal(result.replies[5].type, "error");
	assert.equal(result.replies[6].metrics.subscriptions, 2);
	assert.equal(result.replies[7].states[0].value, 1);
});

test("conditional bindings replace dependencies and batch repeated state writes", () => {
	const source = `import { View, Text, Button, state } from "@uvm/ui";
export function App() {
 const choose = state(true); const left = state(1); const right = state(10);
 return <View><Text>{choose.value ? left.value : right.value}</Text>
 <Button onClick={() => choose.value = !choose.value}>Switch</Button>
 <Button onClick={() => { left.value++; left.value++; }}>Left</Button>
 <Button onClick={() => right.value++}>Right</Button></View>;
}`;
	const result = run(compileApp(source), ["click 3", "click 2", "click 3", "click 4"]);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(result.replies.map(reply => reply.widgets[1].text), ["1", "3", "10", "10", "11"]);
	assert.deepEqual(result.replies.map(reply => reply.metrics.bindingsEvaluated), [1, 1, 1, 0, 1]);
	assert.ok(result.replies.every(reply => reply.metrics.subscriptions === 2));
	assert.deepEqual(result.replies[3].updates, []);
});

test("non-counter source changes reach bytecode execution", () => {
	const source = `import { View, Text, Button, state } from "@uvm/ui";
export function App() { const level = state(2.5); return <View><Text>Level: {level.value}</Text>
<Button onClick={() => level.value = level.value * 2}>Double</Button></View>; }`;
	const result = run(compileApp(source), ["click 2", "click 2"]);
	assert.deepEqual(result.replies.map(reply => reply.widgets[1].text), ["Level: 2.5", "Level: 5", "Level: 10"]);
});

test("state writes preserve negative zero and suppress repeated NaN updates", () => {
	const source = `import { View, Text, Button, state } from "@uvm/ui";
export function App() { const value = state(0); return <View><Text>{1 / value.value}</Text>
<Button onClick={() => value.value = -0}>Negative zero</Button>
<Button onClick={() => value.value = 0 / 0}>NaN</Button></View>; }`;
	const result = run(compileApp(source), ["click 2", "click 3", "click 3"]);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(result.replies.map(reply => reply.widgets[1].text), ["Infinity", "-Infinity", "NaN", "NaN"]);
	assert.deepEqual(result.replies.map(reply => reply.metrics.bindingsEvaluated), [1, 1, 1, 0]);
});

const handlerApp = `import { View, Button, state } from "@uvm/ui";
export function App() { const count = state(0); return <View><Button onClick={() => { count.value = 1; }}>Set</Button></View>; }`;
// Function index of the Button handler: the events table names it.
function handlerFunction(bytes) { const { events } = packageSections(bytes); return bytes.readUInt16LE(events + 4); }

test("loader rejects corrupt, truncated, oversized, incompatible and pre-UVM37 GUI packages", () => {
	const valid = compileApp(handlerApp);
	assert.equal(run(valid).status, 0);
	// Pre-UVM37 GUI packages described widget styles as JSON text; no host reads them now.
	const legacy = run(fixture());
	assert.notEqual(legacy.status, 0);
	assert.match(legacy.stderr, /before UVM37 are no longer supported/);
	const badVersion = Buffer.from(valid); badVersion.writeUInt16LE(99, 4);
	const badAbi = Buffer.from(valid); badAbi.writeUInt16LE(99, 6);
	const corrupt = Buffer.from(valid); corrupt[corrupt.length - 1] ^= 1;
	for (const bytes of [Buffer.alloc(0), valid.subarray(0, 15), valid.subarray(0, valid.length - 1), Buffer.concat([valid, Buffer.from([0])]), badVersion, badAbi, corrupt, Buffer.alloc(1024 * 1024 + 1)]) {
		const result = run(bytes);
		assert.notEqual(result.status, 0);
		assert.equal(result.replies.filter(reply => reply.type === "snapshot").length, 0);
	}
});

test("verifier rejects invalid instructions, jumps, register reads and widget references even with valid checksums", () => {
	const valid = compileApp(handlerApp), handler = handlerFunction(valid);
	const candidates = [
		[255],
		[0, 200, 0],
		[14, 0, 0, 999],
		[0, 0, 65000],
	].map(instruction => patchInstruction(valid, handler, 0, instruction));
	const last = valid.readUInt32LE(instructionOffset(valid, handler) - 4) - 1;
	candidates.push(patchInstruction(valid, handler, last, [0, 0, 0]));
	const selfParent = withChecksum(Buffer.from(valid));
	selfParent.writeUInt16LE(0, packageSections(valid).widgets + 3);
	candidates.push(withChecksum(selfParent));
	assert.equal(run(valid).status, 0);
	for (const bytes of candidates) assert.notEqual(run(bytes).status, 0);
});

test("instruction budget stops valid cyclic bytecode and reset recovers the app", () => {
	const binary = compileApp(`import { View, Button } from "@uvm/ui";
export function App() { return <View><Button onClick={() => { while (true) {} }}>Spin</Button></View>; }`);
	const result = run(binary, ["click 1", "click 1", "snapshot", "reset"], 20);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.replies[1].type, "snapshot");
	assert.equal(result.replies[1].faulted, true);
	assert.equal(result.replies[1].failure.kind, "runtime");
	assert.match(result.replies[1].failure.message, /budget/i);
	assert.equal(result.replies[2].type, "error");
	assert.equal(result.replies[3].type, "snapshot");
	assert.equal(result.replies[3].faulted, true);
	assert.deepEqual(result.replies[3].failure, result.replies[1].failure);
	assert.equal(result.replies[4].type, "snapshot");
	assert.equal(result.replies[4].faulted, false);
	assert.equal(result.replies[4].failure, null);
});

test("native CLI runs compiled packages headlessly and rejects invalid options", () => {
	const path = join(temporary, "counter.uvm");
	writeFileSync(path, compileFile(join(root, "examples/counter/main.ts"), { target: "uvm-esp32s3-reference" }));
	const result = spawnSync(process.execPath, ["tools/silicts.mjs", "run", path, "--runtime", runtime, "--headless", "--click", "3"], { cwd: root, encoding: "utf8", timeout: 10000 });
	assert.equal(result.status, 0, result.stderr);
	// The CLI prints each decoded binary reply as one JSON line for people.
	assert.equal(JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)).states[0].value, 1);
	const invalid = spawnSync(process.execPath, ["tools/silicts.mjs", "run", path, "--headless", "--budget", "-2"], { cwd: root, encoding: "utf8" });
	assert.notEqual(invalid.status, 0);
});
