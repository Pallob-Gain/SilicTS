# Loose equality

SilicTS supports `==` and `!=` for its supported JavaScript values in both the simulator and native AOT firmware. Use `===` and `!==` when conversion is not intended.

```ts
const input: any = '42';
console.log(input == 42);   // true
console.log(input === 42);  // false
const disabled: any = false;
console.log(disabled == ''); // true
console.log(null == undefined); // true
console.log(null == 0);     // false
```

TypeScript still reports comparisons between statically disjoint types. The examples use `any` for deliberately mixed external values; the equality operator does not disable type checking.

The comparison follows [ECMAScript loose equality](https://tc39.es/ecma262/multipage/abstract-operations.html#sec-islooselyequal): same-type values use strict comparison; null and undefined compare equal to one another; Boolean and numeric-string conversions apply as needed. NaN never compares equal, while positive and negative zero compare equal. Objects compare to other objects by identity, without conversion.

For an object compared with a primitive, ordinary objects try `valueOf()` and then `toString()`. Getters and methods run with the original receiver, and can throw into the surrounding catch/finally. If neither hook returns a primitive, a catchable error with name `TypeError` is thrown. Nullish comparisons never invoke these hooks. An explicit null prototype does not supply an inherited string conversion.

```ts
const reading: any = { valueOf() { return 42; } };
console.log(reading == '42'); // true
const empty: any = Object.create(null);
try { console.log(empty == 0); }
catch (error) { console.log((error as Error).name); } // TypeError
```

Ordinary arrays use comma-separated string conversion, including nested objects with the string hint (`toString` before `valueOf`). Sparse slots, null and undefined contribute empty elements. Active array cycles contribute an empty string. Conversion remains subject to the existing bounded strings, containers and call stack.

Native numeric types stay exact. They are not all converted through `number`:

```ts
const exact = u64('9007199254740993');
console.log(exact == u64('9007199254740993')); // true
const text: any = '9007199254740993';
console.log(exact == text); // false
```

The string in the second comparison converts to binary64 and rounds to 9007199254740992; the u64 operand does not round. Use a matching explicit numeric constructor when comparing exact wide integer input.

Limits:

- Array-cycle tracking covers a single conversion. A user hook that starts another equality conversion of an array already being joined can reach the existing 32-frame runtime limit; reentrant cyclic-array conversion is not yet JavaScript-compatible.
- Symbol, proxies, boxed primitive constructors and arbitrary built-in prototype mutation remain outside the supported language subset. [BigInt](bigint-guide.md) compares exactly with numbers and valid integer strings, within its resource bounds; it does not round through binary64. [RegExp](regexp-guide.md) uses its built-in `/source/flags` string when a primitive conversion is required.
- Source-text conversion of function values and primitive conversion of opaque hardware handles remain unsupported. Identity and nullish comparisons still work for those values.
- Array element strings retain the existing runtime numeric-to-string formatting subset; exponent-format edge cases can differ from JavaScript (for example `[1e21]` compared with `'1e+21'`). Direct number/string comparison uses the ECMAScript parser and does not have that formatting limitation.
- Date conversion uses the runtime's UTC-only environment. Typed numeric arrays, buffer views and other supported built-ins use their defined built-in conversion, without user-replaced prototype hooks.
- Reactive bindings may use nullish comparisons and comparisons whose scalar origin the compiler can prove. Potential object-conversion calls remain forbidden in pure reactive bindings. A type assertion alone does not prove purity.

The native scalar probe performs no object allocation or application callback. The object fallback is emitted only for loose equality that may require it; existing strict equality stays on its original path. This is a compatibility feature, not a claimed speed improvement over strict equality. Package details are in [UVM32](spec/package-v32.md).

Firmware dependency selection reads the verified package operations. Unused equality support is omitted from MCU builds, and scalar-only equality omits the built-in coercion engine. The desktop runtime supports both paths.

## Validation and firmware cost

Checked on 2026-12-05:

- Interpreter and LLVM O0/O2 results compared with Node for ordinary coercions, evaluation order, exceptions, arrays and supported built-ins. Exact-width numeric cases use explicit expected results. Native and interpreter instruction-budget failures match at every boundary of the hook fixture.
- ES3C28P at 240 MHz on COM46 passed all 30 hardware conformance checks. Music was restored afterward, Ready and not faulted; the port was released.
- Four strict-only compiler fixtures (numeric loop, object identity, class and iteration) produced byte-for-byte identical packages to the stored baseline compiler.
- Object storage is unchanged. Iterator tag storage fits existing padding, with a target-independent compile-time size assertion, and is omitted from MCU profiles without coercion support.

The matched tiny scalar comparison fixtures built to 708,480 bytes for strict equality and 712,560 bytes for loose equality: 4,080 additional bytes for the scalar coercion support in that build. Their ELF symbols confirm that strict-only firmware contains neither equality helper and scalar-only firmware contains no built-in coercion helper. The larger 30-check conformance app is 845,408 bytes; it is a different workload and is not a size or speed comparison. All three have zero external asset bytes, use native AOT, and omit GUI, networking, storage and audio. These measurements do not claim that coercing equality is faster than strict equality.
