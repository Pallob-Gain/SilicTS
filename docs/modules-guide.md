# Executable SDK and application modules

The SDK uses source modules and registered bindings. The compiler resolves TypeScript imports and emits reachable helper bodies as bytecode. GPIO, SPI, I2C, UART, and display constructors have SDK-owned build definitions; UART methods and callback signatures are registered by their module. The simulator executes bytecode in Rust; it never evaluates application TypeScript or JavaScript.

Run the demonstration:

```sh
npm run build:modules
node tools/silicts.mjs run out/modules.uvm
```

Or use `npm run sim:modules`. The [example](../examples/modules/src/main.tsx) calls [local helpers](../examples/modules/src/logic.ts) and the SDK's `toggle` function. Click **Toggle LED** to update GPIO7, the displayed state, and the simulator console. The simulator GPIO panel shows the same output level.

## Ordinary functions

```ts
// logic.ts
export function twice(value: number): number {
	return value * 2;
}
```

```ts
// main.ts
import { twice } from './logic';
console.log(twice(21));
```

Source functions use the same compilation path in application and SDK modules. Named/default imports and exports, statically resolved namespace members, source re-exports, and type-only declarations are supported. `export default count` exports the value that `count` has at that moment, as in JavaScript. `export { count as default }` exports the variable, so an import sees later changes. Imported modules initialize once in dependency order. Only reachable function bodies are linked, and classes and class members no execution can reach are omitted (see [unused classes and members](classes-guide.md#unused-classes-and-members)). Local variables and parameters resolve by TypeScript symbol identity, so a caller's similarly named variable cannot change a helper's meaning.

Functions may accept and return supported scalars, objects/arrays, class instances, callables, Promise values, restricted Error values, supported opaque native handles, SerialBuffers, and managed binary views. Binary views retain shared backing storage; see the [buffer guide](buffer-guide.md). Helpers can call other helpers, including recursion, with at most 32 active frames including generated helpers and the entry/callback/binding root, 32 argument/capture slots including any receiver, and 256 registers per function after register allocation. Calls share instruction and live-value budgets.

The compiler gives every value its own virtual register, then assigns registers once a function is complete, as a native compiler does: a value occupies a register only while it is live, and values whose lifetimes do not overlap share one. Only values the LLVM AOT compiler always keeps dynamic share registers (strings, objects, arrays, most call results, state reads); numbers, booleans and native integers keep a register of their own, so sharing never changes native code. A function that would exceed 256 registers that way joins values of one kind too, as few as needed: straight-line code first, then the last loops. Joined values lose their range facts, so their native code can keep more checks. If that is not enough, the compiler keeps some local records on the heap instead of in registers and calls private helpers through closures. As a last choice, it runs the constructors of the classes with the most fields and stores their fields as ordinary properties. Only a function with too many values alive at once must be split into helper functions. `SILICTS_REGISTER_REPORT=1` prints each function's virtual and allocated register counts during a build, and `SILICTS_REGISTER_ALLOCATION=0` disables allocation for comparison. Explicit exceptions propagate through calls, preserving catch/finally behavior; fatal VM limits remain uncatchable.

Default/optional/rest parameters, supported destructuring patterns, generic signatures, and overloads with implementations compile through the ordinary call path. Runtime objects/arrays and classes use [UVM13](spec/package-v13.md). See [writing source libraries](libraries-guide.md) and [classes/decorators](classes-guide.md) for exact scope. Async functions and closures use the shared scheduler; see the [async guide](async-guide.md). Generators, cyclic imports, CommonJS, dynamic imports, object rest binding, and complete npm/Node/browser compatibility remain unsupported. Static SDK namespaces still resolve trusted definitions at build time; ordinary application objects are separate runtime values.

Pure helpers may appear in text, visibility, and Progress bindings. State reads inside a helper remain reactive. Hardware reads/writes, logging, state writes, Error construction, and exception handling/throws are forbidden there even through nested helper calls. Local computation and local variable updates are allowed.

## Static component composition

An application built from a `main.ts` entry can import named TSX components and compose them with JSX. Components expand to the existing retained widget tree during compilation, with no additional runtime objects, wrapper widgets, or package-format change.

```tsx
// counter-panel.tsx
import { View, Text, Button } from '@silicts/ui';
import type { State } from '@silicts/ui';

interface Props { count: State<number>; title: string }

export function CounterPanel(props: Props) {
	return (
		<View>
			<Text>{props.title}: {props.count.value}</Text>
			<Button onClick={() => props.count.value++}>Increase</Button>
		</View>
	);
}
```

```tsx
// app.tsx
import { View, state } from '@silicts/ui';
import { CounterPanel } from './counter-panel';

export function App() {
	const count = state(0);
	return <View><CounterPanel count={count} title="Counter" /></View>;
}
```

Use either no parameters or one named props parameter. Pass state handles by reference or static scalar props; a component accesses them as `props.count.value` or `props.title`. Component-local `const count = state(0)` creates separate state for each instance. Props/state context is retained for compiled bindings and callbacks, including delayed callbacks from repeated instances.

Component bodies contain state declarations followed by a single static JSX return. Dynamic widget creation, recursive components, async rendering functions, spread attributes, component children/slots, destructured props, and arbitrary object/function props remain unsupported. Event handlers can use the separately supported runtime language features, including async/await. Component expansion is bounded by the existing state/widget limits and a maximum nesting depth of 32. Shared state and view-specific layouts in the [Smart Hub](smart-hub-guide.md#source-organization) demonstrate this organization.

### State groups

`stateTuple` and `stateObject` declare a fixed group of independent scalar states, at module level or in a component. Each element is an ordinary state; the group exists only during compilation.

```tsx
import { stateTuple, stateObject } from '@silicts/ui';

const SLOTS: usize = 6;
const names = stateTuple(['first', 'second']);       // literal elements
const slots = stateTuple(SLOTS, '');                  // SLOTS states, all starting at ''
const rows = stateTuple(new Array(SLOTS).fill(''));   // the same, written as an array
const meta = stateObject({ title: 'Song', count: 0 });

function updateSlots(): void {
	for (let i: usize = 0; i < slots.length; i++) slots[i].value = labelFor(i);
}
```

A group holds 1 to 64 elements. `stateTuple(length, initial)` and `stateTuple(new Array(length).fill(initial))` take a length that is known at compile time, such as a module-level `const`, and a scalar literal. `group.length` is a compile-time constant.

TypeScript gives `stateTuple(length, initial)` a tuple type only when the length has a literal type: `const SLOTS = 6` does, while `const SLOTS: usize = 6` gives `State<string>[]`, so props that receive it should use the array type. TypeScript types `new Array(n)` as `any[]`, so the `fill` form gives `State<any>[]`; the compiler still enforces the initial literal's type, and `new Array<string>(n).fill('')` keeps the element type. Pass a group to a component as a prop and render it with `group.map(...)`.

The cost of `group[index]` depends on when the index is known:

| Index | Example | Cost |
| --- | --- | --- |
| Known at build time | `slots[0]`, `slots[SLOTS - 1]`, `slots[slots.length - 1]`, a scalar prop, the `map` index | The same as a named state: one direct load or store. An index outside the group is a compile error. |
| Known only at runtime | `slots[i]` in a loop, `slots[selected.value]` | The index is compared with each position in turn, so up to one comparison per element. |

Ordinary code (callbacks, helpers and async functions) throws an `Error` for a runtime index that is not an integer within the group. A reactive JSX binding can also use a runtime index, such as `<Text>{slots[selected.value].value}</Text>`; it updates when the index or the element it read changes, not when other elements change. A binding cannot throw, so there an index outside the group reads `undefined`. A component prop must receive a state the build can resolve: pass `slots[2]`, the map item, or the whole group with an index. A group cannot be read as a value, and a state cannot be added at runtime.

## GPIO source module

```ts
import { gpio, toggle, read } from '@silicts/hardware';
import { target } from '@silicts/target';

const led = gpio.output({ pin: target.pins.STATUS_LED, initial: false });
toggle(led);
console.log(read(led));
```

`gpio.input` and `gpio.output` still declare resources at entry top level. Their option schemas and defaults live in the SDK's trusted build descriptor. Input pull defaults to `none`; output initial level defaults to `false`. The hardware catalog validates pin capabilities and resource conflicts against the selected target.

An existing GPIO handle can change its live configuration using `setMode(mode)` and report it using `getMode()`. Both input and output declarations support these operations; writes require a current output mode. The executable `gpio.setMode(pin, mode)` and `gpio.getMode(pin)` helpers use the same trusted native bindings, with no API-specific compiler branch. Mode changes preserve ownership and the output latch, and remove that pin's interrupt. See [GPIO modes](gpios-guide.md#changing-a-pins-mode).

`read`, `write`, and `toggle` are real TypeScript functions, also available as `gpio.read`, `gpio.write`, and `gpio.toggle`. For example, [toggle's implementation](../sdk/hardware/src/gpio.ts) is:

```ts
export function toggle(pin: GpioInput): void {
	pin.write(!pin.read());
}
```

The compiler compiles this body using ordinary calls and operators. Registered `read`/`write` declarations connect to the Rust bridge. Adding another helper using these operations requires only SDK source and exports, with no GPIO-specific compiler branch.

## Static resources belong to their modules

SPI, I2C, UART, and display setup follows the same registration path as GPIO. A module contributes its TypeScript entry, constructor declaration, resource metadata, and configuration function. For example, [SPI's binding definition](../sdk/hardware/spi/bindings.mjs) registers a resource with this shape:

```js
{
	source: native,
	export: 'open',
	collection: 'buses',
	handleKind: 'bus',
	handle: { kind: 'spi' },
	configure: configureSpi,
}
```

The matching [source module](../sdk/hardware/spi/index.ts) exports the `spi.open` API through a static namespace. The compiler resolves the exact exported declaration, evaluates its options as inert data, invokes the trusted configuration function, and attaches the resulting resource record. It does not switch on `spi`, parse SPI port names, or enumerate SPI options.

Each module owns its option checks and defaults. I2C defaults to 400 kHz; UART defaults to 115200 baud, eight data bits, no parity, and one stop bit. SPI display connections default to 20 MHz and mode 0. The hardware catalog still checks the selected target's capabilities, pin conflicts, controller availability, and driver constraints.

The display module resolves `connection.bus` through the build context's `resource(value, expectedKind)` operation. Only handles issued by the resource registry resolve; a matching-looking object cannot stand in for an opened bus. The context returns immutable handle metadata. The display descriptor also declares that only one display may be created.

UART's module registers `read`, `write`, `onReadable`, and `onData` by their exact interface members. Its method descriptors define accepted argument types and existing VM operations. Callback descriptors define parameter types, event-data setup, mutual exclusion, and package-table attachment. The compiler checks common callback language rules and lowers these descriptors generically. `onData(buffer => ...)` retains its current execution, buffer lifetime, and resource cleanup behavior.

These are two different execution stages. Ordinary source helper bodies compile into bytecode or LLVM native code. Trusted SDK `.mjs` build definitions run during compilation on static configuration data. Hardware constructors still belong at entry top level; they are not ordinary runtime factories. Imported application modules may perform supported ordinary initialization. Existing GPIO, UART, SPI, and I2C handles can pass through runtime helpers; hardware callback registration and display configuration remain static. See the [bus-library guide](bus-libraries-guide.md) for transfers and driver examples.

To extend an existing module:

1. Add reusable runtime logic as a normal named TypeScript function and export it. Existing operations need no new binding entry.
2. Change resource options in the module's typed constructor declaration and configuration function. Keep target capability validation in the hardware catalog.
3. Register a new constructor or static operation in that module's binding definitions, using a supported resource collection and native instruction signature. The catalog aggregates those entries; `compiler/index.mjs` needs no API-name branch.

A new resource kind, instruction, or physical operation also needs its package/runtime/platform implementation. Registering a descriptor alone does not implement a backend. Public `openSpi`, `openI2c`, and `openUart` exports are aliases of the same constructor declarations used by `spi.open`, `i2c.open`, and `uart.open`; they can be re-exported or placed in a named static function namespace.

The current static native instruction layouts support a value-returning operation with no arguments, or a void operation with one argument. Invalid descriptor signatures are rejected before lowering, so adding parameters cannot silently discard argument evaluation. Ordinary source functions and UVM9 native calls use their separately documented call conventions.

## Responsibilities

| Location | Responsibility |
| --- | --- |
| `compiler/modules.mjs`, `compiler/index.mjs` | Source resolution, language checks, function linking, bytecode lowering, effect analysis |
| `compiler/library.mjs`, `compiler/classes.mjs`, `compiler/async.mjs` | Ordinary values, classes/decorators, call receivers, closures, and asynchronous language lowering |
| `compiler/bindings.mjs` | Exact declaration/member resolution, resource identity, and generic binding/collection registration |
| `sdk/hardware/index.ts`, `sdk/hardware/src/gpio.ts` | Public module exports and executable GPIO helpers |
| `sdk/hardware/types.ts`, `sdk/hardware/native.d.ts` | Typed opaque interfaces and native/resource declarations |
| `sdk/catalog.mjs`, `sdk/hardware/bindings.mjs` | Aggregate registered module contributions |
| `sdk/hardware/{spi,i2c,uart}/` | Typed source entries, native constructor declarations, static setup, and UART operation/callback descriptors |
| `sdk/display/` | Typed display source entry, constructor declaration, connection setup, and singleton rule |
| `sdk/hardware/gpio.bindings.mjs` | GPIO native and resource declaration identities |
| `sdk/hardware/resources.mjs` | Trusted static GPIO option validation and defaults |
| `hardware/catalog.mjs` | Target capabilities and resource conflicts |
| `runtime/src/native.rs` | Versioned native registry and GPIO access |
| `runtime/src/lib.rs` | Package verification, bounded calls, exceptions, and reactive execution |

TypeScript checks argument shapes. The compiler recognizes native declarations by trusted source and symbol identity, rather than treating every method with the same spelling as a hardware operation. Build descriptors receive statically evaluated configuration; they do not execute application source.

Resource options and native method/callback dispatch belong to SDK definitions. The TSX renderer, reactive state, console, Error, and binary-memory language operations retain dedicated lowering. `compiler/buffers.mjs` owns the buffer built-ins; their runtime semantics are shared by interpreter and AOT. Mutable object/array operations, indirect calls, and buffer operations are rejected in reactive bindings, including through helper calls. New native operations still require matching declarations, registry metadata, Rust implementation, and validation tests. Dynamic hardware factories and dynamic widget trees remain later work.

Ordinary fixed calls originally selected [UVM9](spec/package-v9.md); new values, receiver/rest calls, classes, and Promise reactions select [UVM13](spec/package-v13.md). Every build now writes [UVM40](spec/package-v40.md), and hosts accept only that format. Moving static resource definitions into SDK modules alone does not change the wire format. See the [source-module decision](decisions/0009-sdk-modules-and-native-bindings.md) and [resource-binding decision](decisions/0010-sdk-resource-definitions.md) for the migration rationale.
