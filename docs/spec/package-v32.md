# Package v32: loose equality and explicit null prototypes

UVM32 uses magic `UVMW`, numeric/minimum version 32, and the UVM31 section layout. Existing opcodes, strict equality (`EQ`, opcode 9), and AOT ABI 7 retain their contracts. Source using loose equality or `Object.create` selects this version. Programs without those features retain their existing feature-selected version.

The ordinary-value instruction (`VALUE_OP`, opcode 55) adds these selectors:

| Selector | Arguments | Result |
| --- | --- | --- |
| 130 | left, right | Boolean if equality can be determined without calling application code; `undefined` requests conversion of the one object operand. |
| 131 | value, mode | Built-in primitive conversion, or the original object/array for generated conversion code. Modes 0/2 mean default/string hint; mode 1 supplies an unshadowed implicit Object.prototype string fallback. |
| 132 | prototype | A new object with an explicit object or null prototype. Unlike ordinary literal creation, null here has no implicit Object.prototype fallback. |
| 133 | message | A TypeError value; generated code throws it with the existing THROW instruction when object hooks cannot produce a primitive. |

Selectors 130 and 131 require two arguments; 132 and 133 require one. The package verifier rejects these selectors in versions below 32. Selector 130 invokes no user code and is allowed in pure bindings; the other selectors and generated coercion calls remain effectful. Compiler purity analysis must not treat a TypeScript annotation/assertion as proof that a value cannot contain an object.

The compiler evaluates both operands once, in source order. Its shared conversion helpers use the existing property/getter and receiver-aware call machinery. They therefore preserve application exceptions, finally blocks, instruction budgets, cancellation, and call-frame limits in the interpreter and native AOT execution. Scalar comparisons avoid these managed calls. `!=` negates the final equality result.

Numeric strings follow StringNumericLiteral conversion, including ECMAScript whitespace, decimal, binary, octal, hexadecimal and Infinity forms. Native integer operands retain their exact widths: only the string/Boolean operand converts to ordinary number, so an inexact decimal string cannot silently round an exact u64 operand into equality. Strict equality remains unchanged.

The implicit ordinary prototype marker reuses an unused constructor-state representation; it adds no field to each object. Real class constructors remain separately recognized. Thread capture retains its ordinary-object restrictions and preserves this marker in copied callable infrastructure.

See [loose equality](../loose-equality.md) for supported values, examples and limits.

The verified package description exposes sorted `valueOperations` selectors for firmware dependency selection. ESP32 builds enable `loose-equality` only for selector 130 and `loose-coercion` for selectors 131/133. Scalar-only programs can omit built-in coercion support, and programs using neither omit both. These switches do not alter the `.uvm` instruction format or introduce runtime driver selection.
