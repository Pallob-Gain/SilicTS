// SilicTS NG3 and NG5 message dispatch. Project license not selected.
import { timer } from '@silicts/system';

interface Message { type: string }

// The two halves contain the same types in different orders. Short and long
// decoded keys exercise the inline and heap representations on the device.
const inputs = [
	'{"type":"text"}', '{"type":"status"}', '{"type":"image"}', '{"type":"resource"}',
	'{"type":"audio"}', '{"type":"update"}', '{"type":"progress"}', '{"type":"error"}',
	'{"type":"image"}', '{"type":"text"}', '{"type":"error"}', '{"type":"resource"}',
	'{"type":"progress"}', '{"type":"status"}', '{"type":"update"}', '{"type":"audio"}',
];
let round = 0;

function report(name: string, elapsed: i64, sum: int): void {
	if (sum !== 31968) throw new Error('Unexpected dispatch result');
	console.log('BENCH ' + round + ' ' + name + ' ' + Math.round(f64(elapsed) * 1000 / 768) / f64(1000));
	console.log('CHECK ' + round + ' ' + name + ' ' + sum);
}

function byComparison(messages: Message[]): void {
	let index = round % 16;
	let sum: int = 0;
	const start = timer.getMicroseconds();
	for (let i = 0; i < 768; i++) {
		const type = messages[index].type;
		let id = 0;
		if (type === 'text') id = 1;
		else if (type === 'status') id = 2;
		else if (type === 'image') id = 3;
		else if (type === 'resource') id = 4;
		else if (type === 'audio') id = 5;
		else if (type === 'update') id = 6;
		else if (type === 'progress') id = 7;
		else if (type === 'error') id = 8;
		sum += id * (index + 1);
		if (++index === 16) index = 0;
	}
	report('message-dispatch-if', timer.getMicroseconds() - start, sum);
}

function bySwitch(messages: Message[]): void {
	let index = round % 16;
	let sum: int = 0;
	const start = timer.getMicroseconds();
	for (let i = 0; i < 768; i++) {
		const type = messages[index].type;
		let id = 0;
		switch (type) {
			case 'text': id = 1; break;
			case 'status': id = 2; break;
			case 'image': id = 3; break;
			case 'resource': id = 4; break;
			case 'audio': id = 5; break;
			case 'update': id = 6; break;
			case 'progress': id = 7; break;
			case 'error': id = 8; break;
		}
		sum += id * (index + 1);
		if (++index === 16) index = 0;
	}
	report('message-dispatch-switch', timer.getMicroseconds() - start, sum);
}

function runRound(): void {
	round++;
	const messages: Message[] = [];
	for (let i = 0; i < inputs.length; i++) messages.push(JSON.parse<Message>(inputs[i]));
	byComparison(messages);
	bySwitch(messages);
	console.log('ROUNDEND ' + round);
	if (round < 27) setTimeout(runRound, 60);
}

runRound();
