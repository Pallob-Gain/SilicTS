# Numeric types in SilicTS

Use the global numeric types directly in TypeScript and TSX. No import is needed. The default compiler, simulator and firmware builder use [UVM40](spec/package-v40.md). Rebuild earlier packages and their native artifacts from source.

## Choosing a type

| Type | Purpose |
| --- | --- |
| `int`, `uint` | Aliases for `i32` and `u32`. Use `int` for ordinary loop counters. |
| `u8`, `u16`, `u32`, `u64` | Unsigned integers of the stated width. |
| `i8`, `i16`, `i32`, `i64` | Signed integers of the stated width. |
| `usize`, `isize` | Target pointer width. The ESP32-S3 uses 32 bits. |
| `f32`, `f64` | IEEE binary32 and binary64 floating point. |
| `bigint` | Separate [bounded BigInt](bigint-guide.md) arithmetic. |

The TypeScript annotation `number` is rejected. Use `f64` when migrating code that needs binary64 behavior. Plain JavaScript uses its own numeric rules.

```ts
const sampleRate: uint = 16000;
let received: u64 = 0;
let peak = 0.0;                 // f32
let ticks: u8 = 255;
ticks++;                        // 0 after the store
const half = 1.0 / 2;           // 0.5
const phase: f64 = Math.sin(0.5);
```

## Inferring ordinary numbers

An integer decimal literal normally defaults to `int` and can widen to `i64`. Binary, octal and hexadecimal literals can also infer unsigned types. A decimal point or exponent selects floating point. A floating expression normally uses `f32`. An explicit `f64` operand or destination can select double precision for a supported Math call. Converting an already rounded `f32` result to `f64` cannot restore lost bits.

A new list, tuple, record, Map or Set without a written type stores the width that each of its values already has. For `const rows = [{ id, ratio: id / 2.0 }]` with an `int` `id`, each row holds an `int` and an `f32`. Every element of a list shares one type, chosen by the arithmetic rules. The entries of a Map, Set, list of tuples or generator keep their declared widths in every loop, pattern, callback and copy, including `for ([key, value] of table)` and `for await`. A written destination has priority: `const pair: [int, f64] = make(1, 0.1)` creates the tuple with an `f64` slot when `make` is generic. It also gives the types of the lists, records, Maps and Sets inside a new Map or Set, as in `const groups: Map<string, Set<f64>> = new Map([['a', new Set([1, 3])]])`. The same rules cover a nested literal without a name, such as `for (const [x, y] of [[id, 0.5], [3, 4]])`, and the new records that a generic function receives. A tuple written `as const` has one type for each slot.

A list that starts as `[]` without a written type takes the type of all values that `push`, `unshift` and `splice` add to it. A function that returns such a list, or a list from `map` and `filter`, delivers this type to its callers, also through several functions and as an async function. A first store by position, as in `list[0] = 9`, does not declare a type. Write `const list: int[] = []` for that.

A generic call keeps the numeric types of its arguments. With `function wrap<T>(value: T) { return { value }; }`, `wrap(id).value` is an `int`, and a pattern such as `const [first] = keep([half, 0.5])` reads each slot like the argument itself. A callback needs no types: in `fold(list, (sum, v) => sum + v, 0)`, `sum` is an `int`. A default counts too, so `new Signal(saved ?? 50)` holds an `int` for an `int | null` named `saved`. A new container is no exception: `new Box(new Set([5]))` holds a `Set<int>` unless its place declares a type, as in `const box: Box<Set<f64>> = new Box(new Set([5]))`. One form needs a declaration. A class, a list or an interface of `T` can receive another tuple later, so the compiler does not take the `f64` slots of a tuple from the first one. Declare the container, as in `const box: Box<[f64, string]> = new Box([half, 'a'])`, before you calculate with such a slot.

A list literal needs no name to follow these rules. `[5, 6].at(-1)`, `[0.5, 1.5].map(x => x / 2)`, `new Set([1, 2])`, a spread, a loop and a generic argument all read the type that the elements share. This is also true behind parentheses, `?:`, `??`, `!` and `?.`. An array pattern reads such a literal by position, so `const [a, b] = [1, 0.5]` gives an `int` and an `f32`. A variable without a written type that adds up `a` has the type of `a`. The same is true of a field that a class declares by its value, as in `const { count } = new Counter()`. A field without a type and a value takes the type that the constructor stores, and it follows the rules of a variable: after `this.v = 1`, a later `v = 2.5` needs a declared type. A private field follows them too: `#total = 0` with a later `this.#total = 2.5` needs `#total: f64 = 0`. The defaults of a parameter pattern declare its slots for every caller: `function area({ w, h } = { w: 3, h: 4 })` takes two `int` values. A default in any other pattern shares the type of its slot. If the pattern reads a new record, both numbers decide: `const { rate = 0.5 } = ready ? { rate: id } : {}` holds an `f32` for an `int` named `id`. If an existing record or list gives the slot a type, the default converts to it, as in `const { rate = 0.5 } = options` with `rate?: int`. This default becomes 0, and the compiler warns. A pattern cannot read a position after a spread, as in `const [a] = [...list, 1]`. Store the new list in a variable first.

