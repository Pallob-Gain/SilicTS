// SilicTS UVM38 panic/Option parity probe. Project license not selected.
import { Button, View, render } from '@silicts/ui';
import { createDisplay } from '@silicts/display';

function requireValue(value: number | null | undefined) {
	return value!;
}

function read(values: number[], index: number) {
	return values[index];
}

function write(values: number[], index: number) {
	values[index] = 17;
}

function lookup(entries: Record<string, number>, key: string) {
	return entries[key];
}

function checks() {
	const list = [2, 3];
	write(list, list.length);
	console.log('append', list.length, list[2]);
	list[0] += 2;
	list[1]++;
	list.length = list.length - 1;
	console.log('truncate', list.length, list[0], list[1]);
	const options: Record<string, number | undefined> = { a: 0 };
	console.log('option', list.at(2), list.at(-1), 'ábc'.at(-2), options['z'], lookup({ a: 0 }, 'a'));
	console.log('present', requireValue(0), false!, ''!, 'ábc'[0]);
}

function App() {
	return <View>
		<Button onClick={() => {
			try { console.log(requireValue(null)); }
			catch (error) { console.log('caught'); }
			finally { console.log('finally'); }
		}}>Null</Button>
		<Button onClick={() => console.log(requireValue(undefined))}>Undefined</Button>
		<Button onClick={() => console.log(read([2, 3], 2))}>Read</Button>
		<Button onClick={() => write([2, 3], 4)}>Write</Button>
		<Button onClick={() => console.log(lookup({ a: 7 }, 'absent'))}>Key</Button>
		<Button onClick={() => {
			// A repeated expression may return a different receiver the second time.
			let count = 0;
			const first = [1];
			const second = [1, 2];
			const pick = () => ++count === 1 ? first : second;
			pick().length = pick().length;
		}}>Grow</Button>
	</View>;
}

checks();
render(App, { display: createDisplay() });
