// SilicTS selective JSON conformance. Project license not selected.
import test from 'node:test';
import { compareTyped } from './typed-executors.mjs';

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