The type after `satisfies` names the slots of a new literal. For an `int` `id`, `[id] satisfies f64[]` and `{ size: [id, 1] } satisfies { size: [int, f64] }` convert the values as they are stored, and every later read has the type of the slot. This includes `[5, 6] as const satisfies readonly f64[]`. The value of an assignment such as `(list = [1, 2])` or `(list ??= [1, 2])` has the type of its target in the same way. The compiler cannot give this type to a record that also holds a function. If a value there needs a conversion, it reports the slot: convert the value first or declare the type of the variable.

The slots of a tuple can have different types. Read those slots by position. `t.entries()`, `new Set(t)` and a loop can list the values, but a value that they return has no single type. Arithmetic on it, or a store such as `list.push(value)`, is a source error. Convert it first, as in `f64(value) / 2`. A `new Map(t.entries())` holds the same mixed values, so a written type such as `Map<int, 0.5 | 5>` does not accept it. The `length` of a tuple is an `int`, like every other length.

A value can be a number or something else, for example `int | null` or `string | f32`. Its numeric part keeps its width. A name that can refer to two lists, records, collections or Promises needs one numeric type for both. The same holds for the values in `[a, b]` and `[...a, ...b]`, for the results of a function without a declared type, for a default in a pattern and its slot, and for the functions or classes that one call can run. If they differ, the compiler reports the value or the call that does not match. The members of a union such as `{ kind: 'a'; v: int } | { kind: 'b'; v: f64 }` keep their own types. The other fields of a new record select its member, so `{ kind: 'b' as const, v: 5 }` stores an `f64`. Narrow such a value before you assign to `v` or use `v ?? 0`, and narrow a `Map<string, int> | Map<string, f64>` before you call `set` or `get`: one assignment or call has one numeric type. TypeScript can show one type for two of them, for example `Mode` and `f64` for `Mode[] | f64[]` with `type Mode = 1 | 3`. An index, a loop, a pattern or an `await` that reads such a value is an error too. Test a field such as `kind` first, or use the same number type in both. Code that reads no number accepts the value: a loop that only counts, `const [name] = row`, or the keys of a Map. A new tuple for a union such as `['mode', Mode] | ['gain', f64]` takes the types of the member that its other slots select. A new container is not such a conflict, because its values can still convert: in `ready ? request : Promise.resolve(2)` and `[totals, new Map([['a', 1]])]`, the new container takes the type that `request` or `totals` declares. The other value can also be a part of a declared one, as in `groups.get(key) ?? new Map([['a', 1]])` or a loop over `groups`. Two calls of one generic function, such as `wrap(1)` and `wrap(0.5)`, share the common type of their arguments.

A new function takes its number type from the place that it goes to, if the place writes one. With `const get: (id: int) => f64 = id => id`, `get(3) / 2` is `1.5`. The same holds for a field, a list, a dictionary, an argument, a place that can also be `null`, a place for one of two record types, a result such as `string | f64` and an async function in a place for a `Promise<f64>`. A function that already has a name keeps its own type and does not fit there. Write `id => load(id)` for such a function. A call with a new list, such as `show(...[id, 'x'])`, is the call `show(id, 'x')`. Each value takes the type of its parameter, and no list is made. The same holds for `[id, 'x'] as const` and for `new`.

An `await` delivers the number type that the async function stores, also when the function has no written result type and returns only literals. `async function next(b: boolean) { return b ? 1.5 : undefined; }` delivers an `f32` or `undefined`. Promises of two types that their functions name, such as `Promise<f32>` and `Promise<i32>`, can take the place of each other: each delivers its own number. In all other cases a conversion cannot follow the `await`, so such Promises need the same number type. This covers `?:`, `??`, `||`, `&&` and the results of a function that passes Promises on. If the types differ, write the result type of the functions. Values that are not Promises convert: `await (ready ? load(id) : 5)`, `await load(id).catch(() => 5)`, `await load(id).then(null, () => 5)` and `for await (const x of [load(id), 5])` give the 5 the type that `load` delivers, and an async function that ends with `return await load(id)` converts the awaited value to its own result. A value that this type cannot store is an error, for example 6.5 or an `f64` variable beside a Promise of an `int`. A callback that returns a variable of another type needs a written result: `.catch((): f64 => count)`. The result of `load(id).then(next)` has the type that `next` returns, also in a list, a field, a variable or the result of a function. A written destination does not change it: for a `Promise<f64>`, write `.then((x): f64 => x + 1)`.

