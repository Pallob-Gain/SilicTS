// SilicTS selective JSON conformance. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compareTyped } from './typed-executors.mjs';

test('destructuring validates siblings before defaults and retains exact scalar aliases', async t => {
	await compareTyped(t, `
		interface Packet { id:u64; label?:string; child:{x:f64}; ok:boolean }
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
		interface Sample { id: u64; label: string; data: f64[]; valid: boolean }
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

test('private JSON consumers observe validated records and ordinary accessor receivers', async t => {
	await compareTyped(t, `
		interface Head { id:u64; label:string; drop:f64 }
		interface Packet { readonly head:Head; ok:boolean; unused:string }
		function report(p:Packet) {
			const head=p.head;
			console.log(head.id, head.label.length, p.ok);
		}
		function decode(s:string) {
			try { report(JSON.parse<Packet>(s)); }
			catch (e) { console.log('invalid'); }
		}
		decode('{"head":{"id":9007199254740993,"label":"ok","drop":0},"ok":true,"unused":"x"}');
		decode('{"head":{"id":1,"label":"ok","drop":false},"ok":true,"unused":"x"}');
		decode('{"head":{"id":2,"label":"ok","drop":0},"ok":true}');
		decode('{"head":{"id":3,"label":"ok","drop":0},"ok":true,"unused":"","unused":"x"}');
		const obj={ get head(){ console.log('getter'); return {id:u64(7),label:'abc',drop:f64(0)}; },
			ok:false,unused:"x" };
		report(obj);
	`, ['9007199254740993 2 true','invalid','invalid','invalid','getter','7 3 false'], () => {});
});

test('private decoder results and nested bindings validate omitted fields and retain the leaf type', async t => {
	await compareTyped(t, `
		interface Packet { id:boolean; head:{id:f64; label:string; omitted:f64}; unused:string }
		function decode(s:string) { return JSON.parse<Packet>(s); }
		function label(p:Packet) {
			const { head:h }=p;
			return h.label;
		}
		function report(s:string) {
			try {
				const { head:{id:n} }=decode(s);
				console.log(n, label(decode(s)));
			} catch(e) { console.log('bad decoder'); }
			try {
				const { head:{id} }=JSON.parse<Packet>(s);
				const { head:h }=JSON.parse<Packet>(s);
				console.log(id + 1, h.id + 2);
			} catch(e) { console.log('bad scalar'); }
		}
		report('{"id":true,"head":{"id":8,"label":"win","omitted":0},"unused":"ok"}');
		report('{"id":false,"head":{"id":3,"label":"a","omitted":false},"unused":"ok"}');
		report('{"head":{"id":3,"label":"a","omitted":7},"unused":"ok"}');
		report('{"head":{"label":"next","omitted":5,"id":4},"unused":"x","id":false}');
	`, ['8 win','9 10','bad decoder','bad scalar','bad decoder','bad scalar','4 next','5 6'], () => {});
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

test('projected arrays and tuples validate each item and retain count, order and aliases', async t => {
	await compareTyped(t, `
		interface Row { id:f64; label:string; active:boolean }
		interface Group { rows:Row[]; pair:[Row,Row]; tag:string }
		function report(text:string) {
			try {
				const p=JSON.parse<Group>(text), rows=p.rows, pair=p.pair;
				const last=pair[1];
				console.log(rows.length, rows.length ? rows[0].id : 0, last.label);
			} catch (e) { console.log("invalid"); }
		}
		const a='{"id":11,"label":"first","active":false}';
		const b='{"label":"second","id":12,"active":true}';
		const bad='{"label":"bad","id":13,"active":7}';
		const end=',"pair":['+a+','+b+'],"tag":"ok"}';
		report('{"rows":[]'+end);
		report('{"rows":['+b+','+a+']'+end);
		report('{"rows":['+a+','+bad+']'+end);
		report('{"rows":[],"pair":['+bad+','+b+'],"tag":"ok"}');
		report('{"rows":[],"pair":['+a+'],"tag":"ok"}');
		report('{"rows":[],"pair":['+a+','+b+','+a+'],"tag":"ok"}');
	`, ['0 0 second','2 12 second','invalid','invalid','invalid','invalid'], () => {});
});

test('a projected empty array still traps at its first required index', async t => {
	await compareTyped(t, `
		interface Packet { items:{id:f64; note:string}[]; marker:boolean }
		function first(text:string) {
			const p=JSON.parse<Packet>(text), rows=p.items;
			console.log(rows.length);
			const row=rows[0];
			console.log(row.id);
		}
		first('{"items":[],"marker":true}');
	`, ['0'], () => {}, 'panic: index 0.0 outside sequence of length 0');
});

test('changing payloads never reuse stale subset keys, values or getter results', async t => {
	await compareTyped(t, `
		interface Reading {
			id:f64; note?:string; voltage:f64; zone:string; enabled:boolean;
			humidity:f64; quality?:f64; label:string; seq:f64; word:u64;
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
		interface Packet { event: { reading: f64 }; tag: string }
		function extract(text: string) { return JSON.parse<Packet>(text).event.reading; }
		const inputs = ['{"event":{"reading":5},"tag":"a"}', '{"event":{"reading":7},"tag":false}',
			'{"tag":"b","event":{"reading":9}}', '{"event":{"reading":3}}'];
		let i = 0, sum: f64 = 0;
		while (i < 4) {
			try {
				sum += extract(inputs[i++]);
				console.log(sum);
			} catch (e) { console.log("bad", i, sum); }
		}
	`, ['5', 'bad 2 5', '14', 'bad 4 14'], ir => {
		// The native sum precedes the log. Its numeric suffix now joins
		// the string directly, so the log no longer needs a TEXT call.
		const parse = ir.indexOf('call i32 @uvm_aot_json_parse_typed_scalar(');
		const log = ir.indexOf('call i32 @uvm_aot_log(', parse);
		assert.ok(parse >= 0 && log > parse);
		const update = ir.slice(parse, log);
		assert.match(update, / = fadd double /);
		assert.doesNotMatch(update, /call i32 @uvm_aot_(?:text|try_get_number)\(/);
		assert.equal(update.match(/call i32 @uvm_aot_add\(/g)?.length, 1);
		assert.ok(update.indexOf(' = fadd double ') < update.indexOf('call i32 @uvm_aot_add('));
	});
});
test('typed projections pass exact words and boolean conditions directly to their consumers', async t => {
	await compareTyped(t, `
		interface Packet { word:u64; ready:boolean }
		function show(text:string) {
			if (JSON.parse<Packet>(text).ready)
				console.log(JSON.parse<Packet>(text).word + u64(2));
		}
		show('{"word":9007199254740993,"ready":true}');
		show('{"ready":false,"word":3}');
		try { show('{"ready":false,"word":-1}'); }
		catch (e) { console.log('bad word'); }
	`, ['9007199254740995', 'bad word'], ir => {
		assert.equal(ir.match(/call i32 @uvm_aot_json_parse_typed_scalar\(/g)?.length, 2);
	});
});

test('ordered JSON readers check discarded scalar fields and trailing input', async t => {
	await compareTyped(t, `
		interface Row { x:u64; y:f32; z:boolean }
		interface Packet { text:string; level:u8; ready:boolean }
		function read(s:string, p:string) {
			try {
				const r=JSON.parse<Row>(s);
				const data=JSON.parse<Packet>(p);
				console.log(JSON.stringify(r), JSON.stringify(data));
			} catch (e) { console.log('rejected'); }
			try { console.log(JSON.parse<Packet>(p).ready); }
			catch (e) { console.log('invalid'); }
		}
		const row='{"x":9007199254740993,"y":0.125,"z":true}';
		const packet='{"text":"valid","level":1,"ready":false}';
		read(row,packet);
		read(row+'!',packet);
		read(row,'{"text":"ok","level":256,"ready":true}');
		read(row,'{"text":"ok","level":1,"ready":true,"level":2}');
	`, ['{"x":9007199254740993,"y":0.125,"z":true} {"text":"valid","level":1,"ready":false}',
		'false', 'rejected', 'false', 'rejected', 'invalid', 'rejected', 'invalid'], () => {});
});

test('literal dictionary reads retain validation, escaped-key duplicates and both discriminator orders', async t => {
	await compareTyped(t, `
		type Sample={kind:"a"; id:u64; x:u8}|{kind:"b"; id:u64; y:boolean};
		interface Packet { sample:Sample; rows:Record<string,u8>; unused:string }
		function read(s:string) {
			try {
				const p=JSON.parse<Packet>(s);
				const rows=p.rows;
				console.log(p.sample.id, rows.show);
			} catch (e) { console.log('rejected'); }
		}
		function show(s:string) {
			try {
				const p=JSON.parse<Sample>(s);
				console.log(p.id);
			} catch (e) { console.log('rejected'); }
		}
		const a='{"kind":"a","id":9007199254740993,"x":255}';
		const b='{"id":0,"y":true,"kind":"b"}';
		const bad='{"kind":"a","id":5,"x":256}';
		const end=',"unused":"tail"}';
		show(a); show(b); show(bad);
		read('{"sample":'+a+',"rows":{"skip":7,"show":2}'+end);
		read('{"sample":'+b+',"rows":{"show":3,"skip":9}'+end);
		read('{"sample":'+b+',"rows":{"show":1,"skip":256}'+end);
		read('{"sample":'+a+',"rows":{"skip":1,"s\\\\u006bip":2,"show":7}'+end);
		read('{"sample":'+bad+',"rows":{"show":7}'+end);
	`, ['9007199254740993', '0', 'rejected', '9007199254740993 2', '0 3',
		'rejected', 'rejected', 'rejected'], () => {});
});

test('generated JSON validates discarded literal choices before publishing a projected row', async t => {
	await compareTyped(t, `
		interface Packet { a:(u8 | true | 'ok')[]; i:u8; n:{ t:true }; s:string }
		interface Header { x:0; y:true }
		function read(s:string) {
			try {
				const row = JSON.parse<Packet>(s);
				console.log(row.i, row.s);
			} catch (e) { console.log('rejected'); }
		}
		function header(s:string) {
			try { console.log(JSON.stringify(JSON.parse<Header>(s))); }
			catch (e) { console.log('invalid'); }
		}
		const tail = '],"i":2,"n":{"t":true},"s":"ready"}';
		read('{"a":[0,255,true,"ok","o\\\\u006b"'+tail);
		read('{"a":[false'+tail);
		read('{"a":[256'+tail);
		read('{"a":["bad"'+tail);
		read('{"s":"reordered","i":7,"a":[],"n":{"t":true}}');
		header('{"x":0,"y":true}');
		header('{"x":1,"y":true}');
		header('{"x":0,"y":false}');
	`, ['2 ready', 'rejected', 'rejected', 'rejected', '7 reordered',
		'{"x":0,"y":true}', 'invalid', 'invalid'], () => {});
});
