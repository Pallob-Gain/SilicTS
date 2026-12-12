// SilicTS typed schema decode parity. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compareTyped } from './typed-executors.mjs';

const fixture = String.raw`import { decode, tryParse, type Base64 } from '@silicts/json';
interface Device { id: u64; enabled: boolean; readings: u8[]; label?: string | null }
interface Lamp { id: number; name: string; on: boolean; word: u64 }
function lamp(text: string) { return JSON.parse<Lamp>(text); }
const row = '{"id":7,"name":"lamp","on":true,"word":9007199254740993}';
const one = lamp(row), two = lamp(row);
one.id = 9;
console.log('slots', one !== two, two.id, two.on, two.name, two.word);
const alt = lamp('{"word":0,"name":"other","on":false,"id":12,"ignored":true}');
console.log('reordered', alt.id, alt.name, alt.on, 'ignored' in alt);
type Frame = { y?: number; b: boolean; '𐀀': number; a: number; '': number; c: number; z: boolean; f: number };
const frame = JSON.parse<Frame>('{"b":true,"f":2,"z":false,"a":1,"":4,"c":3,"𐀀":5,"unknown":[] }');
console.log('sorted', frame.b, frame.f, frame[''], frame['𐀀'], 'y' in frame);
const duplicate = decode<Frame>('{"b":true,"z":false,"b":false}');
if (!duplicate.ok) console.log('indexed', duplicate.code, duplicate.path);
const decoded = JSON.parse<Device>('{"id":9007199254740993,"readings":[0,255],"enabled":true,"other":{"foo":[null,"x"]}}');
console.log('device', decoded.id, decoded.readings[1], decoded.enabled, 'other' in decoded, 'label' in decoded);
const empty = JSON.parse<Device>('{"id":0,"enabled":false,"readings":[],"label":null}');
console.log('nullable', 'label' in empty, empty.label);
type Envelope = { id: number; row: { id: u64; title: string; locale?: string }; note?: string };
const title = '\\u6771\\u4eac\\ud83d\\ude80'.repeat(40);
const nested = JSON.parse<Envelope>('{"id":7,"row":{"id":9007199254740993,"title":"' + title + '","locale":"ja"}}');
console.log('nested', nested.row.id, nested.row.title.length, nested.row.title === '東京🚀'.repeat(40),
	nested.row.locale, 'note' in nested);
const unordered = JSON.parse<Envelope>('{"row":{"title":"hi","id":2},"note":"memo","id":1}');
console.log('order', Object.keys(unordered).join(','), Object.keys(unordered.row).join(','));
function check(input: string) {
	const item = decode<Device>(input);
	if (!item.ok) console.log(item.code, item.path, item.offset >= 0);
	else console.log('valid', item.value.id);
}
check('{"id":1}');
check('{"id":2,"enabled":1}');
check('{"id":1,"enabled":true,"readings":[2,256]}');
check('{"id":1,"id":2}');
check('{"id":1,"bad":[2,]}');
check('{"id":4,"enabled":true,"readings":[4]}');
const extra = decode<{name:string}>('{"name":"ok","more":true}', {unknownFields:'reject'});
if (!extra.ok) console.log('extra', extra.code, extra.path);
type Packet = { kind: 'a'; n: number } | { kind:'b'; text: string };
const late = JSON.parse<Packet>('{"text":"hello","kind":"b"}');
if (late.kind === 'b') console.log('late', late.text);
const unknown = decode<Packet>('{"kind":"c"}');
if (!unknown.ok) console.log('variant', unknown.code);
function recovery() {
	let done = 0;
	try { const n = JSON.parse<{x:number}>('{"x":false}'); done = n.x; }
	catch (e) { if (e instanceof Error) console.log('caught', e.name, e.message); done = 1; }
	finally { done += 2; }
	return done;
}
console.log('recovery', recovery());
const audio = decode<{ payload: Base64 }>('{"payload":"AAEC\\/v8="}');
if (audio.ok) {
	const bytes = audio.value.payload;
	console.log('binary', Buffer.isBuffer(bytes), bytes.length, bytes.readUInt8(4), bytes.toString('hex'));
	bytes[0] = 7;
	console.log('mutable', bytes[0]);
}
const bad = decode<{ payload: Base64 }>('{"payload":"AA=A"}');
if (!bad.ok) console.log('bad', bad.code, bad.path, bad.offset);
console.log('next', JSON.parse<Base64>('"YQ=="').toString('utf8'));
const wire = Buffer.from('!{"label":" café ","payload":"YQ=="}?');
const window = wire.subarray(1, wire.length - 1);
const packet = decode<{label:string;payload:Base64}>(window);
window[0] = 0;
if (packet.ok) console.log('wire', packet.value.label.trim(), packet.value.payload[0], wire[0], wire[1]);
const invalid = decode<string>(new Uint8Array([34, 0xc2, 0x20, 34]));
if (!invalid.ok) console.log('utf8', invalid.code, invalid.offset);
const data = new Uint8Array([52, 50]);
const scalar = decode<number>(data.buffer);
if (scalar.ok) console.log('bytes', scalar.value);
console.log('dynamic', tryParse('{"ok":1}').ok, tryParse('{').ok, JSON.parse('null'));
`;
const expected = [
	'slots true 7 true lamp 9007199254740993',
	'reordered 12 other false false',
	'sorted true 2 4 5 false',
	'indexed duplicate $.b',
	'device 9007199254740993 255 true false false',
	'nullable true null',
	'nested 9007199254740993 160 true ja false',
	'order row,note,id title,id',
	'missing $.enabled true',
	'kind $.enabled true',
	'range $.readings[1] true',
	'duplicate $.id true',
	'syntax $.bad true',
	'valid 4',
	'extra kind $.more',
	'late hello',
	'variant variant',
	'caught SyntaxError JSON kind at $.x (byte 5)',
	'recovery 3',
	'binary true 5 255 000102feff',
	'mutable 7',
	'bad range $.payload 15',
	'next a',
	'wire café 97 33 0',
	'utf8 syntax 1',
	'bytes 42',
	'dynamic true false null',
];

test('typed JSON keeps exact words, reports paths, and unwinds catch/finally in all execution modes', {timeout: 300000}, async t => {
	await compareTyped(t, fixture, expected, ir => {
		for (const name of ['json_parse', 'json_parse_typed', 'json_decode'])
			assert.ok(ir.includes('call i32 @uvm_aot_' + name + '('), 'missing direct ' + name);
		assert.doesNotMatch(ir, /call i32 @uvm_aot_value_op\(ptr %ctx, i32 \d+, i32 (?:129|209|210),/);
	});
});