An enum member is a constant and takes the type of its destination, like a literal. A variable of the enum type has the first of `i32`, `u32`, `i64` and `u64` that holds every member, or `f32` if a member has a fraction. The enum stays a type of its own: a list, a set or a callback of `Mode` keeps it, and an `int[]` is not a `Mode[]`. A function that takes an `int` also takes a value of an enum stored as `i32`.

A type made of numeric literals stores all its values in the first type that holds them: `0.5 | 5` is an `f32` and `1 | 4000000000` a `u32`. This is the type of a parameter, a result, a field and a list element, also beside `null` or text as in `1 | 5 | 'auto'`. A test such as `level === 5` leaves the value as it is, so its `f32` also goes into `{ level }`, `[level] as const`, `keep(level)` and `levels.filter(x => x === 5)`. A new container of such a value has the same type as without the test. A list, record, Map or Set of `0.5 | 5` can go to a place that only reads an `f32`, for example `readonly f32[]` or `ReadonlySet<f32>`. A place that can store other numbers, such as `f32[]`, accepts it only if the expression itself creates it: `grow([level])` and `grow([...levels])` are valid, and `grow(levels)` is an error. Declare the list as `f32[]` or the parameter as `readonly f32[]`. The same holds for the result of a function: `const rows: f32[] = make()` is valid if every call of `make` creates a new list. A callback parameter without a type takes it from the function type that declares the callback.

A `const` with a written type and a constant value, such as `const STEP: u8 = 5`, is a constant of that type. Its reads and calculations such as `STEP * 2 + 1` need no variable at run time, and a function can stand before it in the source. The value is the one that the program would store: `const SIZE: u8 = 300` holds 44. Only an `f64` that is infinite or not a number keeps its variable.

A variable that starts with a constant takes a type that holds all its writes. A variable that starts with any other expression, such as `let next = a + b`, has the type of that expression, and later writes convert to it. Give an ambiguous binding a type at its declaration. For example, use `let gain: f32 = 0` when subsequent writes include fractions. An integer constant that starts a `reduce` with a fractional result is also ambiguous. Write the seed as `0.0` or give the accumulator a type. When inference cannot choose a single representation, diagnostic 98016 asks for an annotation. A literal compared with a value takes the width of that value. This also holds for both literals of `ready ? 0.1 : 0.2` and for a literal `switch` value, whose cases then need one floating type. If the width is unknown, for example with a run-time index into `[int, f64]`, diagnostic 98018 rejects an equality test that could never hold, such as `pair[i] === 0.1`. Write `f64(pair[i]) === 0.1`. Arithmetic on such a value is rejected at its source position with the request to declare a type or to convert the value.

The compiler can keep an accumulator in integer form when it can prove the element width. A missing item still needs a fallback or a presence check.

```ts
const values = [1, 2, 3];
let total = 0;
for (const value of values) total += value;
total += values.pop() ?? 0;
const counts = new Map<string, int>();
total += counts.get('ready') ?? 0;
```

Here the accumulator stays `int`. An ambiguous mix of integers and fractions needs a declared type.

The compiler rejects these forms:

- `let total = 0.0; for (const row of rows) total += row[0]!` with an `f64[][]`, or a write of an `f64` callback parameter or of an element that `map` made without a declared list type. The type of `total` does not follow from such a write. Declare `let total: f64 = 0`.
- `parts.map(Number)`, `values.map(String)` and `values.filter(Boolean)`. Pass a function, such as `part => Number(part)`.
- `length` or `size` of a value that can be two kinds of container, such as `Uint8Array | Int16Array` or `Map<string, int> | Set<string>`. Test for each kind with `instanceof` first. For two kinds of typed array, `const { length } = bytes` also works.

## Arithmetic and conversions

