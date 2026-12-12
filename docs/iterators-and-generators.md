# Iterators and generators

SilicTS supports custom `Symbol.iterator` and `Symbol.asyncIterator` protocols and synchronous generator functions. These features select package v34 and native AOT ABI v8. Applications that do not use them keep the existing built-in iterator implementation and omit the corresponding MCU runtime features.

Feature selection reuses the compiler's existing function reachability analysis: unreferenced function declarations, including dead recursive helper chains, do not enable iterator protocols. Function expressions and class/object methods are scanned conservatively, so merely creating one may still select protocol support.

## Synchronous generators

```ts
function* readings(): Generator<number, void, unknown> {
  try {
    yield 10;
    yield 20;
  } finally {
    console.log('Reading sequence closed');
  }
}

for (const reading of readings()) {
  console.log(reading);
  break; // Invokes return(), including the finally block.
}
```

`function*` declarations, expressions, object methods, and class methods are supported. Generator calls evaluate arguments and parameter defaults immediately, then suspend before the body. `next(value)` resumes the same owner-local frame; the first supplied value is ignored. `return(value)` and `throw(error)` enter applicable finalizers/catch handlers. A finalizer may itself yield. Closing a generator before its first `next()` does not execute the body. Reentrant `next`/`return`/`throw` calls throw a TypeError.

`yield*` delegates to a synchronous iterator, forwards sent values and throw/return requests, and preserves the delegate's return value. An unfinished delegated result is forwarded as the original object: its identity and accessor side effects are preserved, and forwarding does not read its `value` getter. A missing delegated `throw` method closes the delegate before throwing TypeError. These generators create neither Promises nor threads. `scheduler.yield()` and `Thread.yield()` remain unrelated scheduling APIs.

## Custom protocols

```ts
const measurements = {
  [Symbol.iterator]() {
    let index = 0;
    return {
      next() {
        return { value: index++, done: index > 3 };
      },
      return() {
        console.log('Closed early');
        return { value: undefined, done: true };
      },
    };
  },
};

for (const measurement of measurements) console.log(measurement);
```

The iterable expression and iterator factory run once. The returned iterator must be an object. `next` is read once and called with the iterator as its receiver; result `done` uses ordinary truthiness. `return` is read when cleanup is needed. Getter/method exceptions propagate, and an original body exception takes precedence over a cleanup exception. Same-loop `continue` keeps the iterator open; `break`, an outer labelled exit, and function return close it.

Custom synchronous protocols also work in array/call spreads, Map/Set constructor input, and array destructuring declarations/assignments. Destructuring closes an unfinished iterator; rest consumes it to completion. Object rest/spread and Object.assign copy enumerable symbol properties. Object.keys, for-in and JSON retain string-key enumeration.

## Async iteration

`for await...of` is supported inside async functions and application entry. It prefers `Symbol.asyncIterator`; when absent it adapts `Symbol.iterator`. It never automatically awaits the iterable itself.

For a genuine async iterator, `next()` is awaited, but its result's `value` is passed through without an extra await. For a synchronous iterator, each result value is Promise-unwrapped. Rejection during that unwrapping closes an unfinished synchronous iterator before propagating the original rejection. Asynchronous iterator `return()` is awaited on early exits. Request-local state and Promise continuations stay on the existing async owner; no application thread is created.

For a private numeric iterator the compiler can replace its factory,
`next` call and result object with a completion flag and a value. It saves
both before the await, including the final completion step. If any consumer
can observe the iterator identity or a call can throw, the general protocol
handles that case. A simple counter needs no shared cell when no other
closure captures it.

An already resumed owner can continue with its current frame when its
next job is first in the Promise queue. An earlier reaction, a pending
result or an exhausted job budget still causes suspension. This makes
private async loops cheaper while preserving ordering with other jobs.

## Native execution and bounds

LLVM resumes generated native code at verified suspension boundaries. The simulator executes the same package through its interpreter. Firmware generator execution never switches to the interpreter. Suspended frames retain register values directly; there is no serialization or JSON conversion.

Generator registers and retained payloads count against the combined 4 MiB managed storage limit. At most 256 generator objects may remain live. The existing 256-register-per-function and 32-call-depth limits still apply; several complex custom async loops may need separate helper functions. Unreachable suspended cycles are collected by the owner-local collector. Reset/disposal clears retained frames without executing application callbacks. Generator objects, builtin iterator methods, and objects carrying Symbol properties cannot cross thread owners.

Only the two well-known Symbol values are currently exposed. General `Symbol()`, `Symbol.for`, Symbol metadata, custom coercion symbols, iterator helper methods, `Array.from`, arbitrary extra properties on builtin iterators, and async generator functions (`async function*`) remain unsupported. Existing collection, value-size and Unicode-string limits still apply. Native iterator structural errors are catchable TypeErrors; unrelated invalid builtins retain their documented fatal-trap behavior.

Conformance fixtures compare Node, the interpreter, and native O0/O2 execution, including strict instruction budgets, reset/disposal, delegation, receiver binding, and abrupt cleanup.
