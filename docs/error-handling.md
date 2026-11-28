# Application errors, catches, and panic recovery

SilicTS supports explicit `throw`, `try/catch`, `try/finally`, `try/catch/finally`, restricted `Error` values, and global `console.error` in bootstrap applications. These features compile to at least UVM4 and run inside the Rust VM; images, retained UI, or serial buffers can select a later format. A caught application throw can recover; an uncaught throw runs the applicable finalizers before panicking the application and leaving the simulator available for inspection and reset.

## Try the example

```sh
npm run build:exceptions
node tools/silicts.mjs run out/exceptions.uvm
```

The [exceptions entry](../examples/exceptions/main.tsx) uses a virtual display:

1. Click **Catch an error**. Its handler throws and catches an Error, updates the state text, and writes a red `console.error` message. Its `finally` block logs `Caught-error cleanup complete`, and the application remains usable.
2. Click **Throw uncaught error**. The application panics. Console shows a red panic diagnostic, and the status says **Application panicked · Reset application to restart**.
   Before the panic diagnostic, its `finally` block logs `Uncaught-error cleanup complete`.
3. Select **Reset application**. Resources and initial state are recreated and startup runs again.

On panic, application widgets and active hardware resources are released, GPIO levels become unavailable, and serial endpoints close. Console remains readable and its Clear control remains available. Reset clears console history and shows the new startup logs or failure. An unconditional startup throw will panic again after every reset until the source is changed and the package rebuilt.

## Source API

For example, a bootstrap `main.ts` can contain:

```ts
// SilicTS exception example. Project license not yet selected.
try {
	throw new Error('The operation could not complete');
} catch (error) {
	if (error instanceof Error) {
		console.error(error.name, error.message);
	} else {
		console.error('Caught value:', error);
	}
} finally {
	console.log('Operation finished');
}
console.log('Application continues');
```

This display-free program can be viewed with `run PACKAGE --gui`; a normal display-free run without UARTs prints its startup snapshot and exits. `console.error` records an error-level message and does not itself throw or panic.

Supported behavior:

| Feature | Boundary |
| --- | --- |
| `new Error()` | Creates an Error with an empty message |
| `new Error(message)` | Accepts one string argument |
| `error.name`, `error.message` | Read-only Error properties; name is `"Error"` |
| `value instanceof Error` | Tests the intrinsic Error value and narrows a TypeScript catch variable |
| `throw value` | Throws a supported scalar or Error; use `throw error` to rethrow |
| `try { ... } catch (error) { ... }` | Catches an explicit application throw; nested catches are supported |
| `try { ... } catch { ... }` | Catches without binding the thrown value |
| `try { ... } finally { ... }` | Runs the finalizer on normal completion, an explicit throw, or a callback return |
| `try { ... } catch (error) { ... } finally { ... }` | Runs the finalizer after the try or catch, including a rethrow |
| `console.error(...values)` | Formats a bounded message with error severity; execution continues |

Use these constructs in startup code, UI click handlers, or UART data/readable callbacks. An imported TSX component can contain exception-handling event code when built through a bootstrap entry. Direct legacy TSX compilation with an exported `App` rejects the new features; add a `main.ts` entry and compile that file.

Each `new Error(...)` creates a distinct value: two Errors with identical messages are not equal, while an alias or caught reference keeps the same identity. Error values can be held in local variables but cannot be stored in scalar state cells; existing callback-capture restrictions still apply. Construction and `instanceof` require the global Error constructor. Constructor aliases, type assertions, Error mutation, causes, stack traces, subclasses, general object properties, catch destructuring, and labelled loop exits are unsupported. Reactive bindings cannot construct Errors, throw, handle exceptions, or log.

With strict TypeScript, a catch variable is `unknown`. Pass it directly to `console.error`, or narrow it with `instanceof Error` before reading `.message`/`.name`. Do not annotate it as `catch (error: Error)`. This follows TypeScript's [catch-variable guidance](https://www.typescriptlang.org/tsconfig/useUnknownInCatchVariables.html) within SilicTS's restricted value model.

## Finally and rethrow

For supported control flow, finalizers follow JavaScript ordering. A `finally` block runs once when its try/catch finishes normally, throws explicitly, or returns from a callback. Nested finalizers run from the innermost outward. A return expression is evaluated before cleanup; changing a local in `finally` does not change that pending return value. If the finalizer completes normally, the pending return or throw continues. A `return` or explicit `throw` from the finalizer replaces the pending result, including suppressing a throw with a return. A finalizer's throw can reach an enclosing catch but cannot reenter its own catch. These rules follow [ECMAScript TryStatement evaluation](https://tc39.es/ecma262/multipage/ecmascript-language-statements-and-declarations.html#sec-try-statement-runtime-semantics-evaluation).