- Integer division truncates toward zero. `3 / 2` is `1`. Use a floating operand such as `3.0 / 2` for a fractional result.
- Smaller integer operands promote to `int` before arithmetic. `u8(255) + u8(1)` gives `256`. Storing that result into `u8` wraps to `0`. Typed integer arithmetic wraps at the operation width. Pure constant expressions can be evaluated exactly before conversion.
- An implicit integer conversion wraps at the destination width. Implicit floating-to-integer conversion truncates and clamps to the target range, with NaN converted to zero. Numeric conversions can produce diagnostics even when the result is well-defined.
- Use `u8(x)` for a checked conversion, `u8.tryFrom(x)` for a fallible conversion, `u8.wrap(x)` for a deliberate wrap or `u8.saturate(x)` to clamp. The same operations are available on other integer types.
- For shifts, the promoted left operand determines the result width. Comparisons of signed, unsigned and floating values follow the [numeric rules](plans/design/numeric/spec.md).

## JavaScript modules

A plain JavaScript module has one numeric type, `f64`, and gives the same results as in Node, with one exception: an index past the end and a missing record key stop the program. The compiler converts a machine number where the JavaScript code reads it. This covers a string length, a typed array element, an array index passed to a callback and a value that TypeScript code passes in. In the other direction the rules of JavaScript apply: a store into a typed array, also by its `map` and `of`, wraps or rounds as that array requires, bitwise operators use 32 bits, and an index or string position is converted by the built-in method.

The counter of a loop such as `for (let i = 0; i < list.length; i++)` is an `i32` in the compiled program if nothing else writes it. Loops that start at `list.length - 1` and count down to a constant work the same way. The results do not change.

A container that TypeScript passes to JavaScript keeps its declared element type. An `int[]` still holds integers after `list[0] = 0.5` in JavaScript. A lookup in a `Map<int, V>` or `Set<int>` finds nothing for a fraction, NaN or a number outside the key type, as in Node. To add such a key stops the program, because the container cannot store it. A container that JavaScript creates itself, for example with `{ width: text.length }`, `list.slice()`, `[...list]`, `new Map(map)` or `new Map([...map, [key, value]])`, holds `f64` values, and `list.concat(0.5)` keeps the fraction. `reduce` without an initial value also computes in `f64`. A new list or record beside a container with a declared type, as in `options.size ?? { x: 1 }` or `new Map([...groups, [key, [1]]])`, takes that type. If a number in it could be a fraction and the declared type is an integer, the compiler reports an error. A JSDoc cast such as `/** @type {{ x: int }} */ ({ x })` converts the number. A new Map or Set beside a declared one needs such a cast. Two existing containers with different declared types cannot share a name or a collection, as in `ready ? ints : reals` or `new Map([...ints, ...reals])` for maps of lists. Use a copy such as `[...ints]`. A list with a written machine type cannot be passed as `number[]`. Give the parameter the type `int[]` in its JSDoc comment.

The exception covers `list[list.length] === undefined`, `list[i] ?? 0`, `counts[key] ?? 0` and `while ((item = list[i++]) !== undefined)`. In Node such a read gives `undefined`. Use `list.at(i)` or `list?.[i]` for an index of at least 0 that can be too large, and `key in counts ? counts[key] : 0` for a key that can be missing.

JavaScript code can assign any number to a parameter or a destructured name. Two forms with a default value are source errors:

- A function in the default captures the name and the code also assigns it, as in `f(n, get = () => n) { n += 0.5; }`. Assign to a new variable instead.
- The default can have a value that the declared integer type cannot store, as in `const { rate = 0.5 } = options` with `rate?: int`. Read the slot first, then replace `undefined`.

A JSDoc type can name fixed numbers, as in `Promise<1 | 2>`, `(1 | 2)[]` or `Set<0.5 | 5>`. JavaScript and TypeScript code can both create, read and change such a Promise, list, Set or Map. The same holds for a record with a type such as `{ mode: 1 | 2 }`. A JavaScript module can store the 2 in another machine type than a TypeScript module does. The code that reads the number converts it.

A function with a result such as `1 | 2` returns an `f64` as well. TypeScript code can use it in a calculation, store it in a record or list, or pass it as a callback, for example `names.map(level)`, `load().then(level)` or `levels.forEach(show)`. The number converts to the type of its place. In the other direction, a JavaScript function can call a TypeScript callback with a JSDoc type such as `(mode: 1 | 2) => void`. It can also keep the callback in a list, compare it with another function or pass it on. The compiler converts the numbers and the result.

