// SilicTS freestanding GPIO, ADC1 and timer lowering. MIT licensed.
import { OP } from '../../compiler/opcodes.mjs';

const unsupported = reason => { throw new Error('Teensy 4.1 native backend cannot lower ' + reason); };

// Lower only proven straight-line operations and statically reachable branches.
// A cell shared across callbacks becomes a C++ static. Closures and register
// values exist only while building, so the generated application owns no VM.
export function lowerTeensy({ freestanding, startup, application, assets, nativeImports }) {
	if (!freestanding || !Number.isInteger(startup)) unsupported('missing startup');
	const adcImports = ['uvm.peripheral.handle', 'uvm.adc.read'];
	if (application.display || application.touch || application.audio || assets?.length ||
		nativeImports?.some(binding => binding.version !== 1 || !adcImports.includes(binding.name)) ||
		['buses', 'drives', 'uarts', 'interrupts'].some(k => application[k]?.length)) unsupported('requested hardware or native imports');
	const declarations = [], setup = [], loop = [], timers = [];
	const { functions, constants } = freestanding;
	const inputs = application.peripherals ?? [];
	for (const [id, input] of inputs.entries()) {
		if (input.id !== id || input.kind !== 'adc' || input.resolution !== 12 || input.attenuation !== 3 ||
			!Number.isInteger(input.pin) || !((input.pin >= 14 && input.pin <= 25) || input.pin === 40 || input.pin === 41))
			unsupported('ADC1 configuration');
	}
	if (inputs.length) setup.push('analogReadResolution(12);');
	const gpio = id => application.gpios[id] ?? unsupported('unknown GPIO');
	for (const { pin, direction, initial, pull } of application.gpios) {
		if (!Number.isInteger(pin) || pin < 0 || pin > 41 || pull !== 'none') unsupported('GPIO configuration');
		if (direction === 'output') {
			setup.push('digitalWriteFast(' + pin + ', ' + (initial ? 'HIGH' : 'LOW') + ');', 'pinMode(' + pin + ', OUTPUT);');
		} else if (direction === 'input') setup.push('pinMode(' + pin + ', INPUT);');
		else unsupported('GPIO direction');
	}

	let next = 0;
	const boolean = value => value?.kind === 'bool' ? value.expr : unsupported('non-boolean GPIO value');
	function literal(constant) {
		if (!constant) unsupported('constant type');
		const [kind, value, bits] = constant;
		if (kind === 'bool') return { kind, expr: String(value), known: value };
		if (kind === 'primitive' && value >= 1 && value <= 8 && BigInt(bits) <= 0x7fffffffn)
			return { kind: 'number', value: Number(bits) };
		if (kind === 'utf8') return { kind, parts: [constant.slice(2)], length: value };
		if (['undefined', 'null', 'number'].includes(kind)) return { kind, value };
		unsupported('numeric literal');
	}

	function emit(id, captures, lines, entry) {
		const fn = functions[id];
		if (!fn || captures.length !== fn.captures || fn.arity !== fn.captures) unsupported('dynamic or asynchronous callback');
		const slots = [...captures];
		const get = index => slots[index] ?? unsupported('uninitialized local');
		function sample(expr) {
			const name = 'v' + next++;
			lines.push('const bool ' + name + ' = ' + expr + ';');
			return { kind: 'bool', expr: name };
		}
		function assign(cell, value) {
			if (cell.kind !== 'cell') unsupported('invalid shared binding');
			if (value.kind === 'bool') {
				if (!cell.name) {
					if (!entry || cell.value) unsupported('changing shared binding type');
					cell.name = 'state' + next++;
					declarations.push('static bool ' + cell.name + ';');
				}
				lines.push(cell.name + ' = ' + value.expr + ';');
			} else if (!entry || cell.name || !['null', 'closure'].includes(value.kind)) unsupported('mutable non-boolean capture');
			cell.value = value;
		}
		for (let pc = 0; pc < fn.code.length; pc++) {
			const [op, a, b, c] = fn.code[pc];
			switch (op) {
			case OP.CONST: slots[a] = literal(constants[b]); break;
			case OP.MOVE: slots[a] = get(b); break;
			case OP.CELL: {
				if (!entry) unsupported('nested shared binding');
				const cell = { kind: 'cell' };
				if (b !== 65535) assign(cell, get(b));
				else if (c !== 0) unsupported('implicit captured value');
				slots[a] = cell;
				break;
			}
			case OP.CELL_SET: assign(get(a), get(b)); break;
			case OP.CELL_GET: {
				const cell = get(b);
				if (cell.kind !== 'cell' || !cell.value) unsupported('uninitialized capture');
				slots[a] = cell.name ? sample(cell.name) : cell.value;
				break;
			}
			case OP.CLOSURE:
				if (!entry) unsupported('dynamic closure');
				slots[a] = { kind: 'closure', id: b, captures: Array.from({ length: c >>> 16 }, (_, i) => get((c & 65535) + i)) };
				break;
			case OP.EQ: {
				const x = get(b), y = get(c);
				if (x.kind !== 'null' && y.kind !== 'null') unsupported('dynamic comparison');
				const same = x.kind === y.kind;
				slots[a] = { kind: 'bool', known: same, expr: String(same) };
				break;
			}
			case OP.JUMP_FALSE:
				if (get(a).known === undefined || c <= pc) unsupported('dynamic control flow');
				if (!get(a).known) pc = c - 1;
				break;
			case OP.ADD: {
				const x = get(b), y = get(c);
				if (x.kind !== 'utf8' || y.kind !== 'utf8' || x.length + y.length > 65536 || x.parts.length + y.parts.length > 65536)
					unsupported('non-text addition or oversized string');
				slots[a] = { kind: 'utf8', parts: x.parts.concat(y.parts), length: x.length + y.length };
				break;
			}
			case OP.NOT: slots[a] = sample('!' + boolean(get(b))); break;
			case OP.GPIO_WRITE:
				if (gpio(b).direction !== 'output') unsupported('write to an input');
				lines.push('digitalWriteFast(' + gpio(b).pin + ', ' + boolean(get(a)) + ');');
				break;
			case OP.GPIO_READ:
				slots[a] = sample('digitalReadFast(' + gpio(b).pin + ') != 0');
				break;
			case OP.NATIVE_CALL: {
				const binding = nativeImports?.[b];
				if (!binding || c >>> 16 !== 1) unsupported('native call signature');
				const arg = get(c & 65535);
				if (binding.name === 'uvm.peripheral.handle') {
					if (arg.kind !== 'number' || !Number.isInteger(arg.value) || !inputs[arg.value]) unsupported('ADC1 handle');
					slots[a] = { kind: 'adc', pin: inputs[arg.value].pin };
				} else {
					if (arg.kind !== 'adc') unsupported('ADC1 read without handle');
					// Read once at the TS call site, even if the result is logged more than once.
					const expr = 'sample' + next++;
					lines.push('const uint16_t ' + expr + ' = analogRead(' + arg.pin + ');');
					slots[a] = { kind: 'sample', expr };
				}
				break;
			}
			case OP.TEXT: {
				const v = get(b);
				if (v.kind !== 'sample') unsupported('dynamic text conversion');
				slots[a] = { kind: 'utf8', parts: [v.expr], length: 4 };
				break;
			}
			case OP.SET_TIMER: {
				const callback = get(b), delay = get(c & 65535), kind = c >>> 16;
				if (!entry || callback.kind !== 'closure' || delay.kind !== 'number' || !Number.isInteger(delay.value) ||
					delay.value < 1 || delay.value > 0x7fffffff || kind > 1) unsupported('dynamic timer');
				const name = 'deadline' + timers.length;
				declarations.push('static uint32_t ' + name + ';');
				lines.push(name + ' = millis() + ' + delay.value + 'u;');
				timers.push({ callback, name, repeat: kind === 1, delay: delay.value });
				slots[a] = { kind: 'timer' };
				break;
			}
			case OP.LOG: case OP.LOG_ERROR: {
				const value = get(a);
				if (value.kind !== 'utf8' && value.kind !== 'sample') unsupported('non-text log');
				// Keep literals in flash. Only decimal conversion runs on the MCU.
				let bytes = [...Buffer.from(op === OP.LOG ? 'console.log: ' : 'console.error: ')];
				const flush = () => {
					if (!bytes.length) return;
					const name = 'message' + next++;
					lines.push('static const uint8_t ' + name + '[] = {' + bytes.join(',') + '};',
						'Serial.write(' + name + ', sizeof(' + name + '));');
					bytes = [];
				};
				for (const part of value.parts ?? [value.expr]) {
					if (Array.isArray(part)) {
						for (const byte of part) bytes.push(byte);
					} else {
						flush();
						lines.push('Serial.print(' + part + ');');
					}
				}
				bytes.push(10);
				flush();
				break;
			}
			case OP.RETURN:
				if (get(a).kind !== 'undefined') unsupported('callback return value');
				return;
			default: unsupported('operation ' + op + ' at function ' + id + ', pc ' + pc);
			}
		}
		unsupported('missing return');
	}

	emit(startup, [], setup, true);
	for (const { callback, name, repeat, delay } of timers) {
		const enabled = name + 'Active';
		if (!repeat) declarations.push('static bool ' + enabled + ' = true;');
		loop.push('if (' + (repeat ? '' : enabled + ' && ') + 'int32_t(millis() - ' + name + ') >= 0) {');
		loop.push(repeat ? name + ' = millis() + ' + delay + 'u;' : enabled + ' = false;');
		emit(callback.id, callback.captures, loop, false);
		loop.push('}');
	}
	return [...declarations, 'void setup() {', ...setup, '}', 'void loop() {', ...loop, '}'].join('\n') + '\n';
}
