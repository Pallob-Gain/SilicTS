# Build-time regular expressions

SilicTS compiles supported regular-expression patterns when building the `.uvm` package. The simulator and LLVM firmware execute the same immutable matching program. The MCU does not parse pattern strings or build regular-expression automata.

```ts
const reading = /^([A-Za-z]+):(\d+)$/;
const match = reading.exec('temperature:24');
if (match) {
  console.log(match[1], Number(match[2]), match.index);
}

const prefix = '[A-Za-z]';
const identifier = new RegExp(prefix + '[A-Za-z0-9_]*', 'i');
console.log(identifier.test('Sensor_2'));
```

Patterns and flags must be literals or supported compile-time string constants. Local `const` string aliases and string concatenation are accepted. Type annotations and assertions do not make runtime data static. `new RegExp(receivedText)` fails at build time; it never falls back to a pattern compiler on the device. `RegExp('pattern', 'flags')` is also supported.

This is a bounded ECMAScript subset, not a complete JavaScript RegExp implementation. Direct RegExp operations require [UVM33](spec/package-v33.md); the string methods below require [UVM34](spec/package-v34.md). Unused functions containing a regex do not select either feature.

## API

| API | Behavior |
| --- | --- |
| `expression.test(input)` | Returns a Boolean and applies global/sticky cursor updates. It avoids allocating capture strings or an exec-result array. |
| `expression.exec(input)` | Returns `null` or an ordinary array containing the full match followed by capture groups. Unmatched groups are `undefined`. |
| `text.match(expression)` | Non-global: the exec-shaped result. Global: an array of full matches or `null`, with empty-match progress. |
| `text.search(expression)` | First matching UTF-16 index or `-1`; preserves the exact original `lastIndex`. |
| `text.replace(expression, replacement)` | Replaces one match, or all matches with `g`. Accepts a scalar replacement template or a synchronous callback. |
| `text.split(expression, limit?)` | Splits at matches, inserts captures (including `undefined`) and applies the unsigned limit; preserves the original regex cursor. |
| `expression.lastIndex` | Mutable cursor, interpreted using the supported scalar `ToLength` conversion when matching. |
| `expression.source`, `.flags` | Read the escaped pattern and flags in canonical order. |
| `.global`, `.ignoreCase`, `.multiline`, `.dotAll`, `.sticky` | Read the corresponding flags. |
| `.unicode`, `.unicodeSets`, `.hasIndices` | Return `false`; those flags are not implemented. |

An exec array also has mutable, deletable `index`, `input`, and `groups` properties. `index` counts UTF-16 code units; `input` is the original text. `groups` is `undefined` because named groups are not implemented. Numeric elements, `length`, and ordinary array operations retain their existing behavior. The current limitations on defining custom array accessors still apply.

Input conversion and `lastIndex` accept supported scalar values only. Objects requiring `toString`/`valueOf` callbacks, RegExp subclassing, custom `exec`, method extraction, constructor cloning from an existing RegExp, `instanceof RegExp`, and RegExp prototype reflection are outside this implementation. Pass the text argument explicitly.

### Stateful matching

`g` and `y` read and update `lastIndex`. A failed match resets it to zero. Without either flag, matching starts at zero and leaves the stored `lastIndex` unchanged. Sticky matching must begin exactly at the cursor; global matching can search forward.

```ts
const words = /[A-Za-z]+/g;
console.log(words.test('one two'), words.lastIndex); // true 3
console.log(words.test('one two'), words.lastIndex); // true 7
console.log(words.test('one two'), words.lastIndex); // false 0
```

Each evaluation of a literal or constructor creates a fresh RegExp instance with its own cursor while sharing the immutable compiled program. Aliasing an existing instance shares its cursor, as in JavaScript. Mutable instances cannot be transferred between real threads.

An empty successful match does **not** advance `lastIndex` automatically in `test` or `exec`. Code iterating over potentially empty matches must make progress explicitly. This matches JavaScript's direct `exec` behavior.

## Pattern syntax

Supported flags are `g`, `i`, `m`, `s`, and `y`. Duplicate or unsupported flags fail during the build.

Supported syntax includes:

- Literal characters, concatenation, and ordered alternatives (`a|b`).
- Character classes and negated classes (`[a-z]`, `[^0-9]`), including empty classes.
- Dot, `^`, `$`, `\b`, and `\B`; line boundaries recognize LF, CR, U+2028 and U+2029.
- Capturing groups and noncapturing groups (`(...)`, `(?:...)`).
- Greedy or lazy `*`, `+`, `?`, `{n}`, `{n,}`, and `{n,m}` quantifiers.
- `\d`, `\D`, `\w`, `\W`, `\s`, `\S`, escaped punctuation, character escapes, fixed-width `\xHH`/`\uHHHH`, and `\cA`-style ASCII control escapes.

Captures inside repetitions are cleared before each iteration. Matching preserves leftmost-first alternative priority and greedy/lazy priority; it does not choose the longest alternative irrespective of its position in the pattern.

The compiler explicitly rejects backreferences, lookahead/lookbehind, named groups, inline modifiers, Unicode property escapes, `u`/`v` Unicode flags, `d` indices, legacy octal escapes, and unsupported legacy escape forms. Literal `{`, `}`, and `]` outside a class must be escaped.

Variable repetition of a subexpression that can match empty text is also rejected in this version: for example, `/(a?)*/` or `/(a*)+/`. This avoids claiming unsupported empty-repeat capture semantics. Ordinary optional nonempty atoms (`/a?/`) and bounded exact repetitions (`/(a?){2}/`) work.