An `f32` cannot hold every decimal number. If a program shares a type such as `0.1 | 0.25` between JavaScript and TypeScript code, all fixed fractions of the program are stored as `f64`. Then `list[0] === 0.1`, `rates.has(0.1)` and `list.includes(0.1)` give the same result in both languages. Calculations and comparisons with such a stored fraction still use `f32`, so `0.1 + 0.2` prints 0.3 in this program too. Numbers such as 0.25 and 0.5 have no such limit and stay `f32`, and so do the decimals of a program that does not share them.

These conversions exist only in a program in which a JavaScript module names fixed numbers in a type or uses such a value of a TypeScript module. They cost a test of the stored type for each number that the program reads from a list, a record, a Promise or an unknown function. A conversion that would lose a fraction stops the program.

Types come from inference and JSDoc comments. A value without a known type is rejected as `any`. A generator needs a complete `@returns {Generator<number, void, undefined>}` comment. A class can create its fields by assignment in the constructor (see [classes](classes-guide.md)).

## Reading numeric text

Use `int.parse(text) ?? 0` when the whole input must be a valid integer and zero is the desired fallback. The JavaScript-compatible `parseInt` can accept a numeric prefix, return NaN or exceed the 32-bit range. It returns `f64`.

Use `T.parse(text)` for input that can be malformed. It returns `T | undefined`. Use `T(text)` when malformed or out-of-range input should stop the program. Integer parsing goes directly to the requested width so all 64 bits survive.

```ts
const serial = u64.parse('9007199254740993');
const color = u16.parse('ff80', 16);    // 65408
const level = u8.parse('256');           // undefined
const voltage = f32.parse('3.125');      // rounded once to binary32
if (serial !== undefined) console.log(serial);
```

- Integer input permits surrounding spaces and one optional sign. With no radix, decimal is the default and `0x`, `0o` and `0b` select hexadecimal, octal and binary. Supply an explicit radix from 2 to 36 for digits without a prefix.
- The parser consumes the entire trimmed input. For example, `int.parse('12ms')` returns `undefined`.
- `f32.parse` and `f64.parse` take decimal text with an optional exponent. Neither takes a radix. `Number(text)` retains JavaScript's text rules and returns `f64`.

The compiler can fold ASCII text literals with a constant radix at build time. Dynamic text keeps its conversion at the call site.

## Values across calls and storage

Numeric arguments and return values convert at their declared boundaries. Mutable containers retain their exact element types. An `i32[]` cannot be passed as a writable `u8[]`. Use an explicit copy when converting a collection.

Keep exact integers in their declared kinds when passing them to native code. For example, `u64('9007199254740993')` preserves a value that binary64 cannot represent exactly. See [packed memory](packed-memory-guide.md) and the [native calls example](../examples/native-numbers/src/main.ts). Target-sized native signatures must match the target.

## Native execution

The AOT compiler can use a single floating comparison when it proves every possible integer operand is exactly representable at the other operand's precision. For example, an `i32` counter limited to 0 through 100 can be compared directly to an `f32` threshold. A wider range keeps the exact mixed comparison so an integer such as 16777217 remains distinct from `f32(16777216)`.

In eligible loops, a checked read establishes a stable window on a typed array, packed array, Buffer or DataView. Byte-offset reads honor the selected endianness and require room for the full value. A changing receiver, an escaping temporary or a possible intervening mutation keeps the checked path.

## Editor diagnostics

In this checkout, `npm install` links the local [TypeScript plugin](../tools/vscode-extension/README.md). In VS Code select **TypeScript: Select TypeScript Version** and choose **Use Workspace Version**. The language service needs Node 22.12 or newer. Hover over `const peak = 0.0` to see `f32`. Numeric diagnostics share the compiler's target and warning policy.

By default the open TypeScript file serves as the entry. Use `entries` in the nearest `silicts.json` to analyze a shared file in the context of specific applications. For command-line diagnostics run `node tools/typecheck.mjs --project tsconfig.json`. Plain `tsc` does not load language-service plugins.

## Compilation and example

```sh
node tools/typecheck.mjs --sdk-only
node tools/silicts.mjs build examples/primitives/src/main.ts --target desktop -o out/primitives.uvm
node tools/silicts.mjs run out/primitives.uvm --headless
```

## Validation

Set `numericWarnings` in the nearest `silicts.json` inside the project. The command line accepts `--warning integer-quotient=error` and `--warnings-as-errors`. Warning policy changes diagnostics only. A stricter policy can stop a build.

The [compiler](../compiler/types.mjs) and [Rust verifier](../runtime/src/typed/verify.rs) derive register facts independently. A source annotation alone never authorizes unchecked memory access. The [native parity check](../tests/numeric-machine-preview.mjs) compares the interpreter, LLVM and C++ bindings.