Unlabelled `break` and `continue` in `for`/`while` loops also run finalizers when leaving their try/catch regions. A `continue` reaches the `for` incrementor after cleanup. A loop entirely inside a try does not run that try's finalizer on each internal loop exit. A finalizer can replace a pending return, throw, or loop exit with its own return, throw, break, or continue; the same loop and lexical-scope restrictions still apply.

```ts
try {
	try {
		throw new Error('A retryable failure');
	} catch (error) {
		console.log('Forwarding the failure');
		throw error;
	} finally {
		console.log('Inner cleanup');
	}
} catch (error) {
	console.error(error);
} finally {
	console.log('Outer cleanup');
}
```

This logs `Forwarding the failure`, `Inner cleanup`, `Error: A retryable failure`, then `Outer cleanup`. The catch binding belongs only to its catch block; the finalizer cannot read it or locals declared inside the try/catch. Declare a supported local in the enclosing scope when those blocks need shared state. Callback `return` is supported; startup-level `return` is not.

Finalizers use the same command budget as the rest of the handler. They do not run after fatal VM traps, exhausted budgets, package rejection, host transport failure, reset, or disposal. The runtime and host release resources on panic/reset/disposal independently of application code. Put application cleanup in `finally` for normal completion and explicit throws; it is not an unconditional resource-release guarantee.

## What catch can and cannot recover

Only explicit application `throw` is catchable. A catch does not roll back work that already happened: state and GPIO writes, consumed serial bytes, queued output, and earlier logs remain part of the command if the handler subsequently completes normally. Bindings update after that successful handler completes.

| Failure | Result |
| --- | --- |
| Explicit throw inside a matching try block | Catch receives the thrown value and can continue or rethrow |
| Awaiting a rejected Promise | Throw at the await site; matching catch and finalizers run, including async finalizers |
| Rejected Promise without a handler at a microtask checkpoint | Application panic with console.error and scheduled-work cleanup |
| Explicit throw with no matching catch | Applicable finalizers run, then application panic unless a finalizer overrides the throw |
| Invalid runtime operand/native value or exhausted instruction/string/log/TX limit | Fatal runtime panic; application catch/finally blocks are bypassed |
| Unsupported syntax, TypeScript error, or invalid static hardware declaration | Build error; no application bytecode runs |
| Corrupt/invalid package | Loader rejection before application execution |
| Invalid host protocol command | Command error, not a catchable application throw |

Resource creation remains static, validated configuration at entry top level. A display, GPIO, bus, or UART handle is known to exist after successful compilation. Direct handle conditions in `if`, `while`, or a conditional expression are true, and `!handle` is false; const aliases and parentheses preserve that behavior. General object truthiness and object operands to `&&`/`||` remain unsupported. These conditions cannot detect a missing physical device. Putting resource setup inside `try` does not turn compiler validation into a catchable runtime operation. Device presence and physical driver failures are not modeled by these static handles.

Catch and finally do not reset or bypass execution limits. The compiler lowers finalizers to existing UVM4 instructions and handlers, without changing the package format. At most 32 protected regions may overlap; `try/catch/finally` needs an outer cleanup handler as well as its catch handler. The existing 256-register limit also applies to compiler-generated completion storage. Catches do not intercept compiler diagnostics or native host transport errors.

## Console and runtime status

`console.log` and `console.error` accept SilicTS's supported values and caught `unknown` values; general objects and arbitrary `any` values remain unsupported. An Error prints as `Error: message`, or `Error` for an empty message. The prototype represents `undefined` internally as null, so its console text is `null`. Supported function values print `[Function]`; Promises print `[object Promise]`. Both console methods keep message order and share one per-command/async-turn quota: at most 256 entries and 65,536 aggregate UTF-8 bytes. `console.error` messages appear in red; their message strings are unchanged. The Console pane retains its separate bounded display history, as described under [logging](application-guide.md#logging).

An uncaught Error appears as `PANIC: Uncaught Error: message`; an uncaught scalar appears as `PANIC: Uncaught throw: value`; a fatal VM trap appears as `PANIC: Runtime error: message`. Diagnostics include function/phase context. The runtime retains earlier bounded logs and records the failure separately, so a full log quota cannot hide the reason for failure.

Healthy snapshots contain `faulted: false` and `failure: null`. A panic is still a snapshot, with `faulted: true`, `disposed: true`, no active resources, and a structured `failure`. The simulator can therefore show even a startup panic and preserve the Reset control. The CLI exits nonzero if the application remains faulted; a successful reset restores healthy status. Full encoding and lifecycle rules are in [package v4](spec/package-v4.md).
