// uVM display-independent API declarations. A project license has not yet been selected.

declare module '@uvm/core' {
	export interface State<T> { value: T }

	export function state(value: string): State<string>;
	export function state(value: boolean): State<boolean>;
	export function state(value: null): State<null>;
	/** Use an explicit native type, for example state<u32>(0), to retain its width. */
	export function state<T extends NativeNumeric>(value: T): State<__silictsNumericValue<T>>;
	/** @deprecated Use console.log(value). This legacy alias emits one scalar value. */
	export function log(value: NativeNumeric | string | boolean | null): void;
}
