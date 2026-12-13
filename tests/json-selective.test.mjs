// SilicTS selective JSON conformance. Project license not selected.
import test from 'node:test';
import { compareTyped } from './typed-executors.mjs';

test('destructuring validates siblings before defaults and retains exact scalar aliases', async t => {
	await compareTyped(t, `
		interface Packet { id:u64; label?:string; child:{x:number}; ok:boolean }
		function fallback() { console.log('default'); return 'untitled'; }
		function read(text:string) {
			try {
				const {label: name = fallback(), child:{x}} = JSON.parse<Packet>(text);
				const p = JSON.parse<Packet>(text);
				const {id: word} = p;
				const {ok} = JSON.parse<Packet>(text);
				console.log(name, x, word, p.id, ok);
			} catch (e) { console.log('rejected'); }
		}
		read('{"id":9007199254740993,"ok":true,"child":{"x":3}}');
		read('{"child":{"x":5},"label":"live","id":1,"ok":false}');
		read('{"id":7,"child":{"x":4},"ok":0}');
	`, ['default', 'untitled 3 9007199254740993 9007199254740993 true',
		'live 5 1 1 false', 'rejected'], () => {});
});

test('projected fields survive native aliases and throw on malformed siblings', async t => {
	await compareTyped(t, `
		interface Sample { id: u64; label: string; data: number[]; valid: boolean }
		function read(text: string) {
			const s = JSON.parse<Sample>(text);
			const alias = s;
			console.log(s.id, alias.id, JSON.parse<Sample>(text).label);
			const subset = JSON.parse<Sample>(text);
			console.log(subset.data[0], subset.valid);
		}
		function verify(text: string) {
			try {
				JSON.parse<Sample>(text);
				console.log('valid');
			} catch (e) { console.log('rejected'); }
			try {
				console.log(JSON.parse<Sample>(text).valid);
			} catch (e) { console.log('rejected'); }
		}
		const ok = '{"label":"abc","valid":true,"data":[7,8],"id":9007199254740993}';
		read(ok);
		verify(ok);
		verify('{"label":"abc","valid":true,"data":[7,false],"id":1}');
		verify('{"label":"abc","valid":true,"data":[],"id":-1}');
		verify('{"label":"abc","valid":true,"data":[],"id":0,"id":1}');
		verify(ok + '!');
	`, [
		'9007199254740993 9007199254740993 abc', '7 true', 'valid', 'true',
		...Array(8).fill('rejected'),
	], () => {});
});

test('nested scalar and shared-object plans preserve complete typed validation', async t => {
	await compareTyped(t, `
		interface Child { id:u64; label:string; note?:string; extra?:string }
		interface Packet { left:Child; right:Child; tail:string }
		function leaf(text:string) { return JSON.parse<Packet>(text).left.id; }
		function report(text:string) {
			const p = JSON.parse<Packet>(text);
			console.log(p.left.label, p.right.id, p.right.note ?? "absent");
		}
		function pick(text:string) {
			const { left:{ label: name } } = JSON.parse<Packet>(text);
			return name;
		}
		const s='{"left":{"id":9007199254740993,"label":"ok"},"right":{"label":"other","id":2},"tail":"done"}';
		console.log(leaf(s), pick(s));
		report(s);
		try { console.log(leaf('{"left":{"id":5,"label":1},"right":{"id":3,"label":"ok"},"tail":"ok"}')); }
		catch (e) { console.log("invalid child"); }
		try { console.log(leaf('{"left":{"id":5,"label":"ok"},"right":{"id":-1,"label":"ok"},"tail":"ok"}')); }
		catch (e) { console.log("invalid sibling"); }
	`, ['9007199254740993 ok','ok 2 absent','invalid child','invalid sibling'], () => {});
});

test('changing payloads never reuse stale subset keys, values or getter results', async t => {
	await compareTyped(t, `
		interface Reading {
			id:number; note?:string; voltage:number; zone:string; enabled:boolean;
			humidity:number; quality?:number; label:string; seq:number; word:u64;
		}
		function report(text:string) {
			const p=JSON.parse<Reading>(text);
			console.log(p.note, p.label, p.seq);
		}
		const tail = '"seq":9,"word":9007199254740993}';
		report('{"id":1,"note":"hot","voltage":2,"zone":"z","enabled":true,"humidity":44,"label":"A",'+tail);
		report('{"label":"B","seq":3,"zone":"z","enabled":false,"extra":[2],"word":0,"voltage":3,"humidity":23,"id":2}');
		report('{"id":3,"voltage":1,"zone":"s","enabled":false,"humidity":20,"quality":9,"label":"C",'+tail);
		report('{"id":4,"note":"cold","voltage":4,"zone":"t","enabled":true,"humidity":26,"label":"D",'+tail);
	`, ['hot A 9', 'undefined B 3', 'undefined C 9', 'cold D 9'], () => {});
});


test('a hot scalar projection evaluates the argument once and catches bad siblings in its caller', async t => {
	await compareTyped(t, `
		interface Packet { event: { reading: number }; tag: string }
		function extract(text: string) { return JSON.parse<Packet>(text).event.reading; }
		const inputs = ['{"event":{"reading":5},"tag":"a"}', '{"event":{"reading":7},"tag":false}',
			'{"tag":"b","event":{"reading":9}}', '{"event":{"reading":3}}'];
		let i = 0;
		while (i < 4) {
			try { console.log(extract(inputs[i++])); }
			catch (e) { console.log("bad", i); }
		}
	`, ['5', 'bad 2', '9', 'bad 4'], () => {});
});