`matchAll` and `replaceAll` remain unsupported. Existing literal-string `replace` and `split` calls retain their separate implementation. `match` and `search` also accept compile-time string patterns (not arbitrary runtime strings); use `''` for an explicit empty pattern (the standard TypeScript declarations require an argument).

## Replacement and splitting

```ts
console.log('sensor:24 fan:7'.replace(/([a-z]+):(\d+)/g, '$1=$2'));
console.log('sensor:24'.replace(/(\d+)/, value => String(Number(value) + 1)));
console.log('a,b;c'.split(/([,;])/)); // ["a", ",", "b", ";", "c"]
```

Replacement templates recognize `$$`, `$&`, `$` followed by a backtick (prefix), `$'` (suffix), and `$1` through `$99`. Missing participating captures substitute empty text; unavailable capture numbers remain literal with JavaScript's two-digit fallback rule. Named-capture syntax remains literal because named groups are unsupported.

A replacement callback receives `(match, ...captures, offset, input)` and executes synchronously on the application owner. All match positions are collected before callbacks begin. Its changes to the original regex do not alter that collected list, and later `lastIndex` assignments remain visible after replacement. Explicit callback throws unwind normally; native resource failures retain the fatal-trap policy. Callback return values use scalar string conversion; object conversion and async replacement callbacks are unsupported.

Native replacement assembles the result in one bounded, growing buffer rather than repeatedly concatenating managed strings. For direct arrow/function-expression callbacks without rest parameters, only observable argument positions are materialized. Dynamic callbacks and callbacks requesting the full input still incur the runtime's current owned-string argument-copy costs; no universal linear-time claim is made.

Splitting treats the regex as a separator independent of its original cursor/global/sticky state. Zero-width separators make progress without adding spurious empty leading/trailing fields. Captures count toward the optional output limit.

## Unicode and strings

Matching uses UTF-16 **code units**, as JavaScript does without `u` or `v`. For example, `/^.$/.test('😀')` is false because the string contains two code units. Capture positions and `lastIndex` use the same units.

Case-insensitive character sets are compiled into ranges during the build. Runtime matching does not load a Unicode case-folding library. Legacy JavaScript case behavior is preserved: `/k/i` does not match the Kelvin sign, whereas `/é/i` matches `É`. `\d` and `\w` retain JavaScript's ASCII definitions in this flag mode.

SilicTS stores strings as valid UTF-8. A Boolean test can match one half of an astral character, but an `exec` result containing an unpaired surrogate fails explicitly rather than replacing it with a different character. String methods that must materialize a substring or insertion boundary inside a surrogate pair also fail explicitly. Empty global `match` results can be represented without splitting the input. A raw unpaired surrogate in a constructor pattern is rejected; an escaped code unit such as `\ud83d` can be used for a Boolean test.

## Bounds, cancellation and firmware selection

| Resource | Limit |
| --- | --- |
| Original and escaped source | 4,096 UTF-8 bytes each |
| Compiled instruction states | 256 |
| Capturing groups | 8 |
| Group nesting | 32 |
| Character ranges across the program | 4,096 |
| Encoded program | 32,768 bytes |
| Input text | 65,536 UTF-8 bytes |
| Matching work | 4,000,000 state/character/copy steps shared across a whole string-method call |
| Match, split or callback-plan entries | At most 65,536, subject to the combined storage allowance |

The matcher uses bounded ordered Thompson state lists, not unrestricted recursive backtracking. ASCII inputs are borrowed directly; other inputs use a bounded temporary UTF-16 representation. `test` uses smaller state records without per-group capture slots. Scratch storage is checked against the existing managed-memory allowance before matching. Global string operations reuse one prepared input and matcher workspace. A whole method shares its work limit across matches, Unicode boundary mapping and output work; callbacks additionally retain ordinary instruction accounting. Callback replacement plans are opaque, owner-local and automatically released on unwinding.

Cancellation and watchdog state are checked at most every 256 matching steps and at call boundaries. Matching is synchronous: these checks do not create threads, invoke callbacks, or promise that a long regex call yields to the application event loop. The work limit and other resource failures follow the runtime's fatal-trap policy rather than becoming catchable JavaScript `SyntaxError`/`RangeError` values.

The firmware builder selects regex matching from verified constants and reachable operations. The build-time parser is JavaScript tooling and is never linked into MCU firmware. Compiled programs use a bounded binary representation, not JSON. Native code calls the matcher directly through the value-operation ABI; there is no application-bytecode interpreter dispatch on the fixed AOT path.

The separate `regexp-strings` feature selects the four string methods and replacement plans; direct test/exec-only firmware does not need those implementations. For firmware that does not use RegExp, its matching operation support and the optional array metadata field remain disabled. The normal simulator/package loader retains validation of untrusted compiled programs. Firmware speed and peak RAM should be measured with the application's own patterns and input sizes; compile-time pattern processing alone does not make matching free.

## Validation

[Compiler tests](../tests/regexp-compiler.test.mjs) compare generated programs against JavaScript with an independent bounded matcher. [Execution tests](../tests/regexp.test.mjs) compare the interpreter and LLVM output with Node, including capture resets, cursor behavior, UTF-16 indexing, malformed programs, and bounded adversarial input. A deterministic corpus additionally compares 80 patterns over 31 inputs each. [String-method tests](../tests/regexp-strings.test.mjs) compare global/sticky and empty matches, substitutions, callback effects, split limits, Unicode boundaries and aggregate resource failures.

ECMAScript semantics are based on the [RegExp specification](https://tc39.es/ecma262/multipage/text-processing.html#sec-regexp-regular-expression-objects); the restrictions above are SilicTS-specific.
